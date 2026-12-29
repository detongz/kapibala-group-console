import {fail,emit,tx,read} from './store.ts'
export const terminal=(s:string)=>s==='suspended'||s==='session_expired'
const legal:Record<string,string[]>={
 idle:['online','suspended','session_expired'],
 online:['idle','rate_limited','disconnected','suspended','session_expired'],
 rate_limited:['online','disconnected','suspended','session_expired'],
 disconnected:['idle','online','suspended','session_expired']
}
export function change(s:any,a:any,to:string,delay=0){
  if(terminal(a.status)||a.status===to)return
  emit(s,'account_status_changed',{accountId:a.id,from:a.status,to})
  a.status=to
  a.rateLimitedUntil=to==='rate_limited'?new Date(Date.now()+delay*1000).toISOString():null
  if(!terminal(to))return
  for(const g of Object.values<any>(s.groups))g.members=g.members.filter((m:any)=>m.accountId!==a.id)
  for(const m of Object.values<any>(s.messages)){
    if(m.accountId!==a.id||m.deliveryStatus!=='queued')continue
    m.deliveryStatus='cancelled'; m.failCode='ACCOUNT_TERMINAL'
    emit(s,'message',{groupId:m.groupId,msgId:m.msgId,isOwn:true,clientMsgId:m.clientMsgId,deliveryStatus:m.deliveryStatus})
    m.updatedSeq=s.seq
    for(const r of Object.values<any>(s.sequenceRuns))for(const step of r.steps)
      if(step.clientMsgId===m.clientMsgId){step.status='skipped';step.sentAt=new Date().toISOString()}
  }
  emit(s,'account_terminal',{accountId:a.id,status:to})
}
export const GATEWAY_TIMEOUT_MS=8500
export async function gateway(path:string,body?:object){
  let r:Response
  try{
    r=await fetch(process.env.GATEWAY_URL+path,{method:body===undefined?'GET':'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(GATEWAY_TIMEOUT_MS)})
  }catch{fail(503,'GATEWAY_UNAVAILABLE')}
  const data=await r.json().catch(()=>({})) as any
  if(!r.ok)fail(r.status,data.code??data.error?.code??(r.status===504?'NETWORK_TIMEOUT':'GATEWAY_ERROR'),{retryAfterSeconds:data.retryAfterSeconds??data.error?.retryAfterSeconds})
  return data
}
export async function accountAction(id:string,action:string,b:any){
  const a=await read(s=>Object.hasOwn(s.accounts,id)?s.accounts[id]:null)
  if(!a)fail(404,'ACCOUNT_NOT_FOUND')
  const from=action==='connect' && b.expectedFrom===undefined ? a.status : b.expectedFrom
  const to=action==='connect'?'online':b.to
  if(action==='connect' && b.to!==undefined && b.to!=='online')fail(400,'VALIDATION_ERROR')
  if(typeof from!=='string'||typeof to!=='string')fail(400,'VALIDATION_ERROR')
  if(!legal[from]?.includes?.(to)||(action==='connect'&&!['idle','disconnected'].includes(from)))fail(409,'ILLEGAL_TRANSITION')
  if(from!==a.status)fail(409,'CAS_CONFLICT')
  if(a.pending)fail(409,'CAS_CONFLICT')
  const ticket=crypto.randomUUID()
  await tx(s=>{
    const row=s.accounts[id]
    if(row.pending||row.status!==from)fail(409,'CAS_CONFLICT')
    row.pending=ticket
  })
  try{
    let platformUserId=a.platformUserId
    if(to==='online'&&from!=='rate_limited')({platformUserId}=await gateway('/accounts/'+id+'/connect',{}))
    if(to==='idle'||to==='disconnected')await gateway('/accounts/'+id+'/disconnect',{})
    return await tx(s=>{
      const row=s.accounts[id]
      if(row.pending!==ticket||row.status!==from)fail(409,'CAS_CONFLICT')
      delete row.pending
      row.platformUserId=platformUserId
      change(s,row,to,30)
      return {status:to,platformUserId}
    })
  }catch(e:any){
    await tx(s=>{
      const row=s.accounts[id]
      if(row.pending===ticket)delete row.pending
      if(e.code==='ACCOUNT_SUSPENDED'||e.code==='SESSION_EXPIRED')
        change(s,row,e.code==='ACCOUNT_SUSPENDED'?'suspended':'session_expired')
    })
    if(e.status===401||e.status===403)fail(409,e.code)
    throw e
  }
}
