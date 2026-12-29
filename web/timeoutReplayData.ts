export type ReplayScenarioId = 'A' | 'B' | 'C'

export type ReplayTone = 'info' | 'warn' | 'ok' | 'danger'

export type ReplayRecord = {
  scenario: ReplayScenarioId
  at: string
  ms: number
  clientMsgId: string
  action: string
  code: number | null
  errorCode?: string
  msgId?: string
  sentAt?: string
  attempts?: number
  notBeforeUTC?: string
  since504ms?: number
  accepted?: boolean
  eventId?: number
  posts: number
  queries: number
  landed: number
}

export type ReplayStepView = {
  index: number
  record: ReplayRecord
  tag: string
  tone: ReplayTone
  headline: string
  explanation: string
  demoDelayMs: number
  deltaLabel?: string
}

export type ReplayScenario = {
  id: ReplayScenarioId
  shortLabel: string
  title: string
  subtitle: string
  clientMsgId: string
  sequenceLabel: string
  conclusion: string
  boundaryNote: string
  totalRealMs: number
  finalPosts: number
  finalQueries: number
  finalLanded: number
  steps: ReplayStepView[]
}

export type ReplayState = {
  scenarioId: ReplayScenarioId
  stepIndex: number
  playing: boolean
}

export const REPLAY_META = {
  sha: '810bd8a',
  fullSha: '810bd8a58ad1a4a323903c0cb2766c60bbb4dd48',
  sourceDate: '2026-12-29',
  recordCount: 39,
  clock: 'performance.now() 实测毫秒',
  demoPaceNote: '演示节奏约 1.1s–1.6s/步（便于阅读），时间戳为 810bd8a 本地实测毫秒',
  environment: 'Node v24.24.0 / PostgreSQL 16 / 本地模拟 HTTP + SSE 网关 / 无在线模型',
  disclaimer: '离线静态回放：数据来自 810bd8a 版本本地模拟网关的 39 条脱敏实测日志，不是实时发信，不会写数据库、调用模型或访问外部网络。',
} as const

