import {randomBytes,randomUUID,createHash} from 'node:crypto'
import type {IncomingMessage,ServerResponse} from 'node:http'
import {pool,fail} from './store.ts'

const hash=(v:string)=>createHash('sha256').update(v).digest('hex')
const secret=()=>randomBytes(32).toString('hex')
export const bearer=(req:IncomingMessage)=>req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1]??''
export async function who(token:string){
  if(!token)return null
  const {rows}=await pool.query('SELECT username FROM console_sessions WHERE access_hash=$1 AND expires>now()',[hash(token)])
  return rows[0]?.username as string|undefined
}
export async function auth(action:string,body:any,req:IncomingMessage,res:ServerResponse){
  const cookie=(val:string)=>res.setHeader('Set-Cookie','sid='+val+'; Path=/api/auth; HttpOnly; SameSite=Strict; Max-Age='+(val?604800:0)+(process.env.SECURE_COOKIE==='1'?'; Secure':''))
  const old=req.headers.cookie?.match(/(?:^|;\s*)sid=([a-f0-9.-]+)/)?.[1]??''
  const id=old.slice(0,36),accessToken=secret()
  if(action==='logout'){
    await pool.query('DELETE FROM console_sessions WHERE access_hash=$1 OR refresh_hash=$2',[hash(bearer(req)),hash(old)])
    cookie('')
    return {ok:true}
  }
  if(action==='login'){
    const {username,password}=body
    if(!['admin','viewer'].includes(username)||username!==password)fail(401,'UNAUTHORIZED')
    const sid=randomUUID(),fresh=sid+'.'+secret()
    await pool.query(`INSERT INTO console_sessions VALUES ($1,$2,$3,now()+interval '15 minutes',$4,now()+interval '7 days')`,[sid,username,hash(accessToken),hash(fresh)])
    cookie(fresh)
    return {accessToken,username}
  }
  if(action!=='refresh')fail(404,'NOT_FOUND')
  const token=req.headers.cookie?.match(/(?:^|;\s*)sid=([a-f0-9-]{36}\.[a-f0-9]{64})(?:;|$)/)?.[1]
  if(!token||!/^([0-9a-f]{8}-)([0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id))fail(401,'UNAUTHORIZED')
  const fresh=id+'.'+secret()
  const {rows}=await pool.query(`UPDATE console_sessions SET access_hash=$1,expires=now()+interval '15 minutes',refresh_hash=$2 WHERE id=$3 AND refresh_hash=$4 AND refresh_expires>now() RETURNING username`,[hash(accessToken),hash(fresh),id,hash(token)])
  if(!rows.length){
    await pool.query('DELETE FROM console_sessions WHERE id=$1',[id])
    cookie('')
    fail(401,'UNAUTHORIZED')
  }
  cookie(fresh)
  return {accessToken,username:rows[0].username}
}
