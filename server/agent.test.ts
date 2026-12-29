import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

// Import a fresh leader against a JSON-only store. No service or real outbox is used.
async function fixture(t: import('node:test').TestContext) {
  const group: any = {
    id: 'g',
    gatewayGroupId: 'gg',
    agentEnabled: true,
    autoKickEnabled: true,
    status: 'active',
    members: [
      { accountId: 'a', role: 'member', platformUserId: 'one' },
      { accountId: 'b', role: 'admin', platformUserId: 'two' },
    ],
  }
  let state: any = {
    groups: { g: group },
    accounts: { a: { status: 'online' }, b: { status: 'online' } },
    messages: {},
    runs: {},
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
    async read(fn: (s: any) => any) {
      return fn(state)
    },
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
  t.after(() => {
    Reflect.deleteProperty(globalThis, key)
  })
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
    try {
      return await import(url)
    } finally {
      hooks.deregister()
    }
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
    const msg = {
      groupId: 'g',
      text,
      msgId: String(n),
      senderPlatformUserId: 'other',
      sentAt: new Date(1000 * n).toISOString(),
    }
    state.messages[n] = msg
    leader.trigger(state, state.groups.g, msg)
  }
  message(1)
  return {
    message,
    calls,
    responses,
    events,
    group,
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

test('overlapping ticks make one turn and drain new messages in chronological order', async (t) => {
  const f = await fixture(t)
  f.message(3)
  f.message(2)
  f.responses['turn'] = { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] }
  await Promise.all([f.tick(), f.tick(), f.tick()])
  assert.equal(f.calls['turn']?.length, 1)
  assert.deepEqual(f.events, ['running', 'finished', 'running'])
  const prompt = JSON.parse(f.run().messages[0].content[0].text)
  assert.deepEqual(
    prompt.triggerMessages.map((m: any) => m.msgId),
    ['2', '3'],
  )
})

test('a repeated key survives leader restart and skips the second audit and enqueue', async (t) => {
  const f = await fixture(t)
  const input = { text: 'hi', idempotency_key: 'one' }
  f.tool('send_message', input)
  await f.tick()
  await f.restart()
  f.tool('send_message', input)
  await f.tick()
  assert.equal(f.sent(), 1)
  assert.equal(f.run().steps[0].auditAttempts, 1)
  assert.equal(f.run().steps[1].auditAttempts, 0)
  assert.equal(f.run().steps[1].reused, true)
  assert.equal(f.run().steps[1].clientMsgId, f.run().steps[0].clientMsgId)
  assert.equal(f.calls['audit']?.length, 1)
  assert.deepEqual(JSON.parse(f.run().messages.at(-1).content[0].content), {
    clientMsgId: 'client-1',
    deliveryStatus: 'accepted',
  })
})

test('audit fails closed after three inconclusive responses', async (t) => {
  const f = await fixture(t)
  f.responses['audit'] = { verdict: 'unknown' }
  f.tool('send_message', { text: 'test', idempotency_key: 'key' })
  await f.tick()
  assert.equal(f.calls['audit']?.length, 3)
  assert.equal(f.sent(), 0)
  assert.equal(f.run().endReason, 'audit_blocked')
})

test('kick timeout uses the member list without another POST', async (t) => {
  const f = await fixture(t)
  f.responses['kick'] = new DOMException('timeout', 'TimeoutError')
  f.responses['members'] = { members: [] }
  f.tool('kick_user', { platform_user_id: 'other', reason: 'spam' })
  await f.tick()
  assert.deepEqual(f.calls['kick'], [{ byAccountId: 'b', targetPlatformUserId: 'other' }])
  assert.equal(f.calls['members']?.length, 1)
  assert.equal(f.run().steps[0].isError, false)
})

test('protocol errors distinguish invalid calls, duplicate IDs and malformed JSON', async (t) => {
  const f = await fixture(t)
  f.tool('send_message', {}, 'same')
  await f.tick()
  await f.tick()
  f.responses['turn'] = '{bad'
  await f.tick()
  assert.deepEqual(
    f.run().steps.map((step: any) => step.errorCode),
    ['INVALID_INPUT', 'DUPLICATE_TOOL_USE_ID', 'BAD_JSON'],
  )
  assert.equal(f.run().endReason, 'protocol_errors')
  assert.equal(f.run().messages[2].content[0].type, 'tool_result')
  assert.equal(f.run().messages[3].content[0].type, 'text')
})

test('recent messages include new arrivals and keep valid JSON under 8 KiB', async (t) => {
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

test('turn budget is exhausted after twelve tools', async (t) => {
  const f = await fixture(t)
  for (let n = 0; n < 12; n++) {
    f.tool('get_recent_messages', { limit: 1 })
    await f.tick()
  }
  assert.equal(f.run().endReason, 'budget_exhausted')
  assert.equal(f.group.activeAgentRunId, null)
})

test('disabled groups stop before further model calls', async (t) => {
  const f = await fixture(t)
  f.group.agentEnabled = false
  await f.tick()
  assert.equal(f.run().endReason, 'cancelled')
  assert.equal(f.calls['turn'], undefined)
})

test('a persisted exhausted clock is enforced on restart', async (t) => {
  const f = await fixture(t)
  f.run().elapsedMs = 60_000
  await f.restart()
  await f.tick()
  assert.equal(f.run().endReason, 'wall_clock')
  assert.equal(f.calls['turn'], undefined)
})

for (const phase of ['turn', 'audit']) {
  test('checkpoint a slow ' + phase + ' across a crash without charging downtime', async t => {
    let now = 0
    t.mock.method(performance, 'now', () => now)
    const f = await fixture(t)
    f.run().elapsedMs = 47_000
    const original = globalThis.fetch
    // Discard the first leader while it is still waiting for the model.
    let inFlight = false
    t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
      if (!url.endsWith('/' + phase)) return original(url, options)
      if (!inFlight) {
        inFlight = true
        return new Promise<Response>(() => {})
      }
      now += 5000
      return original(url, options)
    })
    f.tool('send_message', { text: 'no late send', idempotency_key: 'one' })
    void f.tick()
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(inFlight)
    for (let i = 0; i < 20; i++) {
      now += 500
      await f.tick()
    }
    const id = f.run().id
    now += 3_600_000
    await f.restart()
    f.tool('finish', { summary: 'too late' })
    await f.tick()
    assert.equal(f.run().id, id)
    assert.equal(f.run().elapsedMs, 62_000)
    assert.equal(f.run().endReason, 'wall_clock')
    assert.equal(f.sent(), 0)
    if (phase === 'audit') {
      assert.equal(f.run().steps.length, 1)
      assert.equal(f.run().steps[0].auditAttempts, 2)
    }
  })
}

test('four required tools, same run, capped history and explicit finish receipt', async (t) => {
  const f = await fixture(t)
  for (let i = 2; i <= 52; i++) f.message(i)
  f.tool('get_recent_messages', { limit: 100000 })
  await f.tick()
  const first = f.calls.turn[0]
  assert.deepEqual(
    first.tools.map((v: any) => v.name),
    ['get_recent_messages', 'send_message', 'kick_user', 'finish'],
  )
  for (const { input_schema: s } of first.tools) assert.deepEqual(s.required, Object.keys(s.properties))
  const content = JSON.parse(f.run().messages.at(-1).content[0].content)
  assert.equal(content.messages.length, 50)
  assert.equal(content.messages[0].msgId, '3')
  assert.equal(content.messages[49].isOwn, false)
  assert.equal(content.truncated, true)
  const old = f.run()
  f.tool('finish', { summary: 'done' })
  await f.tick()
  assert.equal(old.summary, 'done')
  assert.equal(old.endReason, 'final')
  assert.equal(old.steps.at(-1).resultSummary, '{"ok":true}')
  assert.equal(f.calls.turn[1].runId, first.runId)
  assert.equal(f.sent(), 0)
})

test('rejected audit does not consume the key, retry requires pass', async (t) => {
  const f = await fixture(t)
  const input = { text: 'hello', idempotency_key: 'try-again' }
  f.responses.audit = { verdict: 'fail' }
  f.tool('send_message', input)
  await f.tick()
  assert.equal(f.sent(), 0)
  assert.equal(f.run().steps[0].errorCode, 'AUDIT_REJECTED')
  f.responses.audit = { verdict: 'pass' }
  f.tool('send_message', input)
  await f.tick()
  assert.equal(f.calls.audit.length, 2)
  assert.equal(f.sent(), 1)
})
test('kick checks policy, role, exact audit body, and preserves gateway errors', async (t) => {
  const f = await fixture(t)
  const input = { platform_user_id: 'guest', reason: 'spam' }
  f.group.autoKickEnabled = false
  f.tool('kick_user', input)
  await f.tick()
  assert.equal(f.run().steps[0].errorCode, 'POLICY_DENIED')
  f.group.autoKickEnabled = true
  f.group.members[1].role = 'member'
  f.tool('kick_user', input)
  await f.tick()
  assert.equal(f.run().steps[1].errorCode, 'NO_AVAILABLE_ACCOUNT')
  assert.equal(f.calls.kick?.length ?? 0, 0)
  f.group.members[1].role = 'admin'
  for (const code of ['OWNER_LEFT', 'NO_PERMISSION']) {
    f.responses.kick = { code, error: true, kicked: false }
    f.tool('kick_user', input)
    await f.tick()
    assert.equal(f.run().steps.at(-1).errorCode, code)
  }
  assert.equal(f.calls.audit[0].text, JSON.stringify({ action: 'kick', ...input }))
  assert.equal(f.calls.kick[0].byAccountId, 'b')
})
test('malformed turns are recorded, never executed', async (t) => {
  const f = await fixture(t)
  for (const body of [
    '```json\n{}\n```',
    { stop_reason: 'end_turn', content: [{}, {}] },
    { stop_reason: 'tool_use', content: [{ type: 'text', text: 'no' }] },
  ]) {
    f.responses.turn = body
    await f.tick()
  }
  assert.deepEqual(
    f.run().steps.map((s: any) => s.errorCode),
    ['BAD_JSON', 'BAD_JSON', 'BAD_JSON'],
  )
  assert.equal(f.run().endReason, 'protocol_errors')
  assert.equal(f.sent(), 0)
})

test('timeouts are user protocol errors and do not append a tool', async (t) => {
  const f = await fixture(t)
  f.responses.turn = new DOMException('timeout', 'TimeoutError')
  await f.tick()
  assert.equal(f.run().steps[0].errorCode, 'TURN_TIMEOUT')
  assert.equal(f.run().messages.at(-1).role, 'user')
  assert.match(f.run().messages.at(-1).content[0].text, /^PROTOCOL_ERROR TURN_TIMEOUT:/)
  assert.equal(f.sent(), 0)
})
test('unrecognized audit replies block after three tries in one step', async (t) => {
  for (const value of ['{bad', {}, { verdict: 'allow' }]) {
    const f = await fixture(t)
    f.responses.audit = value
    f.tool('send_message', { text: 'hello', idempotency_key: 'k' })
    await f.tick()
    assert.equal(f.sent(), 0)
    assert.equal(f.calls.audit.length, 3)
    assert.equal(f.run().steps.length, 1)
    assert.equal(f.run().endReason, 'audit_blocked')
  }
})

test('recovery verifies a removal even if membership was temporarily unavailable', async (t) => {
  const f = await fixture(t)
  f.tool('kick_user', { platform_user_id: 'other', reason: 'test' })
  f.responses.kick = '{invalid'
  f.responses.members = { members: [{}] }
  await f.tick()
  assert.equal(f.run().pending.kickStarted, true)
  await f.restart()
  f.run().pending.confirmAfter = 0
  f.responses.members = []
  await f.tick()
  assert.equal(f.calls.kick.length, 1)
  assert.equal(f.calls.audit.length, 1)
  assert.equal(f.calls.members.length, 2)
  assert.equal(f.run().pending, null)
  assert.equal(f.run().steps.at(-1).isError, false)
})

test('audit request lost on third attempt never results in a fourth call', async (t) => {
  const f = await fixture(t)
  f.tool('send_message', { text: 'hello', idempotency_key: 'a' })
  f.responses.audit = { verdict: 'unknown' }
  // Capture the committed state as the third request leaves the process.
  const fetchMock = globalThis.fetch
  let saved: any
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url.endsWith('/audit') && f.calls.audit?.length === 2) saved = structuredClone(f.run())
    return fetchMock(url, options)
  })
  await f.tick()
  assert.equal(saved.pending.auditAttempts, 3)
  Object.assign(f.run(), saved)
  f.group.activeAgentRunId = saved.id
  await f.restart()
  await f.tick()
  assert.equal(f.run().status, 'blocked')
  assert.equal(f.calls.audit.length, 3)
  assert.equal(f.sent(), 0)
})