// 39 sanitized records exported verbatim from 03-脱敏实测日志.jsonl (commit 810bd8a)
export const RAW_REPLAY_RECORDS: readonly ReplayRecord[] = [
  // Scenario A (10 records): gateway persisted message, returned 504 -> waited 2169ms -> GET 200 -> no resend
  { scenario: 'A', at: '2026-12-29T04:04:56.558Z', ms: 6, clientMsgId: '726c12a0-8fb4-47f7-ae08-86cb196bc742', action: 'DB queued', code: null, posts: 0, queries: 0, landed: 0 },
  { scenario: 'A', at: '2026-12-29T04:04:56.659Z', ms: 106, clientMsgId: '726c12a0-8fb4-47f7-ae08-86cb196bc742', action: 'DB unknown', code: null, attempts: 1, posts: 0, queries: 0, landed: 0 },
  { scenario: 'A', at: '2026-12-29T04:04:56.659Z', ms: 107, clientMsgId: '726c12a0-8fb4-47f7-ae08-86cb196bc742', action: 'POST /send', code: null, posts: 1, queries: 0, landed: 0 },
  { scenario: 'A', at: '2026-12-29T04:04:56.769Z', ms: 217, clientMsgId: '726c12a0-8fb4-47f7-ae08-86cb196bc742', action: 'gateway.persist', code: null, msgId: 'demo-A-1', sentAt: '2026-12-29T04:04:56.769Z', posts: 1, queries: 0, landed: 1 },
  { scenario: 'A', at: '2026-12-29T04:04:56.769Z', ms: 217, clientMsgId: '726c12a0-8fb4-47f7-ae08-86cb196bc742', action: 'POST response', code: 504, errorCode: 'NETWORK_TIMEOUT', posts: 1, queries: 0, landed: 1 },
  { scenario: 'A', at: '2026-12-29T04:04:56.781Z', ms: 229, clientMsgId: '726c12a0-8fb4-47f7-ae08-86cb196bc742', action: 'DB retryNotBefore', code: null, notBeforeUTC: '2026-12-29T04:04:58.823Z', posts: 1, queries: 0, landed: 1 },
  { scenario: 'A', at: '2026-12-29T04:04:58.938Z', ms: 2385, clientMsgId: '726c12a0-8fb4-47f7-ae08-86cb196bc742', action: 'GET /messages/by-client-id', code: null, since504ms: 2169, posts: 1, queries: 1, landed: 1 },
  { scenario: 'A', at: '2026-12-29T04:04:59.019Z', ms: 2466, clientMsgId: '726c12a0-8fb4-47f7-ae08-86cb196bc742', action: 'GET response', code: 200, msgId: 'demo-A-1', sentAt: '2026-12-29T04:04:56.769Z', posts: 1, queries: 1, landed: 1 },
  { scenario: 'A', at: '2026-12-29T04:04:59.043Z', ms: 2491, clientMsgId: '726c12a0-8fb4-47f7-ae08-86cb196bc742', action: 'DB sent', code: null, attempts: 1, posts: 1, queries: 1, landed: 1 },
  { scenario: 'A', at: '2026-12-29T04:04:59.394Z', ms: 2842, clientMsgId: '726c12a0-8fb4-47f7-ae08-86cb196bc742', action: 'assert sent', code: null, posts: 1, queries: 1, landed: 1 },

  // Scenario B (17 records): gateway dropped message, returned 504 -> waited 2151ms -> GET 404 -> resend once with same clientMsgId -> 202 accepted -> SSE message_sent confirms
  { scenario: 'B', at: '2026-12-29T04:04:59.395Z', ms: 1, clientMsgId: 'bd3258de-1f62-4522-8549-1c46d98b0ab4', action: 'DB queued', code: null, posts: 0, queries: 0, landed: 0 },
  { scenario: 'B', at: '2026-12-29T04:04:59.531Z', ms: 137, clientMsgId: 'bd3258de-1f62-4522-8549-1c46d98b0ab4', action: 'POST /send', code: null, posts: 1, queries: 0, landed: 0 },
  { scenario: 'B', at: '2026-12-29T04:04:59.543Z', ms: 149, clientMsgId: 'bd3258de-1f62-4522-8549-1c46d98b0ab4', action: 'DB unknown', code: null, attempts: 1, posts: 1, queries: 0, landed: 0 },
  { scenario: 'B', at: '2026-12-29T04:04:59.642Z', ms: 248, clientMsgId: 'bd3258de-1f62-4522-8549-1c46d98b0ab4', action: 'gateway.no_effect', code: null, posts: 1, queries: 0, landed: 0 },
  { scenario: 'B', at: '2026-12-29T04:04:59.642Z', ms: 248, clientMsgId: 'bd3258de-1f62-4522-8549-1c46d98b0ab4', action: 'POST response', code: 504, errorCode: 'NETWORK_TIMEOUT', posts: 1, queries: 0, landed: 0 },
  { scenario: 'B', at: '2026-12-29T04:04:59.649Z', ms: 255, clientMsgId: 'bd3258de-1f62-4522-8549-1c46d98b0ab4', action: 'DB retryNotBefore', code: null, notBeforeUTC: '2026-12-29T04:05:01.693Z', posts: 1, queries: 0, landed: 0 },
  { scenario: 'B', at: '2026-12-29T04:05:01.793Z', ms: 2399, clientMsgId: 'bd3258de-1f62-4522-8549-1c46d98b0ab4', action: 'GET /messages/by-client-id', code: null, since504ms: 2151, posts: 1, queries: 1, landed: 0 },
  { scenario: 'B', at: '2026-12-29T04:05:01.873Z', ms: 2479, clientMsgId: 'bd3258de-1f62-4522-8549-1c46d98b0ab4', action: 'GET response', code: 404, errorCode: 'NOT_FOUND', posts: 1, queries: 1, landed: 0 },
  { scenario: 'B', at: '2026-12-29T04:05:01.886Z', ms: 2492, clientMsgId: 'bd3258de-1f62-4522-8549-1c46d98b0ab4', action: 'DB queued', code: null, attempts: 1, posts: 1, queries: 1, landed: 0 },
  { scenario: 'B', at: '2026-12-29T04:05:01.944Z', ms: 2551, clientMsgId: 'bd3258de-1f62-4522-8549-1c46d98b0ab4', action: 'POST /send', code: null, posts: 2, queries: 1, landed: 0 },
  { scenario: 'B', at: '2026-12-29T04:05:01.955Z', ms: 2561, clientMsgId: 'bd3258de-1f62-4522-8549-1c46d98b0ab4', action: 'DB unknown', code: null, attempts: 2, posts: 2, queries: 1, landed: 0 },
  { scenario: 'B', at: '2026-12-29T04:05:02.056Z', ms: 2662, clientMsgId: 'bd3258de-1f62-4522-8549-1c46d98b0ab4', action: 'POST response', code: 202, accepted: true, posts: 2, queries: 1, landed: 0 },
  { scenario: 'B', at: '2026-12-29T04:05:02.062Z', ms: 2669, clientMsgId: 'bd3258de-1f62-4522-8549-1c46d98b0ab4', action: 'DB accepted', code: null, attempts: 2, posts: 2, queries: 1, landed: 0 },
  { scenario: 'B', at: '2026-12-29T04:05:02.357Z', ms: 2964, clientMsgId: 'bd3258de-1f62-4522-8549-1c46d98b0ab4', action: 'gateway.persist', code: null, msgId: 'demo-B-1', sentAt: '2026-12-29T04:05:02.357Z', posts: 2, queries: 1, landed: 1 },
  { scenario: 'B', at: '2026-12-29T04:05:02.358Z', ms: 2964, clientMsgId: 'bd3258de-1f62-4522-8549-1c46d98b0ab4', action: 'SSE message_sent', code: null, eventId: 1, msgId: 'demo-B-1', posts: 2, queries: 1, landed: 1 },
  { scenario: 'B', at: '2026-12-29T04:05:02.364Z', ms: 2970, clientMsgId: 'bd3258de-1f62-4522-8549-1c46d98b0ab4', action: 'DB sent', code: null, attempts: 2, posts: 2, queries: 1, landed: 1 },
  { scenario: 'B', at: '2026-12-29T04:05:02.716Z', ms: 3323, clientMsgId: 'bd3258de-1f62-4522-8549-1c46d98b0ab4', action: 'assert sent', code: null, posts: 2, queries: 1, landed: 1 },

  // Scenario C (12 records): gateway persisted message, returned 504 -> 1st GET returns 503 -> wait 521ms -> 2nd GET returns 200 -> no resend
  { scenario: 'C', at: '2026-12-29T04:05:02.719Z', ms: 3, clientMsgId: 'd1a6feb4-d6d6-42f1-a9d0-c787e38ac52c', action: 'DB queued', code: null, posts: 0, queries: 0, landed: 0 },
  { scenario: 'C', at: '2026-12-29T04:05:02.851Z', ms: 134, clientMsgId: 'd1a6feb4-d6d6-42f1-a9d0-c787e38ac52c', action: 'POST /send', code: null, posts: 1, queries: 0, landed: 0 },
  { scenario: 'C', at: '2026-12-29T04:05:02.858Z', ms: 142, clientMsgId: 'd1a6feb4-d6d6-42f1-a9d0-c787e38ac52c', action: 'DB unknown', code: null, attempts: 1, posts: 1, queries: 0, landed: 0 },
  { scenario: 'C', at: '2026-12-29T04:05:02.962Z', ms: 245, clientMsgId: 'd1a6feb4-d6d6-42f1-a9d0-c787e38ac52c', action: 'gateway.persist', code: null, msgId: 'demo-C-1', sentAt: '2026-12-29T04:05:02.962Z', posts: 1, queries: 0, landed: 1 },
  { scenario: 'C', at: '2026-12-29T04:05:02.962Z', ms: 245, clientMsgId: 'd1a6feb4-d6d6-42f1-a9d0-c787e38ac52c', action: 'POST response', code: 504, errorCode: 'NETWORK_TIMEOUT', posts: 1, queries: 0, landed: 1 },
  { scenario: 'C', at: '2026-12-29T04:05:02.971Z', ms: 254, clientMsgId: 'd1a6feb4-d6d6-42f1-a9d0-c787e38ac52c', action: 'DB retryNotBefore', code: null, notBeforeUTC: '2026-12-29T04:05:05.015Z', posts: 1, queries: 0, landed: 1 },
  { scenario: 'C', at: '2026-12-29T04:05:05.105Z', ms: 2388, clientMsgId: 'd1a6feb4-d6d6-42f1-a9d0-c787e38ac52c', action: 'GET /messages/by-client-id', code: null, since504ms: 2143, posts: 1, queries: 1, landed: 1 },
  { scenario: 'C', at: '2026-12-29T04:05:05.185Z', ms: 2469, clientMsgId: 'd1a6feb4-d6d6-42f1-a9d0-c787e38ac52c', action: 'GET response', code: 503, errorCode: 'GATEWAY_UNAVAILABLE', posts: 1, queries: 1, landed: 1 },
  { scenario: 'C', at: '2026-12-29T04:05:05.706Z', ms: 2990, clientMsgId: 'd1a6feb4-d6d6-42f1-a9d0-c787e38ac52c', action: 'GET /messages/by-client-id', code: null, since504ms: 2745, posts: 1, queries: 2, landed: 1 },
  { scenario: 'C', at: '2026-12-29T04:05:05.788Z', ms: 3071, clientMsgId: 'd1a6feb4-d6d6-42f1-a9d0-c787e38ac52c', action: 'GET response', code: 200, msgId: 'demo-C-1', sentAt: '2026-12-29T04:05:02.962Z', posts: 1, queries: 2, landed: 1 },
  { scenario: 'C', at: '2026-12-29T04:05:05.801Z', ms: 3085, clientMsgId: 'd1a6feb4-d6d6-42f1-a9d0-c787e38ac52c', action: 'DB sent', code: null, attempts: 1, posts: 1, queries: 2, landed: 1 },
  { scenario: 'C', at: '2026-12-29T04:05:06.155Z', ms: 3438, clientMsgId: 'd1a6feb4-d6d6-42f1-a9d0-c787e38ac52c', action: 'assert sent', code: null, posts: 1, queries: 2, landed: 1 },
]

