import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './style.css'
import Groups, { Icon } from './Groups.tsx'
import { config, loadConfig, promptVerification, useGuard } from './BotGuard.tsx'

let token = sessionStorage.getItem('token') || ''
let username = sessionStorage.getItem('username') || ''
let refreshing: Promise<void> | undefined
function remember(t = '', u = '') {
  token = t
  username = u
  sessionStorage.setItem('token', t)
  sessionStorage.setItem('username', u)
}
async function api(path: string, method = 'GET', body?: unknown, proof?: string, retry = true): Promise<any> {
  const ticket = config.botGuardEnabled && method !== 'GET' ? proof || await promptVerification(path) : ''
  const used = token
  const r = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + used,
      ...(ticket ? { 'X-Bot-Guard-Token': ticket } : {}) },
    body: JSON.stringify(body),
  })
  if (r.status === 401 && retry && !path.includes('/auth/')) {
    if (used === token) {
      refreshing ??= api('/api/auth/refresh', 'POST', {}, undefined, false)
        .then((d) => remember(d.accessToken, d.username))
        .catch((e) => {
          remember()
          location.reload()
          throw e
        })
        .finally(() => {
          refreshing = undefined
        })
      await refreshing
    }
    return api(path, method, body, undefined, false)
  }
  const d = await r.json()
  if (d.error?.code === 'BOT_VERIFICATION_REQUIRED') throw Error('验证已过期或无效，请重新验证。')
  if (r.status === 429) throw Error('操作过于频繁，请稍后重试。')
  if (!r.ok) throw Object.assign(new Error(d.error?.message || '请求未成功'), d.error, { error: d.error })
  return d
}
const mark = (
  <span className="brand">
    <Icon name="chat" size={27} /> 群组工作台
  </span>
)
function App() {
  const [user, setUser] = useState(username),
    [name, setName] = useState('admin'),
    [password, setPassword] = useState('')
  const [connected, connectedTo] = useState(false),
    [accounts, setAccounts] = useState<any[]>([])
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(''),
    [version, update] = useState(0)
  const viewer = user === 'viewer'
  const guard = useGuard(user ? 'session' : 'login')
  useEffect(() => {
    if (!user) return
    let live = true
    api('/api/accounts')
      .then((rows) => {
        if (live) setAccounts(rows)
      })
      .catch(() => {
        if (live) setError('读取账号失败，请检查本地服务。')
      })
    return () => {
      live = false
    }
  }, [version, user])
  useEffect(() => {
    if (!user) return
    let live = true,
      last: number | undefined,
      ws: WebSocket | undefined,
      retry: number | undefined,
      debounce: number | undefined
    function connect() {
      if (!live) return
      const socket = (ws = new WebSocket(
        (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws',
      ))
      socket.onopen = () => socket.send(JSON.stringify({ type: 'auth', accessToken: token, sinceSeq: last }))
      socket.onmessage = ({ data }) => {
        const event = JSON.parse(data)
        if (!live || (event.type === 'auth' && !event.success)) return
        if (event.type === 'auth') {
          connectedTo(true)
          last = event.seq ?? last
        }
        if (event.type === 'inconsistency')
          setError('存储异常 · ' + event.payload.message + ' · ' + event.payload.ref)
        if (event.type !== 'auth' && event.seq !== undefined) {
          if (last !== undefined && event.seq <= last) return
          last = event.seq
        }
        if (!debounce)
          debounce = window.setTimeout(() => {
            update((x) => x + 1)
            debounce = undefined
          }, 100)
      }
      socket.onclose = (e) => {
        if (!live) return
        connectedTo(false)
        if (e.code === 4001) update((x) => x + 1)
        retry = window.setTimeout(connect, 650)
      }
    }
    connect()
    const timer = setInterval(() => update((x) => x + 1), 6500)
    return () => {
      live = false
      ws?.close()
      clearInterval(timer)
      clearTimeout(debounce)
      clearTimeout(retry)
    }
  }, [user])
  async function login() {
    if (busy || !guard.ready) return
    setBusy('login')
    setError('')
    try {
      const body = config.accessKeyMode ? { accessKey: password.trim() } : { username: name, password }
      const d = await api('/api/auth/login', 'POST', body, guard.take())
      remember(d.accessToken, d.username)
      setUser(d.username)
      setPassword('')
    } catch (e: any) {
      setError(e.code === 'UNAUTHORIZED' ? (config.accessKeyMode ? '访问密钥无效。' : '用户名或密码错误。')
        : e.message || '登录失败，请检查服务。')
    } finally {
      setBusy('')
    }
  }
  async function act(a: any, to: string) {
    setBusy(a.id)
    setError('')
    try {
      await api('/api/accounts/' + a.id + (to === 'online' ? '/connect' : '/transition'), 'POST', {
        expectedFrom: a.status,
        to,
      })
    } catch (e: any) {
      setError('操作未完成 · ' + e.message)
    } finally {
      setBusy('')
      update((x) => x + 1)
    }
  }
  if (!user)
    return (
      <main className="signin">
        <section>
          {mark}
          <h1>登录工作台</h1>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void login()
            }}
          >
            {!config.accessKeyMode && <label>
              用户名
              <input
                autoComplete="username"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>}
            <label>
              {config.accessKeyMode ? '访问密钥' : '密码'}
              <input
                type="password"
                autoComplete={config.accessKeyMode ? 'off' : 'current-password'}
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
            {guard.card}
            {error && <p role="alert">{error}</p>}
            <button className="btn primary" disabled={!!busy || !guard.ready}>
              {busy ? '正在登录…' : '登录'}
            </button>
          </form>
          {config.accessKeyMode ? <aside>请输入邀请邮件中的访问密钥。请勿转发或在群聊中粘贴密钥。</aside> : <aside>
            本机演示 · 模拟消息网关
            <br />
            管理员　admin / admin
            <br />
            只读访客　viewer / viewer
          </aside>}
        </section>
      </main>
    )
  return (
    <>
      {error && (
        <div className="problem" role="alert">
          {error}
          <button className="btn ghost" onClick={() => setError('')}>
            关闭
          </button>
        </div>
      )}
      <Groups
        api={api}
        viewer={viewer}
        version={version}
        accounts={accounts}
        act={act}
        busy={!!busy}
        connected={connected}
        refresh={() => update((n) => n + 1)}
        logout={async () => {
          let message = ''
          try {
            await api('/api/auth/logout', 'POST')
          } catch {
            message = '本页已退出。服务器未确认注销，使用共享电脑请清除本站数据。'
          } finally {
            remember()
            setAccounts([])
            setUser('')
            setError(message)
            connectedTo(false)
          }
        }}
      />
    </>
  )
}
const root = createRoot(document.getElementById('root')!)
void loadConfig().then(() => root.render(<App />)).catch(() => {
  root.render(<main className="signin"><section>{mark}<p>无法读取登录配置，请检查服务连接。</p>
    <button className="btn primary" onClick={() => location.reload()}>重试</button></section></main>)
})
