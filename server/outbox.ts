import {randomUUID} from 'node:crypto'
import {read,tx,emit,fail} from './store.ts'
import {gateway,change,terminal,GATEWAY_TIMEOUT_MS} from './accounts.ts'

const SETTLE_MS=2050
// No observed 504: assume the gateway decides within the configured request
// budget from dispatch, then allow the full visibility window (see README).
function uncertainUntil(dispatchAt:number){
  return dispatchAt+GATEWAY_TIMEOUT_MS+SETTLE_MS
}

export const iso=(value:any=Date.now())=>new Date(value).toISOString()
export function notify(s:any,m:any){
  emit(s,'message',{groupId:m.groupId,msgId:m.msgId,isOwn:m.isOwn,clientMsgId:m.clientMsgId,deliveryStatus:m.deliveryStatus})
  m.updatedSeq=s.seq
}
export function enqueue(s:any,groupId:string,accountId:string,text:string){
  const g=s.groups[groupId],a=s.accounts[accountId]
  if(!g||g.status!=='active')fail(409,'GROUP_UNREACHABLE')
  if(!accountId||!g.members.some((m:any)=>m.accountId===accountId))fail(409,'ACCOUNT_NOT_IN_GROUP')
  if(!['online','rate_limited'].includes(a?.status))fail(409,'ACCOUNT_UNAVAILABLE')
  if(typeof text!=='string'||!text.trim())fail(400,'VALIDATION_ERROR')
  const clientMsgId=randomUUID()
  s.ordinal=(s.ordinal||0)+1
  const m=s.messages[clientMsgId]={clientMsgId,groupId,accountId,text,ordinal:s.ordinal,
    msgId:null,senderPlatformUserId:a.platformUserId,isOwn:true,sentAt:iso(),attempts:0,deliveryStatus:'queued',failCode:null}
  notify(s,m)
  return clientMsgId
}
export function markSent(s:any,m:any,receipt:any){
  if(!m||m.deliveryStatus==='sent')return
  const duplicate='in:'+m.groupId+':'+receipt.msgId
  const echo=s.messages[duplicate]
  if(echo?.mediaUrl){
    const {mediaUrl,localFilePath,mediaState,mediaAttempts,mediaRetryAt}=echo
    Object.assign(m,{mediaUrl,localFilePath,mediaState,mediaAttempts,mediaRetryAt})
  }
  delete s.messages[duplicate]
  Object.assign(m,{msgId:receipt.msgId,sentAt:iso(receipt.sentAt),confirmedAt:iso(),deliveryStatus:'sent',failCode:null})
  notify(s,m)
}
export function failed(s:any,m:any,code:string){
  if(!m||['sent','cancelled','failed'].includes(m.deliveryStatus))return
  const a=s.accounts[m.accountId],g=s.groups[m.groupId]
  m.deliveryStatus='failed';m.failCode=code;notify(s,m)
  if(code==='ACCOUNT_SUSPENDED'||code==='SESSION_EXPIRED')change(s,a,code==='ACCOUNT_SUSPENDED'?'suspended':'session_expired')
  if(code==='GROUP_WRITE_FORBIDDEN'){
    g.status='unreachable'
    for(const msg of Object.values<any>(s.messages))if(msg.groupId===g.id&&msg.deliveryStatus==='queued'){
      msg.deliveryStatus='cancelled';msg.failCode='GROUP_UNREACHABLE';notify(s,msg)
    }
    const seq=s.sequenceRuns[g.activeSequenceRunId]
    if(seq){seq.status='stopped';g.activeSequenceRunId=null;emit(s,'sequence_run',{groupId:g.id,runId:seq.id,status:seq.status,currentStepIndex:seq.currentStepIndex})}
  }
}
async function deliver(id:string){
  const task=await tx(s=>{
    const m=s.messages[id],a=s.accounts[m.accountId],g=s.groups[m.groupId]
    const path='/groups/'+encodeURIComponent(g.gatewayGroupId)
    if(m.deliveryStatus==='queued'){
      if(g.status!=='active'){failed(s,m,'GROUP_UNREACHABLE');return}
      if(a.status==='rate_limited'||a.pending)return
      if(a.status!=='online'){failed(s,m,terminal(a.status)?'ACCOUNT_TERMINAL':'ACCOUNT_OFFLINE');return}
      // Persist the intent before making the non-idempotent HTTP call.
      m.dispatchAt=Date.now();m.deliveryStatus='unknown';m.attempts++
      m.queryAfter=m.dispatchAt+SETTLE_MS
      m.retryNotBefore=uncertainUntil(m.dispatchAt)
      return {path,send:true,m}
    }
    if(m.deliveryStatus==='unknown'&&m.queryAfter<=Date.now()){
      // Pending rows written by earlier versions did not store this fence.
      m.retryNotBefore??=uncertainUntil(m.dispatchAt??Date.now())
      return {path,send:false,m}
    }
  })
  if(!task)return
  const {path,send,m}=task
  if(!send){
    const queryStarted=Date.now()
    try{
      const receipt=await gateway(path+'/messages/by-client-id/'+encodeURIComponent(id))
      await tx(s=>markSent(s,s.messages[id],receipt))
    }catch(e:any){
      await tx(s=>{
        const row=s.messages[id]
        if(row.deliveryStatus!=='unknown')return
        if(e.status!==404||queryStarted<row.retryNotBefore){row.queryAfter=Date.now()+400;return}
        if(s.groups[row.groupId]?.status!=='active')failed(s,row,'GROUP_UNREACHABLE')
        else if(terminal(s.accounts[row.accountId]?.status))failed(s,row,'ACCOUNT_TERMINAL')
        else if(row.attempts<2){row.deliveryStatus='queued';notify(s,row)}
        else failed(s,row,'NETWORK_TIMEOUT')
      })
    }
    return
  }
  try{
    await gateway(path+'/send',{accountId:m.accountId,clientMsgId:id,text:m.text})
    await tx(s=>{
      const row=s.messages[id]
      if(row.deliveryStatus==='unknown'){row.deliveryStatus='accepted';notify(s,row)}
    })
  }catch(e:any){
    await tx(s=>{
      const row=s.messages[id]
      if(row.deliveryStatus!=='unknown')return
      if(e.status===429){
        const a=s.accounts[row.accountId]
        if(terminal(a.status)){failed(s,row,'ACCOUNT_TERMINAL');return}
        if(s.groups[row.groupId]?.status!=='active'){failed(s,row,'GROUP_UNREACHABLE');return}
        row.deliveryStatus='queued';row.attempts--
        if(a.status==='online')change(s,a,'rate_limited',Math.max(1,Number(e.extra?.retryAfterSeconds)||1))
      }else if(!e.status||e.status>=500){
        row.queryAfter=Date.now()+SETTLE_MS
        if(e.status===504)row.retryNotBefore=row.queryAfter
      }else{failed(s,row,e.code);return}
      notify(s,row)
    })
  }
}
const busy=new Set<string>()
export async function tickOutbox(){
  const next=await read(s=>{
    const messages=Object.values<any>(s.messages).filter(m=>m.deliveryStatus==='queued'||m.deliveryStatus==='unknown').sort((a,b)=>a.ordinal-b.ordinal)
    const first=new Map<string,any>()
    for(const m of messages)if(!first.has(m.accountId))first.set(m.accountId,m)
    const rates=Object.values<any>(s.accounts).filter(a=>a.status==='rate_limited'&&Date.parse(a.rateLimitedUntil)<=Date.now())
    return {rates,rows:Array.from(first.values()).filter(m=>m.deliveryStatus==='unknown'?m.queryAfter<=Date.now():s.accounts[m.accountId]?.status!=='rate_limited')}
  })
  if(next.rates.length)await tx(s=>{
    for(const a of next.rates){
      const row=s.accounts[a.id]
      if(!row.pending&&row.status==='rate_limited'&&Date.parse(row.rateLimitedUntil)<=Date.now())change(s,row,'online')
    }
  })
  for(const m of next.rows)if(!busy.has(m.accountId)){
    busy.add(m.accountId)
    void deliver(m.clientMsgId).catch(console.error).finally(()=>busy.delete(m.accountId))
  }
}
