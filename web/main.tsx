import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './style.css'
import Groups from './Groups.tsx'
import Sequences from './Sequences.tsx'

let token=sessionStorage.getItem('token')||''
let username=sessionStorage.getItem('username')||''
let refreshing:Promise<void>|undefined
function remember(t='',u=''){
  token=t;username=u
  sessionStorage.setItem('token',t);sessionStorage.setItem('username',u)
}
async function api(path:string,method='GET',body?:unknown,retry=true):Promise<any>{
  const used=token
  const r=await fetch(path,{method,headers:{'Content-Type':'application/json',Authorization:'Bearer '+used},body:JSON.stringify(body)})
  if(r.status===401&&retry&&!path.includes('/auth/')){
    if(used===token){
      refreshing??=api('/api/auth/refresh','POST',{},false).then(d=>remember(d.accessToken,d.username)).catch(e=>{remember();location.reload();throw e}).finally(()=>{refreshing=undefined})
      await refreshing
    }
    return api(path,method,body,false)
  }
  const d=await r.json()
  if(!r.ok)throw Object.assign(new Error(d.error?.message||'请求未成功'),d.error,{error:d.error})
  return d
}
const statusNames:Record<string,string>={idle:'待连接',online:'在线',disconnected:'离线',rate_limited:'限流中',suspended:'已停用',session_expired:'会话失效'}
const mark=<span className="brand"><b>◈</b> 群组工作台</span>
function App(){
  const [user,setUser]=useState(username),[name,setName]=useState('admin'),[password,setPassword]=useState('')
  const [page,setPage]=useState('服务账号'),[accounts,setAccounts]=useState<any[]>([])
  const [error,setError]=useState(''),[busy,setBusy]=useState(''),[version,update]=useState(0)
  const viewer=user==='viewer'
  useEffect(()=>{
    if(!user)return
    let live=true
    api('/api/accounts').then(rows=>{if(live)setAccounts(rows)}).catch(()=>{if(live)setError('读取账号失败，请检查本地服务。')})
    return ()=>{live=false}
  },[version,user])
  useEffect(()=>{
    if(!user)return
    let live=true, last:number|undefined, ws:WebSocket|undefined, retry:number|undefined, debounce:number|undefined
    function connect(){
      if(!live)return
      const socket=ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws')
      socket.onopen=()=>socket.send(JSON.stringify({type:'auth',accessToken:token,sinceSeq:last}))
      socket.onmessage=({data})=>{
        const event=JSON.parse(data)
        if(!live||event.type==='auth'&&!event.success)return
        if(event.seq!==undefined){
          if(last!==undefined&&event.seq<=last)return
          last=event.seq
        }
        if(!debounce)debounce=window.setTimeout(()=>{update(x=>x+1);debounce=undefined},100)
      }
      socket.onclose=e=>{
        if(!live)return
        if(e.code===4001)update(x=>x+1)
        retry=window.setTimeout(connect,650)
      }
    }
    connect()
    const timer=setInterval(()=>update(x=>x+1),6500)
    return ()=>{live=false;ws?.close();clearInterval(timer);clearTimeout(debounce);clearTimeout(retry)}
  },[user])
  async function login(){
    if(busy)return
    setBusy('login');setError('')
    try{const d=await api('/api/auth/login','POST',{username:name,password});remember(d.accessToken,d.username);setUser(d.username);setPassword('')}
    catch(e:any){setError(e.code==='UNAUTHORIZED'?'用户名或密码错误。':'登录失败，请检查本地服务。')}
    finally{setBusy('')}
  }
  async function act(a:any,to:string){
    setBusy(a.id);setError('')
    try{await api('/api/accounts/'+a.id+(to==='online'?'/connect':'/transition'),'POST',{expectedFrom:a.status,to})}
    catch(e:any){setError('操作未完成 · '+e.message)}
    finally{setBusy('');update(x=>x+1)}
  }
  if(!user)return <main className="signin"><section>
    {mark}<h1>登录控制台</h1><form onSubmit={e=>{e.preventDefault();void login()}}>
    <label>用户名<input autoComplete="username" required value={name} onChange={e=>setName(e.target.value)}/></label>
    <label>密码<input type="password" autoComplete="current-password" required value={password} onChange={e=>setPassword(e.target.value)}/></label>
    {error&&<p role="alert">{error}</p>}
    <button disabled={!!busy}>{busy?'正在登录…':'登录'}</button></form>
    <aside>本机演示 · 模拟消息网关<br/>管理员　admin / admin<br/>只读访客　viewer / viewer</aside>
  </section></main>
  return <><div className="top"><div>{mark}<span>{viewer?'只读访客':'管理员'} · {user}</span>
  <button onClick={async()=>{try{await api('/api/auth/logout','POST')}finally{remember();setAccounts([]);setUser('');setPage('服务账号');setError('')}}}>退出登录</button></div></div>
  <div className="shell"><nav className="tabs">{['服务账号','群组','定时序列'].map(x=><button key={x} aria-pressed={page===x} onClick={()=>{setPage(x);setError('')}}>{x}</button>)}</nav>
  {error&&<p role="alert">{error}</p>}
  {page==='服务账号'&&<section className="accounts">
  <header><div><h1>服务账号</h1><p>共 {accounts.length} 个账号　·　{accounts.filter(a=>a.status==='online').length} 个在线　·　模拟网关</p></div>
  <button onClick={()=>update(x=>x+1)}>刷新</button></header>
  <div className="card"><table><thead><tr><th>账号</th><th>平台用户</th><th>连接状态</th>{!viewer&&<th>操作</th>}</tr></thead><tbody>
  {accounts.map(a=><tr key={a.id}><td><b>{a.id}</b></td><td>{a.platformUserId||'—'}</td><td><span className={'pill '+a.status}>{statusNames[a.status]||a.status}</span>{a.rateLimitedUntil&&' 至 '+new Date(a.rateLimitedUntil).toLocaleTimeString()}</td>
  {!viewer&&<td>{['idle','disconnected'].includes(a.status)&&<button className="connect" disabled={!!busy} onClick={()=>act(a,'online')}>{a.status==='idle'?'连接':'重连'}</button>}
  {['online','rate_limited'].includes(a.status)&&<button disabled={!!busy} onClick={()=>act(a,'disconnected')}>标记离线</button>}
  {['online','rate_limited','disconnected'].includes(a.status)&&<button disabled={!!busy} onClick={()=>act(a,'idle')}>释放账号</button>}</td>}</tr>)}
  </tbody></table></div></section>}
  {page==='群组'&&<Groups accounts={accounts} api={api} viewer={viewer} version={version}/>}
  {page==='定时序列'&&<Sequences api={api} viewer={viewer} version={version}/>}
  </div></>
}
createRoot(document.getElementById('root')!).render(<App />)
