import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { test } from 'node:test'
import { clockProbe } from './probe.ts'

test('development probe', async t => {
  const now = new Date('2026-01-01T00:00:00Z')
  let calls = 0
  const server = createServer(clockProbe(async () => {
    if (++calls > 1) throw Error('private connection details')
    return now
  }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close() })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const url = 'http://127.0.0.1:' + addr.port + '/_dev/clock'
  await t.test('rejects writes and unknown paths without querying', async () => {
    assert.equal((await fetch(url, { method: 'POST' })).status, 405)
    assert.equal((await fetch(url + '/unknown')).status, 404)
    assert.equal(calls, 0)
  })
  await t.test('returns database time without caching', async () => {
    const result = await fetch(url)
    assert.equal(result.status, 200)
    assert.equal(result.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await result.json(), { time: now.toISOString() })
  })
  await t.test('keeps database failures private', async () => {
    const result = await fetch(url)
    assert.equal(result.status, 503)
    assert.deepEqual(await result.json(), { time: null })
  })
})
