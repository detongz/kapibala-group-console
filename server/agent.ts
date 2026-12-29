import { randomUUID } from 'node:crypto'
import { enqueue } from './outbox.ts'
import { emit, read, tx } from './store.ts'

const WALL = 60_000
const MAX_TURNS = 12
const RESULT_BYTES = 8192
export const tools = [
  tool('get_recent_messages', 'Read recent messages in chronological order.', {
    limit: { type: 'integer', minimum: 1, maximum: 50 },
  }),
  tool('send_message', 'Send a message once per idempotency key within this run.', {
    text: { type: 'string' }, idempotency_key: { type: 'string' },
  }),
  tool('kick_user', 'Remove a user from this group when policy permits.', {
    platform_user_id: { type: 'string' }, reason: { type: 'string' },
  }),
  tool('finish', 'End this run with a summary.', { summary: { type: 'string' } }),
]

function tool(name: string, description: string, properties: Record<string, object>) {
  return {
    name, description,
    input_schema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
  }
}

type TriggerMessage = {
  msgId: string
  senderPlatformUserId: string
  text: string
  sentAt: string
}
type Step = {
  executionState?: string
  auditAttempts?: number
  clientMsgId?: string
  reused?: boolean
  kind: 'tool_use' | 'final' | 'protocol_error'
  toolUseId: string | null
  name: string | null
  input: any
  resultSummary: string
  isError: boolean
  errorCode: string | null
  auditVerdict: string | null
  rawResponse: string
}
type Pending = {
  auditAttempts: number
  clientMsgId?: string
  kickStarted?: boolean
  confirmAfter?: number
}
type Run = {
  id: string
  groupId: string
  status: 'running' | 'finished' | 'failed' | 'blocked' | 'cancelled'
  endReason: string | null
  summary: string
  steps: Step[]
  messages: any[]
  pending: Pending | null
  sends: { key: string, clientMsgId: string }[]
  protocolErrors: number
  elapsedMs: number
  startedAt: string
  endedAt: string | null
}
type Result = Record<string, unknown> & { code?: string, kicked?: boolean }
type ResponseData = { raw: string, data?: any, status?: number, timedOut?: boolean }

function clipBytes(value: string, limit: number) {
  const bytes = Buffer.from(value)
  if (bytes.length <= limit) return value
  let end = limit
  while ((bytes[end]! & 0xc0) === 0x80) end--
  return bytes.toString('utf8', 0, end)
}

function clip(value: string, length: number) {
  return Array.from(value).slice(0, length).join('')
}

function project({ msgId, senderPlatformUserId, text, sentAt }: TriggerMessage) {
  return { msgId, senderPlatformUserId, text, sentAt }
}

function chronological(a: TriggerMessage, b: TriggerMessage) {
  return Date.parse(a.sentAt) - Date.parse(b.sentAt)
}

function userText(text: string) {
  return { role: 'user', content: [{ type: 'text', text }] }
}

function notify(s: any, { id, groupId, status, endReason }: Run) {
  emit(s, 'agent_run', { runId: id, groupId, status, endReason })
}

function enabled(group: any) {
  return group?.agentEnabled && group.status === 'active'
}

function start(s: any, group: any, batch: TriggerMessage[]) {
  const initial = {
    groupId: group.id,
    triggerMessages: batch.sort(chronological),
    policy: { autoKickEnabled: !!group.autoKickEnabled },
    ownPlatformUserIds: group.members.filter((m: any) => m.accountId).map((m: any) => m.platformUserId),
  }
  const run: Run = {
    id: randomUUID(), groupId: group.id, status: 'running', endReason: null, summary: '',
    steps: [], messages: [userText(JSON.stringify(initial))], pending: null, sends: [],
    protocolErrors: 0, elapsedMs: 0, startedAt: new Date().toISOString(), endedAt: null,
  }
  s.runs[run.id] = run
  clocks.set(run.id, { at: performance.now(), elapsed: 0 })
  group.activeAgentRunId = run.id
  notify(s, run)
}

