// Run against a disposable schema and a separate local simulated gateway.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { Client } from 'pg'
import { spawn, execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { copyFile, mkdtemp, readFile, rm, stat, utimes } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import WebSocket from 'ws'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'

async function until<T>(query: () => Promise<T>, ready: (r: T) => boolean, ms = 6000) {
  const end = Date.now() + ms
  for (;;) {
    const result = await query()
    if (ready(result)) return result
    if (Date.now() > end) throw Error('Timed out: ' + JSON.stringify(result)?.slice(0, 250))
    await sleep(50)
  }
}
test('operator journey on a temporary database schema', { timeout: 90000 }, async (t) => {
  const db = new Client({ connectionString: process.env.DATABASE_URL })
  await db.connect()
  const schema = 'qa_' + randomBytes(6).toString('hex')
  const dir = await mkdtemp(join(tmpdir(), 'group-qa-'))
  const port = 20000 + Math.floor(Math.random() * 18000)
  const env = {
    ...process.env,
    PGOPTIONS: '-c search_path=' + schema,
    PORT: String(port),
    MOCK_PORT: String(port + 1),
    MOCK_FILE: join(dir, 'mock.json'),
    MEDIA_DIR: join(dir, 'media'),
    MEDIA_RETENTION_DAYS: '30',
    DISABLE_DEFAULT_AUTH: '0',
    PUBLIC_BOT_GUARD: '0',
    TURNSTILE_SITE_KEY: '',
    TURNSTILE_SECRET_KEY: '',
    AGENT_URL: '',
    GATEWAY_URL: '',
  }
  const base = 'http://127.0.0.1:' + port
  let app: ReturnType<typeof spawn> | undefined
  async function stop() {
    if (!app || app.exitCode !== null || app.signalCode) return
    const exit = once(app, 'exit')
    app.kill('SIGTERM')
    const timer = setTimeout(() => app?.kill('SIGKILL'), 2500)
    await exit
    clearTimeout(timer)
  }
  await db.query('CREATE SCHEMA ' + schema)
  t.after(async () => {
    await stop()
    await db.query('DROP SCHEMA ' + schema + ' CASCADE')
    await db.end()
    await rm(dir, { recursive: true, force: true })
  })
  for (let i = 0; i < 2; i++) execFileSync(process.execPath, ['server/store.ts'], { env })
  async function start(overrides: NodeJS.ProcessEnv = {}) {
    app = spawn(process.execPath, ['server/dev.ts'], { env: { ...env, ...overrides }, stdio: 'inherit' })
    await until(
      () =>
        fetch(base + '/api/health')
          .then((r) => r.ok)
          .catch(() => false),
      Boolean,
    )
  }
  await start()
  let token = ''
  async function call(path: string, body?: object, verb = body ? 'POST' : 'GET', want?: number) {
    const r = await fetch(base + '/api/' + path, {
      method: verb,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.equal(r.headers.get('cache-control'), 'no-store')
    const value: any = await r.json()
    assert.ok(want ? r.status === want : r.ok, path + ' ' + r.status + ' ' + JSON.stringify(value.error))
    return value
  }
  const login = async (username: string) => {
    token = (await call('auth/login', { username, password: username })).accessToken
  }
  await t.test('Session rotation, operator binding, replay and immediate logout', async () => {
    const post = async (action: string, cookie = '', access = '', username = 'viewer') => {
      const res = await fetch(base+'/api/auth/'+action, {
        method: 'POST', headers: { Cookie: cookie, Authorization: 'Bearer '+access },
        body: JSON.stringify({ username, password: username }),
      })
      const value = await res.json() as any
      const set = res.headers.get('set-cookie') || ''
      assert.equal(res.headers.get('cache-control'), 'no-store')
      assert.equal(value.refreshToken, undefined)
      if (res.ok && action !== 'logout') {
        assert.match(set, /HttpOnly; SameSite=Strict/)
        assert.doesNotMatch(set, /Max-Age|Expires/i)
      }
      return { status: res.status, cookie: set.split(';')[0], token: value.accessToken }
    }
    const initial = await post('login')
    const other = await post('login', '', '', 'admin')
    assert.equal((await post('refresh', other.cookie, initial.token)).status, 401)
    const next = await post('refresh', initial.cookie)
    assert.equal(next.status, 200)
    assert.notEqual(next.cookie, initial.cookie)
    assert.equal((await post('refresh', initial.cookie, initial.token)).status, 401)
    token = next.token
    await call('accounts', undefined, 'GET', 401)
    assert.equal((await post('refresh', next.cookie)).status, 401)
    assert.equal((await post('logout', other.cookie, other.token)).status, 200)
    token = other.token
    await call('accounts', undefined, 'GET', 401)
  })
  await login('viewer')
  assert.equal((await call('accounts')).length, 10)
  await call('accounts/acc-01/connect', {}, 'POST', 403)
  await call('accounts/acc-10/transition', {expectedFrom:'idle',to:'online'}, 'POST', 403)
  await call('groups/absent/simulate', {text:'denied'}, 'POST', 403)
  await call('groups/absent/send', {text:'denied'}, 'POST', 403)
  await login('admin')
  await call('accounts/acc-10/transition', { to: 'online' }, 'POST', 400)
  await call('accounts/acc-10/connect', { expectedFrom: 'disconnected' }, 'POST', 409)
  await call('accounts/acc-10/transition', { expectedFrom: 'idle', to: 'idle' }, 'POST', 409)
  const ids = ['acc-01', 'acc-02', 'acc-03']
  for (const id of ids) await call('accounts/' + id + '/connect', {})
  const { jobId } = await call('groups', { creatorAccountId: ids[0], memberAccountIds: ids.slice(1) })
  const job = await until(
    () => call('jobs/' + jobId),
    (j) => j.status !== 'running',
  )
  assert.equal(job.status, 'finished', JSON.stringify(job.errors))
  const g = 'groups/' + job.groupId
  assert.deepEqual((await call(g)).members.map((m: any) => m.role).sort(), ['admin', 'creator', 'member'])
  const list = async () => (await call(g + '/messages')).items as any[]
  const send = async (text: string) => (await call(g + '/send', { text, accountId: ids[0] })).clientMsgId
  const stage = (id: string, status: string) =>
    until(
      async () => (await list()).find((m) => m.clientMsgId === id),
      (m) => m?.deliveryStatus === status,
    )
  const runs = () => call(g + '/agent-runs')
  const simulate = async (text: string) => {
    const count = (await runs()).length
    await call(g + '/simulate', { text })
    const r = await until(runs, (a) => a.length > count && a[0].status !== 'running', 9000)
    return call('agent-runs/' + r[0].id)
  }
  await call(g, { agentEnabled: true }, 'PATCH')
  await t.test('S1 and S3 · accepted then sent, no self-trigger', async () => {
    const id = await send('[pending] manual')
    await stage(id, 'accepted')
    await stage(id, 'sent')
    assert.equal((await runs()).length, 0)
    assert.equal((await list()).length, 1)
  })
  await t.test('S2 · duplicate event creates one run and one inbound row', async () => {
    const run = await simulate('[duplicate] welcome')
    assert.equal(run.status, 'finished')
    assert.equal((await runs()).length, 1)
    assert.equal((await list()).filter((m) => m.text.includes('welcome')).length, 2)
  })
  await t.test('S4 · rate limit delays delivery', async () => {
    const id = await send('[rate-limit] please wait')
    await until(
      () => call('accounts'),
      (a) => a.some((x: any) => x.status === 'rate_limited'),
    )
    await stage(id, 'sent')
  })
  await t.test('S5 · late receipt after 504, repeated tool key', async () => {
    const r = await simulate('[late-504] once')
    assert.equal(r.status, 'finished')
    const sends = r.steps.filter((x: any) => x.name === 'send_message')
    assert.equal(sends.length, 2)
    assert.equal(sends.filter((x: any) => x.auditVerdict === 'pass').length, 1)
    assert.equal(JSON.parse(sends[1].resultSummary).deliveryStatus, 'sent')
    assert.equal(sends[1].clientMsgId, sends[0].clientMsgId)
    assert.equal(sends[0].auditAttempts, 1)
    assert.equal(sends[1].reused, true)
    assert.equal(sends[1].auditAttempts, 0)
    assert.equal(sends[1].executionState, 'sent')
    assert.equal((await list()).filter((m) => m.isOwn && m.text.includes('once')).length, 1)
  })
  await t.test('S6 · malformed model response and invalid tool', async () => {
    const run = await simulate('[bad-json]')
    assert.deepEqual(
      run.steps.map((s: any) => s.errorCode),
      ['BAD_JSON', 'UNKNOWN_TOOL', null],
    )
    assert.equal(run.steps[0].rawResponse, '{bad')
  })
  await t.test('inconclusive audit blocks the action', async () => {
    const r = await simulate('[audit-block]')
    assert.equal(r.status, 'blocked')
    assert.equal((await list()).filter((m) => m.isOwn && m.text.includes('[audit-block]')).length, 0)
  })
  const sequenceId = (
    await call('sequences', {
      name: 'review',
      steps: [1, 2, 3].map((index) => ({
        index,
        accountRole: index === 1 ? 'admin' : 'member',
        text: index === 3 ? 'room {room}' : 'hello ' + index,
        delaySeconds: 1,
      })),
    })
  ).id
  await t.test('S8 · missing variable on last step starts nothing', async () => {
    const e = await call(g + '/sequence-runs', { sequenceId }, 'POST', 422)
    assert.equal(e.error.stepIndex, 3)
    assert.equal(e.error.key, 'room')
    assert.equal((await call(g + '/sequence-runs')).length, 0)
  })
  await t.test('S7 · concurrent start and recovery after restart', async () => {
    const results = await Promise.all(
      [1, 2].map(() =>
        fetch(base + '/api/' + g + '/sequence-runs', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token },
          body: JSON.stringify({ sequenceId, vars: { room: 'A' } }),
        }),
      ),
    )
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409])
    const { runId }: any = await results.find((r) => r.status === 201)!.json()
    await stop()
    await start()
    await until(
      () => call('sequence-runs/' + runId),
      (r) => r.status === 'finished',
      9500,
    )
    assert.equal((await list()).filter((m) => m.text === 'room A').length, 1)
  })
  await t.test('explicit finish, policy check and removal of a simulated guest', async () => {
    const done = await simulate('[finish]')
    assert.equal(done.endReason, 'final')
    assert.equal(done.steps.at(-1).resultSummary, '{"ok":true}')
    const denied = await simulate('[kick]')
    assert.ok(denied.steps.some((step: any) => step.errorCode === 'POLICY_DENIED'))
    await call(g, { autoKickEnabled: true }, 'PATCH')
    const kicked = await simulate('[kick]')
    const step = kicked.steps.find((x: any) => x.name === 'kick_user')
    assert.equal(step.auditVerdict, 'pass')
    assert.deepEqual(JSON.parse(step.resultSummary), { kicked: true })
    await until(
      () => call(g),
      (group) => group.members.every((m: any) => m.accountId),
    )
    await call(g, { autoKickEnabled: false }, 'PATCH')
  })
  await t.test(
    'restart while the gateway receipt is pending keeps runId and never replays the send',
    async () => {
      await call(g + '/simulate', { text: '[late-504] restart-check' })
      const message = await until(
        async () => (await list()).find((m) => m.isOwn && m.text.includes('restart-check')),
        (m) => m?.deliveryStatus === 'unknown',
      )
      const before = (await runs())[0]
      assert.equal(before.status, 'running')
      await stop()
      await start()
      const after = await until(
        () => call('agent-runs/' + before.id),
        (r) => r.status !== 'running',
        9000,
      )
      assert.equal(after.status, 'finished')
      assert.equal(
        after.steps.filter((v: any) => v.name === 'send_message' && v.auditVerdict === 'pass').length,
        1,
      )
      await stage(message.clientMsgId, 'sent')
      assert.equal((await list()).filter((m) => m.isOwn && m.text.includes('restart-check')).length, 1)
    },
  )
  if (process.env.RUN_E2E === '1')
    await t.test('Console · viewer, real run step details, offline replay, admin preflight', async () => {
      const { chromium } = await import('playwright-core')
      const browser = await chromium.launch({
        headless: true,
        executablePath: process.env.CHROMIUM_PATH || undefined,
      })
      try {
        const p = await browser.newPage({ viewport: { width: 1440, height: 900 } })
        p.setDefaultTimeout(6000)
        const uncaught: string[] = []
        p.on('pageerror', e => uncaught.push(e.name))
        await p.addInitScript(() => {
          const Native = window.WebSocket
          ;(window as any).WebSocket = class extends Native {
            constructor(u: string, proto?: string | string[]) {
              super(u, proto)
              if (new URL(u).pathname === '/ws') {
                ;(window as any).qaWS = this
                this.addEventListener('message', (e) => {
                  const v = JSON.parse(e.data)
                  if (v.seq) (window as any).qaSeq = v.seq
                  if (v.type === 'auth' && v.success) (window as any).qaAuthed = true
                })
              }
            }
          }
        })
        const q = (s: string) => p.locator(s)
        const click = (name: string) => p.getByRole('button', { name, exact: true }).first().click()
        const signin = async (v: string) => {
          await p.goto(base)
          await q('input[autocomplete=username]').fill(v)
          await q('input[type=password]').fill(v)
          await click('登录')
          await click('账号管理')
          await q('tbody tr').first().waitFor()
        }
        await p.goto(base)
        await p.evaluate(() => {
          localStorage.setItem('lastGroup', 'legacy')
          sessionStorage.setItem('token', 'legacy')
          sessionStorage.setItem('username', 'admin')
        })
        const checkStorage = async (tab: typeof p) => {
          assert.deepEqual(await tab.evaluate(async () => [
            localStorage.length, sessionStorage.length, (await indexedDB.databases()).length, (await caches.keys()).length,
          ]), [0,0,0,0])
        }
        await signin('viewer')
        await checkStorage(p)
        assert.equal(await q('tbody button').count(), 0)
        let refreshes = 0
        p.on('request', req => { if (req.url() === base+'/api/auth/refresh') refreshes++ })
        const rotated = p.waitForResponse(r => r.url() === base+'/api/auth/refresh' && r.status() === 200)
        await db.query("UPDATE "+schema+".console_sessions SET expires=now()-interval '1 second' WHERE username='viewer'")
        await click('刷新')
        await rotated
        await q('.proto-pill-rail').filter({hasText:'已连接'}).waitFor()
        await checkStorage(p)
        const admin = await browser.newPage()
        admin.setDefaultTimeout(5500)
        await admin.goto(base+'/#accounts')
        await admin.locator('input[autocomplete=username]').fill('admin')
        await admin.locator('input[type=password]').fill('admin')
        await admin.getByRole('button',{name:'登录',exact:true}).click()
        await admin.getByRole('heading',{name:'服务账号管理'}).waitFor()
        const row = '[data-account="acc-10"]'
        for (const [action, state] of [['连接','在线'],['标记离线','离线'],['重连','在线'],['释放账号','待连接']]) {
          await admin.locator(row).getByRole('button',{name:action,exact:true}).click()
          await q(row+' .pill').filter({hasText:state}).waitFor({timeout:3000})
          assert.equal(await q(row+' .pill').innerText(),state)
        }
        await admin.getByRole('button',{name:'群组',exact:true}).click()
        await admin.locator('#chatTextarea').fill('unsent private draft')
        await checkStorage(admin)
        await admin.getByRole('button',{name:'退出登录'}).click()
        await admin.locator('input[type=password]').waitFor()
        await checkStorage(admin)
        await admin.close()
        assert.equal(refreshes, 1)
        assert.equal(await q('tbody button').count(), 0)
        console.log('browser: account lifecycle synchronized to independent viewer, legacy keys removed and stores empty')

        await click('群组')
        await q('.conv-item').first().click()
        await click('运行记录')
        await q('.grp-run-item').first().waitFor()
        assert.equal(await q('textarea:visible').count(), 0)
        assert((await q('.grp-run-item--blocked').count()) > 0)
        await q('.grp-run-item').filter({ hasText: '协议恢复完成' }).first().click()
        await q('.grp-steps-list').waitFor()
        const s = await q('.grp-steps-list').innerText()
        assert(s.includes('BAD_JSON') && s.includes('UNKNOWN_TOOL') && s.includes('{bad'))
        console.log('browser: viewer, blocked, rawResponse, error codes verified')
        await p.reload()
        await q('input[type=password]').waitFor()
        await signin('viewer')
        await click('群组')
        await q('.grp-msg-row').first().waitFor()
        await p.waitForFunction(() => !!(window as any).qaAuthed)
        await send('before-offline')
        await q('.grp-msg-bubble').filter({ hasText: 'before-offline' }).first().waitFor()
        await sleep(550)
        const lastSeq = await p.evaluate(() => (window as any).qaSeq)
        await p.context().setOffline(true)
        await p.evaluate(() => {
          ;(window as any).qaAuthed = false
          ;(window as any).qaWS.close()
        })
        await sleep(240)
        await call(g, { agentEnabled: false }, 'PATCH')
        const batch = Array.from({ length: 51 }, (_, i) => 'qa-offline-replay-' + i)
        for (const text of batch.slice(0, -1)) await call(g + '/simulate', { text })
        await stage(await send(batch.at(-1)!), 'sent')
        const snapshot = async () => (await call(g + '/messages?limit=200')).items as any[]
        await until(snapshot, ms => ms.filter(m => batch.includes(m.text)).length === batch.length)
        assert.equal(await q('.grp-msg-bubble').filter({ hasText: 'qa-offline-replay' }).count(), 0)
        const begin = Date.now()
        await p.context().setOffline(false)
        const msg = q('.grp-msg-bubble').filter({ hasText: 'qa-offline-replay' })
        await msg.nth(batch.length - 1).waitFor({ timeout: 3000 })
        const elapsed = Date.now() - begin
        assert(elapsed <= 3000)
        assert(await p.evaluate(() => (window as any).qaAuthed))
        const nextSeq = await p.evaluate(() => (window as any).qaSeq)
        assert(nextSeq > lastSeq)
        console.log('browser: replay ms', elapsed, 'seq', lastSeq, nextSeq)
        await sleep(700)
        assert.deepEqual((await msg.allTextContents()).sort(), [...batch].sort())
        // Reload with a real history cursor. Hold the older page until a live
        // arrival has rendered, then verify the two updates merged exactly once.
        await p.reload()
        await q('input[type=password]').waitFor()
        await signin('viewer')
        await click('群组')
        await q('.grp-msg-bubble').nth(49).waitFor()
        let release!: () => void
        const held = new Promise<void>(resolve => { release = resolve })
        const requested = p.waitForRequest('**/messages?before=*')
        await p.route('**/messages?before=*', async route => {
          const response = await route.fetch()
          await held
          await route.fulfill({ response })
        }, { times: 1 })
        await click('加载更早消息')
        try {
          await requested
          await call(g + '/simulate', { text: 'qa-live-during-page' })
          await q('.grp-msg-bubble').filter({ hasText: 'qa-live-during-page' }).waitFor()
        } finally {
          release()
        }
        await msg.nth(batch.length - 1).waitFor()
        assert.deepEqual((await msg.allTextContents()).sort(), [...batch].sort())
        assert.equal(await q('.grp-msg-bubble').filter({ hasText: 'qa-live-during-page' }).count(), 1)
        console.log('browser: all 51 replayed once, concurrent history + live arrival OK')
        await click('退出登录')
        await signin('admin')
        await click('群组')
        await click('定时序列')
        await click('预检序列')
        await p.getByText('启动前预检', { exact: true }).waitFor()
        const body = await q('body').innerText()
        assert(body.includes('缺少变量') && body.includes('room'))
        assert(await p.getByRole('button', { name: '确认启动' }).isDisabled())
        await click('返回修改')
        await click('关闭侧栏')
        const input = q('#chatTextarea')
        await input.fill('first draft')
        await q('.speaker-pill').nth(1).click()
        assert.equal(await input.inputValue(), '')
        await input.fill('second draft')
        await q('.speaker-pill').nth(0).click()
        assert.equal(await input.inputValue(), 'first draft')
        await click('＋ 建群')
        await click('下一步')
        await q('dialog input.text-input').fill('验收群')
        await q('[data-toggle-member]').first().click()
        await q('[data-toggle-member]').last().click()
        await click('下一步')
        await click('确认创建群组')
        await q('.chat-header-title').filter({ hasText: '验收群' }).waitFor()
        assert.equal(await input.inputValue(), '')
        assert.equal(await q('[aria-label="自动回复"]').getAttribute('aria-checked'), 'false')
        await input.fill('仅发验收群')
        await q('#sendMsgBtn').click()
        await q('.grp-msg-row').filter({ hasText: '已发出' }).waitFor()
        await click('定时序列')
        await q('.ksq-context-name').filter({ hasText: '验收群' }).waitFor()
        await q('.ksq input').first().fill('青山厅')
        await click('预检序列')
        await q('.ksq-values').filter({ hasText: '青山厅' }).first().waitFor()
        await click('确认启动')
        await q('.grp-msg-bubble').filter({ hasText: 'room 青山厅' }).first().waitFor({ timeout: 9000 })
        await q('.conv-item').nth(1).click()
        assert.equal(await input.inputValue(), 'first draft')
        assert.equal(await q('.drawer-pane').count(), 0)
        assert.equal(await q('.grp-msg-bubble').filter({ hasText: '仅发验收群' }).count(), 0)
        await q('.conv-item').first().click()
        await q('[aria-label="自动回复"]').click()
        await p.waitForFunction(
          () => document.querySelector('[aria-label="自动回复"]')?.getAttribute('aria-checked') === 'true',
        )
        await input.fill('服务号暂存')
        await click('模拟客户提问')
        assert.equal(await input.inputValue(), '')
        await input.fill('报价需要哪些资料？')
        await click('模拟提问')
        await q('.agent-bubble').filter({ hasText: '收到：报价需要哪些资料？' }).waitFor()
        await q('.speaker-pill').first().click()
        assert.equal(await input.inputValue(), '服务号暂存')
        await click('模拟来信')
        await click('审核无结果')
        await click('模拟外部来信')
        await q('#takeOver').waitFor()
        await q('#takeOver').click()
        assert.equal(await p.evaluate(() => document.activeElement?.id), 'chatTextarea')
        await input.fill('我来处理')
        await q('#sendMsgBtn').click()
        await q('#takeOver').waitFor({ state: 'hidden' })
        console.log(
          'browser: draft isolation, group creation, manual send, locked sequence target + successful live dispatch, blocked takeover OK',
        )
        await click('群详情')
        await click('全员退群')
        await click('确认全员退群')
        await q('.readonly-footer').waitFor()
        assert.equal(await q('#chatTextarea').count(), 0)
        console.log('browser: leave-all read-only OK')
        await p.route('**/api/auth/logout', r => r.fulfill({ status: 503, json:{error:{message:'offline'}} }))
        await click('退出登录')
        await p.getByText(/服务器未确认注销/).waitFor()
        await sleep(200)
        assert.equal(await p.evaluate(() => sessionStorage.getItem('token')), null)
        assert.deepEqual(uncaught, [])
        console.log('browser: local logout under HTTP 503 without unhandled rejections OK')
      } finally {
        await browser.close()
      }
    })
  await t.test(
    'two application processes share a single running agent and drain one pending batch after leader loss',
    async () => {
      const otherPort = port + 2
      const other = 'http://127.0.0.1:' + otherPort
      const standby = spawn(process.execPath, ['server/dev.ts'], {
        env: { ...env, PORT: String(otherPort) },
        stdio: 'inherit',
      })
      try {
        await until(
          () =>
            fetch(other + '/api/health')
              .then((r) => r.ok)
              .catch(() => false),
          Boolean,
        )
        await call(g, { agentEnabled: true }, 'PATCH')
        const count = (await runs()).length
        await call(g + '/simulate', { text: '[late-504] primary-handoff' })
        await until(
          async () => (await list()).find((m) => m.isOwn && m.text.includes('primary-handoff')),
          (m) => m?.deliveryStatus === 'unknown',
        )
        const first = (await runs())[0]
        assert.equal(first.status, 'running')
        for (const origin of [base, other]) {
          const response = await fetch(origin + '/api/' + g + '/simulate', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: 'queued-' + origin.slice(-5) }),
          })
          assert.equal(response.status, 202)
        }
        await until(
          list,
          (items) => items.filter((m) => !m.isOwn && m.text.startsWith('queued-')).length === 2,
        )
        assert.equal((await runs()).length, count + 1)
        const exited = once(app!, 'exit')
        app!.kill('SIGKILL')
        await exited
        async function readOther(path: string) {
          const res = await fetch(other + '/api/' + path, { headers: { Authorization: 'Bearer ' + token } })
          assert.equal(res.status, 200)
          return res.json() as Promise<any>
        }
        const final = await until(
          () => readOther(g + '/agent-runs'),
          (rows) => rows.length === count + 2 && !rows.some((r: any) => r.status === 'running'),
          12000,
        )
        assert.equal(final[1].id, first.id)
        assert.equal(final[1].status, 'finished')
        assert.equal(final[0].status, 'finished')
        const items = (await readOther(g + '/messages')).items
        assert.equal(items.filter((m: any) => m.isOwn && m.text.includes('primary-handoff')).length, 1)
        assert.equal(items.filter((m: any) => m.isOwn && m.text.includes('queued-')).length, 1)
      } finally {
        if (standby.exitCode === null && standby.signalCode === null) {
          const exit = once(standby, 'exit')
          standby.kill('SIGTERM')
          await exit
        }
      }
      await start()
    },
  )
  await call('auth/logout', {})
  await call('accounts', undefined, 'GET', 401)

  await t.test('C1 · media survives active runs and failed commits, then expires on startup', async (sub) => {
    await login('admin')
    await call(g, { agentEnabled: false }, 'PATCH')
    const text = '[media] retention'
    await call(g + '/simulate', { text })
    const attachment = async () => (await list()).find(m => m.text === text)
    const { localFilePath: path, msgId } = await until(attachment, m => !!m?.localFilePath)
    assert.equal(dirname(path), env.MEDIA_DIR)
    assert.equal(await readFile(path, 'utf8'), 'Sample attachment\n')
    await stop()

    // Run the sweeper in isolation against the same disposable schema, without a live agent.
    for (const name of ['PGOPTIONS', 'MEDIA_DIR', 'MEDIA_RETENTION_DAYS'] as const) {
      const previous = process.env[name]
      process.env[name] = env[name]
      sub.after(() => {
        if (previous === undefined) delete process.env[name]
        else process.env[name] = previous
      })
    }
    const { pool, read, tx } = await import('./store.ts')
    sub.after(async () => { await pool.end() })
    assert.equal((await pool.query('SELECT current_schema() AS name')).rows[0].name, schema)
    const { cleanupMedia } = await import('./media.ts')
    const persisted = () => read(s => Object.values<any>(s.messages).find(m => m.msgId === msgId))
    assert.equal((await persisted()).localFilePath, path)
    const old = new Date(Date.now() - 31 * 86400000)
    await utimes(path, old, old)
    await tx(s => { s.runs.guard = { id: 'guard', groupId: job.groupId, status: 'running' } })
    assert.equal(await cleanupMedia(), 0)
    assert.equal((await persisted()).localFilePath, path)
    assert.equal(await readFile(path, 'utf8'), 'Sample attachment\n')
    await tx(s => { delete s.runs.guard })

    // If detaching a reference cannot commit, unlink must not have happened.
    await pool.query('ALTER TABLE console_state ADD CONSTRAINT reject_cleanup CHECK (false) NOT VALID')
    try {
      await assert.rejects(cleanupMedia(), { code: '23514', constraint: 'reject_cleanup' })
      assert.equal((await persisted()).localFilePath, path)
      assert.equal(await readFile(path, 'utf8'), 'Sample attachment\n')
    } finally {
      await pool.query('ALTER TABLE console_state DROP CONSTRAINT reject_cleanup')
    }
    const namespace = await read(s => s.mediaNamespace)
    const orphan = join(env.MEDIA_DIR, 'kapibala-' + namespace + '-' + randomUUID() + '.media')
    await copyFile(path, orphan)
    await utimes(orphan, old, old)
    await start()
    await until(attachment, m => m?.localFilePath === null)
    assert.equal((await persisted()).mediaState, 'expired')
    for (const file of [path, orphan])
      await until(() => stat(file).catch((e: NodeJS.ErrnoException) => e.code), code => code === 'ENOENT')
  })

  if (process.env.RUN_E2E === '1')
    await t.test('Browser → loopback model adapter: timeout, concise retry, share checks and no repeat send', async (sub) => {
      const { createServer } = await import('node:http')
      const { service } = await import('./llm.ts')
      const { chromium } = await import('playwright-core')
      let step = 0, task = '', compact = false, verified = false
      const provider = createServer(async (req, res) => {
        let raw = ''
        for await (const chunk of req) raw += chunk
        const body = JSON.parse(raw)
        const turn = ++step
        const choose = (name: string, args: object) => res.end(JSON.stringify({
          choices: [{ message: { tool_calls: [{ id: randomUUID(), type: 'function',
            function: { name, arguments: JSON.stringify(args) } }] } }],
        }))
        if (turn === 1) return choose('get_recent_messages', { limit: 8 })
        if (task === 'research' && turn === 2) {
          // Deliberately stall the HTTP body beyond the real 11.5 s adapter budget.
          res.writeHead(200)
          res.write('{"choices":')
          return
        }
        const system = body.messages[0].content
        if (task === 'research' && turn === 3) {
          compact = system.includes('Retry compactly') && body.messages.at(-1).content.includes('TURN_TIMEOUT')
          return choose('send_message', { idempotency_key: 'one', text: '先验证留存，再扩大试点。缺少外部数据，结论仅供验证。' })
        }
        if (task === 'research' && turn === 4)
          return choose('send_message', { idempotency_key: 'another', text: 'unexpected second message' })
        if (task === 'sales' && turn === 2)
          return choose('send_message', { idempotency_key: 'calc', text: '甲占50%，乙占50%' })
        if (task === 'sales' && turn === 3) {
          verified = system.includes('"sharePercent":25') && body.messages.at(-1).content.includes('SHARE_MISMATCH')
          return choose('send_message', { idempotency_key: 'calc', text: '甲20元占25%，乙60元占75%，合计80元。' })
        }
        return choose('finish', { summary: '已提交，状态以回执为准' })
      })
      const address = (s: typeof provider) => 'http://127.0.0.1:' + (s.address() as {port:number}).port
      provider.listen(0,'127.0.0.1')
      sub.after(() => { provider.close(); provider.closeAllConnections() })
      await once(provider, 'listening')
      const adapter = service({ model:'fixture', key:'test-only', base:address(provider) })
      adapter.listen(0,'127.0.0.1')
      sub.after(() => { adapter.close(); adapter.closeAllConnections() })
      await once(adapter, 'listening')
      await stop()
      await start({ AGENT_URL:address(adapter), TURN_TIMEOUT_MS:'15000' })
      await login('admin')
      await call(g, { agentEnabled:true }, 'PATCH')
      const browser = await chromium.launch({ headless:true, executablePath:process.env.CHROMIUM_PATH || undefined })
      sub.after(async () => { await browser.close() })
      const page = await browser.newPage()
      page.setDefaultTimeout(6000)
      const click = (name: string) => page.getByRole('button',{name, exact:true}).first().click()
      await page.goto(base)
      await page.locator('input[autocomplete=username]').fill('admin')
      await page.locator('input[type=password]').fill('admin')
      await click('登录')
      await page.locator('.conv-item').filter({hasText:'[media] retention'}).first().click()
      await click('模拟客户提问')
      for (const [scenario,question,answer] of [
        ['research','调研一个新市场，列出用户需求、风险、对照实验和分阶段进入建议，区分事实和假设。','先验证留存'],
        ['sales','甲10元月销2，乙12元月销5，计算销售额和占比。','甲20元占25%'],
      ]) {
        task = scenario
        step = 0
        const before = (await runs())[0].id
        const latest = (await list())[0].msgId
        await page.locator('#chatTextarea').fill(question)
        const begin = Date.now()
        await click('模拟提问')
        const rows = await until(runs, rows => rows[0].id !== before && rows[0].status !== 'running', 23000)
        const run = await call('agent-runs/'+rows[0].id)
        assert.equal(run.status,'finished')
        const sends = run.steps.filter((s:any)=>s.name==='send_message')
        assert.equal(sends.length,1)
        assert.equal(sends[0].auditAttempts,1)
        assert.equal(run.steps.at(-1).name,'finish')
        assert.match(run.steps[1].resultSummary, task === 'research' ? /TURN_TIMEOUT/ : /SHARE_MISMATCH/)
        if (task === 'research') assert.match(run.steps[3].resultSummary,/ALREADY_SUBMITTED/)
        await stage(sends[0].clientMsgId,'sent')
        await page.locator('.agent-bubble').filter({hasText:answer}).waitFor()
        const messages = await list()
        assert.equal(messages.filter(m=>m.clientMsgId===sends[0].clientMsgId).length,1)
        assert.equal(messages.some(m=>m.text==='unexpected second message'||m.text==='甲占50%，乙占50%'),false)
        assert.notEqual(messages[0].msgId,latest)
        console.log('offline provider',task,'ms',Date.now()-begin,'turns',step,'audited and sent once')
      }
      assert(compact && verified)
      await call('auth/logout', {})
    })

  const accessKey = randomBytes(32).toString('hex')
  const solve = (question: string) => {
    const [a, b] = question.split(' + ').map(Number)
    return a + b
  }
  await t.test('Public mode · production assets, login-only verification, WebSocket and automatic tools', async () => {
    await stop()
    await start({
      NODE_ENV: 'production', DISABLE_DEFAULT_AUTH: '1', DEMO_ACCESS_KEY: accessKey, PUBLIC_BOT_GUARD: '1',
    })
    const home = await fetch(base)
    assert.equal(home.status, 200)
    assert.equal(await home.text(), await readFile(new URL('../dist/index.html', import.meta.url), 'utf8'))
    assert.deepEqual(await call('auth/config'), { accessKeyMode: true, botGuardEnabled: true, turnstileSiteKey: null })
    await call('accounts', undefined, 'GET', 401)
    token = ''
    const proof = async () => {
      const path = 'bot-guard/challenge'
      const puzzle = await call(path)
      return (await call(path, { token: puzzle.token, answer: solve(puzzle.question) })).token
    }
    const login = 'auth/login'
    const refused = await call(login, { accessKey }, 'POST', 403)
    assert.equal(refused.error.code, 'BOT_VERIFICATION_REQUIRED')
    await call(login, { username: 'admin', password: 'admin', botGuardToken: await proof() }, 'POST', 401)
    const credentials = { accessKey, botGuardToken: await proof() }
    token = (await call(login, credentials)).accessToken
    assert.equal((await call(login, credentials, 'POST', 403)).error.code, 'BOT_VERIFICATION_REQUIRED')
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws')
    try {
      const signal = AbortSignal.timeout(5000)
      await once(ws, 'open', { signal })
      const reply = once(ws, 'message', { signal })
      ws.send(JSON.stringify({ type: 'auth', accessToken: token }))
      const frame = JSON.parse(String((await reply)[0]))
      assert.equal(frame.type, 'auth')
      assert.equal(frame.success, true)
    } finally {
      ws.terminate()
    }
    await call(g, { agentEnabled: true }, 'PATCH')
    await stage(await send('public manual'), 'sent')
    const run = await simulate('public inbound')
    assert.equal(run.status, 'finished')
    assert.deepEqual(run.steps.filter((s: any) => s.kind === 'tool_use').map((s: any) => s.name),
      ['get_recent_messages', 'send_message'])
    await until(list, rows => rows.some(m => m.isOwn && m.text.includes('public inbound') && m.deliveryStatus === 'sent'))
    await call('auth/logout', {})
  })

  if (process.env.RUN_E2E === '1')
    await t.test('Public console · one login challenge covers chat and an automatic reply', async () => {
      const { chromium } = await import('playwright-core')
      const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined })
      try {
        const p = await browser.newPage()
        p.setDefaultTimeout(6000)
        let challenges = 0
        p.on('request', req => {
          if (req.method() === 'GET' && req.url().endsWith('/api/bot-guard/challenge')) challenges++
        })
        const click = (name: string) => p.getByRole('button', { name, exact: true }).click()
        await p.goto(base)
        await p.locator('input[type=password]').fill(accessKey)
        const question = (await p.locator('.guard-options span').innerText()).split(' =')[0]
        await click(String(solve(question)))
        await click('登录')
        await click('群组')
        await p.locator('.conv-item').filter({ hasText: 'public inbound' }).first().click()
        const compose = async (text: string) => {
          await p.locator('#chatTextarea').fill(text)
          await p.locator('#sendMsgBtn').click()
          await p.locator('.grp-msg-bubble').filter({ hasText: text }).first().waitFor()
        }
        await compose('manual from browser')
        await click('模拟客户提问')
        await compose('question from browser')
        await p.locator('.grp-msg-bubble').filter({ hasText: '收到：question from browser' }).waitFor()
        await click('运行记录')
        await p.locator('.grp-run-item').first().click()
        await p.locator('.grp-steps-list').waitFor()
        assert.equal(await p.locator('.guard-card').count(), 0)
        assert.equal(challenges, 1)
      } finally {
        await browser.close()
      }
    })
})
