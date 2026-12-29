import { useEffect, useRef, useState, useLayoutEffect } from 'react'
import type { ReactNode } from 'react'
import Sequences from './Sequences.tsx'
import TimeoutReplay from './TimeoutReplay.tsx'
import './groups.css'

type Account = { id: string; status: string; platformUserId: string | null; rateLimitedUntil: string | null }
type Member = { accountId: string | null; platformUserId: string; role: string }
type Group = {
  id: string
  name?: string
  createdAt: string
  status: string
  members: Member[]
  agentEnabled: boolean
  autoKickEnabled: boolean
  activeSequenceRunId?: string
  activeAgentRunId?: string
  lastText?: string
  lastAt?: string
  attention?: boolean
}
type Msg = {
  msgId: string | null
  clientMsgId: string | null
  sentAt: string
  isOwn: boolean
  senderPlatformUserId: string
  text: string
  deliveryStatus: string
  failCode?: string
  agentRunId?: string
  localFilePath?: string | null
  scheduled?: boolean
}
type ExecutionState =
  | 'pending'
  | 'auditing'
  | 'queued'
  | 'unknown'
  | 'accepted'
  | 'sent'
  | 'failed'
  | 'reconciling'
  | 'reused'
  | 'completed'
  | 'blocked'
  | 'cancelled'
type Step = {
  kind: string
  name?: string
  toolUseId?: string
  input: unknown
  resultSummary: string
  errorCode?: string
  auditVerdict?: string
  rawResponse: string
  executionState?: ExecutionState | string
  clientMsgId?: string
  auditAttempts?: number
  reused?: boolean
}
type Run = {
  id: string
  status: string
  endReason: string
  summary: string
  startedAt: string
  steps?: Step[]
}
type Props = {
  accounts: Account[]
  viewer: boolean
  version: number
  api: (path: string, method?: string, body?: unknown) => Promise<any>
  refresh: () => void
  logout: () => void
  act: (a: Account, to: string) => void
  busy: boolean
  connected: boolean
}
const stateNames: Record<string, string> = {
  idle: '待连接',
  online: '在线',
  disconnected: '离线',
  rate_limited: '限流中',
  suspended: '已停用',
  session_expired: '会话失效',
}
const roles: Record<string, string> = { creator: '群主', admin: '管理员', member: '成员' }
const sent: Record<string, string> = {
  queued: '排队中',
  accepted: '已受理',
  sent: '已发出',
  failed: '发送失败',
  cancelled: '已取消',
  unknown: '正在核实',
}
const phases: Record<string, string> = {
  blocked: '审核无结果',
  running: '运行中',
  failed: '失败',
  finished: '已完成',
  cancelled: '已停止',
}
const names: Record<string, string> = {
  get_recent_messages: '查看最近消息',
  send_message: '发送消息',
  kick_user: '移除成员',
  finish: '结束并保存摘要',
  protocol_error: '协议错误',
  final: '结束运行',
}
const execStates: Record<string, { label: string; tone: 'ok' | 'info' | 'warn' | 'blocked' | 'muted' }> = {
  pending: { label: '等待执行', tone: 'info' },
  auditing: { label: '审核中', tone: 'info' },
  queued: { label: '排队发送中', tone: 'info' },
  accepted: { label: '已受理 · 待回执', tone: 'info' },
  reconciling: { label: '核实成员中', tone: 'warn' },
  unknown: { label: '回执未明 · 不重发', tone: 'warn' },
  reused: { label: '已复用原消息', tone: 'ok' },
  sent: { label: '已确认发出', tone: 'ok' },
  completed: { label: '已完成', tone: 'ok' },
  blocked: { label: '已拦截', tone: 'blocked' },
  failed: { label: '执行失败', tone: 'blocked' },
  cancelled: { label: '已取消', tone: 'muted' },
}
const pendingExecStates = new Set(['pending', 'auditing', 'queued', 'accepted', 'reconciling', 'unknown'])
function isThenable(v: unknown): boolean {
  return typeof v === 'object' && v !== null && typeof (v as { then?: unknown }).then === 'function'
}
function safeDisplay(v: unknown): string {
  if (v == null) return ''
  if (isThenable(v)) return ''
  if (typeof v === 'string') return v
  try {
    return JSON.stringify(v, null, 2)
  } catch {
    return String(v)
  }
}
function stepPendingSummary(step: Step, runStatus: string): string {
  if (isThenable(step.resultSummary)) return '处理中…'
  switch (step.executionState) {
    case 'auditing':
      return '审核处理中…'
    case 'reconciling':
      return '正在核实成员是否已离群…'
    case 'unknown':
      return '回执未明，等待核实中（不自动重发）…'
    case 'queued':
    case 'accepted':
      return '发送受理中，等待回执…'
    case 'pending':
      return '处理中…'
    case 'reused':
      return '已复用原消息结果'
    case 'failed':
    case 'blocked':
    case 'cancelled':
      return '暂无结果摘要'
    default:
      return runStatus === 'running' || !step.executionState ? '处理中…' : '暂无结果摘要'
  }
}
const label = (g: Group) => g.name || '协作群 · ' + g.id.slice(0, 5).toUpperCase()
const service = (id: string) => '服务号 ' + id.replace(/^acc-/, '')
const stamp = (d?: string) =>
  d ? new Date(d).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }) : ''
const when = (d?: string) =>
  d
    ? new Date(d).toDateString() === new Date().toDateString()
      ? stamp(d)
      : new Date(d).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
    : ''
