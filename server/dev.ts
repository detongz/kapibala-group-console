import {createServer} from 'node:http'
import {attachSocket} from './events.ts'
import {route} from './groups.ts'
import {startRuntime} from './runtime.ts'
import {randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {verifySchema,schemaVersion,read,fail,pool} from './store.ts'
import {accessKeyMode,auth,bearer,who} from './auth.ts'
import {botGuardEnabled,challenge,clientIp,rateLimit,turnstileSiteKey,verifyLogin} from './botGuard.ts'
import {accountAction} from './accounts.ts'

const port=Number(process.env.PORT??15555)
const built=accessKeyMode || botGuardEnabled
const dist=new URL('../dist/',import.meta.url)
const index=built?await readFile(new URL('index.html',dist)):null
await verifySchema()
const stopRuntime=await startRuntime()
const server=createServer()
const vite=!built ? await (await import('vite')).createServer({
  server:{middlewareMode:true,hmr:{server},cors:false,fs:{deny:['.env','.env.*','*.{crt,pem}','**/.git/**','**/server/**','**/.local/**','**/media/**','**/kapibala-*.media']}}
}) : null
const closeSocket=attachSocket(server)
server.on('request',async(req,res)=>{
  let u:URL
  try{u=new URL(req.url??'/','http://localhost')}catch{res.writeHead(400).end();return}
  const path=u.pathname,method=req.method??'GET'
  if(!path.startsWith('/api/')){
    if(vite)return vite.middlewares(req,res)
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('X-Frame-Options','DENY')
    res.setHeader('Referrer-Policy','no-referrer')
    if(method==='GET'||method==='HEAD'){
      if(path==='/'||path==='/index.html'){
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'}).end(index)
        return
      }
      if(/^\/assets\/[\w-]+\.(js|css)$/.test(path)){
        const data=await readFile(new URL(path.slice(1),dist)).catch(()=>null)
        if(data){
          res.writeHead(200,{'Content-Type':path.endsWith('.js')?'text/javascript':'text/css'}).end(data)
          return
        }
      }
    }
    res.writeHead(404).end()
    return
  }
  res.setHeader('Cache-Control','no-store')
  res.setHeader('Content-Type','application/json; charset=utf-8')
  const send=(data:unknown,status=200)=>{res.statusCode=status;res.end(JSON.stringify(data))}
  try{
    if(path==='/api/health'&&method==='GET')return send({ok:true,schemaVersion})
    const ip=clientIp(req)
    const puzzle=path==='/api/bot-guard/challenge' && (method==='GET'||method==='POST')
    const login=path==='/api/auth/login' && method==='POST'
    const write=method!=='GET' && method!=='HEAD'
    rateLimit(ip,puzzle?'challenge':login?'login':write?'write':'read')
    if(req.headers.origin&&(!URL.canParse(req.headers.origin)||new URL(req.headers.origin).host!==req.headers.host))fail(403,'FORBIDDEN')
    if(path==='/api/auth/config'&&method==='GET')return send({accessKeyMode,botGuardEnabled,turnstileSiteKey})
    let data='',b:any={}
    req.setEncoding('utf8')
    for await(const part of req){data+=part;if(data.length>262144)fail(413,'TOO_LARGE')}
    if(data){try{b=JSON.parse(data)}catch{fail(400,'VALIDATION_ERROR')}}
    if(!b||Array.isArray(b)||typeof b!=='object')fail(400,'VALIDATION_ERROR')
    if(puzzle)return send(challenge(ip,method,b))
    if(login)await verifyLogin(ip,req.headers['x-bot-guard-token']??b.botGuardToken,req.headers.host??'')
    delete b.botGuardToken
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
    if(!e.status)console.error('API request failed', e.name)
    send({error:{code:e.status?e.code:'INTERNAL_ERROR',message:e.status?e.code:'Request failed',requestId:randomUUID(),...e.extra}},e.status||500)
  }
})
server.listen(port,'127.0.0.1',()=>console.log('http://127.0.0.1:'+port))
async function shutdown(){
  server.close()
  closeSocket();stopRuntime()
  await vite?.close()
  await pool.end()
  process.exit(0)
}
process.once('SIGINT',shutdown)
process.once('SIGTERM',shutdown)
