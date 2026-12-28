// Standalone fault injection. Only the disposable child processes can be killed.
// The gateway lives in this parent, so it retains effects when a worker disappears.
import { createServer, request, type IncomingMessage } from 'node:http'
import { once } from 'node:events'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { Client } from 'pg'
import { startMock } from './mock.ts'

const db = new Client({ connectionString: process.env.DATABASE_URL })
const schema = 'demo_' + randomBytes(8).toString('hex')
const dir = await mkdtemp(join(tmpdir(), 'recovery-'))
const file = join(dir, 'gateway.json')
const port = 24000 + Math.floor(Math.random() * 14000)
const proxyUrl = 'http://127.0.0.1:' + (port + 1)
const env = {
  ...process.env,
  PGOPTIONS: '-c search_path=' + schema,
  AGENT_URL: proxyUrl,
  GATEWAY_URL: proxyUrl,
  LOCAL_GATEWAY: '1',
}
const children: ChildProcess[] = []
const epoch = performance.now()
const say = (line: string) =>
  console.log('+' + ((performance.now() - epoch) / 1000).toFixed(2) + 's  ' + line)
let hold = false,
  kickDone = false,
  failMembers = false
const streams = new Set<IncomingMessage>()
const stats = { send: 0, kick: 0, audit: 0, lookup: 0, members: 0 }
const lookups: string[] = []
const proxy = createServer((req, res) => {
  const path = req.url!
  const op = path.split('/').at(-1)!
  if (op === 'send') {
    stats.send++
    // Withhold the event stream as well as the HTTP reply to force a receipt lookup.
    hold = true
    for (const stream of streams) stream.pause()
  }
  if (op === 'kick') stats.kick++
  if (op === 'audit') stats.audit++
  if (path.includes('/by-client-id/')) {
    stats.lookup++
    lookups.push(op)
    say('按原消息编号查询回执  ' + op)
  }
  if (op === 'members') {
    stats.members++
    if (failMembers) {
      failMembers = false
      say('首次核对成员时注入一次 503，检验能否只重查成员')
      res.writeHead(503)
      res.end('{}')
      return
    }
  }
  const upstream = request(
    { host: '127.0.0.1', port, path, method: req.method, headers: req.headers },
    (r) => {
      if (op === 'kick' && r.statusCode === 200) {
        // The target is already gone. Lose the acknowledgement deliberately.
        kickDone = true
        r.resume()
        return
      }
      res.writeHead(r.statusCode!, r.headers)
      r.on('error', () => res.destroy())
      r.pipe(res)
      if (path.startsWith('/events')) {
        streams.add(r)
        if (hold) r.pause()
        res.once('close', () => streams.delete(r))
      }
    },
  )
  upstream.on('error', () => res.destroy())
  res.once('close', () => upstream.destroy())
  req.pipe(upstream)
})
async function waitFor<T>(read: () => Promise<T>, ready: (result: T) => boolean) {
  const end = Date.now() + 15000
  for (;;) {
    const result = await read()
    if (ready(result)) return result
    if (Date.now() > end) throw Error('步骤超时，未通过验收')
    await sleep(35)
  }
}
async function boot(offset: number) {
  const child = spawn(process.execPath, ['server/dev.ts'], {
    env: { ...env, PORT: String(port + offset) },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  children.push(child)
  const base = 'http://127.0.0.1:' + (port + offset) + '/api/'
  await waitFor(
    () =>
      fetch(base + 'health')
        .then((r) => r.ok)
        .catch(() => false),
    Boolean,
  )
  assert.equal(child.exitCode, null)
  assert(child.pid)
  say('启动工作台进程 ' + child.pid)
  return { child, base }
}
async function crash(child: ChildProcess) {
  const dead = once(child, 'exit')
  assert(child.kill('SIGKILL'))
  const [, signal] = await dead
  assert.equal(signal, 'SIGKILL')
  say('强制终止进程 ' + child.pid + '  ·  ' + signal)
}
const state = async () =>
  (await db.query('SELECT body FROM ' + schema + '.console_state WHERE id=1')).rows[0].body
const events = async (type: string) =>
  JSON.parse(await readFile(file, 'utf8')).events.filter((e: any) => e.data.type === type)
let shutdown: (() => void) | undefined
let created = false
try {
  await db.connect()
  await db.query('CREATE SCHEMA ' + schema)
  created = true
  execFileSync(process.execPath, ['server/store.ts'], { env })
  assert.equal((await db.query('SELECT count(*) FROM ' + schema + '.console_state')).rows[0].count, '1')
  shutdown = await startMock(port, file)
  proxy.listen(port + 1, '127.0.0.1')
  await once(proxy, 'listening')
  const a = await boot(2)
  let base = a.base,
    token = ''
  async function api(path: string, body: object, method = 'POST') {
    const r = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(body),
    })
    assert(r.ok, path + ' ' + r.status)
    return (await r.json()) as any
  }
  token = (await api('auth/login', { username: 'admin', password: 'admin' })).accessToken
  const ids = ['acc-01', 'acc-02', 'acc-03']
  for (const id of ids) await api('accounts/' + id + '/connect', {})
  const { jobId } = await api('groups', { creatorAccountId: ids[0], memberAccountIds: ids.slice(1) })
  const job = await waitFor(
    async () => (await state()).jobs[jobId],
    (j) => j?.status !== 'running',
  )
  assert.equal(job.status, 'finished')
  const group = 'groups/' + job.groupId
  await api(group, { agentEnabled: true, autoKickEnabled: true }, 'PATCH')
  const b = await boot(3)
  say('场景一  ·  模拟网关已发出，故意扣住回执和事件流')
  await api(group + '/simulate', { text: '[timeout] 试用后如何续费？' })
  const [receipt] = await waitFor(
    () => events('message_sent'),
    (items) => items.length > 0,
  )
  const id = receipt.data.clientMsgId
  const before = await state()
  const runId = before.groups[job.groupId].activeAgentRunId
  assert.equal(before.runs[runId].pending.clientMsgId, id)
  assert.equal(before.messages[id].deliveryStatus, 'unknown')
  say('数据库任务 ' + runId + '  ·  unknown')
  say('网关已记录 ' + id + '  ·  应用尚未收到结果')
  await crash(a.child)
  base = b.base
  const after = await waitFor(state, (s) => s.runs[runId]?.status === 'finished')
  const msg = after.messages[id]
  const sends = after.runs[runId].steps.filter((step: any) => step.name === 'send_message')
  assert.equal(Object.keys(after.runs).length, 1)
  assert.equal(sends.length, 2)
  assert.notEqual(sends[0].toolUseId, sends[1].toolUseId)
  assert.equal(sends[0].input.idempotency_key, sends[1].input.idempotency_key)
  for (const step of sends) {
    assert.equal(step.isError, false)
    assert.equal(JSON.parse(step.resultSummary).clientMsgId, id)
  }
  assert.equal(msg.msgId, receipt.data.msgId)
  assert.equal(msg.deliveryStatus, 'sent')
  assert.deepEqual(lookups, [id])
  assert.equal(stats.audit, 1)
  assert.equal(stats.send, 1)
  assert.equal((await events('message_sent')).length, 1)
  say('接手进程 ' + b.child.pid + '  ·  ' + after.runs[runId].id + '  ·  ' + msg.deliveryStatus)
  say(
    '同一发送键的工具请求 ' +
      sends.length +
      ' 次  ·  审核 ' +
      stats.audit +
      ' 次  ·  网关发信 ' +
      stats.send +
      ' 次',
  )
  hold = false
  for (const stream of streams) stream.resume()
  await waitFor(state, (s) => !!s.seen[receipt.data.eventId])
  const c = await boot(4)
  say('场景二  ·  模拟网关移除测试访客后丢失回执')
  const priorAudit = stats.audit
  const priorChecks = stats.members
  await api(group + '/simulate', { text: '[kick] 测试访客' })
  const mid = await waitFor(
    state,
    (s) => kickDone && s.runs[s.groups[job.groupId].activeAgentRunId]?.pending?.kickStarted,
  )
  const kickId = mid.groups[job.groupId].activeAgentRunId
  assert.equal((await events('member_left')).length, 1)
  say('移除已生效  ·  ' + kickId + '  ·  kickStarted')
  failMembers = true
  await crash(b.child)
  const final = await waitFor(state, (s) => s.runs[kickId]?.status === 'finished')
  const kick = final.runs[kickId].steps.find((step: any) => step.name === 'kick_user')
  say('接手进程 ' + c.child.pid + '  ·  ' + final.runs[kickId].id + '  ·  ' + kick.resultSummary)
  assert.equal(kick.isError, false)
  assert.equal(JSON.parse(kick.resultSummary).kicked, true)
  assert.equal(stats.kick, 1)
  assert.equal(stats.members - priorChecks, 2)
  assert.equal(stats.audit - priorAudit, 1)
  assert.equal(stats.send, 1)
  assert.equal((await events('member_left')).length, 1)
  assert.equal(Object.values<any>(final.messages).filter((m) => m.isOwn).length, 1)
  say('查成员 ' + (stats.members - priorChecks) + ' 次  ·  实际移除 ' + stats.kick + ' 次  ·  无重复发信')
  say('通过  ·  两次进程故障后均沿用原任务编号，实际写操作各一次')
} finally {
  for (const child of children)
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit')
      child.kill('SIGKILL')
      await exit
    }
  proxy.closeAllConnections()
  proxy.close()
  shutdown?.()
  if (created) await db.query('DROP SCHEMA ' + schema + ' CASCADE')
  await db.end()
  await rm(dir, { recursive: true, force: true })
}
