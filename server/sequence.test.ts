import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { before, beforeEach, test } from 'node:test'

// Redirect only this test's sequence module to an isolated, JSON-roundtripped store.
let state: any
let writes = 0
let rejects = false
export async function read<T>(fn: (s: any) => T) { return fn(state) }
export async function tx<T>(fn: (s: any) => T) {
  const next = structuredClone(state)
  const result = fn(next)
  assert.ok(!(result instanceof Promise))
  writes++
  state = JSON.parse(JSON.stringify(next))
  return result
}
export function fail(status: number, code: string, extra?: object): never {
  throw Object.assign(new Error(code), { status, code, ...extra })
}
export function emit(s: any, type: string, payload: any) {
  s.events.push({ type, ...payload })
}
export function enqueue(s: any, groupId: string, accountId: string, text: string) {
  if (rejects) fail(409, 'OUTBOX_REJECTED')
  const clientMsgId = 'c' + (Object.keys(s.messages).length + 1)
  s.messages[clientMsgId] = { groupId, accountId, text, clientMsgId, deliveryStatus: 'accepted' }
  return clientMsgId
}

let route: typeof import('./sequence.ts').sequenceRoute
let tick: typeof import('./sequence.ts').tickSequences
async function loadScheduler() {
  const url = new URL('./sequence.ts', import.meta.url)
  url.searchParams.set('test', String(Math.random()))
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === url.href && ['./store.ts', './outbox.ts'].includes(specifier)) {
        return { url: import.meta.url, shortCircuit: true }
      }
      return next(specifier, context)
    },
  })
  try {
    const mod = await import(url.href)
    route = mod.sequenceRoute
    tick = mod.tickSequences
    if (state) mod.resumeSequences(state)
  } finally {
    hooks.deregister()
  }
}
before(loadScheduler)
beforeEach(() => {
  writes = 0
  rejects = false
  state = {
    groups: { g: { id: 'g', status: 'active', members: [] } },
    accounts: {}, sequences: {}, sequenceRuns: {}, events: [], messages: {},
  }
})
const runsPath = '/api/groups/g/sequence-runs'
function member(accountId: string, role: string, status = 'online') {
  state.groups.g.members.push({ accountId, role })
  state.accounts[accountId] = { id: accountId, status }
}
function template(texts: string[], roles: string[] = [], delays: number[] = []) {
  const steps = texts.map((text, i) => ({
    index: i + 1, accountRole: roles[i] ?? 'member', text, delaySeconds: delays[i] ?? 0,
  }))
  const result = route(state, 'POST', '/api/sequences', { name: ' 入群欢迎 ', steps })!
  assert.equal(result.status, 201)
  return result.body.id as string
}
function start(sequenceId: string, values = {}) {
  const result = route(state, 'POST', runsPath, { sequenceId, ...values })!
  assert.equal(result.status, 201)
  return result.body.runId as string
}
function detail(id: string) {
  return route(state, 'GET', '/api/sequence-runs/' + id, null)!.body
}

test('validate step order, role, content and delay, leave unrelated paths alone', () => {
  const step = { index: 1, accountRole: 'admin', text: '欢迎', delaySeconds: 0 }
  for (const invalid of [{ index: 2 }, { accountRole: 'creator' }, { text: ' ' }, { delaySeconds: -1 }]) {
    assert.throws(() => route(state, 'POST', '/api/sequences', { name: 'a', steps: [{ ...step, ...invalid }] }),
      { status: 422, stepIndex: 1 })
  }
  assert.deepEqual(route(state, 'GET', '/api/sequences', null)?.body, [])
  assert.equal(route(state, 'GET', '/api/groups', null), undefined)
  assert.throws(() => detail('constructor'), { status: 404 })
})

test('preflight reports every missing key once per step and prevents partial starts', () => {
  const sequenceId = template(['{hello}', '{name} {name} {day_2}', '{day_2}'])
  const request = { sequenceId, vars: { hello: '你好', name: '  ' }, stepVars: { 3: { name: 'z' } } }
  const preview = route(state, 'POST', runsPath + '/preflight', request)!.body
  assert.equal(preview.ok, false)
  assert.deepEqual(preview.errors, [
    { stepIndex: 2, key: 'name' }, { stepIndex: 2, key: 'day_2' }, { stepIndex: 3, key: 'day_2' },
  ])
  assert.throws(() => start(sequenceId, request),
    { status: 422, code: 'UNRESOLVED_PLACEHOLDER', stepIndex: 2, key: 'name' })
  assert.deepEqual(state.sequenceRuns, {})
  assert.deepEqual(state.events, [])
  assert.equal(state.groups.g.activeSequenceRunId, undefined)
})

test('defaults, inherited overrides, literal substitution and group exclusion', () => {
  const id = template(['{key}-{n1}', '常量', '{key} {n1}', '{key} {n1}'])
  const runId = start(id, {
    vars: { key: '你好', n1: 0 },
    stepVars: { 2: { key: '$&{n1}' }, 3: { key: '', n1: 'a' }, 4: { key: 'b', n1: null } },
  })
  const steps = detail(runId).steps
  assert.deepEqual(steps.map((step: any) => step.text), ['你好-0', '常量', '$&{n1} a', 'b a'])
  assert.equal(steps[0].varSources.n1, 'default')
  assert.equal(steps[2].varSources.key, 'step:2')
  assert.equal(steps[3].varSources.n1, 'step:3')
  assert.equal(steps[3].resolvedVars.key, 'b')
  assert.throws(() => start(id), { status: 409, code: 'SEQUENCE_ALREADY_RUNNING' })
  assert.equal(state.groups.g.activeSequenceRunId, runId)
  assert.deepEqual(state.events, [{ type: 'sequence_run', runId, groupId: 'g', status: 'running', currentStepIndex: 1 }])
})

