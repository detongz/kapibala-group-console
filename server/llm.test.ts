import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tools } from './agent.ts'
import { service, functions, history, translate, audit, modelConfig } from './llm.ts'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
const first = {
  role: 'user',
  content: [{ type: 'text', text: JSON.stringify({ triggerMessages: [{ text: '[LLM] hello' }] }) }],
}
test('only declared functions, one decision, with matching result ID', () => {
  assert.throws(() => functions(tools.slice(0, 3)), /TOOLS_INVALID/)
  assert.throws(() => translate({ tool_calls: [{}, {}] }))
  assert.throws(() =>
    history([
      first,
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'missing', content: '{}' }] },
    ]),
  )
  assert.equal(audit({ text: '{"action":"kick"}', groupId: 'test' }).verdict, 'fail')
})
test('consent filter forwards opted-in questions, never ordinary messages or earlier fixtures', () => {
  const messages = [
    first,
    {
      role: 'assistant',
      content: [{ type: 'tool_use', name: 'get_recent_messages', id: 'a', input: { limit: 8 } }],
    },
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'a',
          content: JSON.stringify({
            messages: [
              { text: '[LLM] blue' },
              { text: 'private' },
              { isOwn: true, text: '[LLM] staff' },
              { text: 'ordinary message' },
            ],
          }),
        },
      ],
    },
  ]
  const result = history(messages, true)
  assert.deepEqual(JSON.parse(result.at(-1).content).messages, [{ text: 'blue' }])
  assert.equal(result.at(-1).tool_call_id, 'a')
})
test('independent HTTP service round-trips native tool calls with an offline model fixture', async () => {
  const received: any[] = []
  const provider = createServer(async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    received.push(JSON.parse(raw))
    const message =
      received.length === 1
        ? {
            tool_calls: [
              {
                type: 'function',
                id: 'x',
                function: { name: 'get_recent_messages', arguments: '{"limit":4}' },
              },
            ],
          }
        : { content: 'done' }
    res.end(JSON.stringify({ choices: [{ message }] }))
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const addr = (s: any) => 'http://127.0.0.1:' + s.address().port
  const server = service({ base: addr(provider), key: 'test-only', model: 'fixture' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const post = async (path: string, data: any) =>
      fetch(addr(server) + '/agent/' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      })
    const input = { runId: 'a', tools, messages: [first] }
    assert.equal((await post('turn', { ...input, tools: [] })).status, 400)
    const out: any = await (await post('turn', input)).json()
    assert.equal(out.content[0].name, 'get_recent_messages')
    assert.equal(received[0].tools.length, 4)
    const again: any = await (
      await post('turn', {
        ...input,
        messages: [
          first,
          { role: 'assistant', content: out.content },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: '{}' }] },
        ],
      })
    ).json()
    assert.equal(again.stop_reason, 'end_turn')
    assert.equal(received[1].messages.at(-1).tool_call_id, 'x')
    assert.equal(((await (await post('audit', { groupId: 'g', text: 'ok' })).json()) as any).verdict, 'pass')
  } finally {
    server.close()
    provider.close()
  }
})

test('Anthropic Messages preserves tool IDs and returns one decision through a prefixed endpoint', async (t) => {
  const use = { type: 'tool_use', name: 'get_recent_messages', id: 'toolu_local', input: { limit: 4 } }
  const text = (text: string) => ({ type: 'text', text })
  const received: any[] = []
  const replies = [
    { stop_reason: 'tool_use', content: [text('Checking'), use] },
    { stop_reason: 'end_turn', content: [text('One'), text('Two')] },
    { stop_reason: 'tool_use', content: [use, { ...use, id: 'second' }] },
    { stop_reason: 'max_tokens', content: [text('Incomplete')] },
  ]
  const provider = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    received.push({ method: req.method, path: req.url, headers: req.headers, body: JSON.parse(raw) })
    const reply = replies.shift()
    if (!reply) res.writeHead(503)
    res.end(JSON.stringify(reply ?? { error: 'private upstream details' }))
  })
  provider.listen(0, '127.0.0.1')
  t.after(() => { provider.close() })
  await once(provider, 'listening')
  const addr = (s: any) => 'http://127.0.0.1:' + s.address().port
  const cfg = modelConfig({
    ANTHROPIC_BASE_URL: addr(provider) + '/coding/v1/',
    ANTHROPIC_API_KEY: randomUUID(),
    ANTHROPIC_MODEL: 'fixture',
  })
  assert.equal(cfg.provider, 'anthropic')
  const server = service(cfg)
  server.listen(0, '127.0.0.1')
  t.after(() => { server.close() })
  await once(server, 'listening')
  async function turn(messages: object[], status = 200) {
    const res = await fetch(addr(server) + '/agent/turn', {
      method: 'POST',
      body: JSON.stringify({ runId: 'local', tools, messages }),
    })
    assert.equal(res.status, status)
    return res.json()
  }
  assert.deepEqual(await turn([first]), { stop_reason: 'tool_use', content: [use] })
  const { method, path, headers, body } = received[0]
  assert.equal(method, 'POST')
  assert.equal(path, '/coding/v1/messages')
  assert.equal(headers['anthropic-version'], '2023-06-01')
  assert.equal(headers['x-api-key'], cfg.key)
  assert.equal(headers['content-type'], 'application/json')
  assert.equal(headers.authorization, undefined)
  assert.equal(body.model, 'fixture')
  assert.ok(body.system.length)
  assert.deepEqual(body.tools, tools)
  assert.deepEqual(body.messages, [first])
  const history = (id: string) => [
    first,
    { role: 'assistant', content: [use] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: '{}', is_error: true }] },
  ]
  assert.deepEqual(await turn(history('wrong'), 400), { code: 'INVALID_MESSAGES' })
  assert.equal(received.length, 1)
  assert.deepEqual(await turn(history(use.id)), { stop_reason: 'end_turn', content: [text('One\nTwo')] })
  assert.deepEqual(received[1].body.messages, history(use.id))
  for (const scenario of ['multiple calls', 'truncation', 'upstream 503'])
    assert.deepEqual(await turn([first], 502), { code: 'MODEL_UNAVAILABLE' }, scenario)
  assert.equal(received.length, 5)
})

test('upstream model timeout returns 504 TURN_TIMEOUT instead of 502 MODEL_UNAVAILABLE', async (t) => {
  const timers: NodeJS.Timeout[] = []
  const provider = createServer((_req, res) => {
    const timer = setTimeout(() => {
      if (!res.writableEnded) res.end(JSON.stringify({ choices: [{ message: { content: 'too late' } }] }))
    }, 300)
    timers.push(timer)
  })
  provider.listen(0, '127.0.0.1')
  t.after(() => {
    for (const timer of timers) clearTimeout(timer)
    provider.close()
  })
  await once(provider, 'listening')
  const addr = (s: any) => 'http://127.0.0.1:' + s.address().port
  const server = service({ base: addr(provider), key: 'test-only', model: 'fixture', timeoutMs: 40 })
  server.listen(0, '127.0.0.1')
  t.after(() => { server.close() })
  await once(server, 'listening')
  const res = await fetch(addr(server) + '/agent/turn', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ runId: 'slow-long-task', tools, messages: [first] }),
  })
  assert.equal(res.status, 504)
  assert.deepEqual(await res.json(), { code: 'TURN_TIMEOUT' })
})
