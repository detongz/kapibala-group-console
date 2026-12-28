import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readdir, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { notify } from './outbox.ts'
import { read, tx } from './store.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const directory = () => resolve(root, process.env.MEDIA_DIR || 'media')
const day = 86_400_000
const maxBytes = 32 * 1024 * 1024
const writing = new Set<string>()

type Job = { groupId: string; msgId: string; mediaUrl: string }

function eligible(m: any) {
  return typeof m.mediaUrl === 'string' && !!m.mediaUrl && !m.localFilePath &&
    m.mediaState !== 'expired' && m.mediaState !== 'failed' && !(m.mediaRetryAt > Date.now())
}

async function download(job: Job, path: string, stop: AbortSignal) {
  const signal = AbortSignal.any([stop, AbortSignal.timeout(15_000)])
  let created = false
  try {
    const gateway = new URL(process.env.GATEWAY_URL!)
    const url = new URL(job.mediaUrl, gateway)
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== gateway.origin ||
        !/^\/media\/[^/]+$/.test(url.pathname) || url.username || url.password)
      throw Error('Invalid media URL')
    await mkdir(directory(), { recursive: true, mode: 0o700 })
    const response = await fetch(url, { signal, redirect: 'error' })
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
      await response.body?.cancel()
      throw Error('Media unavailable or too large')
    }
    const file = await open(path, 'wx', 0o600)
    created = true
    try {
      let size = 0
      async function* chunks() {
        for await (const chunk of response.body!) {
          size += chunk.byteLength
          if (size > maxBytes) throw Error('Media too large')
          yield chunk
        }
      }
      await file.writeFile(chunks(), { signal })
    } finally {
      await file.close()
    }
    return path
  } catch {
    if (created) await unlink(path).catch(() => {})
    return null
  }
}

async function processJob(job: Job, namespace: string, signal: AbortSignal) {
  const path = join(directory(), 'kapibala-' + namespace + '-' + randomUUID() + '.media')
  writing.add(path)
  try {
    const saved = await download(job, path, signal)
    if (signal.aborted && !saved) return
    await saveResult(job, saved)
  } finally {
    writing.delete(path)
  }
}

async function saveResult(job: Job, path: string | null) {
  // A receipt may have replaced the inbound row with the canonical outbox row.
  // On ambiguous COMMIT failure keep the file. The sweeper can reclaim unreferenced files.
  const attached = await tx(s => {
    const m = Object.values<any>(s.messages).find(row =>
      row.groupId === job.groupId && row.msgId === job.msgId && row.mediaUrl === job.mediaUrl)
    if (!m || !eligible(m)) return false
    if (path) {
      m.localFilePath = path
      m.mediaState = 'ready'
      delete m.mediaRetryAt
      notify(s, m)
    } else {
      m.mediaAttempts = (m.mediaAttempts || 0) + 1
      if (m.mediaAttempts >= 3) m.mediaState = 'failed'
      else m.mediaRetryAt = Date.now() + 60_000
    }
    return true
  })
  if (path && !attached) await unlink(path)
}

// Only this database's UUID-prefixed regular files are owned by this cleaner.
// An interrupted write or delete is collected on a later pass as an orphan.
export async function cleanupMedia(now = Date.now()) {
  const days = Number(process.env.MEDIA_RETENTION_DAYS || 30)
  if (!Number.isFinite(days) || days <= 0) throw Error('Invalid MEDIA_RETENTION_DAYS')
  const namespace = await read(s => s.mediaNamespace)
  if (!namespace) return 0
  const dir = directory()
  const prefix = 'kapibala-' + namespace + '-'
  const entries = await readdir(dir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return []
    throw err
  })
  const expired = new Set<string>()
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(prefix) ||
        !/^[0-9a-f-]{36}\.media$/.test(entry.name.slice(prefix.length))) continue
    const path = join(dir, entry.name)
    if (writing.has(path)) continue
    const stat = await lstat(path).catch(() => null)
    if (stat?.isFile() && stat.mtimeMs < now - days * day) expired.add(path)
  }
  if (!expired.size) return 0
  // Agent history and trigger batches are group-scoped. Protect the entire group,
  // including future recent-message reads, and every alias of a protected path.
  const detached = await tx(s => {
    const running = new Set(Object.values<any>(s.runs).filter(r => r.status === 'running').map(r => r.groupId))
    const rows = Object.values<any>(s.messages)
    for (const m of rows) if (running.has(m.groupId)) expired.delete(m.localFilePath)
    for (const m of rows) {
      if (!expired.has(m.localFilePath)) continue
      m.localFilePath = null
      m.mediaState = 'expired'
      notify(s, m)
    }
    return [...expired]
  })
  // Names are immutable and never reused. A new run can no longer acquire these paths.
  let removed = 0
  for (const path of detached) {
    try {
      await unlink(path)
      removed++
    } catch (err: any) {
      if (err.code !== 'ENOENT') console.warn('Media deletion deferred', err.code)
    }
  }
  return removed
}

export function startMedia(signal: AbortSignal) {
  let draining = false
  let requested = false
  let cleaning = false
  async function drain() {
    if (draining || signal.aborted) return
    draining = true
    try {
      while (requested && !signal.aborted) {
        requested = false
        const jobs = await read(s => Object.values<any>(s.messages).filter(eligible)
          .map(({ groupId, msgId, mediaUrl }): Job => ({ groupId, msgId, mediaUrl })))
        if (!jobs.length) continue
        const namespace = await tx(s => s.mediaNamespace ??= randomUUID())
        let index = 0
        async function worker() {
          while (!signal.aborted && index < jobs.length) {
            const job = jobs[index++]
            await processJob(job, namespace, signal).catch(() => console.warn('Media write deferred'))
          }
        }
        await Promise.all([worker(), worker(), worker()])
      }
    } finally {
      draining = false
    }
  }
  function wake() {
    requested = true
    void drain().catch(() => console.warn('Media queue unavailable'))
  }
  async function sweep() {
    if (cleaning || signal.aborted) return
    cleaning = true
    try { await cleanupMedia() }
    catch { console.warn('Media cleanup deferred. Check storage and MEDIA_RETENTION_DAYS.') }
    finally { cleaning = false }
  }
  const poll = setInterval(wake, 60_000)
  const cleanup = setInterval(() => void sweep(), 60 * 60_000)
  signal.addEventListener('abort', () => {
    clearInterval(poll)
    clearInterval(cleanup)
  }, { once: true })
  wake()
  void sweep()
  return wake
}
