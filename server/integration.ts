// Run against a disposable schema and a separate local simulated gateway.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {Client} from 'pg'
import {spawn,execFileSync} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {mkdtemp,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {setTimeout as sleep} from 'node:timers/promises'

async function until<T>(query:()=>Promise<T>,ready:(r:T)=>boolean,ms=6000){
  const end=Date.now()+ms
  for(;;){
    const result=await query()
    if(ready(result))return result
    if(Date.now()>end)throw Error('Timed out: '+JSON.stringify(result)?.slice(0,250))
    await sleep(50)
  }
}
test('operator journey on a temporary database schema',{timeout:55000},async t=>{
  const db=new Client({connectionString:process.env.DATABASE_URL})
  await db.connect()
  const schema='qa_'+randomBytes(6).toString('hex')
  const dir=await mkdtemp(join(tmpdir(),'group-qa-'))
  const port=20000+Math.floor(Math.random()*18000)
  const env={...process.env,PGOPTIONS:'-c search_path='+schema,PORT:String(port),
    MOCK_PORT:String(port+1),MOCK_FILE:join(dir,'mock.json'),AGENT_URL:'',GATEWAY_URL:''}
  const base='http://127.0.0.1:'+port
  let app:ReturnType<typeof spawn>|undefined
  async function stop(){
    if(!app||app.exitCode!==null||app.signalCode)return
    const exit=once(app,'exit');app.kill('SIGTERM')
    const timer=setTimeout(()=>app?.kill('SIGKILL'),2500)
    await exit;clearTimeout(timer)
  }
  await db.query('CREATE SCHEMA '+schema)
  t.after(async()=>{
    await stop()
    await db.query('DROP SCHEMA '+schema+' CASCADE')
    await db.end()
    await rm(dir,{recursive:true,force:true})
  })
  for(let i=0;i<2;i++)execFileSync(process.execPath,['server/store.ts'],{env})
  async function start(){
    app=spawn(process.execPath,['server/dev.ts'],{env,stdio:'inherit'})
    await until(()=>fetch(base+'/api/health').then(r=>r.ok).catch(()=>false),Boolean)
  }
  await start()
  let token=''
  async function call(path:string,body?:object,verb=body?'POST':'GET',want?:number){
    const r=await fetch(base+'/api/'+path,{method:verb,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)})
    const value:any=await r.json()
    assert.ok(want?r.status===want:r.ok,path+' '+r.status+' '+JSON.stringify(value))
    return value
  }
  const login=async(username:string)=>{token=(await call('auth/login',{username,password:username})).accessToken}
  await login('viewer')
  assert.equal((await call('accounts')).length,10)
  await call('accounts/acc-01/connect',{},'POST',403)
  await login('admin')
  const ids=['acc-01','acc-02','acc-03']
  for(const id of ids)await call('accounts/'+id+'/connect',{})
  const {jobId}=await call('groups',{creatorAccountId:ids[0],memberAccountIds:ids.slice(1)})
  const job=await until(()=>call('jobs/'+jobId),j=>j.status!=='running')
  assert.equal(job.status,'finished',JSON.stringify(job.errors))
  const g='groups/'+job.groupId
  assert.deepEqual((await call(g)).members.map((m:any)=>m.role).sort(),['admin','creator','member'])
  const list=async()=> (await call(g+'/messages')).items as any[]
  const send=async(text:string)=> (await call(g+'/send',{text,accountId:ids[0]})).clientMsgId
  const stage=(id:string,status:string)=>until(async()=> (await list()).find(m=>m.clientMsgId===id),m=>m?.deliveryStatus===status)
  const runs=()=>call(g+'/agent-runs')
  const simulate=async(text:string)=>{
    const count=(await runs()).length
    await call(g+'/simulate',{text})
    const r=await until(runs,a=>a.length>count&&a[0].status!=='running',9000)
    return call('agent-runs/'+r[0].id)
  }
  await call(g,{agentEnabled:true},'PATCH')
  await t.test('S1 and S3 · accepted then sent, no self-trigger',async()=>{
    const id=await send('[pending] manual')
    await stage(id,'accepted');await stage(id,'sent')
    assert.equal((await runs()).length,0)
    assert.equal((await list()).length,1)
  })
  await t.test('S2 · duplicate event creates one run and one inbound row',async()=>{
    const run=await simulate('[duplicate] welcome')
    assert.equal(run.status,'finished')
    assert.equal((await runs()).length,1)
    assert.equal((await list()).filter(m=>m.text.includes('welcome')).length,2)
  })
  await t.test('S4 · rate limit delays delivery',async()=>{
    const id=await send('[rate-limit] please wait')
    await until(()=>call('accounts'),a=>a.some((x:any)=>x.status==='rate_limited'))
    await stage(id,'sent')
  })
  await t.test('S5 · late receipt after 504, repeated tool key',async()=>{
    const r=await simulate('[late-504] once')
    assert.equal(r.status,'finished')
    const sends=r.steps.filter((x:any)=>x.name==='send_message')
    assert.equal(sends.length,2)
    assert.equal(sends.filter((x:any)=>x.auditVerdict==='pass').length,1)
    assert.equal(JSON.parse(sends[1].resultSummary).deliveryStatus,'sent')
    assert.equal((await list()).filter(m=>m.isOwn&&m.text.includes('once')).length,1)
  })
  await t.test('S6 · malformed model response and invalid tool',async()=>{
    const run=await simulate('[bad-json]')
    assert.deepEqual(run.steps.map((s:any)=>s.errorCode),['BAD_JSON','UNKNOWN_TOOL',null])
    assert.equal(run.steps[0].rawResponse,'{bad')
  })
  await t.test('inconclusive audit blocks the action',async()=>{
    const r=await simulate('[audit-block]')
    assert.equal(r.status,'blocked')
    assert.equal((await list()).filter(m=>m.isOwn&&m.text.includes('[audit-block]')).length,0)
  })
  const sequenceId=(await call('sequences',{name:'review',steps:[1,2,3].map(index=>({
    index,accountRole:index===1?'admin':'member',text:index===3?'room {room}':'hello '+index,delaySeconds:1
  }))})).id
  await t.test('S8 · missing variable on last step starts nothing',async()=>{
    const e=await call(g+'/sequence-runs',{sequenceId},'POST',422)
    assert.equal(e.error.stepIndex,3);assert.equal(e.error.key,'room')
    assert.equal((await call(g+'/sequence-runs')).length,0)
  })
  await t.test('S7 · concurrent start and recovery after restart',async()=>{
    const results=await Promise.all([1,2].map(()=>fetch(base+'/api/'+g+'/sequence-runs',{method:'POST',headers:{Authorization:'Bearer '+token},body:JSON.stringify({sequenceId,vars:{room:'A'}})})))
    assert.deepEqual(results.map(r=>r.status).sort(),[201,409])
    const {runId}:any=await results.find(r=>r.status===201)!.json()
    await stop();await start()
    await until(()=>call('sequence-runs/'+runId),r=>r.status==='finished',9500)
    assert.equal((await list()).filter(m=>m.text==='room A').length,1)
  })
  await call('auth/logout',{})
  await call('accounts',undefined,'GET',401)
})
