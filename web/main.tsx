import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './style.css'

function App() {
  const [pending, setPending] = useState(true)
  const [time, setTime] = useState<Date | null>(null)

  useEffect(() => {
    if (!pending) return
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 5500)
    async function check() {
      try {
        const response = await fetch('/_dev/clock', { signal: controller.signal })
        if (!response.ok) throw Error()
        const data = await response.json()
        const clock = new Date(data.time)
        if (typeof data.time !== 'string' || !Number.isFinite(clock.getTime())) throw Error()
        setTime(clock)
      } catch {
        setTime(null)
      } finally {
        clearTimeout(timeout)
        setPending(false)
      }
    }
    void check()
    return () => { clearTimeout(timeout); controller.abort() }
  }, [pending])

  return <main>
    <header><b>本地开发</b><small>127.0.0.1</small></header>
    <section>
      <p>React 18　→　Node.js　→　PostgreSQL</p>
      <h1 role="status">{pending ? '正在检查连接' : time ? '数据库已连接' : '连接检查失败'}</h1>
      <div>{pending ? '正在读取数据库时间…' : time
        ? '数据库返回时间　' + time.toLocaleString('zh-CN', { hour12: false })
        : '请检查本地服务和数据库连接。'}</div>
      <button disabled={pending} onClick={() => setPending(true)}>重新检查</button>
    </section>
  </main>
}

createRoot(document.getElementById('root')!).render(<App />)
