import { Pool } from 'pg'
import { isDeepStrictEqual } from 'node:util'

export const pool = new Pool({connectionString:process.env.DATABASE_URL, options:process.env.PGOPTIONS, max:12, connectionTimeoutMillis:5000})
pool.on('error',e=>console.error('PostgreSQL connection lost',e.message))
export const schemaVersion=1
export function fail(status:number,code:string,extra:object={}):never {
  throw Object.assign(new Error(code),{status,code,extra})
}
function initial() {
  const accounts=Object.fromEntries(Array.from({length:10},(_,i)=>{
    const id='acc-'+String(i+1).padStart(2,'0')
    return [id,{id,status:'idle',platformUserId:null,rateLimitedUntil:null}]
  }))
  return {accounts,groups:{},jobs:{},messages:{},runs:{},sequences:{},sequenceRuns:{},seen:{},cursor:0,seq:0}
}
export async function migrate(){
  const c=await pool.connect()
  try{
    await c.query('BEGIN')
    await c.query('SELECT pg_advisory_xact_lock(555001)')
    await c.query(`CREATE TABLE IF NOT EXISTS console_state(id int PRIMARY KEY CHECK(id=1),version int NOT NULL,body jsonb NOT NULL);
    CREATE TABLE IF NOT EXISTS console_events(seq bigint PRIMARY KEY, type text NOT NULL, payload jsonb NOT NULL);
    CREATE TABLE IF NOT EXISTS console_sessions(id uuid PRIMARY KEY, username text NOT NULL, access_hash text UNIQUE NOT NULL, expires timestamptz NOT NULL, refresh_hash text UNIQUE NOT NULL, refresh_expires timestamptz NOT NULL);`)
    await c.query('INSERT INTO console_state VALUES(1,$1,$2) ON CONFLICT DO NOTHING',[schemaVersion,initial()])
    await c.query('COMMIT')
  }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}
export async function verifySchema(){
  const r=await pool.query('select version from console_state where id=1')
  if(r.rows[0]?.version!==schemaVersion)throw Error('Incompatible database version. Run npm run migrate before starting.')
}
export async function read<T>(fn:(s:any)=>T):Promise<T>{
  const r=await pool.query('SELECT body FROM console_state WHERE id=1')
  return fn(r.rows[0].body)
}
export function emit(s:any,type:string,payload:any){
  s.events.push({seq:++s.seq,type,payload})
}
// Keep state changes and their ordered notification log in one commit.
// Never wait on the gateway or the agent while holding the row lock.
export async function tx<T>(fn:(s:any)=>T):Promise<T>{
  const c=await pool.connect()
  try{
    await c.query('BEGIN')
    const {rows}=await c.query('SELECT body FROM console_state WHERE id=1 FOR UPDATE')
    const state=structuredClone(rows[0].body)
    state.events=[]
    const result=fn(state)
    if(result instanceof Promise)throw Error('transaction callback must be synchronous')
    const events=state.events
    delete state.events
    if(!isDeepStrictEqual(state,rows[0].body))await c.query('UPDATE console_state SET body=$1 WHERE id=1',[state])
    for(const event of events)await c.query('INSERT INTO console_events VALUES($1,$2,$3)',[event.seq,event.type,event.payload])
    await c.query('COMMIT')
    return result
  }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}
if(import.meta.main){try{await migrate();await verifySchema();console.log('Schema',schemaVersion)}finally{await pool.end()}}
