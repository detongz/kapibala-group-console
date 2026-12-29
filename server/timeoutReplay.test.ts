import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  RAW_REPLAY_RECORDS,
  REPLAY_META,
  REPLAY_SCENARIOS,
  getReplayScenario,
  initialReplayState,
  isAtEnd,
  jumpToStep,
  restartScenario,
  selectScenario,
  stepNext,
  stepPrev,
  togglePlay,
} from '../web/timeoutReplayData.ts'

test('timeout replay static dataset preserves all 39 sanitized 810bd8a records', () => {
  assert.equal(REPLAY_META.sha, '810bd8a')
  assert.equal(REPLAY_META.recordCount, 39)
  assert.equal(RAW_REPLAY_RECORDS.length, 39)
  assert.equal(REPLAY_SCENARIOS.length, 3)

  const a = getReplayScenario('A')
  const b = getReplayScenario('B')
  const c = getReplayScenario('C')
  assert.equal(a.steps.length, 10)
  assert.equal(b.steps.length, 17)
  assert.equal(c.steps.length, 12)
  assert.equal(a.steps.length + b.steps.length + c.steps.length, 39)

  for (const sc of [a, b, c]) {
    const ids = new Set(sc.steps.map((s) => s.record.clientMsgId))
    assert.equal(ids.size, 1, `scenario ${sc.id} must use a single clientMsgId`)
    assert.equal(sc.finalLanded, 1, `scenario ${sc.id} must land exactly 1 message`)
  }
})

test('scenario A, B, C key timings, HTTP codes, and counters match measured log', () => {
  // Scenario A: landed 504 -> GET 200 -> no resend (1 post, 1 query, 1 landed)
  const a = getReplayScenario('A')
  assert.equal(a.clientMsgId, '726c12a0-8fb4-47f7-ae08-86cb196bc742')
  assert.equal(a.finalPosts, 1)
  assert.equal(a.finalQueries, 1)
  assert.equal(a.finalLanded, 1)
  const a504 = a.steps.find((s) => s.record.action === 'POST response' && s.record.code === 504)
  const aGet = a.steps.find((s) => s.record.action === 'GET /messages/by-client-id')
  assert.ok(a504 && aGet)
  assert.equal(a504.record.ms, 217)
  assert.equal(aGet.record.ms, 2385)
  assert.equal(aGet.record.ms - a504.record.ms, 2168)
  assert.equal(Date.parse(aGet.record.at) - Date.parse(a504.record.at), 2169)
  assert.equal(aGet.record.since504ms, 2169)
  assert.ok(aGet.explanation.includes('2385') && aGet.explanation.includes('2168') && aGet.explanation.includes('2169'))
  assert.ok(a.steps.some((s) => s.record.action === 'GET response' && s.record.code === 200))

  // Scenario B: not landed 504 -> wait 2151ms -> GET 404 -> resend once -> 202 accepted -> SSE confirms
  const b = getReplayScenario('B')
  assert.equal(b.clientMsgId, 'bd3258de-1f62-4522-8549-1c46d98b0ab4')
  assert.equal(b.finalPosts, 2)
  assert.equal(b.finalQueries, 1)
  assert.equal(b.finalLanded, 1)
  const bGet = b.steps.find((s) => s.record.action === 'GET /messages/by-client-id')
  assert.equal(bGet?.record.since504ms, 2151)
  const b202 = b.steps.find((s) => s.record.action === 'POST response' && s.record.code === 202)
  assert.ok(b202)
  assert.equal(b202.record.accepted, true)
  assert.equal(b202.record.landed, 0, '202 is only acceptance, not landed yet')
  const bSse = b.steps.find((s) => s.record.action === 'SSE message_sent')
  assert.ok(bSse && bSse.index > b202.index)
  assert.equal(bSse.record.landed, 1)

  // Scenario C: GET 503 -> wait 521ms -> retry GET only (1 post, 2 queries, 1 landed)
  const c = getReplayScenario('C')
  assert.equal(c.clientMsgId, 'd1a6feb4-d6d6-42f1-a9d0-c787e38ac52c')
  assert.equal(c.finalPosts, 1)
  assert.equal(c.finalQueries, 2)
  assert.equal(c.finalLanded, 1)
  const c503 = c.steps.find((s) => s.record.action === 'GET response' && s.record.code === 503)
  const cGet2 = c.steps.find((s) => s.record.action === 'GET /messages/by-client-id' && s.record.queries === 2)
  assert.ok(c503 && cGet2)
  assert.equal(cGet2.record.ms - c503.record.ms, 521)
  assert.equal(cGet2.record.posts, 1)
  assert.equal(cGet2.deltaLabel, '503 后 +521 ms')
})

test('replay state transitions support switch, play/pause, step, and restart cleanly', () => {
  let st = initialReplayState('A')
  assert.deepEqual(st, { scenarioId: 'A', stepIndex: 0, playing: false })
  assert.equal(isAtEnd(st), false)

  st = togglePlay(st)
  assert.equal(st.playing, true)

  st = stepNext(st)
  assert.equal(st.stepIndex, 1)
  assert.equal(st.playing, true)

  // Switching scenario resets index to 0 and stops playback
  st = selectScenario(st, 'B')
  assert.deepEqual(st, { scenarioId: 'B', stepIndex: 0, playing: false })

  // Stepping to end stops auto-play
  const lastB = getReplayScenario('B').steps.length - 1
  st = togglePlay(jumpToStep(st, lastB - 1))
  assert.equal(st.playing, true)
  st = stepNext(st)
  assert.equal(st.stepIndex, lastB)
  assert.equal(st.playing, false)
  assert.equal(isAtEnd(st), true)

  // Toggle play at end restarts from step 0
  st = togglePlay(st)
  assert.deepEqual(st, { scenarioId: 'B', stepIndex: 0, playing: true })

  // Step prev pauses and clamps at 0
  st = stepPrev(st)
  assert.deepEqual(st, { scenarioId: 'B', stepIndex: 0, playing: false })

  // Restart resets to 0 and plays
  st = jumpToStep(st, 5)
  st = restartScenario(st)
  assert.deepEqual(st, { scenarioId: 'B', stepIndex: 0, playing: true })
})

test('timeout replay component and data perform no network, storage, or external navigation side effects', () => {
  const dataSrc = readFileSync(new URL('../web/timeoutReplayData.ts', import.meta.url), 'utf8')
  const compSrc = readFileSync(new URL('../web/TimeoutReplay.tsx', import.meta.url), 'utf8')
  for (const [name, src] of [
    ['web/timeoutReplayData.ts', dataSrc],
    ['web/TimeoutReplay.tsx', compSrc],
  ] as const) {
    assert.equal(/\bfetch\s*\(/.test(src), false, `${name} must not call fetch()`)
    assert.equal(/\bWebSocket\b/.test(src), false, `${name} must not open WebSocket`)
    assert.equal(/\b(localStorage|sessionStorage)\b/.test(src), false, `${name} must not mutate storage`)
    assert.equal(/https?:\/\//.test(src), false, `${name} must not link to external URLs`)
    assert.equal(/\/api\//.test(src), false, `${name} must not call backend /api routes`)
  }
})
