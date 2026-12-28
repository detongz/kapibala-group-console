import {randomUUID} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'
import {read,tx,fail,emit} from './store.ts'
import {gateway,terminal} from './accounts.ts'
import {enqueue} from './outbox.ts'
import {sequenceRoute} from './sequence.ts'

function get(map:any,id:string,code:string){
  if(!id||!Object.hasOwn(map,id))fail(404,code)
  return map[id]
}
function endpoint(g:any){return '/groups/'+encodeURIComponent(g.gatewayGroupId)}
function addMember(s:any,g:any,accountId:string,role:string){
  if(terminal(s.accounts[accountId]?.status))fail(409,'ACCOUNT_TERMINAL')
  const existing=g.members.find((m:any)=>m.accountId===accountId)
  if(existing)existing.role=role
  else g.members.push({accountId,platformUserId:s.accounts[accountId].platformUserId,role})
}
function job(s:any,input:any){
  const id=randomUUID()
  s.jobs[id]={id,...input,status:'running',errors:[]}
  return {status:202,body:{jobId:id}}
}
async function join(g:any,id:string,initial:any){
  const url=endpoint(g)
  for(let attempt=0;attempt<2;attempt++){
    const {inviteLink,readyAfterMs}=attempt===0?initial:await gateway(url+'/invite',{})
    if(readyAfterMs)await sleep(readyAfterMs)
    try{
      for(let n=0;;n++){
        try{await gateway(url+'/join',{accountId:id,inviteLink});break}
        catch(e:any){if(e.code!=='INVITE_NOT_READY'||n>1)throw e;await sleep(Math.max(150,readyAfterMs||0))}
      }
      const until=Date.now()+10000
      do{
        if(await read(s=>s.groups[g.id].members.some((m:any)=>m.accountId===id)))return
        await sleep(70)
      }while(Date.now()<until)
      fail(409,'JOIN_TIMEOUT')
    }catch(e:any){
      if(e.code==='ALREADY_MEMBER'){
        await tx(s=>addMember(s,s.groups[g.id],id,'member'))
        return
      }
      if(e.code!=='INVITE_EXPIRED'||attempt)throw e
    }
  }
}
async function execute(j:any){
  let step='create'
  const errors:{step:string,code:string}[]=[...j.errors]
  try{
    let g=await read(s=>s.groups[j.groupId])
    if(j.action==='leave'){
      const users=g.members.filter((m:any)=>m.accountId).sort((a:any,b:any)=>Number(a.role==='creator')-Number(b.role==='creator'))
      for(const m of users){
        if(m.role==='creator'&&errors.length)break
        step='leave:'+m.accountId
        if(errors.some(e=>e.step===step))continue
        try{
          await gateway(endpoint(g)+'/leave',{accountId:m.accountId})
          await tx(s=>{const group=s.groups[g.id];group.members=group.members.filter((r:any)=>r.accountId!==m.accountId)})
        }catch(e:any){
          errors.push({step,code:e.code||'LEAVE_FAILED'})
          await tx(s=>{s.jobs[j.id].errors=errors})
        }
      }
      if(!errors.length)await tx(s=>Object.assign(s.groups[g.id],{status:'left',members:[],agentEnabled:false}))
    }else{
      const {creatorAccountId,memberAccountIds}=j
      if(!g){
        const {groupId}=await gateway('/groups',{creatorAccountId})
        g=await tx(s=>{
          const group=s.groups[j.groupId]={id:j.groupId,gatewayGroupId:groupId,creatorAccountId,name:j.name,
            status:'active',agentEnabled:false,autoKickEnabled:false,activeAgentRunId:null,activeSequenceRunId:null,
            members:[],createdAt:new Date().toISOString()}
          addMember(s,group,creatorAccountId,'creator')
          return group
        })
      }
      step='invite'
      const waiting=memberAccountIds.filter((id:string)=>!g.members.some((m:any)=>m.accountId===id))
      const invite=waiting.length?await gateway(endpoint(g)+'/invite',{}):null
      await Promise.all(waiting.map(async(id:string)=>{
        try{await join(g,id,invite)}catch(e:any){errors.push({step:'join:'+id,code:e.code||'JOIN_FAILED'})}
      }))
      if(!errors.length){
        step='promote'
        const accountId=memberAccountIds[0]
        while(!g.members.some((m:any)=>m.accountId===accountId&&m.role==='admin')){
          const attempt=await tx(s=>{
            const row=s.jobs[j.id]
            if(row.promoteAttempts>=2)fail(409,'PROMOTE_UNCONFIRMED')
            return row.promoteAttempts=(row.promoteAttempts||0)+1
          })
          try{
            await gateway(endpoint(g)+'/promote',{byAccountId:creatorAccountId,accountId})
            await tx(s=>addMember(s,s.groups[g.id],accountId,'admin'))
            break
          }catch(e:any){if(attempt>=2||e.code!=='NOT_MEMBER_YET')throw e;await sleep(200)}
        }
      }
    }
  }catch(e:any){errors.push({step,code:e.code||'JOB_FAILED'})}
  await tx(s=>{
    Object.assign(s.jobs[j.id],{errors,status:errors.length?'failed':'finished'})
    emit(s,'job',{jobId:j.id,groupId:j.groupId})
  })
}
const active=new Set<string>()
export async function tickJobs(){
  const jobs=await read(s=>Object.values<any>(s.jobs).filter(j=>j.status==='running'))
  for(const j of jobs)if(!active.has(j.id)){
    active.add(j.id)
    void execute(j).catch(console.error).finally(()=>active.delete(j.id))
  }
}
function timeline(s:any,id:string,q:URLSearchParams){
  const limit=Number(q.get('limit')||50)
  if(!Number.isInteger(limit)||limit<1||limit>200)fail(400,'VALIDATION_ERROR')
  const before=q.get('before')
  const key=(m:any)=>m.sentAt+'|'+(m.clientMsgId??m.msgId)
  let bound=''
  if(before)bound=Buffer.from(before,'base64url').toString()
  const rows=Object.values<any>(s.messages).filter(m=>m.groupId===id&&(!bound||key(m)<bound))
    .sort((a,b)=>key(a)<key(b)?1:-1)
  const related = new Map<string,string>()
  for(const r of Object.values<any>(s.runs))if(r.groupId===id)for(const send of r.sends)related.set(send.clientMsgId,r.id)
  const planned = new Set<string>()
  for(const r of Object.values<any>(s.sequenceRuns))if(r.groupId===id)for(const step of r.steps)if(step.clientMsgId)planned.add(step.clientMsgId)
  const items=rows.slice(0,limit).map(({msgId,clientMsgId,senderPlatformUserId,isOwn,text,sentAt,deliveryStatus,failCode,localFilePath})=>({
    agentRunId:related.get(clientMsgId),scheduled:planned.has(clientMsgId),msgId,clientMsgId,senderPlatformUserId,
    isOwn,text,sentAt,deliveryStatus,failCode,localFilePath:localFilePath??null,
  }))
  return {items,nextCursor:rows.length>limit?Buffer.from(key(rows[limit-1])).toString('base64url'):null}
}
function runInfo(r:any,messages?:Record<string,any>){
  const {id,groupId,status,endReason,summary,startedAt,endedAt,steps}=r
  return {id,groupId,status,endReason,summary,startedAt,endedAt,approval:r.approval,...(messages ? {steps:steps.map((step:any)=>{
    const receipt=step.clientMsgId && messages[step.clientMsgId]
    if(!receipt)return step
    // Preserve the original tool result in history while showing the latest receipt.
    return {...step,executionState:receipt.deliveryStatus}
  })}:{})}
}
export async function route(method:string,u:URL,b:any){
  const path=u.pathname
  const [, ,root,id,action]=path.split('/')
  const ok=(body:any,status=200)=>({body,status})
  if(root==='sequences'||root==='sequence-runs'||action==='sequence-runs')return tx(s=>sequenceRoute(s,method,path,b))
  if(root==='agent-runs'&&method==='GET')return read(s=>ok(runInfo(get(s.runs,id,'RUN_NOT_FOUND'),s.messages)))
  if(root==='agent-runs'&&method==='POST'&&action==='approve')return tx(s=>{
    const run=get(s.runs,id,'RUN_NOT_FOUND')
    const group=s.groups[run.groupId]
    if(process.env.PUBLIC_BOT_GUARD!=='1'||run.status!=='running'||!run.approval||
      run.approval.id!==b.approvalId||Date.parse(run.approval.expiresAt)<=Date.now()||
      group?.activeAgentRunId!==id||!group.agentEnabled||group.status!=='active')fail(409,'APPROVAL_EXPIRED')
    if(run.pending)run.pending.approved=true
    delete run.approval
    emit(s,'agent_run',{runId:id,groupId:run.groupId,status:run.status,endReason:null})
    return ok({ok:true})
  })
  if(root==='jobs'&&method==='GET')return read(s=>ok(get(s.jobs,id,'JOB_NOT_FOUND')))
  if(root!=='groups')return
  if(!id&&method==='GET')return read(s=>{
    const last=new Map<string,any>(), latest=new Map<string,any>()
    for(const m of Object.values<any>(s.messages))if(!last.has(m.groupId)||last.get(m.groupId).sentAt<m.sentAt)last.set(m.groupId,m)
    for(const r of Object.values<any>(s.runs))if(!latest.has(r.groupId)||latest.get(r.groupId).startedAt<r.startedAt)latest.set(r.groupId,r)
    return ok(Object.values<any>(s.groups).map(({pendingAgentMessages,...g})=>{
      const m=last.get(g.id), r=latest.get(g.id)
      return {...g,lastText:m?.text?.slice(0,120),lastAt:m?.sentAt,attention:r?.status==='blocked'&&(!m?.isOwn||m.sentAt<r.endedAt)}
    }).sort((a,b)=>b.createdAt.localeCompare(a.createdAt)))
  })
  if(!id&&method==='POST')return tx(s=>{
    const {creatorAccountId,memberAccountIds:ids}=b
    if(!Array.isArray(ids)||!ids.length||[...ids,creatorAccountId].some(id=>typeof id!=='string')||
      new Set([...ids,creatorAccountId]).size!==ids.length+1)fail(400,'VALIDATION_ERROR')
    if([...ids,creatorAccountId].some(id=>s.accounts[id]?.status!=='online'))fail(422,'ACCOUNT_NOT_ONLINE')
    return job(s,{groupId:randomUUID(),action:'create',creatorAccountId,memberAccountIds:ids,name:typeof b.name==='string'?b.name.trim().slice(0,60):''})
  })
  const group=(s:any)=>get(s.groups,id,'GROUP_NOT_FOUND')
  if(method==='GET')return read(s=>{
    const g=group(s)
    if(!action)return ok(g)
    if(action==='messages')return ok(timeline(s,id,u.searchParams))
    if(action==='agent-runs')return ok(Object.values<any>(s.runs).filter(r=>r.groupId===id).sort((a,b)=>b.startedAt.localeCompare(a.startedAt)).slice(0,50).map(r=>runInfo(r)))
  })
  if(method==='PATCH'&&!action)return tx(s=>{
    const g=group(s)
    if('name'in b){
      if(typeof b.name!=='string'||!b.name.trim()||b.name.length>60) fail(400,'VALIDATION_ERROR')
      g.name=b.name.trim()
    }
    for(const k of ['agentEnabled','autoKickEnabled'])if(k in b){
      if(typeof b[k]!=='boolean')fail(400,'VALIDATION_ERROR')
      g[k]=b[k]
    }
    emit(s,'group',{groupId:id})
    return ok(g)
  })
  if(method!=='POST')return
  if(action==='send')return tx(s=>{group(s);return ok({clientMsgId:enqueue(s,id,b.accountId,b.text)},202)})
  if(action==='leave-all')return tx(s=>{group(s);return job(s,{groupId:id,action:'leave'})})
  if(action==='simulate'){
    const g=await read(group)
    if(!process.env.LOCAL_GATEWAY||g.status!=='active')fail(409,'SIMULATION_DISABLED')
    if(typeof b.text!=='string'||!b.text.trim())fail(400,'VALIDATION_ERROR')
    return ok(await gateway(endpoint(g)+'/simulate',{text:b.text}),202)
  }
}