function describeRecord(r: ReplayRecord, allInScenario: ReplayRecord[]): Omit<ReplayStepView, 'index' | 'record'> {
  const shortId = r.clientMsgId.slice(0, 8)
  switch (r.action) {
    case 'DB queued':
      return r.posts > 0
        ? {
            tag: 'DB',
            tone: 'info',
            headline: '满窗 404 后原消息重新入队（queued）',
            explanation: `查回执确认在等待窗口后仍未落地，保持原 clientMsgId（${shortId}…）重新排队等待第 2 次发送，当前 attempts=${r.attempts ?? 1}。`,
            demoDelayMs: 1200,
          }
        : {
            tag: 'DB',
            tone: 'info',
            headline: '先写入发件箱（queued）',
            explanation: `在发起网络请求前先把消息与唯一 clientMsgId（${shortId}…）提交到 PostgreSQL 发件箱。`,
            demoDelayMs: 900,
          }
    case 'DB unknown':
      return {
        tag: 'DB',
        tone: 'warn',
        headline: `发送前记账为 unknown（第 ${r.attempts ?? 1} 次尝试）`,
        explanation: '发出非幂等 HTTP 请求前先落盘 unknown 与重试护栏，避免进程崩溃后丢失发送意图。',
        demoDelayMs: 950,
      }
    case 'POST /send':
      return r.posts === 1
        ? {
            tag: 'POST',
            tone: 'info',
            headline: `首次发送 POST /send · ${shortId}`,
            explanation: `携带 clientMsgId ${r.clientMsgId} 向模拟网关发起首次发送请求（累计发送 1 次）。`,
            demoDelayMs: 1200,
          }
        : {
            tag: 'POST',
            tone: 'warn',
            headline: `沿用同号补发一次 POST /send · ${shortId}`,
            explanation: `确认 404 可信后，严格沿用同一 clientMsgId 仅补发一次（累计发送变为 2 次，此时实际落地仍为 0）。`,
            demoDelayMs: 1500,
          }
    case 'gateway.persist':
      return {
        tag: '网关',
        tone: 'ok',
        headline: `模拟网关落盘消息 ${r.msgId ?? ''}`,
        explanation:
          r.scenario === 'B'
            ? `补发受理后，模拟网关完成后台落盘（${r.msgId}），此时实际落地数由 0 变为 1。`
            : `模拟网关在内部已完成保存（${r.msgId}），随后故意返回 504 并扣住 SSE，用来检验发送方查证逻辑。`,
        demoDelayMs: 1200,
      }
    case 'gateway.no_effect':
      return {
        tag: '网关',
        tone: 'warn',
        headline: '模拟网关本次未保存消息',
        explanation: '网关侧没有产生实际落地（landed=0），但发送方并不知道网关内部状态，仍必须先查回执。',
        demoDelayMs: 1100,
      }
    case 'POST response':
      if (r.code === 504) {
        return {
          tag: '504',
          tone: 'danger',
          headline: '收到 504 NETWORK_TIMEOUT（不立即重发）',
          explanation:
            r.scenario === 'B'
              ? '虽然网关实际未落地，但 504 只代表响应超时；发送方保持 unknown，等待 2,050ms 护栏窗口后再按原号查回执。'
              : '504 只说明响应超时，不能代表消息没发出去；发送方保持 unknown，等待 2,050ms 护栏窗口后再查原号回执。',
          demoDelayMs: 1500,
        }
      }
      return {
        tag: '202',
        tone: 'info',
        headline: '补发收到 202 Accepted（仅为受理，非最终确认）',
        explanation: 'HTTP 202 只表示网关已受理，此时 landed 仍为 0；系统把状态标为 accepted，继续等待后续 SSE 成功事件确认。',
        demoDelayMs: 1500,
      }
    case 'DB retryNotBefore':
      return {
        tag: 'DB',
        tone: 'warn',
        headline: '落盘查询与可信 404 护栏（+2,050 ms）',
        explanation: `记录 queryAfter 与 retryNotBefore（${r.notBeforeUTC ?? ''}），在窗口到期前不允许查询或把 404 当作补发依据。`,
        demoDelayMs: 1100,
      }
    case 'GET /messages/by-client-id': {
      const prev503 = allInScenario.find((item) => item.code === 503)
      const prev504 = allInScenario.find((item) => item.code === 504)
      const delta503 = r.queries === 2 && prev503 ? r.ms - prev503.ms : undefined
      const roundedDelta504 = prev504 ? r.ms - prev504.ms : undefined
      const roundingNote =
        roundedDelta504 !== undefined &&
        r.since504ms !== undefined &&
        roundedDelta504 !== r.since504ms
          ? `（保留原始日志：单点四舍五入差值 ${r.ms} − ${prev504!.ms} = ${roundedDelta504} ms，原始 since504ms 与 UTC 差值为 ${r.since504ms} ms，属 1 ms 舍入差）`
          : ''
      return delta503 !== undefined
        ? {
            tag: 'GET',
            tone: 'warn',
            headline: `503 后隔 ${delta503} ms 只重查，不重发`,
            explanation: `距上次 503 已等待 ${delta503} ms（距 504 共 ${r.since504ms ?? 0} ms），发起第 2 次 GET 查回执；发送请求数始终保持 1。`,
            demoDelayMs: 1600,
            deltaLabel: `503 后 +${delta503} ms`,
          }
        : {
            tag: 'GET',
            tone: 'info',
            headline: `等待 ${r.since504ms ?? 0} ms 后按原号查回执`,
            explanation: `满足 2,050 ms 等待窗口后（日志记录 since504ms=${r.since504ms ?? 0} ms${roundingNote}），按原 clientMsgId（${shortId}…）查询网关回执。`,
            demoDelayMs: 1500,
            deltaLabel:
              roundedDelta504 !== undefined && r.since504ms !== undefined && roundedDelta504 !== r.since504ms
                ? `since504 ${r.since504ms} ms (2385−217=${roundedDelta504})`
                : `504 后 +${r.since504ms ?? 0} ms`,
          }
    }
    case 'GET response':
      if (r.code === 200) {
        return {
          tag: '200',
          tone: 'ok',
          headline: `查回执返回 200（${r.msgId ?? ''}），确认已落地`,
          explanation: '拿到原消息的网关编号与发出时间，直接确认成功并停止重试，无需再次发送。',
          demoDelayMs: 1400,
        }
      }
      if (r.code === 404) {
        return {
          tag: '404',
          tone: 'warn',
          headline: '满窗后查回执返回 404 NOT_FOUND（可信未落地）',
          explanation: '因查询发起时间已超过 retryNotBefore 护栏（实测 2,151 ms），404 可作为补发依据，且 attempts < 2 允许同号补发一次。',
          demoDelayMs: 1500,
        }
      }
      return {
        tag: '503',
        tone: 'danger',
        headline: '查回执返回 503 GATEWAY_UNAVAILABLE（保持 unknown）',
        explanation: '查询服务暂时不可用不能证明消息未发送；数据库维持 unknown，只排期重查，严禁重发 POST /send。',
        demoDelayMs: 1500,
      }
    case 'DB accepted':
      return {
        tag: 'DB',
        tone: 'info',
        headline: '数据库记为 accepted（等待事件确认）',
        explanation: '202 响应只将消息标记为 accepted（attempts=2），仍以网关后续推送的 message_sent 事件为准。',
        demoDelayMs: 1200,
      }
    case 'SSE message_sent':
      return {
        tag: 'SSE',
        tone: 'ok',
        headline: `收到后续 SSE message_sent（${r.msgId ?? ''}）`,
        explanation: `事件流推送 eventId=${r.eventId ?? 1}，确认同号补发的消息已真正送达网关（累计发送 2 次、落地 1 条）。`,
        demoDelayMs: 1500,
      }
    case 'DB sent':
      return {
        tag: 'DB',
        tone: 'ok',
        headline: `数据库标记为 sent（attempts=${r.attempts ?? 1}）`,
        explanation: '完成状态落盘并广播消息更新事件，结束本次投递流程。',
        demoDelayMs: 1100,
      }
    case 'assert sent':
    default:
      return {
        tag: '校验',
        tone: 'ok',
        headline: `实测校验通过：同号最终落地 ${r.landed} 条`,
        explanation: `全流程使用同一 clientMsgId（${shortId}…），总计发送 ${r.posts} 次、查回执 ${r.queries} 次、模拟网关落地 ${r.landed} 条。`,
        demoDelayMs: 1600,
      }
  }
}