const keyOf = (m: Msg) => m.clientMsgId || m.msgId!
// An echo may arrive before its receipt. Once paired, keep the canonical outbox row.
function mergeTimeline(rows: Msg[]) {
  const byKey = new Map(rows.map(m => [keyOf(m), m]))
  for (const m of byKey.values()) {
    if (m.clientMsgId && m.msgId && !byKey.get(m.msgId)?.clientMsgId) byKey.delete(m.msgId)
  }
  return [...byKey.values()]
}
const errorText = (e: unknown) => (e instanceof Error ? e.message : '请求未完成，请重试')
const glyphs = {
  chat: 'M21 11a9 9 0 0 1-12 9l-6 1 1-5A9 9 0 1 1 21 11Z',
  time: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 7v5l4 2',
  users: 'M3 21v-3q0-4 5-4h4q5 0 5 4v3M14 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0M17 4q6 3 0 6M19 15q3 1 3 5',
  card: 'M3 4h18v16H3z M15 4v16 M6 9h5 M6 13h4',
  flask: 'M9 3h6 M10 3v7L4 20q0 1 1 1h14q1 0 1-1l-6-10V3M8 14h8',
  out: 'M10 3H4v18h6 M9 12h12M16 7l5 5-5 5',
  find: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0 M15 15l6 6',
  send: 'M3 4l18 8-18 8 3-8z M6 12h14',
  log: 'M5 3h14v18H5zM9 8h6M9 12h6M9 16h4',
  replay: 'M3 12a9 9 0 1 0 3-6.7L3 8 M3 3v5h5 M12 7v5l3 2',
}
export function Icon({ name, size = 18 }: { name: keyof typeof glyphs; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d={glyphs[name]} />
    </svg>
  )
}
function Landscape({ g }: { g: Group }) {
  const i = parseInt(g.id.slice(-2), 16) % 4
  const [sky, far, mid, near] = [
    ['#FFDDD4', '#FF9976', '#DD574B', '#992D53'],
    ['#D7F3FF', '#85CADF', '#457ED6', '#383F9A'],
    ['#ECE2FF', '#C9B1F5', '#9461C4', '#532C83'],
    ['#DCF1E7', '#86CFB8', '#4E988D', '#346272'],
  ][i]
  return (
    <svg className="land" viewBox="0 0 48 48" aria-hidden>
      <rect width="48" height="48" fill={sky} />
      <circle cx={i % 2 ? 15 : 32} cy="14" r="7" fill="#fffdf5" />
      <g transform={i % 2 ? 'translate(48 0) scale(-1 1)' : ''}>
        <path d="M0 20 Q11 16 22 23 T48 17V48H0Z" fill={far} />
        <path d="M0 17 Q10 20 18 29 T48 31V48H0Z" fill={mid} />
        <path d="M0 44 Q12 43 24 33 T48 25V48H0Z" fill={near} />
      </g>
    </svg>
  )
}
function Avatar({ id, small = false }: { id?: string | null; small?: boolean }) {
  const n = id?.split('-').at(-1)
  return (
    <span
      className={'avatar-circle ' + (small ? 'sm' : '')}
      style={{
        background: n ? ['#547992', '#574ae1', '#3672bb', '#208473', '#8b59ae'][Number(n) % 5] : '#bc781b',
      }}
    >
      {n || '访'}
    </span>
  )
}
function Toggle({
  title,
  on,
  disabled,
  toggle,
}: {
  title: string
  on: boolean
  disabled: boolean
  toggle: () => void
}) {
  return (
    <button
      type="button"
      className={'toggle-switch ' + (on ? 'on' : '')}
      disabled={disabled}
      role="switch"
      aria-label={title}
      aria-checked={on}
      onClick={toggle}
    >
      <span className="toggle-thumb" />
    </button>
  )
}
function Modal({ title, close, children }: { title: string; close?: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = ref.current
    if (el && !el.open) el.showModal()
    return () => {
      if (el?.open) el.close()
    }
  }, [])
  return (
    <dialog
      className="modal-card"
      ref={ref}
      onCancel={(e) => {
        e.preventDefault()
        close?.()
      }}
    >
      <header className="modal-head">
        <strong>{title}</strong>
        <button className="btn ghost" onClick={close} disabled={!close} aria-label="关闭窗口">
          ×
        </button>
      </header>
      <div className="modal-body stack">{children}</div>
    </dialog>
  )
}
function Create({
  accounts,
  busy,
  create,
}: {
  accounts: Account[]
  busy: boolean
  create: (b: unknown) => void
}) {
  const online = accounts.filter((a) => a.status === 'online')
  const [step, go] = useState(0),
    [name, setName] = useState(''),
    [owner, choose] = useState(online[0]?.id || ''),
    [members, set] = useState<string[]>([])
  const ok = [owner, ...members].every((id) => online.some((a) => a.id === id))
  return (
    <>
      <div className="walk">
        {['选择群主', '邀请成员', '确认创建'].map((x, i) => (
          <b key={x} className={i === step ? 'current' : ''}>
            {i + 1}　{x}
          </b>
        ))}
      </div>
      {step === 0 ? (
        <>
          {online.map((a) => (
            <button
              key={a.id}
              className={'pick-option ' + (a.id === owner ? 'selected' : '')}
              onClick={() => {
                choose(a.id)
                set([])
              }}
            >
              <Avatar id={a.id} />
              {service(a.id)}
              <small>{a.id === owner ? '已选为群主' : '在线'}</small>
            </button>
          ))}
          {online.length < 2 && <p>至少需要两个在线服务号，请先在「账号」中连接。</p>}
        </>
      ) : step === 1 ? (
        <>
          <label>
            群名称
            <input
              autoFocus
              className="text-input"
              placeholder="例如，华东大客户续约群"
              value={name}
              maxLength={60}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <small>第一位受邀成员会成为群管理员。</small>
          {online
            .filter((a) => a.id !== owner)
            .map((a) => (
              <button
                data-toggle-member={a.id}
                key={a.id}
                className={'pick-option ' + (members.includes(a.id) ? 'selected' : '')}
                onClick={() =>
                  set(members.includes(a.id) ? members.filter((id) => id !== a.id) : [...members, a.id])
                }
              >
                <Avatar id={a.id} />
                {service(a.id)}
                <small>{members[0] === a.id ? '管理员' : members.includes(a.id) ? '成员' : '选择'}</small>
              </button>
            ))}
        </>
      ) : (
        <>
          <h3>{name}</h3>
          {[owner, ...members].map((id, i) => (
            <div key={id} className="setting-row">
              {service(id)}
              <b>{['群主', '管理员'][i] || '成员'}</b>
            </div>
          ))}
          <small>建群后默认关闭自动回复和自动移除成员。</small>
        </>
      )}
      <div className="actions">
        {step > 0 && (
          <button className="btn" onClick={() => go(step - 1)}>
            上一步
          </button>
        )}
        <button
          className="btn primary"
          disabled={busy || !ok || online.length < 2 || (step > 0 && (!members.length || !name.trim()))}
          onClick={() =>
            step === 2 ? create({ name, creatorAccountId: owner, memberAccountIds: members }) : go(step + 1)
          }
        >
          {step === 2 ? '确认创建群组' : '下一步'}
        </button>
      </div>
    </>
  )
}