export function trigger(s: any, group: any, message: any): void {
  if (!enabled(group) || message.isOwn) return
  const incoming = project(message)
  if (s.runs[group.activeAgentRunId]?.status === 'running') {
    group.pendingAgentMessages ??= []
    group.pendingAgentMessages.push(incoming)
  } else {
    start(s, group, [incoming])
  }
}

function end(s: any, run: Run, status: Run['status'], reason: string, summary = '') {
  run.status = status
  run.endReason = reason
  run.summary = summary
  run.endedAt = new Date().toISOString()
  if (run.pending) {
    const step = run.steps.at(-1)!
    step.executionState = run.pending.kickStarted ? 'reconciling' : run.pending.clientMsgId ? 'unknown' : status
  }
  run.pending = null
  notify(s, run)
  const group = s.groups[run.groupId]
  if (group?.activeAgentRunId !== run.id) return
  group.activeAgentRunId = null
  const batch = group.pendingAgentMessages
  delete group.pendingAgentMessages
  if (enabled(group) && batch?.length) start(s, group, batch)
}

// Only count time observed by this leader. Never bill the interval between processes.
const clocks = new Map<string, { at: number, elapsed: number }>()
function charge(run: Run) {
  const now = performance.now()
  const prev = clocks.get(run.id)
  // Keep the accumulated time if the previous write rolled back.
  if (prev) run.elapsedMs = Math.max(run.elapsedMs, prev.elapsed) + now - prev.at
  clocks.set(run.id, { at: now, elapsed: run.elapsedMs })
}

function stop(s: any, run: Run) {
  if (!enabled(s.groups[run.groupId]) || s.groups[run.groupId].activeAgentRunId !== run.id) {
    end(s, run, 'cancelled', 'cancelled')
  } else if (run.elapsedMs >= WALL) {
    end(s, run, 'failed', 'wall_clock')
  } else if (!run.pending && run.protocolErrors >= 3) {
    end(s, run, 'failed', 'protocol_errors')
  } else if (!run.pending && run.steps.length >= MAX_TURNS) {
    end(s, run, 'failed', 'budget_exhausted')
  }
  return run.status !== 'running'
}

function update<T>(id: string, fn: (s: any, run: Run, group: any) => T): Promise<T | undefined> {
  return tx(s => {
    const run: Run = s.runs[id]
    if (run?.status !== 'running') return
    charge(run)
    const progress = () => [run.steps.length, run.steps.at(-1)?.executionState, run.pending?.auditAttempts].join('/')
    const previous = progress()
    const value = fn(s, run, s.groups[run.groupId])
    if (run.status === 'running' && previous !== progress()) notify(s, run)
    if (run.status === 'running') stop(s, run)
    if (run.status !== 'running') clocks.delete(id)
    return value
  })
}

async function request(url: string, timeout: number, body?: object): Promise<ResponseData> {
  if (timeout <= 0) return { raw: '', timedOut: true }
  const signal = AbortSignal.timeout(Math.max(1, Math.ceil(timeout)))
  let raw = ''
  try {
    const res = await fetch(url, {
      signal,
      ...(body === undefined ? {} : {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }),
    })
    raw = await res.text()
    let data
    try { data = JSON.parse(raw) } catch { /* Keep the original body for diagnostics. */ }
    return { raw, status: res.status, data }
  } catch (err) {
    return { raw, timedOut: signal.aborted || (err instanceof Error && ['TimeoutError', 'AbortError'].includes(err.name)) }
  }
}

function ok(response: ResponseData) {
  return response.status !== undefined && response.status >= 200 && response.status < 300
}

const errors: Record<string, string> = {
  UNKNOWN_TOOL: 'Unknown tool.',
  INVALID_INPUT: 'Invalid tool arguments.',
  POLICY_DENIED: 'Automatic removal is disabled.',
  NO_AVAILABLE_ACCOUNT: 'No eligible online account.',
  GROUP_UNREACHABLE: 'The group is unreachable.',
  SEND_FAILED: 'The message could not be delivered.',
  SEND_TIMEOUT: 'Message delivery is still unconfirmed.',
  KICK_FAILED: 'Could not confirm user removal.',
  AUDIT_REJECTED: 'The action was rejected by audit.',
  AUDIT_BLOCKED: 'No definitive audit result.',
}

