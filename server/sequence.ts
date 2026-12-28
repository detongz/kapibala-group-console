import { randomUUID } from 'node:crypto'
import { emit, fail, read, tx } from './store.ts'
import { enqueue } from './outbox.ts'

type Role = 'admin' | 'member'
type Step = { index: number, accountRole: Role, text: string, delaySeconds: number }
type Sequence = { id: string, name: string, steps: Step[] }
type Source = 'default' | `step:${number}`
type Preview = Step & { resolvedVars: Record<string, string>, varSources: Record<string, Source> }
type RunStep = Preview & {
  status: 'pending' | 'accepted' | 'sent' | 'skipped' | 'failed'
  scheduledAt: string | null
  sentAt: string | null
  clientMsgId: string | null
  accountId?: string
  failCode?: string
}
type Run = {
  id: string
  sequenceId: string
  groupId: string
  status: 'running' | 'finished' | 'failed' | 'stopped'
  currentStepIndex: number
  startedAt: string
  steps: RunStep[]
}
type Member = { accountId: string, role: Role | 'creator' }
type Result = { status: number, body: any }

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function createSequence(s: any, body: any): Result {
  if (typeof body?.name !== 'string' || !body.name.trim() ||
      !Array.isArray(body.steps) || !body.steps.length) fail(422, 'INVALID_SEQUENCE')
  const steps = body.steps.map((step: any, i: number): Step => {
    if (step?.index !== i + 1 || !['admin', 'member'].includes(step.accountRole) ||
        typeof step.text !== 'string' || !step.text.trim() ||
        !Number.isFinite(step.delaySeconds) || step.delaySeconds < 0 ||
        !Number.isFinite(new Date(Date.now() + step.delaySeconds * 1000).getTime())) {
      fail(422, 'INVALID_SEQUENCE_STEP', { stepIndex: i + 1 })
    }
    const { index, accountRole, text, delaySeconds } = step
    return { index, accountRole, text, delaySeconds }
  })
  const id = randomUUID()
  s.sequences[id] = { id, name: body.name.trim(), steps }
  return { status: 201, body: { id } }
}

function preview(sequence: Sequence, body: any) {
  const values = new Map<string, { value: string, source: Source }>()
  const errors: { stepIndex: number, key: string }[] = []
  function merge(vars: unknown, source: Source) {
    if (vars == null) return
    if (!isRecord(vars)) fail(422, 'INVALID_SEQUENCE_VARS')
    for (const [key, value] of Object.entries(vars)) {
      if (value == null || (typeof value === 'string' && !value.trim())) continue
      if (!/^[A-Za-z0-9_]+$/.test(key) || !['string', 'number', 'boolean'].includes(typeof value)) {
        fail(422, 'INVALID_SEQUENCE_VARS')
      }
      values.set(key, { value: String(value), source })
    }
  }
  merge(body.vars, 'default')
  const overrides = body.stepVars ?? {}
  if (!isRecord(overrides) || Object.keys(overrides).some(key =>
    !/^[1-9]\d*$/.test(key) || Number(key) > sequence.steps.length)) fail(422, 'INVALID_SEQUENCE_VARS')
  const steps = sequence.steps.map((step): Preview => {
    merge(overrides[step.index], `step:${step.index}`)
    const resolvedVars: Record<string, string> = Object.create(null)
    const varSources: Record<string, Source> = Object.create(null)
    const missing = new Set<string>()
    const text = step.text.replace(/\{([A-Za-z0-9_]+)\}/g, (token, key: string) => {
      const entry = values.get(key)
      if (!entry) {
        missing.add(key)
        return token
      }
      resolvedVars[key] = entry.value
      varSources[key] = entry.source
      return entry.value
    })
    for (const key of missing) errors.push({ stepIndex: step.index, key })
    return { ...step, text, resolvedVars, varSources }
  })
  return { ok: !errors.length, steps, errors }
}

function notify(s: any, run: Run) {
  const { id: runId, groupId, status, currentStepIndex } = run
  const group = s.groups[groupId]
  if (status !== 'running' && group?.activeSequenceRunId === runId) group.activeSequenceRunId = null
  emit(s, 'sequence_run', { runId, groupId, status, currentStepIndex })
}

function schedule(step: RunStep, from: number) {
  step.scheduledAt = new Date(from + step.delaySeconds * 1000).toISOString()
}