function buildScenario(
  id: ReplayScenarioId,
  meta: Omit<
    ReplayScenario,
    'id' | 'clientMsgId' | 'totalRealMs' | 'finalPosts' | 'finalQueries' | 'finalLanded' | 'steps'
  >,
): ReplayScenario {
  const rows = RAW_REPLAY_RECORDS.filter((r) => r.scenario === id)
  const last = rows[rows.length - 1]!
  return {
    id,
    ...meta,
    clientMsgId: rows[0]!.clientMsgId,
    totalRealMs: last.ms,
    finalPosts: last.posts,
    finalQueries: last.queries,
    finalLanded: last.landed,
    steps: rows.map((record, index) => ({
      index,
      record,
      ...describeRecord(record, rows),
    })),
  }
}

export const REPLAY_SCENARIOS: readonly ReplayScenario[] = [
  buildScenario('A', {
    shortLabel: '场景 A',
    title: '已到 504 · 查 200 不重发',
    subtitle: '网关已保存消息但返回 504，等待约 2,169 ms（单点毫秒差 2385−217=2168 ms，1 ms 舍入差）后查回执 200，确认 sent。',
    sequenceLabel: '504 → GET 200',
    conclusion: '只发 1 次、查 1 次、落地 1 条：查到即停，避免超时盲目重发造成重复消息。',
    boundaryNote: '依赖收到 504 后等待 2,050 ms 再查询；保留原始日志单点 ms 与 since504ms（1 ms 四舍五入差），未覆盖超出可见性窗口的极端延迟。',
  }),
  buildScenario('B', {
    shortLabel: '场景 B',
    title: '未到 504 · 等 2151ms 查 404 同号补发',
    subtitle: '首次发送未落地且返回 504，等待 2,151 ms 查回执 404 后沿用原号补发一次；202 仅为受理，后续 SSE 确认。',
    sequenceLabel: '504 → GET 404 → 202 → SSE',
    conclusion: '发 2 次、查 1 次、落地 1 条：仅可信 404 后补发 1 次，202 不当最终成功，由 SSE message_sent 确认。',
    boundaryNote: '仅在 queryStarted ≥ retryNotBefore 且 attempts < 2 时补发；补发上限为总计 2 次尝试。',
  }),
  buildScenario('C', {
    shortLabel: '场景 C',
    title: '查询 503 后 521ms 只重查',
    subtitle: '已落地返回 504，首次查回执遇到 503 保持 unknown，521 ms 后仅重试查询得到 200，全程不重发。',
    sequenceLabel: '504 → GET 503 → GET 200',
    conclusion: '只发 1 次、查 2 次、落地 1 条：查回执失败（503）不等于未送达，绝不退化为重发。',
    boundaryNote: '若查询接口持续不可用，消息会保持 unknown 并阻塞同账号后续队列，直至查证恢复。',
  }),
]