function error(code: string) {
  return { code, message: errors[code] ?? code }
}

function complete(run: Run, result: Result) {
  const step = run.steps.at(-1)!
  let content = JSON.stringify(result)
  if (Buffer.byteLength(content) > RESULT_BYTES) {
    content = JSON.stringify({ truncated: true, kicked: result.kicked })
  }
  step.resultSummary = clip(content, 200)
  step.isError = typeof result.code === 'string'
  step.errorCode = step.isError ? String(result.code) : null
  step.executionState = result.code === 'AUDIT_BLOCKED' ? 'blocked'
    : result.code === 'SEND_TIMEOUT' ? 'unknown'
    : step.isError ? 'failed' : String(result.deliveryStatus ?? 'completed')
  run.messages.push({ role: 'user', content: [{
    type: 'tool_result', tool_use_id: step.toolUseId, is_error: step.isError, content,
  }] })
  run.pending = null
}

function recent(s: any, groupId: string, limit: number) {
  const all = (Object.values(s.messages) as any[])
    .filter(m => m.groupId === groupId)
    .sort(chronological)
  const selected = all.slice(-Math.min(50, limit))
  const messages = selected.map(m => ({
    ...project(m), isOwn: !!m.isOwn, text: clip(m.text ?? '', 500),
  }))
  const result = { messages, truncated: messages.length < all.length ||
    selected.some((m, index) => messages[index]?.text !== m.text) }
  while (messages.length && Buffer.byteLength(JSON.stringify(result)) > RESULT_BYTES) {
    messages.shift()
    result.truncated = true
  }
  return result
}

function valid(name: string, input: any) {
  const spec = tools.find(t => t.name === name)!
  const keys = spec.input_schema.required
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== keys.length) return false
  if (name === 'get_recent_messages') return Number.isInteger(input.limit) && input.limit > 0
  return keys.every(k => typeof input[k] === 'string' && (k === 'summary' || input[k].trim().length > 0))
}

function finish(s: any, run: Run, summary: string) {
  if (!enabled(s.groups[run.groupId])) return end(s, run, 'cancelled', 'cancelled')
  if (run.elapsedMs >= WALL) return end(s, run, 'failed', 'wall_clock')
  end(s, run, 'finished', 'final', summary)
}