test('a new tool ID targeting an already removed member returns the prior effect in the same run', async (t) => {
  const f = await fixture(t)
  const target = { platform_user_id: 'guest', reason: 'test' }
  f.responses.kick = { kicked: true }
  f.tool('kick_user', target)
  await f.tick()
  await f.restart()
  f.tool('kick_user', target)
  await f.tick()
  assert.equal(f.calls.kick.length, 1)
  assert.equal(f.calls.audit.length, 1)
  assert.equal(f.run().steps[1].reused, true)
  assert.equal(f.run().steps[1].executionState, 'completed')
  assert.deepEqual(JSON.parse(f.run().messages.at(-1).content[0].content), { kicked: true })
})

test('agent classifies 504 TURN_TIMEOUT distinctly from 502 OUTPUT_TRUNCATED, MODEL_UNAVAILABLE and malformed JSON', async (t) => {
  const f = await fixture(t)
  const queue = [
    new Response(JSON.stringify({ code: 'TURN_TIMEOUT' }), { status: 504 }),
    new Response(JSON.stringify({ code: 'OUTPUT_TRUNCATED' }), { status: 502 }),
    new Response(JSON.stringify({ code: 'MODEL_UNAVAILABLE' }), { status: 502 }),
  ]
  t.mock.method(globalThis, 'fetch', async () => queue.shift()!)
  await f.tick()
  await f.tick()
  await f.tick()
  assert.deepEqual(
    f.run().steps.map((s: any) => s.errorCode),
    ['TURN_TIMEOUT', 'BAD_JSON', 'BAD_JSON'],
  )
  assert.match(f.run().steps[0].resultSummary, /TURN_TIMEOUT: Turn timed out/)
  assert.match(f.run().steps[1].resultSummary, /HTTP 502 \(OUTPUT_TRUNCATED\)/)
  assert.match(f.run().steps[2].resultSummary, /HTTP 502 \(MODEL_UNAVAILABLE\)/)
  assert.equal(f.run().endReason, 'protocol_errors')
  assert.equal(f.sent(), 0)
})