function Accounts({
  accounts,
  viewer,
  busy,
  act,
  refresh,
}: {
  accounts: Account[]
  viewer: boolean
  busy: boolean
  act: Props['act']
  refresh: Props['refresh']
}) {
  return (
    <div className="subview-pane">
      <div className="subview-inner">
        <header className="subview-head">
          <div>
            <h2>服务账号管理</h2>
            <small>
              {accounts.length} 个服务号 · {accounts.filter((a) => a.status === 'online').length} 个在线
            </small>
          </div>
          <button className="btn" onClick={refresh}>
            刷新
          </button>
        </header>
        <p className="account-guide">
          {viewer ? '只读操作员可查看状态，不能更改账号。' : '管理员可连接、标记离线、重连或释放预置服务号。释放后回到待连接状态。'}
          <br />服务号是群内发言身份。登录权限由操作员身份决定，模拟客户来信请到群聊中测试。
        </p>
        <table aria-label="服务账号状态">
          <thead>
            <tr>
              <th>账号</th>
              <th>平台用户</th>
              <th>状态</th>
              {!viewer && <th>操作</th>}
            </tr>
          </thead>
          <tbody>
            {accounts.map((a) => (
              <tr key={a.id} data-account={a.id}>
                <td>
                  <div className="member-left">
                    <Avatar id={a.id} />
                    {service(a.id)} <small>{a.id}</small>
                  </div>
                </td>
                <td>{a.platformUserId || '—'}</td>
                <td>
                  <span className={'pill ' + (a.status === 'online' ? 'ok' : 'muted')}>
                    {stateNames[a.status]}
                  </span>{' '}
                  {a.status === 'rate_limited' &&
                    a.rateLimitedUntil &&
                    new Date(a.rateLimitedUntil).toLocaleTimeString()}
                  {['suspended', 'session_expired'].includes(a.status) && ' 无法重连'}
                </td>
                {!viewer && (
                  <td>
                    {['idle', 'disconnected'].includes(a.status) && (
                      <button className="btn primary sm" disabled={busy} onClick={() => act(a, 'online')}>
                        {a.status === 'idle' ? '连接' : '重连'}
                      </button>
                    )}
                    {['online', 'rate_limited'].includes(a.status) && (
                      <button className="btn sm" disabled={busy} onClick={() => act(a, 'disconnected')}>
                        标记离线
                      </button>
                    )}
                    {['online', 'disconnected'].includes(a.status) && (
                      <button className="btn ghost sm" disabled={busy} onClick={() => act(a, 'idle')}>
                        释放账号
                      </button>
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
type Pane = '群详情' | '定时发送' | '运行记录' | '步骤详情' | ''
type Pop = '新建群聊' | '全员退群' | '模拟外部来信' | '修改群名称' | ''
function Trace({ run }: { run: Run }) {
  const summaryText = safeDisplay(run.summary)
  return (
    <div className="grp-steps-list stack">
      <div className="trace-summary-box">
        <b>
          {phases[run.status] || run.status} · {run.endReason || '处理中'}
        </b>
        {summaryText || (run.status === 'running' ? '处理中…' : '')}
        <small>运行编号 {run.id}</small>
      </div>
      {!run.steps?.length && (
        <div className="trace-step">
          <small>{run.status === 'running' ? '步骤处理中…' : '暂无工具调用步骤'}</small>
        </div>
      )}
      {run.steps?.map((s, i) => {
        const execMeta = s.executionState ? execStates[s.executionState] : undefined
        const stepInProgress =
          (s.executionState ? pendingExecStates.has(s.executionState) : run.status === 'running' && !s.errorCode) ||
          isThenable(s.resultSummary) ||
          isThenable(s.rawResponse)
        const resultText = safeDisplay(s.resultSummary).trim()
        const rawText = safeDisplay(s.rawResponse).trim()
        const inputText = s.input != null ? safeDisplay(s.input) : ''
        const isReused = Boolean(s.reused || s.executionState === 'reused')
        const uncertainReceipt =
          s.executionState === 'unknown' ||
          s.executionState === 'reconciling' ||
          s.executionState === 'accepted'
        const hasAuditAttempts = typeof s.auditAttempts === 'number' && Number.isFinite(s.auditAttempts)

        return (
          <article
            className={
              'trace-step' +
              (s.executionState === 'unknown' || s.executionState === 'reconciling'
                ? ' trace-step--warn'
                : s.executionState === 'blocked' || s.executionState === 'failed'
                  ? ' trace-step--blocked'
                  : '')
            }
            key={s.toolUseId || s.clientMsgId || i}
          >
            <strong>
              {i + 1}　{names[s.name || s.kind] || s.name || s.kind}
            </strong>
            <small>
              {s.kind}　{s.name}　{s.toolUseId}
            </small>
            {(execMeta || s.executionState || isReused || s.auditVerdict || hasAuditAttempts) && (
              <div className="trace-badges">
                {(execMeta || s.executionState) && (
                  <span
                    className={'pill ' + (execMeta?.tone || 'muted')}
                    title={s.executionState}
                  >
                    {execMeta?.label || s.executionState}
                  </span>
                )}
                {isReused && <span className="pill ok">{s.name === 'kick_user' ? '已复用移除结果' : '复用原消息 · 不重发'}</span>}
                {s.auditVerdict && (
                  <span className={'pill ' + (s.auditVerdict === 'pass' ? 'ok' : 'blocked')}>
                    审核 {s.auditVerdict === 'pass' ? '通过' : s.auditVerdict === 'fail' ? '拒绝' : '无明确结论'} ·{' '}
                    {s.auditVerdict}
                  </span>
                )}
                {hasAuditAttempts && <span className="pill muted">审核尝试 {s.auditAttempts} 次</span>}
              </div>
            )}
            {s.clientMsgId && (
              <div className="trace-meta-row">
                <span>原消息编号</span>
                <code>{s.clientMsgId}</code>
                {isReused && <small>已复用</small>}
                {s.executionState === 'reconciling' && <small>查回执中</small>}
              </div>
            )}
            {uncertainReceipt && (
              <div className="trace-reconcile-note">
                {s.executionState === 'unknown'
                  ? '回执未明，系统已停止自动重发，请等待核实回执结果。'
                  : s.executionState === 'reconciling'
                    ? '仅核实成员是否已离群，不重复发起移除。'
                    : '网关已受理，正在等待最终回执确认，不会重复发送。'}
              </div>
            )}
            {s.errorCode && <b className="fail">{s.errorCode}</b>}
            {s.input != null && (
              <>
                输入参数<pre>{inputText || '处理中…'}</pre>
              </>
            )}
            结果摘要
            <pre className={!resultText && stepInProgress ? 'trace-pending-pre' : undefined}>
              {resultText || stepPendingSummary(s, run.status)}
            </pre>
            <details open={s.kind === 'protocol_error'}>
              <summary>原始响应</summary>
              <pre>{rawText || (stepInProgress ? '处理中，等待响应…' : '无响应')}</pre>
            </details>
          </article>
        )
      })}
    </div>
  )
}
export default function Groups(props: Props) {
  const { api, accounts, viewer, version, refresh, logout, connected } = props
  const [groups, setGroups] = useState<Group[]>([]),
    [selected, select] = useState('')
  const [accountView, showAccounts] = useState(() => location.hash === '#accounts'),
    [replayView, setReplayView] = useState(false),
    [filter, setFilter] = useState('全部'),
    [query, search] = useState('')
  const [pane, open] = useState<Pane>(''),
    [modal, pop] = useState<Pop>(''),
    [running, work] = useState(''),
    [error, warn] = useState('')
  const [simulation, simulate] = useState(''),
    [rename, editName] = useState('')
  const [speaker, setSpeaker] = useState<Record<string, string>>({}),
    [drafts, write] = useState<Record<string, string>>({})
  const [trace, show] = useState(''),
    [detail, setDetail] = useState<Run>(),
    [detailError, setDetailError] = useState('')
  const [runs, setRuns] = useState<Run[]>([]),
    [messages, setMessages] = useState<Msg[]>([])
  const timelineSeq = useRef<number | undefined>(undefined)
  const submittingRef = useRef(false)
  const olderBusyRef = useRef(false)
  const unmountedRef = useRef(false)
  const [cursor, mark] = useState(''),
    [loading, load] = useState(false)
  const chat = useRef<HTMLDivElement>(null),
    field = useRef<HTMLTextAreaElement>(null),
    scroll = useRef<number | null>(0)
  const group =
    groups.find((g) => g.id === selected) ||
    groups.find((g) => g.status === 'active') ||
    (groups[0] as Group | undefined)
  const id = group?.id || '',
    base = '/api/groups/' + id,
    active = group?.status === 'active',
    writable = active && !viewer
  const selectedRef = useRef(id)
  selectedRef.current = id
  const traceRef = useRef(trace)
  traceRef.current = trace
  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
    }
  }, [])
  const owned = (group?.members || []).filter((m): m is Member & { accountId: string } => !!m.accountId)
  const account = (a: string) => accounts.find((v) => v.id === a)
  const usable = (a: string) => ['online', 'rate_limited'].includes(account(a)?.status || '')
  const from = speaker[id] || owned.find((m) => usable(m.accountId))?.accountId || owned[0]?.accountId || ''
  const [askingIn, askIn] = useState('')
  const asking = askingIn === id && !!id && writable
  const draftKey = id + '/' + (asking ? 'customer' : from),
    draft = drafts[draftKey] || ''
  const canSend =
    writable &&
    (asking
      ? !!group?.agentEnabled && !group.activeAgentRunId
      : usable(from) && owned.some((m) => m.accountId === from))
  const busy = !!running
  const matches = groups.filter(
    (g) =>
      (filter === '全部' ||
        (filter === '已退出' ? g.status === 'left' : filter === '待处理' ? g.attention : g.agentEnabled)) &&
      [label(g), g.id, ...g.members.map((m) => (m.accountId ? service(m.accountId) : m.platformUserId))]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  )
  function setAccountView(visible: boolean) {
    showAccounts(visible)
    if (visible || location.hash === '#accounts')
      history.replaceState(null, '', location.pathname + location.search + (visible ? '#accounts' : ''))
  }
  useEffect(() => {
    function navigate() {
      showAccounts(location.hash === '#accounts')
      setReplayView(location.hash === '#timeout-replay')
      open('')
      pop('')
    }
    window.addEventListener('hashchange', navigate)
    return () => window.removeEventListener('hashchange', navigate)
  }, [])
  function jump(target: string) {
    askIn('')
    select(target)
    open('')
    pop('')
    warn('')
    setAccountView(false)
    setReplayView(false)
    simulate('')
  }
  function drawer(next: Pane) {
    setAccountView(false)
    setReplayView(false)
    open(pane === next && !accountView && !replayView ? '' : next)
  }
  function runDetails(r: string) {
    if (trace !== r) {
      setDetail(undefined)
      setDetailError('')
    }
    show(r)
    open('步骤详情')
  }
  useEffect(() => {
    let live = true
    api('/api/groups')
      .then((data) => {
        if (live) setGroups(data)
      })
      .catch((e) => {
        if (live) warn(errorText(e))
      })
    return () => {
      live = false
    }
  }, [version, api])
  useLayoutEffect(() => {
    timelineSeq.current = undefined
    olderBusyRef.current = false
    setMessages([])
    setRuns([])
    show('')
    setDetail(undefined)
    setDetailError('')
    mark('')
    load(false)
    scroll.current = 0
    simulate('')
  }, [id])
  useEffect(() => {
    if (!id) return
    const targetId = id
    let live = true
    const since = timelineSeq.current
    const query = since === undefined ? '' : '?sinceSeq=' + since
    Promise.all([api(base + '/messages' + query), api(base + '/agent-runs')])
      .then(([page, history]) => {
        if (!live || selectedRef.current !== targetId) return
        const el = chat.current
        if (!el || el.scrollHeight - el.scrollTop - el.clientHeight < 80) scroll.current = 0
        setMessages((old) => {
          return mergeTimeline([...old, ...page.items, ...(page.changes ?? [])]).sort(order)
        })
        // A history request may still be in flight. Only the first snapshot
        // establishes its cursor; only successful live reads advance the seq.
        if (since === undefined) mark(page.nextCursor || '')
        timelineSeq.current = page.seq
        setRuns(history)
      })
      .catch((e) => {
        if (live && selectedRef.current === targetId) warn(errorText(e))
      })
    return () => {
      live = false
    }
  }, [id, base, version, api])
  useLayoutEffect(() => {
    const el = chat.current
    if (el && scroll.current !== null) {
      el.scrollTop = el.scrollHeight - scroll.current
      scroll.current = null
    }
  }, [messages, accountView])
  useEffect(() => {
    if (!id || speaker[id] || !from || !accounts.length) return
    setSpeaker((old) => ({ ...old, [id]: from }))
  }, [id, from, accounts, speaker])
  useEffect(() => {
    if (!trace || pane !== '步骤详情') return
    const targetTrace = trace
    const targetGroupId = id
    let live = true
    setDetailError('')
    api('/api/agent-runs/' + encodeURIComponent(targetTrace))
      .then((r) => {
        if (live && selectedRef.current === targetGroupId && traceRef.current === targetTrace) {
          setDetail(r)
        }
      })
      .catch((e) => {
        if (live && selectedRef.current === targetGroupId && traceRef.current === targetTrace) {
          const msg = errorText(e)
          setDetailError(msg)
          warn(msg)
        }
      })
    return () => {
      live = false
    }
  }, [id, trace, pane, version, api])
  useEffect(() => {
    const close = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !modal && !document.querySelector('[role=dialog],dialog[open]')) open('')
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [modal])
  function order(a: Msg, b: Msg) {
    return a.sentAt.localeCompare(b.sentAt) || keyOf(a).localeCompare(keyOf(b))
  }
  async function older() {
    if (olderBusyRef.current || loading || !cursor || !id) return
    const targetId = id
    const targetCursor = cursor
    olderBusyRef.current = true
    load(true)
    try {
      const page = await api('/api/groups/' + targetId + '/messages?before=' + encodeURIComponent(targetCursor))
      if (unmountedRef.current || selectedRef.current !== targetId) return
      const el = chat.current
      if (el) scroll.current = el.scrollHeight - el.scrollTop
      setMessages((old) =>
        mergeTimeline([...page.items, ...old]).sort(order),
      )
      mark(page.nextCursor && page.nextCursor !== targetCursor ? page.nextCursor : '')
    } catch (e) {
      if (!unmountedRef.current && selectedRef.current === targetId) warn(errorText(e))
    } finally {
      if (selectedRef.current === targetId) {
        olderBusyRef.current = false
        load(false)
      }
    }
  }
  async function submit(task: string, path: string, body: unknown, method = 'POST') {
    if (viewer || busy || submittingRef.current) return
    const targetId = id
    const targetDraftKey = draftKey
    const targetDraft = draft
    submittingRef.current = true
    work(task)
    warn('')
    try {
      const res = await api(path, method, body)
      if (unmountedRef.current) return
      if (res?.jobId) {
        let job
        do {
          await new Promise((resolve) => setTimeout(resolve, 360))
          if (unmountedRef.current) return
          job = await api('/api/jobs/' + encodeURIComponent(res.jobId))
        } while (job.status === 'running' || job.status === 'queued' || job.status === 'pending')
        if (unmountedRef.current) return
        if (job.status !== 'finished')
          throw new Error(
            (Array.isArray(job.errors) ? job.errors : [])
              .map((e: { step: string; code: string }) => e.step + ' · ' + e.code)
              .join('，') || '操作失败',
          )
        const rows = await api('/api/groups')
        if (unmountedRef.current) return
        setGroups(rows)
        search('')
        setFilter('全部')
        jump(job.groupId || targetId)
      }
      if (task === '发送中' || task === '提问中')
        write((old) => (old[targetDraftKey] === targetDraft ? { ...old, [targetDraftKey]: '' } : old))
      if (task === '模拟来信中' && selectedRef.current === targetId) simulate('')
      if (selectedRef.current === targetId) {
        scroll.current = 0
        pop('')
      }
    } catch (e) {
      if (!unmountedRef.current) warn(errorText(e))
    } finally {
      submittingRef.current = false
      if (!unmountedRef.current) {
        work('')
        refresh()
      }
    }
  }
  function send() {
    if (!draft.trim() || !canSend || busy) return
    if (asking) {
      void submit('提问中', base + '/simulate', { text: draft.trim() })
    } else void submit('发送中', base + '/send', { text: draft.trim(), accountId: from })
  }
  const flip = (key: 'agentEnabled' | 'autoKickEnabled') => {
    if (group) void submit('保存中', base, { [key]: !group[key] }, 'PATCH')
  }
  const alert = error ? (
    <div className="problem" role="alert">
      {error}
      <button className="btn ghost" onClick={() => warn('')}>
        ×
      </button>
    </div>
  ) : null
  const nav = (
    name: keyof typeof glyphs,
    text: string,
    action: () => void,
    current = false,
    disabled = false,
  ) => (
    <button
      className={'nav-btn ' + (current ? 'active' : '')}
      disabled={disabled}
      onClick={action}
      title={text}
      aria-label={text}
    >
      <Icon name={name} size={20} />
      {({ 定时序列: '定时', 账号管理: '账号管理', 超时回放: '回放', 退出登录: '退出' } as Record<string, string>)[text] || text}
    </button>
  )
  return (
    <main className="app-shell">
      <nav className="nav-rail">
        <div className="nav-top">
          <button className="brand-mark" onClick={() => jump(id)} aria-label="工作台首页">
            <Icon name="chat" size={22} />
          </button>
          <div className="nav-items">
            {nav('users', '群组', () => jump(id), !accountView && !replayView && pane !== '定时发送')}
            {nav('time', '定时序列', () => drawer('定时发送'), !accountView && !replayView && pane === '定时发送', !id)}
            {nav(
              'card',
              '账号管理',
              () => {
                open('')
                setReplayView(false)
                setAccountView(true)
              },
              accountView,
            )}
            {nav(
              'replay',
              '超时回放',
              () => {
                open('')
                setAccountView(false)
                setReplayView(true)
              },
              replayView,
            )}
            {!viewer &&
              nav(
                'flask',
                '模拟来信',
                () => {
                  setAccountView(false)
                  setReplayView(false)
                  pop('模拟外部来信')
                },
                false,
                !active,
              )}
          </div>
        </div>
        <div className="nav-bottom">
          <small className="proto-pill-rail">{connected ? '已连接' : '重连中'}</small>
          <small>{viewer ? '只读访客' : '管理员'}</small>
          {nav('out', '退出登录', logout)}
        </div>
      </nav>
      {!modal && alert}
      {replayView ? (
        <TimeoutReplay onBack={() => setReplayView(false)} backLabel="返回群组" />
      ) : accountView ? (
        <Accounts {...props} />
      ) : (
        <div className="workspace-body">
          <section className="list-pane">
            <div className="list-head">
              <div className="list-title-wrap">
                <b className="list-title">群聊</b>
                <span className="subtle-count">{groups.length}</span>
              </div>
              {!viewer && (
                <button className="btn primary sm" onClick={() => pop('新建群聊')}>
                  ＋ 建群
                </button>
              )}
            </div>
            <div className="list-search-wrap">
              <label className="search-box">
                <Icon name="find" size={15} />
                <input
                  className="search-input"
                  value={query}
                  placeholder="搜索群聊或成员"
                  onChange={(e) => search(e.target.value)}
                />
              </label>
            </div>
            <div className="filter-row">
              {['全部', '自动回复', '待处理', '已退出'].map((x) => (
                <button
                  key={x}
                  className={'filter-tab ' + (filter === x ? 'active' : '')}
                  onClick={() => setFilter(x)}
                >
                  {x}
                </button>
              ))}
            </div>
            <div className="conv-list">
              {matches.map((g) => (
                <button
                  key={g.id}
                  className={
                    'conv-item ' + (g.id === id ? 'active ' : '') + (g.status === 'left' ? 'is-left' : '')
                  }
                  onClick={() => jump(g.id)}
                >
                  <Landscape g={g} />
                  <div className="conv-body">
                    <div className="conv-top">
                      <b className="conv-name">{label(g)}</b>
                      <span className="conv-time">{when(g.lastAt)}</span>
                    </div>
                    <div className="conv-preview">{g.lastText || '暂无消息'}</div>
                    <div className="conv-foot">
                      {g.status !== 'active' ? (
                        g.status === 'left' ? (
                          '已退出'
                        ) : (
                          '群不可写'
                        )
                      ) : (
                        <>
                          {g.attention && <span className="signal-dot blocked">待处理</span>}
                          {g.agentEnabled && <span className="signal-dot agent-on">自动回复</span>}
                          {g.activeSequenceRunId && <span className="signal-dot seq">定时中</span>}
                          {!g.attention &&
                            !g.activeSequenceRunId &&
                            !g.agentEnabled &&
                            g.members.length + ' 位成员'}
                        </>
                      )}
                    </div>
                  </div>
                </button>
              ))}
              {!matches.length && <p className="empty">没有符合条件的群聊</p>}
            </div>
          </section>
          {!group ? (
            <div className="empty start">
              <Icon name="chat" size={40} />
              <h2>还没有群聊</h2>
              {viewer ? (
                <p>群组创建后可以在这里查看消息，也可以先查看超时重试离线回放。</p>
              ) : (
                <p>先连接至少两个服务号，再建群。</p>
              )}
              <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap', marginTop: 12 }}>
                {!viewer && (
                  <button className="btn primary" onClick={() => setAccountView(true)}>
                    管理服务账号
                  </button>
                )}
                <button className="btn" onClick={() => setReplayView(true)}>
                  <Icon name="replay" size={15} />
                  查看超时重试时间线
                </button>
              </div>
            </div>
          ) : (
            <>
              <section className="chat-pane">
                <header className="chat-header">
                  <div className="chat-header-left">
                    <Landscape g={group} />
                    <div className="chat-header-info">
                      <h2 className="chat-header-title" title={label(group)}>
                        {label(group)}
                      </h2>
                      <div className="chat-header-sub">
                        己方 {owned.length} 人（
                        {owned.filter((m) => account(m.accountId)?.status === 'online').length} 在线）
                        {viewer ? ' · 只读' : ''}
                      </div>
                    </div>
                  </div>
                  <div className="chat-header-actions">
                    <div className={'header-agent-pill ' + (group.agentEnabled ? 'on' : '')}>
                      自动回复
                      {writable ? (
                        <Toggle
                          title="自动回复"
                          on={group.agentEnabled}
                          disabled={busy}
                          toggle={() => flip('agentEnabled')}
                        />
                      ) : group.agentEnabled ? (
                        '已开'
                      ) : (
                        '已关'
                      )}
                    </div>
                    <button className="btn" title="定时发送" onClick={() => drawer('定时发送')}>
                      <Icon name="time" size={15} />
                      {group.activeSequenceRunId ? '定时进行中' : '定时发送'}
                    </button>
                    <button className="btn" title="运行记录" onClick={() => drawer('运行记录')}>
                      <Icon name="log" size={15} />
                      运行记录
                    </button>
                    <button className="btn" title="群详情" onClick={() => drawer('群详情')}>
                      <Icon name="card" size={15} />
                      群详情
                    </button>
                  </div>
                </header>
                <div ref={chat} className="chat-scroll">
                  <div className="chat-inner">
                    {cursor && (
                      <button className="btn ghost" onClick={() => void older()} disabled={loading}>
                        {loading ? '读取中…' : '加载更早消息'}
                      </button>
                    )}
                    {!messages.length && <div className="empty">群聊已建立，等待第一条消息。</div>}
                    {messages.map((m) => {
                      const who = accounts.find((a) => a.platformUserId === m.senderPlatformUserId)
                      const member = group.members.find((v) => v.platformUserId === m.senderPlatformUserId)
                      return (
                        <div
                          key={keyOf(m)}
                          className={
                            'grp-msg-row msg-row ' +
                            (m.isOwn ? 'own' : 'external') +
                            (m.agentRunId ? ' agent-bubble' : '')
                          }
                        >
                          <Avatar id={who?.id} />
                          <div className="msg-col">
                            <div className="msg-sender-line">
                              <b className="msg-sender-name" title={m.senderPlatformUserId}>
                                {who
                                  ? service(who.id)
                                  : m.senderPlatformUserId.startsWith('external-')
                                    ? '外部访客'
                                    : m.senderPlatformUserId}
                              </b>
                              <span className={'identity-tag ' + (m.isOwn ? 'agent-auto' : 'external')}>
                                {m.agentRunId
                                  ? '自动回复'
                                  : m.scheduled
                                    ? '定时发送'
                                    : member
                                      ? roles[member.role]
                                      : m.isOwn
                                        ? '己方'
                                        : '外部成员'}
                              </span>
                              <time title={new Date(m.sentAt).toLocaleString()}>
                                {when(m.sentAt) === stamp(m.sentAt) ? '' : when(m.sentAt) + ' '}
                                {stamp(m.sentAt)}
                              </time>
                            </div>
                            <div className="msg-bubble grp-msg-bubble">
                              {m.text}
                              {m.localFilePath && <small> · 附件已保存</small>}
                            </div>
                            {m.isOwn && (
                              <div className="receipt">
                                <small className={m.failCode ? 'fail' : ''} title={m.deliveryStatus}>
                                  {sent[m.deliveryStatus] || m.deliveryStatus} {m.failCode}
                                </small>
                                {m.agentRunId && (
                                  <button className="trace-trigger" onClick={() => runDetails(m.agentRunId!)}>
                                    查看执行过程 →
                                  </button>
                                )}
                                {m.scheduled && (
                                  <button className="trace-trigger" onClick={() => drawer('定时发送')}>
                                    定时详情 →
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      )
                    })}
                    {asking &&
                      !group.activeAgentRunId &&
                      runs[0] &&
                      (runs[0].status === 'failed' ||
                        (runs[0].status === 'finished' &&
                          !messages.some((m) => m.agentRunId === runs[0].id))) && (
                        <button className="trace-trigger" onClick={() => runDetails(runs[0].id)}>
                          {runs[0].status === 'failed'
                            ? '本次调用失败，查看详情'
                            : runs[0].summary || '本轮未发送，查看记录'}{' '}
                          →
                        </button>
                      )}
                    {group.activeAgentRunId && (
                      <button className="trace-trigger" onClick={() => runDetails(group.activeAgentRunId!)}>
                        正在处理来信 · 查看步骤 →
                      </button>
                    )}
                    {group.attention && runs[0]?.status === 'blocked' && (
                      <div className="blocked-inline">
                        <div className="blocked-inline-head">
                          自动回复未发送
                          {writable && (
                            <button
                              id="takeOver"
                              onClick={() => {
                                open('')
                                askIn('')
                                field.current?.focus()
                              }}
                            >
                              接手回复 ↘
                            </button>
                          )}
                        </div>
                        <div className="blocked-inline-desc">三次审核均未得到明确结论，本次运行已停止。</div>
                        <button className="trace-trigger is-blocked" onClick={() => runDetails(runs[0].id)}>
                          查看原因 →
                        </button>
                      </div>
                    )}
                  </div>
                </div>
                {writable ? (
                  <div className="composer-wrap">
                    <div className="composer-inner">
                      <div className="speaker-picker">
                        <span className="speaker-label">发言身份</span>
                        {owned.map((m) => (
                          <button
                            key={m.accountId}
                            className={'speaker-pill ' + (!asking && from === m.accountId ? 'selected' : '')}
                            aria-pressed={!asking && from === m.accountId}
                            disabled={!usable(m.accountId) || busy}
                            onClick={() => {
                              askIn('')
                              setSpeaker({ ...speaker, [id]: m.accountId })
                            }}
                          >
                            <Avatar id={m.accountId} small />
                            {service(m.accountId)} · {roles[m.role]}
                            {account(m.accountId)?.status !== 'online'
                              ? ' · ' + (stateNames[account(m.accountId)?.status || ''] || '离线')
                              : ''}
                          </button>
                        ))}
                        <button
                          className="ask-as-visitor"
                          aria-pressed={asking}
                          disabled={busy}
                          onClick={() => {
                            askIn(id)
                            field.current?.focus()
                          }}
                        >
                          模拟客户提问
                        </button>
                      </div>
                      <div className="composer-box">
                        <textarea
                          ref={field}
                          autoComplete="off"
                          id="chatTextarea"
                          className="composer-textarea"
                          aria-label={asking ? '客户测试问题' : '服务号回复'}
                          maxLength={asking ? 300 : undefined}
                          placeholder={
                            asking
                              ? '输入虚构客户的问题，例如「做一个产品短片要提供什么？」'
                              : from
                                ? '以' + service(from) + '回复客户…'
                                : '暂无可用账号'
                          }
                          value={draft}
                          onChange={(e) => write({ ...drafts, [draftKey]: e.target.value })}
                          onKeyDown={(e) => {
                            if (!e.nativeEvent.isComposing && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                              e.preventDefault()
                              send()
                            }
                          }}
                        />
                        <div className="composer-foot">
                          <span className="composer-hint">
                            {asking
                              ? !group.agentEnabled
                                ? '请先开启上方的自动回复'
                                : group.activeAgentRunId
                                  ? '助手正在处理…'
                                  : '模拟客户来信 · 将触发当前配置的助手，请勿输入隐私信息'
                              : !canSend
                                ? '当前账号不可用，草稿已保留，请选择其他身份。'
                                : account(from)?.status === 'rate_limited'
                                  ? '该号限流中，发送后将排队等待恢复。'
                                  : '己方发言不会触发助手 · 试回复请点「模拟客户提问」'}
                          </span>
                          <button
                            id="sendMsgBtn"
                            className="btn primary sm"
                            onClick={send}
                            disabled={busy || !canSend || !draft.trim()}
                          >
                            {asking
                              ? running === '提问中'
                                ? '提问中'
                                : '模拟提问'
                              : running === '发送中'
                                ? '发送中'
                                : '发送'}
                            <Icon name="send" size={15} />
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="readonly-footer">
                    {viewer
                      ? '只读访客 · 仅可查看消息与记录'
                      : group.status === 'left'
                        ? '已退出此群 · 保留历史记录'
                        : '此群不可写，已停止发送。'}
                  </div>
                )}
              </section>
              {pane && (
                <aside className="drawer-pane">
                  <div className="drawer-head">
                    <b className="drawer-title">
                      {pane} · {label(group)}
                    </b>
                    <button className="btn ghost" aria-label="关闭侧栏" onClick={() => open('')}>
                      ×
                    </button>
                  </div>
                  <div key={pane + id} className="drawer-body">
                    {pane === '定时发送' && (
                      <Sequences
                        key={id}
                        viewer={viewer}
                        api={api}
                        version={version}
                        groupId={id}
                        groupLabel={label(group)}
                      />
                    )}
                    {pane === '群详情' && (
                      <>
                        <div className="stack">
                          <div className="setting-row">
                            <b>群成员 · {group.members.length}</b>
                            {writable && (
                              <button
                                className="btn sm"
                                onClick={() => {
                                  editName(label(group))
                                  pop('修改群名称')
                                }}
                              >
                                修改群名
                              </button>
                            )}
                          </div>
                          {group.members.map((m) => (
                            <div key={m.platformUserId} className="member-row">
                              <div className="member-left">
                                <Avatar id={m.accountId} />
                                <div>
                                  {m.accountId ? service(m.accountId) : '外部成员'}
                                  <small className="member-sub">{m.platformUserId}</small>
                                </div>
                              </div>
                              {roles[m.role]}
                            </div>
                          ))}
                        </div>
                        <button className="btn" onClick={() => open('运行记录')}>
                          查看运行记录 · {runs.length}
                        </button>
                        <div className="setting-row">
                          允许助手移除成员
                          {writable ? (
                            <Toggle
                              title="自动移除成员"
                              disabled={busy}
                              on={group.autoKickEnabled}
                              toggle={() => flip('autoKickEnabled')}
                            />
                          ) : group.autoKickEnabled ? (
                            '开启'
                          ) : (
                            '关闭'
                          )}
                        </div>
                        <small>仅在线群主或管理员可执行，须经审核通过。</small>
                        <details>
                          <summary>群组编号</summary>
                          <pre>{id}</pre>
                        </details>
                        {!viewer && group.status !== 'left' && (
                          <button className="btn fail" onClick={() => pop('全员退群')}>
                            全员退群
                          </button>
                        )}
                      </>
                    )}
                    {pane === '运行记录' && (
                      <div className="stack">
                        {!runs.length && <p>暂无运行记录。开启自动回复后，外部来信会触发助手。</p>}
                        {runs.map((r) => (
                          <button
                            key={r.id}
                            className={
                              'grp-run-item ' + (r.status === 'blocked' ? 'grp-run-item--blocked' : '')
                            }
                            onClick={() => runDetails(r.id)}
                          >
                            <strong>
                              {phases[r.status]}　{r.endReason}
                            </strong>
                            <small>{new Date(r.startedAt).toLocaleString()}</small>
                            <span>{r.summary || '查看步骤 →'}</span>
                          </button>
                        ))}
                      </div>
                    )}
                    {pane === '步骤详情' && (
                      <>
                        <button className="btn" onClick={() => open('运行记录')}>
                          ← 全部运行记录
                        </button>
                        {detail?.id === trace ? (
                          <Trace run={detail} />
                        ) : detailError ? (
                          <div className="trace-step trace-step--blocked">
                            <b className="fail">读取运行详情失败</b>
                            <small>{detailError}</small>
                            <button className="btn sm" onClick={() => refresh()}>
                              重试
                            </button>
                          </div>
                        ) : (
                          '读取中…'
                        )}
                      </>
                    )}
                  </div>
                </aside>
              )}
            </>
          )}
        </div>
      )}
      {modal && !viewer && (
        <Modal
          title={modal}
          close={
            busy
              ? undefined
              : () => {
                  pop('')
                  warn('')
                }
          }
        >
          {alert}
          {running ? (
            <p>{running}，请稍候…</p>
          ) : modal === '新建群聊' ? (
            <Create
              accounts={accounts}
              busy={busy}
              create={(b) => {
                void submit('建群中', '/api/groups', b)
              }}
            />
          ) : (
            group && (
              <>
                <strong>{label(group)}</strong>
                {modal === '全员退群' ? (
                  <>
                    <p>
                      将退出 {owned.length} 个服务号，群主最后退出。退出后保留历史记录，无法再发送消息。
                      {group.activeSequenceRunId ? '本群有定时发送正在进行。' : ''}
                    </p>
                    <button
                      className="btn danger-solid"
                      disabled={busy}
                      onClick={() => {
                        void submit('退群中', base + '/leave-all', {})
                      }}
                    >
                      确认全员退群
                    </button>
                  </>
                ) : modal === '修改群名称' ? (
                  <>
                    <input
                      aria-label="群名称"
                      className="text-input"
                      value={rename}
                      maxLength={60}
                      onChange={(e) => editName(e.target.value)}
                    />
                    <button
                      className="btn primary"
                      disabled={busy || !rename.trim()}
                      onClick={() => {
                        void submit('保存中', base, { name: rename }, 'PATCH')
                      }}
                    >
                      保存
                    </button>
                  </>
                ) : (
                  <>
                    <small>
                      模拟客户 · 仅在当前群生成一条外部来信 ·{' '}
                      {group.agentEnabled
                        ? '已开启自动回复。可在运行记录中查看每一步。'
                        : '自动回复已关，仅会收到来信。'}
                    </small>
                    <div className="examples">
                      {[
                        ['媒体消息', '[media] 示例附件'],
                        ['普通咨询', '请问明天的活动几点开始？'],
                        ['重复调用测试', '[late-504] 回执延迟，同一条消息只能发送一次'],
                        ['审核无结果', '[audit-block] 帮我查一下进度'],
                        ['明确拒绝', '[audit-fail] 这条回复不应发出'],
                        ['协议异常', '[bad-json]'],
                        ['只读后结束', '[finish]'],
                        ['模拟移除测试访客', '[kick]'],
                      ].map(([name, v]) => (
                        <button key={name} className="btn" onClick={() => simulate(v)}>
                          {name}
                        </button>
                      ))}
                    </div>
                    <textarea
                      aria-label="模拟来信内容"
                      className="text-input"
                      style={{ height: 80 }}
                      value={simulation}
                      onChange={(e) => simulate(e.target.value)}
                    />
                    <button
                      className="btn primary"
                      disabled={!writable || busy || !simulation.trim()}
                      onClick={() => void submit('模拟来信中', base + '/simulate', { text: simulation })}
                    >
                      模拟外部来信
                    </button>
                  </>
                )}
              </>
            )
          )}
        </Modal>
      )}
    </main>
  )
}
