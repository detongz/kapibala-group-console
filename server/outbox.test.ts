import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

// Run the actual takeover and outbox on a deterministic clock. No sockets or DB.
test('takeover cannot treat an early 404 as proof that a lost POST had no effect', async t => {
  let now = 0
  t.mock.method(Date, 'now', () => now)
  const state: any = {
    accounts: { a: { status: 'online' } },
    groups: { g: { id: 'g', status: 'active', gatewayGroupId: 'gg', members: [{ accountId: 'a' }] } },
    messages: {}, sequenceRuns: {}, runs: {}, jobs: {},
  }
  const posts: string[] = []
  const effects = new Map<string, number>()
  let unavailable = false
  const io = {
    tx: async (fn: (s: any) => unknown) => fn(state),
    read: async (fn: (s: any) => unknown) => fn(structuredClone(state)),
    emit() {}, startMedia() {}, stream: async () => {},
    pool: { connect: async () => ({ on() {}, release() {}, query: async () => ({ rows: [{ ok: true }] }) }) },
    fail(status: number) { throw Object.assign(Error(), { status }) },
  }
  t.mock.method(globalThis, 'fetch', async (path: string, options: RequestInit) => {
    if (options.body) {
      const { clientMsgId, text } = JSON.parse(String(options.body))
      posts.push(clientMsgId)
      if (text === 'lost response') {
        // Gateway decides 504 at +1800ms and commits 1700ms later.
        effects.set(clientMsgId, 3500)
        return new Promise<Response>(() => {})
      }
      if (text === 'lost request' && posts.filter(id => id === clientMsgId).length === 1)
        return new Promise<Response>(() => {})
      return Response.json({}, { status: 504 })
    }
    if (unavailable) return Response.json({}, { status: 503 })
    const at = effects.get(path.split('/').at(-1)!)
    if (at === undefined || now < at) return Response.json({}, { status: 404 })
    return Response.json({ msgId: 'received', sentAt: new Date(at).toISOString() })
  })
  const key = crypto.randomUUID()
  Reflect.set(globalThis, key, io)
  const source = 'export const {' + Object.keys(io).join(',') + '}=globalThis[' + JSON.stringify(key) + ']'
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (['./store.ts', './media.ts', './events.ts'].includes(specifier))
        return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true }
      return next(specifier, context)
    },
  })
  t.after(() => { hooks.deregister(); Reflect.deleteProperty(globalThis, key) })
  process.env.GATEWAY_URL = process.env.AGENT_URL = 'http://unused.invalid'
  const { startRuntime } = await import('./runtime.ts')
  const { enqueue, tickOutbox } = await import('./outbox.ts')
  const tick = async (ms: number, run = tickOutbox) => {
    now = ms
    await run()
    await new Promise(resolve => setImmediate(resolve))
  }
  async function crash(text: string) {
    const path = './outbox.ts?' + crypto.randomUUID()
    const first = await import(path)
    const id = enqueue(state, 'g', 'a', text)
    await tick(now, first.tickOutbox)
    assert.equal(state.messages[id].deliveryStatus, 'unknown')
    now += 80
    const stop = await startRuntime()
    stop() // Drive the new leader manually, in 150ms ticks.
    return id
  }
  const id = await crash('lost response')
  for (let ms = now + 150; ms <= 4500; ms += 150) await tick(ms)
  assert.deepEqual(posts, [id])
  assert.equal(state.messages[id].deliveryStatus, 'sent')

  // A permanent 404 must not strand the queue. The replacement POST receives
  // a known 504; another definitive 404 then exhausts the one retry.
  const lost = await crash('lost request')
  for (let ms = now + 150; ms <= 20_000; ms += 150) await tick(ms)
  assert.deepEqual(posts, [id, lost, lost])
  assert.equal(state.messages[lost].failCode, 'NETWORK_TIMEOUT')

  // The known 504 deadline survives takeover. A 503 never authorizes a POST.
  const start = now
  const known = await crash('known 504')
  unavailable = true
  await tick(start + 2150)
  assert.equal(state.messages[known].deliveryStatus, 'unknown')
  assert.equal(posts.filter(k => k === known).length, 1)
  unavailable = false
  effects.set(known, start + 1500)
  await tick(start + 2600)
  assert.equal(state.messages[known].deliveryStatus, 'sent')
  assert.equal(posts.filter(k => k === known).length, 1)

  const missing = enqueue(state, 'g', 'a', 'known 504')
  const begin = now
  for (let ms = begin; ms <= begin + 4950; ms += 150) await tick(ms)
  assert.equal(state.messages[missing].failCode, 'NETWORK_TIMEOUT')
  assert.equal(posts.filter(k => k === missing).length, 2)
})
