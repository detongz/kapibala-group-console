import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tools } from './agent.ts'
import { service, functions, history, translate, audit } from './llm.ts'
import { once } from 'node:events'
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