test('timeout retry receives concise guidance, shortens reply, and avoids duplicate sends on idempotency retry', async (t) => {
  const f = await fixture(t)
  const seenTurnPayloads: any[] = []
  let turnNo = 0
  const originalFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (!url.endsWith('/turn')) return originalFetch(url, options)
    const payload = JSON.parse(String(options.body))
    seenTurnPayloads.push(payload)
    turnNo++
    if (turnNo === 1) {
      return new Response(
        JSON.stringify({
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'tu_hist', name: 'get_recent_messages', input: { limit: 8 } }],
        }),
      )
    }
    if (turnNo === 2) {
      // Simulate long reply exceeding per-turn timeout.
      return new Response(JSON.stringify({ code: 'TURN_TIMEOUT' }), { status: 504 })
    }
    if (turnNo === 3) {
      // Retry must see the prior TURN_TIMEOUT user message with concise guidance.
      const lastMsg = payload.messages.at(-1)
      assert.equal(lastMsg.role, 'user')
      assert.match(lastMsg.content[0].text, /PROTOCOL_ERROR TURN_TIMEOUT:.*shorter/i)
      return new Response(
        JSON.stringify({
          stop_reason: 'tool_use',
          content: [
            {
              type: 'tool_use',
              id: 'tu_send_1',
              name: 'send_message',
              input: { text: '简明回复：已确认要点。', idempotency_key: 'k-short-1' },
            },
          ],
        }),
      )
    }
    if (turnNo === 4) {
      // Even if the model re-issues send_message with the same key, no duplicate send occurs.
      return new Response(
        JSON.stringify({
          stop_reason: 'tool_use',
          content: [
            {
              type: 'tool_use',
              id: 'tu_send_2',
              name: 'send_message',
              input: { text: '简明回复：已确认要点。', idempotency_key: 'k-short-1' },
            },
          ],
        }),
      )
    }
    return new Response(
      JSON.stringify({
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'tu_fin', name: 'finish', input: { summary: '已简明回复并送达。' } }],
      }),
    )
  })
  for (let i = 0; i < 5; i++) await f.tick()
  assert.equal(seenTurnPayloads.length, 5)
  assert.equal(seenTurnPayloads[2].messages.length, seenTurnPayloads[1].messages.length + 1)
  assert.equal(f.sent(), 1)
  assert.equal(f.calls['audit']?.length, 1)
  assert.equal(f.run().steps[1].errorCode, 'TURN_TIMEOUT')
  assert.equal(f.run().steps[2].clientMsgId, 'client-1')
  assert.equal(f.run().steps[3].reused, true)
  assert.equal(f.run().status, 'finished')
  assert.equal(f.run().endReason, 'final')
})

test('three consecutive TURN_TIMEOUT responses still fail with protocol_errors and zero sends', async (t) => {
  const f = await fixture(t)
  t.mock.method(globalThis, 'fetch', async () =>
    new Response(JSON.stringify({ code: 'TURN_TIMEOUT' }), { status: 504 }),
  )
  await f.tick()
  await f.tick()
  await f.tick()
  assert.deepEqual(
    f.run().steps.map((s: any) => s.errorCode),
    ['TURN_TIMEOUT', 'TURN_TIMEOUT', 'TURN_TIMEOUT'],
  )
  assert.equal(f.run().status, 'failed')
  assert.equal(f.run().endReason, 'protocol_errors')
  assert.equal(f.sent(), 0)
})
