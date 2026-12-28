import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'

type Config = { accessKeyMode: boolean, botGuardEnabled: boolean, turnstileSiteKey: string | null }
type Proof = { token: string, expiresAt: number }
type Puzzle = Proof & { question: string, choices: number[] }
type Turnstile = {
  render: (element: HTMLElement, options: Record<string, unknown>) => string
  remove: (id: string) => void
}

export let config: Config
export async function loadConfig() {
  const res = await fetch('/api/auth/config', { cache: 'no-store' })
  if (!res.ok) throw Error('登录配置暂不可用')
  config = await res.json()
  if (typeof config?.botGuardEnabled !== 'boolean' || typeof config?.accessKeyMode !== 'boolean')
    throw Error('登录配置无效')
}

let loader: Promise<Turnstile> | undefined
function loadTurnstile() {
  if (!loader) loader = new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
    script.async = true
    const failed = () => { loader = undefined; script.remove(); reject(Error('无法加载验证组件')) }
    script.onload = () => {
      const widget = (window as Window & { turnstile?: Turnstile }).turnstile
      if (widget) resolve(widget)
      else failed()
    }
    script.onerror = failed
    document.head.appendChild(script)
  })
  return loader
}

async function challenge(answer?: { token: string, answer: number }) {
  const response = await fetch('/api/bot-guard/challenge', {
    cache: 'no-store', method: answer ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(answer),
  })
  if (!response.ok) throw Error(response.status === 429 ? '操作过于频繁，请稍后重试' : '验证未通过，请重试')
  return response.json()
}

function Card({ done }: { done: (proof: Proof) => void }) {
  const [puzzle, setPuzzle] = useState<Puzzle>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [checking, check] = useState(false)
  const [show, open] = useState(false)
  const container = useRef<HTMLDivElement>(null)
  const live = useRef(true)
  const sitekey = config.turnstileSiteKey
  const callback = useRef(done)
  callback.current = done
  useEffect(() => {
    if (!puzzle) return
    const timer = window.setTimeout(() => setError('题目已过期，点击刷新'), 85_000)
    return () => clearTimeout(timer)
  }, [puzzle])
  useEffect(() => {
    live.current = true
    let active = true
    let remove: (() => void) | undefined
    const fail = () => { if (active) setError('无法完成验证，请重试') }
    if (!sitekey) {
      void challenge().then(data => { if (active) setPuzzle(data) })
        .catch(e => { if (active) setError(e.message) })
    } else if (show) {
      void loadTurnstile().then(widget => {
        if (!active || !container.current) return
        const id = widget.render(container.current, {
          sitekey, action: 'console_write', size: 'flexible',
          callback: (token: string) => {
            if (active) callback.current({ token, expiresAt: Date.now() + 240_000 })
          },
          'error-callback': fail, 'expired-callback': fail, 'timeout-callback': fail,
        })
        remove = () => widget.remove(id)
      }).catch(fail)
    }
    return () => { live.current = active = false; remove?.() }
  }, [attempt, sitekey, show])

  async function answer(value: number) {
    if (checking || !puzzle) return
    check(true)
    try {
      const proof = await challenge({ token: puzzle.token, answer: value })
      if (live.current) callback.current({ token: proof.token, expiresAt: Date.now() + 85_000 })
    } catch (e: any) {
      if (live.current) setError(e.message)
    } finally {
      if (live.current) check(false)
    }
  }

  return <div className="guard-card" role="group" aria-label="人机验证">
    <div className="guard-heading"><span aria-hidden="true">◇</span> Are you a bot? <small>人机验证</small></div>
    {error ? <button type="button" className="guard-retry" onClick={() => {
      setPuzzle(undefined); setError(''); setAttempt(n => n + 1)
    }}>{error} ↻</button> : sitekey ? (
      show ? <div className="guard-widget" ref={container} /> :
        <button type="button" className="guard-start" onClick={() => open(true)}>□　点击验证</button>
    ) : puzzle ? <div className="guard-options">
      <span>{puzzle.question} = ?</span>
      {puzzle.choices.map(n => <button type="button" key={n} disabled={checking} onClick={() => void answer(n)}>{n}</button>)}
    </div> : <small>正在获取验证…</small>}
  </div>
}

export function useGuard(scope: string) {
  const [proof, setProof] = useState<(Proof & { scope: string })>()
  useEffect(() => {
    if (!proof) return
    const timer = window.setTimeout(() => setProof(undefined), Math.max(0, proof.expiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [proof])
  useEffect(() => setProof(undefined), [scope])
  const valid = proof && proof.scope === scope && proof.expiresAt > Date.now()
  const enabled = config.botGuardEnabled
  return {
    ready: !enabled || !!valid,
    take() {
      setProof(undefined)
      return valid ? proof.token : undefined
    },
    card: !enabled ? null : valid ?
      <div className="guard-card guard-passed" role="status">✓　人机验证已通过 · 仅限本次操作</div> :
      <Card key={scope} done={p => setProof({ ...p, scope })} />,
  }
}

const labels: Record<string, string> = {
  refresh: '续期登录会话', logout: '退出登录', approve: '确认本次 Agent 操作', simulate: '模拟外部来信',
  send: '发送消息', connect: '连接账号', transition: '变更账号状态', groups: '创建群组',
  'leave-all': '全员退群', sequences: '创建序列', preflight: '预检序列', 'sequence-runs': '启动序列',
}
export function promptVerification(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const dialog = document.createElement('dialog')
    dialog.className = 'guard-dialog'
    document.body.append(dialog)
    const root = createRoot(dialog)
    const label = labels[path.split('/').at(-1)!] || '更新群组设置'
    dialog.setAttribute('aria-label', label)
    let settled = false
    function finish(token?: string) {
      if (settled) return
      settled = true
      dialog.close()
      queueMicrotask(() => { root.unmount(); dialog.remove() })
      if (token) resolve(token)
      else reject(Error('已取消人机验证'))
    }
    dialog.oncancel = event => { event.preventDefault(); finish() }
    dialog.showModal()
    root.render(<>
      <h3>{label}</h3>
      <p>通过验证后将立即提交本次操作。</p>
      <Card done={p => finish(p.token)} />
      <button className="btn ghost" type="button" onClick={() => finish()}>取消</button>
    </>)
  })
}