function recordTurn(s: any, run: Run, response: ResponseData) {
  const data = response.data
  const block = Array.isArray(data?.content) && data.content.length === 1 ? data.content[0] : null
  const step: Step = {
    kind: 'protocol_error', toolUseId: null, name: null, input: null, resultSummary: '',
    isError: false, errorCode: null, auditVerdict: null, rawResponse: clipBytes(response.raw, 2048),
  }
  const protocol = (code: string) => {
    run.protocolErrors++
    step.isError = true
    step.errorCode = code
    step.name = step.toolUseId = step.input = null
    step.resultSummary =
      'PROTOCOL_ERROR ' +
      code +
      ': ' +
      (code === 'TURN_TIMEOUT'
        ? 'Turn timed out. Retry with a shorter, more concise response or tool call.'
        : code === 'DUPLICATE_TOOL_USE_ID'
          ? 'Use a new tool ID.'
          : response.status && !ok(response)
            ? `Agent service returned HTTP ${response.status}${typeof response.data?.code === 'string' ? ' (' + response.data.code + ')' : ''}.`
            : 'Expected one valid response block.') +
      (response.data?.code === 'OUTPUT_TRUNCATED' ? ' Retry with a shorter complete decision.'
        : response.data?.code === 'SHARE_MISMATCH' ? ' Recheck each revenue share against total revenue.'
        : response.data?.code === 'ALREADY_SUBMITTED' ? ' Finish without sending again.' : '')
    step.resultSummary = clip(step.resultSummary, 200)
    run.steps.push(step)
    run.messages.push(userText(step.resultSummary))
  }
  if (response.timedOut || response.status === 504 || response.data?.code === 'TURN_TIMEOUT')
    return protocol('TURN_TIMEOUT')
  if (!ok(response) || !block) return protocol('BAD_JSON')
  if (data.stop_reason === 'end_turn' && block.type === 'text' && typeof block.text === 'string') {
    step.kind = 'final'
    step.resultSummary = clip(block.text, 200)
    run.steps.push(step)
    run.messages.push({ role: 'assistant', content: [block] })
    return finish(s, run, block.text)
  }
  if (data.stop_reason !== 'tool_use' || block.type !== 'tool_use' ||
      typeof block.id !== 'string' || !block.id.trim() || typeof block.name !== 'string') {
    return protocol('BAD_JSON')
  }
  const { id, input, name } = block
  step.toolUseId = id
  step.name = name
  step.input = input ?? null
  if (run.steps.some(previous => previous.toolUseId === id)) return protocol('DUPLICATE_TOOL_USE_ID')
  step.kind = 'tool_use'
  run.steps.push(step)
  run.messages.push({ role: 'assistant', content: [block] })
  const known = tools.some(t => t.name === name)
  if (!known || !valid(name, input)) {
    run.protocolErrors++
    return complete(run, error(known ? 'INVALID_INPUT' : 'UNKNOWN_TOOL'))
  }
  run.protocolErrors = 0
  if (name === 'finish') {
    complete(run, {ok:true})
    return finish(s, run, input.summary)
  }
  if (name === 'get_recent_messages') return complete(run, recent(s, run.groupId, input.limit))
  step.executionState = 'pending'
  step.auditAttempts = 0
  run.pending = { auditAttempts: 0 }
}

function delivery(message: any, clientMsgId: string): Result | undefined {
  if (!message) return error('SEND_FAILED')
  const { deliveryStatus, failCode } = message
  if (deliveryStatus === 'accepted' || deliveryStatus === 'sent') return { clientMsgId, deliveryStatus }
  if (failCode === 'GROUP_WRITE_FORBIDDEN' || failCode === 'GROUP_UNREACHABLE' || deliveryStatus === 'unreachable') return error('GROUP_UNREACHABLE')
  if (deliveryStatus === 'failed' || deliveryStatus === 'cancelled') return error('SEND_FAILED')
  return undefined
}

function account(s: any, group: any, kick: boolean) {
  return group.members.find((m: any) => s.accounts[m.accountId]?.status === 'online' &&
    (!kick || m.role === 'creator' || m.role === 'admin'))?.accountId as string | undefined
}

type Action =
  | { kind: 'turn', messages: any[] }
  | { kind: 'audit', groupId: string, text: string }
  | { kind: 'send', clientMsgId: string }
  | { kind: 'kick' | 'confirm', base: string, byAccountId?: string, targetPlatformUserId: string }