export function sequenceRoute(s: any, method: string, path: string, body: any): Result | undefined {
  if (path === '/api/sequences') {
    if (method === 'GET') return { status: 200, body: Object.values(s.sequences) }
    if (method === 'POST') return createSequence(s, body)
  }
  const detail = /^\/api\/sequence-runs\/([^/]+)$/.exec(path)
  if (method === 'GET' && detail) {
    const id = decodeURIComponent(detail[1]!)
    if (!Object.hasOwn(s.sequenceRuns, id)) fail(404, 'SEQUENCE_RUN_NOT_FOUND')
    return { status: 200, body: s.sequenceRuns[id] }
  }
  const match = /^\/api\/groups\/([^/]+)\/sequence-runs(\/preflight)?$/.exec(path)
  if (!match || (method !== 'POST' && !(method === 'GET' && !match[2]))) return
  const groupId = decodeURIComponent(match[1]!)
  if (!Object.hasOwn(s.groups, groupId)) fail(404, 'GROUP_NOT_FOUND')
  const group = s.groups[groupId]
  const runs = (Object.values(s.sequenceRuns) as Run[]).filter(run => run.groupId === groupId)
  if (method === 'GET') {
    return { status: 200, body: runs.sort((a,b) => b.startedAt.localeCompare(a.startedAt)).map(({ id, sequenceId, status, startedAt }) =>
      ({ id, sequenceId, status, startedAt })) }
  }
  if (group.status !== 'active') fail(409, 'GROUP_NOT_ACTIVE')
  if (!match[2] && runs.some(run => run.status === 'running')) fail(409, 'SEQUENCE_ALREADY_RUNNING')
  if (typeof body?.sequenceId !== 'string' || !Object.hasOwn(s.sequences, body.sequenceId)) {
    fail(404, 'SEQUENCE_NOT_FOUND')
  }
  const sequence: Sequence = s.sequences[body.sequenceId]
  const plan = preview(sequence, body)
  if (match[2]) return { status: 200, body: plan }
  const firstError = plan.errors[0]
  if (firstError) fail(422, 'UNRESOLVED_PLACEHOLDER', firstError)

  const now = Date.now()
  const run: Run = {
    id: randomUUID(), groupId, sequenceId: sequence.id, status: 'running',
    currentStepIndex: 1, startedAt: new Date(now).toISOString(),
    steps: plan.steps.map(step => ({
      ...step, status: 'pending', scheduledAt: null, sentAt: null, clientMsgId: null,
    })),
  }
  schedule(run.steps[0]!, now)
  s.sequenceRuns[run.id] = run
  group.activeSequenceRunId = run.id
  notify(s, run)
  return { status: 201, body: { runId: run.id } }
}

function selectAccount(s: any, members: Member[], role: Role) {
  const roles = role === 'admin' ? ['admin', 'creator'] : ['member']
  return members.filter(m => roles.includes(m.role) && s.accounts[m.accountId]?.status === 'online')
    .sort((a, b) => roles.indexOf(a.role) - roles.indexOf(b.role) ||
      (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0))[0]?.accountId
}

// Only the current step has a deadline. A restored run must never replay an accepted message.
export function resumeSequences(s: any, now = Date.now()) {
  for (const run of Object.values(s.sequenceRuns) as Run[]) {
    if (run.status !== 'running') continue
    let step = run.steps[run.currentStepIndex - 1]
    // A receipt or terminal cancellation may have committed just before shutdown.
    if (step?.status === 'skipped' || (step?.status === 'accepted' && ready(s, run, now))) {
      advance(s, run, now)
      if (run.status !== 'running') continue
      step = run.steps[run.currentStepIndex - 1]
    }
    if (step?.status === 'pending' && step.scheduledAt && Date.parse(step.scheduledAt) < now) {
      schedule(step, now)
      notify(s, run)
    }
  }
}
function ready(s: any, run: Run, now: number) {
  if (run.status !== 'running') return false
  if (s.groups[run.groupId]?.status !== 'active') return true
  const step = run.steps[run.currentStepIndex - 1]!
  if (step.status === 'skipped') return true
  if (step.status === 'accepted') {
    const message = s.messages[step.clientMsgId!]
    return !message || message.deliveryStatus === 'sent' || message.deliveryStatus === 'failed'
  }
  return step.status === 'pending' && Date.parse(step.scheduledAt!) <= now
}

function advance(s: any, run: Run, now: number) {
  const group = s.groups[run.groupId]
  const step = run.steps[run.currentStepIndex - 1]!
  if (group?.status !== 'active') {
    run.status = 'stopped'
    notify(s, run)
    return
  }
  if (step.status === 'accepted') {
    const message = s.messages[step.clientMsgId!]
    if (!message || message.deliveryStatus === 'failed') {
      step.status = 'failed'
      step.failCode = message?.failCode ?? 'DELIVERY_FAILED'
    } else {
      step.status = 'sent'
      step.sentAt = message.sentAt ?? new Date(now).toISOString()
    }
  } else {
    const accountId = selectAccount(s, group.members, step.accountRole)
    if (step.status === 'skipped') {
      step.sentAt ??= new Date(now).toISOString()
    } else if (accountId) {
      step.accountId = accountId
      try {
        step.clientMsgId = enqueue(s, run.groupId, accountId, step.text)
        step.status = 'accepted'
      } catch (error) {
        step.status = 'failed'
        step.failCode = isRecord(error) && typeof error.code === 'string' ? error.code : 'ENQUEUE_FAILED'
      }
    } else {
      const roles = step.accountRole === 'admin' ? ['admin', 'creator'] : ['member']
      if (group.members.some((m: Member) => roles.includes(m.role) && s.accounts[m.accountId]?.status === 'rate_limited')) return
      step.status = 'skipped'
      step.sentAt = new Date(now).toISOString()
    }
  }
  if (step.status === 'failed') run.status = 'failed'
  if (step.status === 'sent' || step.status === 'skipped') {
    const next = run.steps[run.currentStepIndex]
    if (!next) run.status = 'finished'
    else {
      run.currentStepIndex++
      const confirmed = step.clientMsgId && s.messages[step.clientMsgId]?.confirmedAt
      schedule(next, step.status === 'sent' ? (confirmed ? Date.parse(confirmed) : now) : Date.parse(step.sentAt!))
    }
  }
  notify(s, run)
}

let ticking = false
export async function tickSequences(): Promise<void> {
  if (ticking) return
  ticking = true
  try {
    const due = await read(s => (Object.values(s.sequenceRuns) as Run[]).some(run => ready(s, run, Date.now())))
    if (!due) return
    await tx(s => {
      for (const run of Object.values(s.sequenceRuns) as Run[]) {
        const now = Date.now()
        if (ready(s, run, now)) advance(s, run, now)
      }
    })
  } finally {
    ticking = false
  }
}
