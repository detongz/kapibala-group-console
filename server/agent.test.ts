import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

// Import a fresh leader against a JSON-only store. No service or real outbox is used.
async function fixture(t: import('node:test').TestContext) {
  const group: any = {
    id: 'g', gatewayGroupId: 'gg', agentEnabled: true, autoKickEnabled: true, status: 'active',
    members: [
      { accountId: 'a', role: 'member', platformUserId: 'one' },
      { accountId: 'b', role: 'admin', platformUserId: 'two' },
    ],
  }
  let state: any = {
    groups: { g: group }, accounts: { a: { status: 'online' }, b: { status: 'online' } },
    messages: {}, runs: {},
  }
  const events: string[] = []
  const calls: Record<string, any[]> = {}
  const responses: Record<string, unknown> = { audit: { verdict: 'pass' } }
  let sent = 0
  const store = {
    async tx(fn: (s: any) => any) {
      const result = fn(state)
      assert.ok(!(result instanceof Promise))
      return result
    },
    async read(fn: (s: any) => any) { return fn(state) },
    emit(_s: any, type: string, payload: any) {
      assert.equal(type, 'agent_run')
      events.push(payload.status)
    },
    enqueue(s: any, groupId: string, accountId: string, text: string) {
      const clientMsgId = 'client-' + ++sent
      s.messages[clientMsgId] = { groupId, accountId, text, clientMsgId, deliveryStatus: 'accepted' }
      return clientMsgId
    },
  }
  const key = 'agent-test-' + crypto.randomUUID()
  Reflect.set(globalThis, key, store)
  t.after(() => { Reflect.deleteProperty(globalThis, key) })
  const source = 'export const {tx,read,emit,enqueue}=globalThis[' + JSON.stringify(key) + ']'
  async function load(): Promise<typeof import('./agent.ts')> {
    const url = new URL('./agent.ts?' + crypto.randomUUID(), import.meta.url).href
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        if (context.parentURL === url && ['./store.ts', './outbox.ts'].includes(specifier)) {
          return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true }
        }
        return next(specifier, context)
      },
    })
    try { return await import(url) } finally { hooks.deregister() }
  }
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const op = url.split('/').at(-1)!
    calls[op] ??= []
    calls[op].push(options.body ? JSON.parse(String(options.body)) : null)
    const data = responses[op]
    if (data instanceof Error) throw data
    return new Response(typeof data === 'string' ? data : JSON.stringify(data))
  })
  let leader = await load()
  function message(n: number, text = 'msg ' + n) {
    const msg = { groupId: 'g', text, msgId: String(n), senderPlatformUserId: 'other',
      sentAt: new Date(1000 * n).toISOString() }
    state.messages[n] = msg
    leader.trigger(state, state.groups.g, msg)
  }
  message(1)
  return {
    message, calls, responses, events, group,
    run: () => (Object.values(state.runs) as any[]).at(-1),
    tick: () => leader.tickAgents(),
    sent: () => sent,
    async restart() {
      state = JSON.parse(JSON.stringify(state))
      leader = await load()
    },
    tool(name: string, input: unknown, id: string = crypto.randomUUID()) {
      responses['turn'] = { stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] }
    },
  }
}

test('overlapping ticks make one turn and drain new messages in chronological order', async t => {
  const f = await fixture(t)
  f.message(3)
  f.message(2)
  f.responses['turn'] = { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] }
  await Promise.all([f.tick(), f.tick(), f.tick()])
  assert.equal(f.calls['turn']?.length, 1)
  assert.deepEqual(f.events, ['running', 'finished', 'running'])
  const prompt = JSON.parse(f.run().messages[0].content[0].text)
  assert.deepEqual(prompt.triggerMessages.map((m: any) => m.msgId), ['2', '3'])
})

test('a repeated key survives leader restart and skips the second audit and enqueue', async t => {
  const f = await fixture(t)
  const input = { text: 'hi', idempotency_key: 'one' }
  f.tool('send_message', input)
  await f.tick()
  await f.restart()
  f.tool('send_message', input)
  await f.tick()
  assert.equal(f.sent(), 1)
  assert.equal(f.calls['audit']?.length, 1)
  assert.deepEqual(JSON.parse(f.run().messages.at(-1).content[0].content),
    { clientMsgId: 'client-1', deliveryStatus: 'accepted' })
})

test('audit fails closed after three inconclusive responses', async t => {
  const f = await fixture(t)
  f.responses['audit'] = { verdict: 'unknown' }
  f.tool('send_message', { text: 'test', idempotency_key: 'key' })
  await f.tick()
  assert.equal(f.calls['audit']?.length, 3)
  assert.equal(f.sent(), 0)
  assert.equal(f.run().endReason, 'audit_blocked')
})

test('kick timeout uses the member list without another POST', async t => {
  const f = await fixture(t)
  f.responses['kick'] = new DOMException('timeout', 'TimeoutError')
  f.responses['members'] = { members: [] }
  f.tool('kick_user', { platform_user_id: 'other', reason: 'spam' })
  await f.tick()
  assert.deepEqual(f.calls['kick'], [{ byAccountId: 'b', targetPlatformUserId: 'other' }])
  assert.equal(f.calls['members']?.length, 1)
  assert.equal(f.run().steps[0].isError, false)
})

test('protocol errors distinguish invalid calls, duplicate IDs and malformed JSON', async t => {
  const f = await fixture(t)
  f.tool('send_message', {}, 'same')
  await f.tick()
  await f.tick()
  f.responses['turn'] = '{bad'
  await f.tick()
  assert.deepEqual(f.run().steps.map((step: any) => step.errorCode),
    ['INVALID_INPUT', 'DUPLICATE_TOOL_USE_ID', 'BAD_JSON'])
  assert.equal(f.run().endReason, 'protocol_errors')
  assert.equal(f.run().messages[2].content[0].type, 'tool_result')
  assert.equal(f.run().messages[3].content[0].type, 'text')
})

test('recent messages include new arrivals and keep valid JSON under 8 KiB', async t => {
  const f = await fixture(t)
  for (let i = 2; i <= 60; i++) f.message(i, '猫'.repeat(700))
  f.tool('get_recent_messages', { limit: 50 })
  await f.tick()
  const result = f.run().messages.at(-1).content[0].content
  assert.ok(Buffer.byteLength(result) <= 8192)
  const { truncated, messages } = JSON.parse(result)
  assert.equal(truncated, true)
  assert.equal(messages.at(-1).msgId, '60')
  assert.equal(messages.at(-1).text.length, 500)
  assert.equal(messages.at(-2).msgId, '59')
})

test('turn budget is exhausted after twelve tools', async t => {
  const f = await fixture(t)
  for (let n = 0; n < 12; n++) {
    f.tool('get_recent_messages', { limit: 1 })
    await f.tick()
  }
  assert.equal(f.run().endReason, 'budget_exhausted')
  assert.equal(f.group.activeAgentRunId, null)
})

test('disabled groups stop before further model calls', async t => {
  const f = await fixture(t)
  f.group.agentEnabled = false
  await f.tick()
  assert.equal(f.run().endReason, 'cancelled')
  assert.equal(f.calls['turn'], undefined)
})

test('a persisted exhausted clock is enforced on restart', async t => {
  const f = await fixture(t)
  f.run().elapsedMs = 60_000
  await f.restart()
  await f.tick()
  assert.equal(f.run().endReason, 'wall_clock')
  assert.equal(f.calls['turn'], undefined)
})