function plan(s: any, run: Run, group: any): Action | undefined {
  if (stop(s, run)) return
  const pending = run.pending
  if (!pending) return { kind: 'turn', messages: run.messages }
  const step = run.steps.at(-1)!
  const { input } = step
  // Older versions could persist these two tools while awaiting a human check.
  if (step.name === 'finish') {
    complete(run, {ok:true})
    finish(s, run, input.summary)
    return
  }
  if (step.name === 'get_recent_messages') {
    complete(run, recent(s, run.groupId, input.limit))
    return
  }
  const kick = step.name === 'kick_user'
  const base = process.env['GATEWAY_URL'] + '/groups/' + encodeURIComponent(group.gatewayGroupId)
  const targetPlatformUserId = input.platform_user_id
  if (pending.kickStarted) {
    if (Date.now() < (pending.confirmAfter ?? 0)) return
    return { kind: 'confirm', base, targetPlatformUserId }
  }
  if (pending.clientMsgId) return { kind: 'send', clientMsgId: pending.clientMsgId }
  if (!kick) {
    const previous = run.sends.find(item => item.key === input.idempotency_key)
    if (previous) {
      const { clientMsgId } = previous
      const msg = s.messages[clientMsgId]
      step.reused = true
      step.clientMsgId = clientMsgId
      complete(run, delivery(msg, clientMsgId) ?? { clientMsgId, deliveryStatus: msg.deliveryStatus })
      return
    }
  } else if (!group.autoKickEnabled) {
    complete(run, error('POLICY_DENIED'))
    return
  }
  if (kick && run.steps.slice(0, -1).some(prior => prior.name === 'kick_user' &&
      prior.input?.platform_user_id === targetPlatformUserId && prior.executionState === 'completed')) {
    step.reused = true
    complete(run, { kicked: true })
    return
  }
  const byAccountId = account(s, group, kick)
  if (!byAccountId) {
    complete(run, error('NO_AVAILABLE_ACCOUNT'))
    return
  }
  if (step.auditVerdict !== 'pass') {
    // Reserve before I/O. A crash before recording the response consumes this attempt.
    if (pending.auditAttempts >= 3) {
      step.auditVerdict = 'unknown'
      complete(run, error('AUDIT_BLOCKED'))
      end(s, run, 'blocked', 'audit_blocked')
      return
    }
    step.executionState = 'auditing'
    step.auditAttempts = ++pending.auditAttempts
    const text = kick
      ? JSON.stringify({ action: 'kick', platform_user_id: targetPlatformUserId, reason: input.reason })
      : input.text
    return { kind: 'audit', groupId: run.groupId, text }
  }
  if (kick) {
    // Commit the intent first. Recovery may verify membership, never replay the POST.
    step.executionState = 'reconciling'
    pending.kickStarted = true
    // On takeover, allow the original 5s request and the 2s convergence window.
    pending.confirmAfter = Date.now() + 7050
    return { kind: 'kick', base, byAccountId, targetPlatformUserId }
  }
  let clientMsgId: string
  try {
    clientMsgId = enqueue(s, group.id, byAccountId, input.text)
  } catch (err) {
    const code = (err as { code?: string })?.code
    complete(run, error(code === 'GROUP_UNREACHABLE' || code === 'NO_AVAILABLE_ACCOUNT' ? code : 'SEND_FAILED'))
    return
  }
  step.clientMsgId = clientMsgId
  step.executionState = 'queued'
  pending.clientMsgId = clientMsgId
  run.sends.push({ key: input.idempotency_key, clientMsgId })
  return { kind: 'send', clientMsgId }
}

function recordAudit(s: any, run: Run, response: ResponseData) {
  const verdict = ok(response) ? response.data?.verdict : undefined
  const step = run.steps.at(-1)!
  step.auditVerdict = verdict === 'pass' || verdict === 'fail' ? verdict : 'unknown'
  if (verdict === 'fail') complete(run, error('AUDIT_REJECTED'))
  else if (verdict !== 'pass' && run.pending!.auditAttempts >= 3) {
    complete(run, error('AUDIT_BLOCKED'))
    if (enabled(s.groups[run.groupId]) && run.elapsedMs < WALL) end(s, run, 'blocked', 'audit_blocked')
  }
}

async function waitForDelivery(clientMsgId: string, deadline: number) {
  const until = Math.min(deadline, performance.now() + 5000)
  for (;;) {
    const result = await read(s => delivery(s.messages[clientMsgId], clientMsgId))
    if (result) return result
    const remaining = until - performance.now()
    if (remaining <= 0) return error('SEND_TIMEOUT')
    await new Promise(resolve => setTimeout(resolve, Math.min(100, remaining)))
  }
}

