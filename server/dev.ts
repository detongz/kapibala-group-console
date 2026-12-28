import {createServer} from 'node:http'
import {attachSocket} from './events.ts'
import {route} from './groups.ts'
import {startRuntime} from './runtime.ts'
import {randomUUID} from 'node:crypto'
import {createServer as createVite} from 'vite'
import {verifySchema,schemaVersion,read,fail,pool} from './store.ts'
import {auth,bearer,who} from './auth.ts'
import {accountAction} from './accounts.ts'

const port=Number(process.env.PORT??15555)
await verifySchema()
const stopRuntime=await startRuntime()
const server=createServer()
const vite=await createVite({server:{middlewareMode:true,hmr:{server},cors:false,fs:{deny:['.env','.env.*','*.{crt,pem}','**/.git/**','**/server/**','**/.local/**']}}})
const closeSocket=attachSocket(server)
server.on('request',async(req,res)=>{
  const u=new URL(req.url??'/','http://localhost')
  const path=u.pathname,method=req.method??'GET'
  if(!path.startsWith('/api/')&&!path.startsWith('/_dev/'))return vite.middlewares(req,res)
  res.setHeader('Cache-Control','no-store')
  res.setHeader('Content-Type','application/json; charset=utf-8')
  const send=(data:unknown,status=200)=>{res.statusCode=status;res.end(JSON.stringify(data))}
  try{
    if(req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host)fail(403,'FORBIDDEN')
    if(path==='/api/health'&&method==='GET')return send({ok:true,schemaVersion})
    if(path==='/_dev/clock'){
    try{return send({time:(await pool.query('select clock_timestamp() as time')).rows[0].time})}
    catch{return send({time:null},503)}
  }
    let data='',b:any={}
    req.setEncoding('utf8')
    for await(const part of req){data+=part;if(data.length>262144)fail(413,'TOO_LARGE')}
    if(data){try{b=JSON.parse(data)}catch{fail(400,'VALIDATION_ERROR')}}
    if(!b||Array.isArray(b)||typeof b!=='object')fail(400,'VALIDATION_ERROR')
    if(path.startsWith('/api/auth/')&&method==='POST')return send(await auth(path.slice(10),b,req,res))
    const user=await who(bearer(req))
    if(!user)fail(401,'UNAUTHORIZED')
    if(method!=='GET'&&user!=='admin')fail(403,'FORBIDDEN')
    if(path==='/api/accounts'&&method==='GET')return send(await read(s=>Object.values<any>(s.accounts).map(({id,status,platformUserId,rateLimitedUntil})=>({id,status,platformUserId,rateLimitedUntil}))))
    const match=path.match(/^\/api\/accounts\/([^/]+)\/(connect|transition)$/)
    if(match&&method==='POST')return send(await accountAction(match[1],match[2],b))
    const result=await route(method,u,b)
    if(result)return send(result.body,result.status)
    fail(404,'NOT_FOUND')
  }catch(e:any){
    if(!e.status)console.error(e)
    send({error:{code:e.status?e.code:'INTERNAL_ERROR',message:e.status?e.code:'Request failed',requestId:randomUUID(),...e.extra}},e.status||500)
  }
})
server.listen(port,'127.0.0.1',()=>console.log('http://127.0.0.1:'+port))
async function shutdown(){
  server.close()
  closeSocket();stopRuntime()
  await vite.close()
  await pool.end()
  process.exit(0)
}
process.once('SIGINT',shutdown)
process.once('SIGTERM',shutdown)
