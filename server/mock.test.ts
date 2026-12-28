import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { duplexPair } from 'node:stream'
import { test } from 'node:test'
import { tools } from './agent.ts'
import { startMock } from './mock.ts'

// Exercise Node's HTTP parser in memory. No network listener is opened.
test('local gateway, durable replay, fault injection and agent turns', { timeout: 5000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mock-gateway-'))
  const file = join(dir, 'state.json')
  let server: Server
  t.mock.method(Server.prototype, 'listen', function (this: Server, port: number, host: string, cb: () => void) {
    assert.equal(host, '127.0.0.1')
    assert.equal(port, 0)
    server = this
    cb()
    return this
  })
  let close = await startMock(0, file)
  t.after(() => {
    close()
    rmSync(dir, { recursive: true, force: true })
  })
  function request(path: string, data?: object) {
    const [client, socket] = duplexPair()
    server.emit('connection', socket)
    const body = data ? JSON.stringify(data) : ''
    const lines = [`${data ? 'POST' : 'GET'} ${path} HTTP/1.1`, 'Host: localhost', 'Connection: close',
      'Content-Length: ' + Buffer.byteLength(body), '', body]
    client.setEncoding('utf8')
    client.write(lines.join('\r\n'))
    return client
  }
  async function json(path: string, body?: object, status = 200) {
    const client = request(path, body)
    let raw = ''
    for await (const chunk of client) raw += chunk
    assert.equal(Number(raw.split(' ')[1]), status, raw)
    const payload = raw.slice(raw.indexOf('\r\n\r\n') + 4)
    return JSON.parse(payload.split('\r\n')[1] ?? payload)
  }
  function subscribe(since: number) {
    const client = request('/events?since=' + since)
    let raw = ''
    client.on('data', chunk => { raw += chunk })
    return async (count: number) => {
      const frames = () => Array.from(raw.matchAll(/id: (\d+)\nevent: (\w+)\ndata: (.+)\n\n/g))
      while (frames().length < count) await once(client, 'data')
      const events = frames().map(([, id, type, data]) => {
        const event = JSON.parse(data!)
        assert.equal(event.eventId, Number(id))
        assert.equal(event.type, type)
        return event
      })
      client.end()
      return events
    }
  }

  assert.equal((await json('/groups', { creatorAccountId: 'a' }, 409)).code, 'ACCOUNT_OFFLINE')
  const a = await json('/accounts/a/connect', {})
  const b = await json('/accounts/b/connect', {})
  const { groupId } = await json('/groups', { creatorAccountId: 'a' })
  const group = '/groups/' + groupId
  const { inviteLink } = await json(group + '/invite', {})
  const live = subscribe(0)
  await json(group + '/join', { accountId: 'b', inviteLink }, 202)
  assert.deepEqual(await json(group + '/members'), [a, b])
  await json(group + '/promote', { byAccountId: 'a', accountId: 'b' })
  const send = { accountId: 'b', clientMsgId: 'key', text: '[rate-limit]' }
  const receipt = group + '/messages/by-client-id/key'
  assert.equal((await json(group + '/send', send, 429)).code, 'RATE_LIMITED')
  await json(receipt, undefined, 404)
  await json(group + '/send', send, 202)
  const first = await json(receipt)
  await json(group + '/send', { ...send, text: '[duplicate]' }, 202)
  const second = await json(receipt)
  assert.equal(second.msgId, first.msgId, 'first message wins the by-client-id lookup')
  const events = await live(7)
  assert.deepEqual(events.map(e => e.eventId), [1, 2, 3, 4, 4, 5, 5])
  assert.equal(events[0].platformUserId, b.platformUserId)
  assert.equal(events[1].type, 'message_sent')
  assert.equal(events[2].msgId, first.msgId)

  const stalled = request(group + '/send', { ...send, text: '[timeout]' })
  const landed = await subscribe(5)(2)
  assert.notEqual(landed[0].msgId, first.msgId)
  assert.equal((await json(receipt)).msgId, first.msgId)
  stalled.end()
  await json(group + '/kick', { byAccountId: 'b', targetPlatformUserId: a.platformUserId })
  await json(group + '/leave', { accountId: 'b' })
  await json(group + '/simulate', { text: 'hello' }, 202)
  await json('/accounts/a/disconnect', {})
  close()
  close = await startMock(0, file)
  assert.deepEqual(await json(group + '/members'), [])
  assert.deepEqual(await json('/accounts/a/connect', {}), a)
  const replay = await subscribe(7)(3)
  assert.deepEqual(replay.map(e => e.type), ['member_left', 'member_left', 'message'])
  assert.equal(replay[2].text, 'hello')

  for (const text of ['你好', '[timeout]']) {
    const messages = [{ role: 'user', content: [{ type: 'text', text: JSON.stringify({ triggerMessages: [{ text }] }) }] }]
    async function turn() {
      await json('/agent/turn',{runId:'run',tools:[],messages},400)
      const response = await json('/agent/turn', { runId: 'run', tools, messages })
      messages.push({ role: 'assistant', content: response.content })
      return response
    }
    assert.equal((await turn()).content[0].name, 'get_recent_messages')
    const tool = (await turn()).content[0]
    assert.equal(tool.name, 'send_message')
    if (text === '[timeout]') assert.deepEqual((await turn()).content[0].input, tool.input)
    assert.equal((await turn()).stop_reason, 'end_turn')
  }
  assert.equal((await json('/agent/audit', { groupId, text: 'ok' })).verdict, 'pass')
  assert.equal((await json('/agent/audit', { groupId, text: '[audit-fail]' })).verdict, 'fail')
})