async function removeUser(action: Extract<Action, { kind: 'kick' | 'confirm' }>, deadline: number) {
  const { base, byAccountId, targetPlatformUserId } = action
  const success = { kicked: true }
  if (action.kind === 'kick') {
    const response = await request(base + '/kick', Math.min(5000, deadline - performance.now()), {
      byAccountId, targetPlatformUserId,
    })
    if (ok(response) && response.data?.kicked === true && !response.data?.error) return success
    if (response.data?.code === 'GROUP_UNREACHABLE' || response.status === 404) return error('GROUP_UNREACHABLE')
    if (['OWNER_LEFT','NO_PERMISSION'].includes(response.data?.code)) return error(response.data.code)
    if (response.status && response.status >= 400 && response.status < 500 && response.status !== 408) return error('KICK_FAILED')
    await new Promise(resolve => setTimeout(resolve, Math.min(2020, Math.max(0, deadline - performance.now()))))
  }
  const check = await request(base + '/members', Math.min(5000, deadline - performance.now()))
  const members = Array.isArray(check.data) ? check.data : check.data?.members
  // An unreadable member list says nothing about the outcome. Keep the durable
  // intent and only retry the read, bounded by the remaining run budget.
  if (!ok(check) || !Array.isArray(members)) return undefined
  const ids: unknown[] = members.map((member: any) => typeof member === 'string' ? member : member?.platformUserId)
  if (!ids.every(id => typeof id === 'string' && id.trim().length > 0)) return undefined
  return ids.includes(targetPlatformUserId) ? error('KICK_FAILED') : success
}

async function advance(id: string) {
  // One model turn per tick. All network waits are outside store transactions.
  let turned = false
  for (;;) {
    const next = await update(id, (s, run, group) => {
      if (turned && !run.pending) return
      const action = plan(s, run, group)
      if (!action) return
      return { action, deadline: performance.now() + WALL - run.elapsedMs }
    })
    if (!next) return
    const { action, deadline } = next
    const timeout = Math.min(Math.min(15000,Math.max(10000,Number(process.env.TURN_TIMEOUT_MS)||12000)), deadline - performance.now())
    if (action.kind === 'turn') {
      const response = await request(process.env['AGENT_URL'] + '/agent/turn', timeout, {
        runId: id, tools, messages: action.messages,
      })
      turned = true
      const pending = await update(id, (s, run) => {
        recordTurn(s, run, response)
        return !!run.pending
      })
      if (!pending) return
    } else if (action.kind === 'audit') {
      const response = await request(process.env['AGENT_URL'] + '/agent/audit', timeout, {
        groupId: action.groupId, text: action.text,
      })
      await update(id, (s, run) => recordAudit(s, run, response))
    } else {
      const result = action.kind === 'send'
        ? await waitForDelivery(action.clientMsgId, deadline)
        : await removeUser(action, deadline)
      await update(id, (_s, run) => {
        if (result !== undefined) return complete(run, result)
        run.pending!.confirmAfter = Date.now() + 500
        run.steps.at(-1)!.resultSummary = '移除结果待核实，稍后仅查询成员列表。'
      })
      return
    }
  }
}

const active = new Set<string>()
let checkpointing = false
async function checkpointBusyRuns() {
  if (checkpointing) return
  const now = performance.now()
  const due = [...active].filter(id => now - (clocks.get(id)?.at ?? now) >= 500)
  if (!due.length) return
  checkpointing = true
  try {
    // One short commit for all in-flight turns, audits and gateway waits.
    // The owner of each step remains responsible for its result and deadline.
    await tx(s => {
      for (const id of due) {
        const run = s.runs[id]
        if (run?.status === 'running' && active.has(id)) charge(run)
      }
    })
  } finally {
    checkpointing = false
  }
}
export async function tickAgents(): Promise<void> {
  await checkpointBusyRuns()
  const ids = await read(s => (Object.values(s.runs) as Run[])
    .filter(run => run.status === 'running').map(run => run.id))
  await Promise.all(ids.map(async id => {
    if (active.has(id)) return
    active.add(id)
    try {
      await advance(id)
    } catch (err) {
      console.error('Agent step failed', id, err instanceof Error ? err.name : 'unknown')
    } finally {
      active.delete(id)
    }
  }))
}
