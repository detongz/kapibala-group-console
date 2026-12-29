import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './style.css'
import Groups, { Icon } from './Groups.tsx'
import TimeoutReplay from './TimeoutReplay.tsx'
import { config, loadConfig, useLoginGuard } from './BotGuard.tsx'

// Remove only the keys written by previous versions, even on the public replay route.
try { window.localStorage.removeItem('lastGroup') } catch { /* storage disabled */ }
try {
  window.sessionStorage.removeItem('token')
  window.sessionStorage.removeItem('username')
} catch { /* storage disabled */ }
window.addEventListener('pageshow', event => {
  if (event.persisted) location.reload()
})
let token = ''
let username = ''
let session = 0
let refreshing: Promise<void> | undefined
function remember(t = '', u = '') {
  session++
  token = t
  username = u
}
async function api(path: string, method = 'GET', body?: unknown, retry = true): Promise<any> {
  const used = token, current = session
  const r = await fetch(path, {
    method, cache: 'no-store',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + used },
    body: JSON.stringify(body),
  })
  if (r.status === 401 && retry && !path.includes('/auth/')) {
    if (current !== session || !used) throw Error('会话已结束')
    if (used === token) {
      refreshing ??= api('/api/auth/refresh', 'POST', {}, false)
        .then((d) => {
          if (session !== current || d.username !== username) throw Error('会话已变更')
          token = d.accessToken
        })
        .catch((e) => {
          if (current === session) { remember(); location.reload() }
          throw e
        })
        .finally(() => {
          refreshing = undefined
        })
      await refreshing
    }
    if (current !== session) throw Error('会话已结束')
    return api(path, method, body, false)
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
  const [replayOpen, setReplayOpen] = useState(() => location.hash === '#timeout-replay')
  const [connected, connectedTo] = useState(false),
    [accounts, setAccounts] = useState<any[]>([])
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(''),
    [version, update] = useState(0)
  const viewer = user === 'viewer'
  const guard = useLoginGuard()
  useEffect(() => {
    const onHash = () => setReplayOpen(location.hash === '#timeout-replay')
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  function openStandaloneReplay() {
    if (location.hash !== '#timeout-replay') history.replaceState(null, '', '#timeout-replay')
    setReplayOpen(true)
  }
  function closeStandaloneReplay() {
    if (location.hash === '#timeout-replay') history.replaceState(null, '', location.pathname + location.search)
    setReplayOpen(false)
  }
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
      const d = await api('/api/auth/login', 'POST', { ...body, botGuardToken: guard.take() })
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
  if (!user && replayOpen)
    return <TimeoutReplay standalone onBack={closeStandaloneReplay} backLabel="返回登录" />
  if (!user)
    return (
      <main className="signin">
        <section>
          {mark}
          <h1>登录工作台</h1>
          <form autoComplete="off"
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
                autoComplete={'off'}
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
            {!busy && guard.card}
            {error && <p role="alert">{error}</p>}
            <button className="btn primary" disabled={!!busy || !guard.ready}>
              {busy ? '正在登录…' : '登录'}
            </button>
          </form>
          <div className="signin-replay">
            <button type="button" className="btn signin-replay-btn" onClick={openStandaloneReplay}>
              <Icon name="replay" size={16} />
              查看超时重试实测时间线
            </button>
            <small>810bd8a 模拟网关 39 条脱敏回放 · 离线静态展示，无网络与写库副作用</small>
          </div>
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
          await refreshing?.catch(() => {})
          try {
            await api('/api/auth/logout', 'POST')
          } catch {
            message = '本页已退出。服务器未确认注销，使用共享电脑请清除本站数据。'
          } finally {
            remember()
            setPassword('')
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
function mountApp() {
  void loadConfig()
    .then(() => root.render(<App />))
    .catch(() => {
      root.render(
        <main className="signin">
          <section>
            {mark}
            <p>无法读取登录配置，请检查服务连接。</p>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              <button className="btn primary" onClick={() => location.reload()}>
                重试
              </button>
              <button className="btn" onClick={mountStandaloneReplay}>
                查看离线超时重试时间线
              </button>
            </div>
          </section>
        </main>,
      )
    })
}
function mountStandaloneReplay() {
  if (location.hash !== '#timeout-replay') history.replaceState(null, '', '#timeout-replay')
  root.render(
    <TimeoutReplay
      standalone
      onBack={() => {
        history.replaceState(null, '', location.pathname + location.search)
        mountApp()
      }}
      backLabel="返回登录"
    />,
  )
}
if (location.hash === '#timeout-replay' && !username) {
  mountStandaloneReplay()
} else {
  mountApp()
}