test('one enqueue per step across overlapping ticks and reload, delays anchored to confirmation', async t => {
  const now = Date.now() + 10000
  t.mock.timers.enable({ apis: ['Date'], now })
  member('a', 'creator')
  member('z', 'admin')
  member('m2', 'member')
  member('m1', 'member')
  member('m0', 'member', 'rate_limited')
  const id = start(template(['1', '2', '3'], ['admin', 'member', 'admin'], [2, 5, 0]))
  await tick()
  assert.equal(writes, 0)
  t.mock.timers.tick(2000)
  await Promise.all([tick(), tick(), tick()])
  assert.equal(writes, 1)
  assert.equal(state.messages.c1.accountId, 'z')
  assert.equal(detail(id).steps[0].status, 'accepted')
  assert.equal(detail(id).steps[1].scheduledAt, null)
  t.mock.timers.tick(50000)
  await loadScheduler()
  await tick()
  assert.equal(writes, 1)
  const sent = Date.now() - 1000
  Object.assign(state.messages.c1, { deliveryStatus: 'sent', sentAt: new Date(sent).toISOString() })
  await tick()
  assert.equal(detail(id).steps[1].scheduledAt, new Date(Date.now() + 5000).toISOString())
  t.mock.timers.tick(4999)
  await tick()
  assert.equal(state.messages.c2, undefined)
  t.mock.timers.tick(1)
  await tick()
  assert.equal(state.messages.c2.accountId, 'm1')
  Object.assign(state.messages.c2, { deliveryStatus: 'sent', sentAt: new Date().toISOString() })
  state.accounts.z.status = 'rate_limited'
  await tick()
  await tick()
  assert.equal(state.messages.c3.accountId, 'a')
  Object.assign(state.messages.c3, { deliveryStatus: 'sent', sentAt: new Date().toISOString() })
  await tick()
  assert.equal(detail(id).status, 'finished')
  assert.equal(state.groups.g.activeSequenceRunId, null)
  assert.equal(state.events.at(-1).status, 'finished')
})

test('reload reschedules only the overdue step, skipped timestamp starts next delay', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  member('a', 'creator')
  const id = start(template(['1', '2', '3'], [], [1, 5, 5]))
  t.mock.timers.tick(60000)
  await loadScheduler()
  await tick()
  assert.equal(detail(id).steps[0].scheduledAt, new Date(Date.now() + 1000).toISOString())
  assert.equal(detail(id).steps[0].status, 'pending')
  t.mock.timers.tick(1000)
  await tick()
  const steps = detail(id).steps
  assert.equal(steps[0].scheduledAt, new Date().toISOString())
  assert.equal(steps[0].status, 'skipped')
  assert.equal(steps[0].sentAt, new Date().toISOString())
  assert.equal(steps[1].scheduledAt, new Date(Date.now() + 5000).toISOString())
  assert.equal(steps[2].scheduledAt, null)
  assert.deepEqual(state.messages, {})
  state.groups.g.status = 'unreachable'
  await tick()
  assert.equal(detail(id).status, 'stopped')
  assert.equal(state.groups.g.activeSequenceRunId, null)
})

test('outbox rejection and failed delivery release group and never advance', async () => {
  member('m', 'member')
  const id = template(['1', '2'])
  rejects = true
  const rejected = start(id)
  await tick()
  assert.equal(detail(rejected).status, 'failed')
  assert.equal(detail(rejected).steps[0].failCode, 'OUTBOX_REJECTED')
  rejects = false
  const runId = start(id)
  await tick()
  Object.assign(state.messages.c1, { deliveryStatus: 'failed', failCode: 'SEND_FAILED' })
  await tick()
  assert.equal(detail(runId).status, 'failed')
  assert.equal(detail(runId).steps[0].failCode, 'SEND_FAILED')
  assert.equal(detail(runId).steps[1].scheduledAt, null)
  assert.equal(state.groups.g.activeSequenceRunId, null)
})

test('different groups run independently, history stays scoped and inactive groups cannot start', async () => {
  member('m', 'member')
  state.groups.h = { id: 'h', status: 'active', members: [] }
  const id = template(['进度 {constructor} {__proto__}'])
  const values = { vars: { constructor: '甲', ['__proto__']: '乙' } }
  const g = start(id, values)
  const otherPath = '/api/groups/h/sequence-runs'
  const h = route(state, 'POST', otherPath, { sequenceId: id, ...values })!.body.runId
  await tick()
  assert.equal(state.messages.c1.text, '进度 甲 乙')
  assert.equal(detail(g).status, 'running')
  assert.equal(detail(h).status, 'finished')
  assert.equal(detail(h).steps[0].status, 'skipped')
  const history = route(state, 'GET', otherPath, null)!.body
  assert.equal(history.length, 1)
  assert.equal(history[0].id, h)
  state.groups.h.status = 'left'
  assert.throws(() => route(state, 'POST', otherPath, { sequenceId: id, ...values }),
    { status: 409, code: 'GROUP_NOT_ACTIVE' })
})
