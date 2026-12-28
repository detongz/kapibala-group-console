import {pool,tx} from './store.ts'
import {resumeSequences,tickSequences} from './sequence.ts'
import {tickAgents} from './agent.ts'
import {stream} from './events.ts'
import {tickJobs} from './groups.ts'
import {tickOutbox} from './outbox.ts'
import {startMedia} from './media.ts'

// Only one process may consume the gateway and advance jobs for this database.
export async function startRuntime(){
  const local=!process.env.GATEWAY_URL||!process.env.AGENT_URL
  const url='http://127.0.0.1:'+(process.env.MOCK_PORT??15556)
  if(!process.env.GATEWAY_URL)process.env.LOCAL_GATEWAY='1'
  process.env.GATEWAY_URL ||= url
  process.env.AGENT_URL ||= url
  const c=await pool.connect()
  const ctrl=new AbortController()
  let interval:NodeJS.Timeout|undefined, closeMock:(()=>void)|undefined, stopped=false
  async function elect(){
    if(stopped)return
    const {rows}=await c.query('SELECT pg_try_advisory_lock(555099,hashtext(current_schema())) AS ok')
    if(!rows[0].ok){interval=setTimeout(()=>void elect().catch(fatal),1200);return}
    if(local)closeMock=await (await import('./mock.ts')).startMock(Number(process.env.MOCK_PORT??15556),process.env.MOCK_FILE??'.local/mock.json')
    await tx(s=>{
      resumeSequences(s)
      for(const a of Object.values<any>(s.accounts))delete a.pending
      for(const m of Object.values<any>(s.messages))if(m.deliveryStatus==='unknown')m.queryAfter=Date.now()+2100
    })
    if(stopped)return
    const wakeMedia=startMedia(ctrl.signal)
    void stream(ctrl.signal,wakeMedia).catch(fatal)
    const tasks=[tickOutbox,tickJobs,tickSequences]
    const pending=new Set<()=>Promise<void>>()
    interval=setInterval(()=>{
      // tickAgents owns per-run locks. Slow model calls must not stall other groups.
      void tickAgents().catch(console.error)
      for(const tick of tasks)if(!pending.has(tick)){
        pending.add(tick)
        void tick().catch(console.error).finally(()=>pending.delete(tick))
      }
    },150)
  }
  function fatal(error:unknown){
    console.error('Lost runtime lease',error)
    process.exit(1)
  }
  c.on('error',fatal)
  await elect()
  return ()=>{
    stopped=true;clearInterval(interval);ctrl.abort();closeMock?.();c.release(true)
  }
}