export function getReplayScenario(id: ReplayScenarioId): ReplayScenario {
  return REPLAY_SCENARIOS.find((s) => s.id === id) ?? REPLAY_SCENARIOS[0]!
}

export function initialReplayState(scenarioId: ReplayScenarioId = 'A'): ReplayState {
  return { scenarioId, stepIndex: 0, playing: false }
}

export function selectScenario(state: ReplayState, scenarioId: ReplayScenarioId): ReplayState {
  if (state.scenarioId === scenarioId) return state
  return { scenarioId, stepIndex: 0, playing: false }
}

export function stepNext(state: ReplayState): ReplayState {
  const maxIndex = getReplayScenario(state.scenarioId).steps.length - 1
  const nextIndex = Math.min(maxIndex, state.stepIndex + 1)
  return {
    ...state,
    stepIndex: nextIndex,
    playing: nextIndex >= maxIndex ? false : state.playing,
  }
}

export function stepPrev(state: ReplayState): ReplayState {
  return {
    ...state,
    stepIndex: Math.max(0, state.stepIndex - 1),
    playing: false,
  }
}

export function jumpToStep(state: ReplayState, index: number): ReplayState {
  const maxIndex = getReplayScenario(state.scenarioId).steps.length - 1
  return {
    ...state,
    stepIndex: Math.max(0, Math.min(maxIndex, index)),
    playing: false,
  }
}

export function togglePlay(state: ReplayState): ReplayState {
  const maxIndex = getReplayScenario(state.scenarioId).steps.length - 1
  if (state.playing) return { ...state, playing: false }
  if (state.stepIndex >= maxIndex) return { ...state, stepIndex: 0, playing: true }
  return { ...state, playing: true }
}

export function restartScenario(state: ReplayState): ReplayState {
  return { ...state, stepIndex: 0, playing: true }
}

export function isAtEnd(state: ReplayState): boolean {
  const maxIndex = getReplayScenario(state.scenarioId).steps.length - 1
  return state.stepIndex >= maxIndex
}
