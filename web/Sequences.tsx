import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import './sequences.css'

type Props = {
  groupId: string
  groupLabel: string
  viewer: boolean
  version: number
  api: (path: string, method?: string, body?: unknown) => Promise<any>
}
type Group = {
  id: string
  status: string
  activeSequenceRunId?: string | null
}
type Step = { index: number, accountRole: 'admin' | 'member', delaySeconds: number, text: string }
type Template = { id: string, name: string, steps: Step[] }
type Vars = Record<string, string>
type PreviewStep = Step & { resolvedVars: Vars, varSources: Vars }
type Plan = { ok: boolean, steps: PreviewStep[], errors: { stepIndex: number, key: string }[] }
type Run = {
  id: string
  sequenceId: string
  status: string
  currentStepIndex: number
  startedAt: string
  steps: (PreviewStep & {
    status: string, scheduledAt: string | null, sentAt: string | null, accountId?: string, failCode?: string
  })[]
}

const labels: Vars = {
  running: '执行中', failed: '失败', stopped: '已停止', finished: '已完成',
  pending: '等待中', accepted: '待确认', sent: '已发送', skipped: '已跳过',
  left: '已退群', unreachable: '不可达', active: '可用',
}
const errors: Vars = {
  SEQUENCE_ALREADY_RUNNING: '此群已有序列在执行，请等它结束后再启动。',
  GROUP_NOT_ACTIVE: '当前群组不可用，无法启动新序列。',
  UNRESOLVED_PLACEHOLDER: '存在未填写的变量，请返回检查。',
  SEQUENCE_NOT_FOUND: '找不到这个序列，请重新选择。',
  INVALID_SEQUENCE_STEP: '请检查每一步的消息内容和延迟时间。',
  INVALID_SEQUENCE_VARS: '请检查变量名称和值。',
}
function errorText(error: any) {
  const code = error?.code ?? error?.error ?? error?.message
  return errors[code] ?? error?.message ?? '操作失败，请稍后重试。'
}
function keysFor(steps: Step[]) {
  return [...new Set(steps.flatMap(step =>
    Array.from(step.text.matchAll(/\{([A-Za-z0-9_]+)\}/g), match => match[1]!)))]
}
function stepCaption(step: Step) {
  return '第 ' + step.index + ' 步 · ' + (step.accountRole === 'admin' ? '管理员' : '普通成员') +
    ' · ' + (step.delaySeconds ? '延迟 ' + step.delaySeconds + ' 秒' : '立即发送')
}
function time(value: string) {
  return new Date(value).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  })
}
function runsPath(groupId: string) {
  return '/api/groups/' + encodeURIComponent(groupId) + '/sequence-runs'
}

function Modal({ title, children, close, busy }: {
  title: string, children: ReactNode, close: () => void, busy: boolean
}) {
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !busy) close()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [busy, close])

  const content = <div
    className="ksq-overlay"
    role="dialog"
    aria-modal="true"
    aria-label={title}
    onClick={event => {
      if (event.target === event.currentTarget && !busy) close()
    }}
  >
    <div className="ksq-modal">
      <div className="ksq-line ksq-head">
        <h2>{title}</h2>
        <button type="button" className="ksq-close" aria-label="关闭" disabled={busy} onClick={close}>×</button>
      </div>
      {children}
    </div>
  </div>

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content
}

function Creator({ api, close, saved }: Pick<Props, 'api'> & {
  close: () => void, saved: (template: Template) => void
}) {
  const [name, setName] = useState('')
  const [steps, setSteps] = useState<Step[]>([{ index: 1, accountRole: 'admin', text: '', delaySeconds: 0 }])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  function change(index: number, patch: Partial<Step>) {
    setSteps(steps.map(step => step.index === index ? { ...step, ...patch } : step))
  }
  async function save() {
    if (busy) return
    if (!name.trim() || steps.some(step => !step.text.trim())) {
      setError('请填写序列名称和每一步的消息内容。')
      return
    }
    setBusy(true)
    try {
      const body = { name: name.trim(), steps }
      const { id } = await api('/api/sequences', 'POST', body)
      saved({ ...body, id })
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }
  return <Modal title="新建序列" busy={busy} close={close}>
    <form onSubmit={event => { event.preventDefault(); void save() }}>
      <fieldset className="ksq-scroll" disabled={busy}>
        <label>序列名称<input required placeholder="例如，新成员欢迎流程" value={name}
          onChange={event => setName(event.target.value)} /></label>
        <p className="ksq-note">用 {'{name}'} 插入变量，名称可包含英文字母、数字和下划线。首步从启动时计时，其余步骤从上一步确认发送或跳过时计时。</p>
        {steps.map(step => <div className="ksq-block" key={step.index}>
          <div className="ksq-line">
            <strong>第 {step.index} 步</strong>
            {steps.length > 1 && <button className="ksq-link" type="button" onClick={() =>
              setSteps(steps.filter(item => item !== step).map((item, i) => ({ ...item, index: i + 1 })))
            }>移除此步</button>}
          </div>
          <div className="ksq-pair">
            <label>发送角色<select value={step.accountRole}
              onChange={event => change(step.index, { accountRole: event.target.value as Step['accountRole'] })}>
              <option value="admin">管理员（可由群主代发）</option><option value="member">普通成员</option>
            </select></label>
            <label>延迟（秒）<input type="number" min="0" step="any" required
              value={Number.isNaN(step.delaySeconds) ? '' : step.delaySeconds}
              onChange={event => change(step.index, { delaySeconds: event.target.valueAsNumber })} /></label>
          </div>
          <label>消息内容<textarea required rows={3} value={step.text} placeholder="欢迎 {name} 加入群聊！"
            onChange={event => change(step.index, { text: event.target.value })} /></label>
        </div>)}
        <button type="button" className="ksq-add" onClick={() =>
          setSteps([...steps, { index: steps.length + 1, accountRole: 'member', text: '', delaySeconds: 0 }])
        }>＋ 添加步骤</button>
      </fieldset>
      {error && <div className="ksq-modal-alert"><p role="alert">{error}</p></div>}
      <div className="ksq-actions">
        <button type="button" disabled={busy} onClick={close}>取消</button>
        <button className="ksq-primary" disabled={busy}>{busy ? '保存中…' : '保存序列'}</button>
      </div>
    </form>
  </Modal>
}

function Fields({ keys, values, change, inherited }: {
  keys: string[], values: Vars, change: (vars: Vars) => void, inherited?: Vars
}) {
  return <div className="ksq-pair">{keys.map(key => <label key={key}>
    <span className="ksq-var">{'{' + key + '}'}</span>
    <input value={Object.hasOwn(values, key) ? values[key] : ''}
      placeholder={inherited ? (Object.hasOwn(inherited, key) ? '沿用 ' + inherited[key] : '留空则沿用') : '填写默认值'}
      onChange={event => change({ ...values, [key]: event.target.value })} />
  </label>)}</div>
}

function Values({ step }: { step: PreviewStep }) {
  const entries = Object.entries(step.resolvedVars)
  if (!entries.length) return null
  return <div className="ksq-values">{entries.map(([key, value]) => {
    const source = step.varSources[key]!
    return <div key={key}>
      <span className="ksq-var">{'{' + key + '}'}</span>
      <span>{value}</span>
      <span className="ksq-source-pill">{source === 'default' ? '默认值' : '第 ' + source.slice(5) + ' 步'}</span>
    </div>
  })}</div>
}

function Progress({ run, name }: { run: Run, name: string | undefined }) {
  const done = run.steps.filter(step => step.status === 'sent' || step.status === 'skipped').length
  return <>
    <div className="ksq-line">
      <strong>{name ?? '序列执行'}</strong>
      <span className={'ksq-tag is-' + run.status}>{labels[run.status] ?? run.status}</span>
    </div>
    <p className="ksq-note">{time(run.startedAt)} 启动 · 已处理 {done} / {run.steps.length} 步</p>
    <progress max={run.steps.length} value={done} aria-label="序列完成进度" />
    <ol className="ksq-timeline">{run.steps.map(step =>
      <li key={step.index} className={'is-' + step.status}>
        <div className="ksq-line">
          <strong>第 {step.index} 步 · {step.accountRole === 'admin' ? '管理员' : '普通成员'}</strong>
          <span className={'ksq-tag is-' + step.status}>{labels[step.status] ?? step.status}</span>
        </div>
        <p className="ksq-text">{step.text}</p>
        {step.sentAt && <small>{step.status === 'skipped' ? '无可用账号 · 跳过于 ' : '发送于 '}{time(step.sentAt)}</small>}
        {step.status === 'pending' && step.scheduledAt && run.status === 'running' && <small>计划于 {time(step.scheduledAt)}</small>}
        {step.status === 'accepted' && <small>已进入发件箱，等待发送确认</small>}
        {step.failCode && <small className="ksq-error">{step.failCode}</small>}
        {Object.keys(step.resolvedVars).length > 0 &&
          <details><summary>变量来源</summary><Values step={step} /></details>}
      </li>)}</ol>
  </>
}

export default function Sequences({ groupId, groupLabel, viewer, version, api }: Props) {
  const [group, setGroup] = useState<Group | null>(null)
  const [templates, setTemplates] = useState<Template[]>([])
  const [sequenceId, setSequenceId] = useState('')
  const [vars, setVars] = useState<Vars>({})
  const [stepVars, setStepVars] = useState<Record<number, Vars>>({})
  const [creating, setCreating] = useState(false)
  const [plan, setPlan] = useState<Plan | null>(null)
  const [latest, setLatest] = useState<{ groupId: string, run: Run | null }>()
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [loadError, setLoadError] = useState('')
  const [runError, setRunError] = useState('')
  const [refresh, setRefresh] = useState(0)

  const template = templates.find(item => item.id === sequenceId)
  const run = latest?.groupId === groupId ? latest.run : null
  const keys = template ? keysFor(template.steps) : []
  const running = !!group?.activeSequenceRunId || run?.status === 'running'
  const canStart = !!template && group?.status === 'active' && !running && !busy

  useEffect(() => {
    let active = true
    Promise.all([api('/api/groups'), api('/api/sequences')]).then(([items, list]: [Group[], Template[]]) => {
      if (!active) return
      const current = Array.isArray(items) ? items.find(item => item.id === groupId) ?? null : null
      setGroup(current)
      setTemplates(list)
      setSequenceId(id => (id && list.some(item => item.id === id)) ? id : list[0]?.id || '')
      setLoadError('')
    }).catch(err => { if (active) setLoadError(errorText(err)) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [api, groupId, version, refresh])

  useEffect(() => {
    if (!groupId) return
    let active = true
    async function load() {
      const runId = group?.activeSequenceRunId || (await api(runsPath(groupId)))[0]?.id
      if (!active) return
      const detail = runId ? await api('/api/sequence-runs/' + encodeURIComponent(runId)) : null
      if (active) {
        setLatest({ groupId, run: detail })
        setRunError('')
      }
    }
    load().catch(err => { if (active) setRunError(errorText(err)) })
    return () => { active = false }
  }, [api, groupId, group?.activeSequenceRunId, version, refresh])

  function resetValues() {
    setVars({})
    setStepVars({})
    setPlan(null)
    setError('')
  }

  async function submit(start: boolean) {
    if (!canStart || viewer || (start && !plan?.ok)) return
    setBusy(true)
    setError('')
    try {
      const result = await api(runsPath(groupId) + (start ? '' : '/preflight'), 'POST', { sequenceId, vars, stepVars })
      if (start) {
        setPlan(null)
        setGroup(current => current ? { ...current, activeSequenceRunId: result.runId } : current)
        setRefresh(n => n + 1)
      } else {
        setPlan(result)
      }
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const inherited: Vars = Object.create(null)
  for (const [key, value] of Object.entries(vars)) if (value.trim()) inherited[key] = value

  const progressCard = <aside className="ksq-card" aria-label="最近执行">
    <div className="ksq-card-head">
      <h2>{running ? '执行进度' : '最近执行'}</h2>
      {run && <span className={'ksq-tag is-' + run.status}>{labels[run.status] ?? run.status}</span>}
    </div>
    {runError && <p role="alert">{runError}</p>}
    {run ? <Progress run={run} name={templates.find(item => item.id === run.sequenceId)?.name} />
      : <div className="ksq-empty"><span aria-hidden="true">◷</span>
        {latest?.groupId !== groupId && !runError ? '正在查询进度…' : '当前群组暂无执行记录'}
      </div>}
  </aside>

  const setupCard = <fieldset className="ksq-card" disabled={busy}>
    <div className="ksq-card-head">
      <h2>{viewer ? '序列模板' : '发送设置'}</h2>
      {template && <small>共 {template.steps.length} 步</small>}
    </div>
    <label>消息序列<select value={sequenceId} disabled={busy || !templates.length} onChange={event => {
      setSequenceId(event.target.value)
      resetValues()
    }}>
      {!template && <option value="">{loading ? '加载中…' : '请选择序列'}</option>}
      {templates.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select></label>

    {!loading && group && group.status !== 'active' &&
      <p className="ksq-note">当前群组{labels[group.status] ?? group.status}，无法启动新序列。</p>}

    {!template && <div className="ksq-empty">{loading ? '正在加载序列…' :
      viewer ? '暂无序列模板' : '暂无序列，点击上方「＋ 新建序列」添加。'}</div>}

    {template && <>
      {!viewer && keys.length > 0 && <div className="ksq-section">
        <h2>默认变量</h2>
        <p className="ksq-note">分步填写的值会从该步起持续生效，留空则沿用前值。</p>
        <Fields keys={keys} values={vars} change={setVars} />
      </div>}

      <div className="ksq-section">
        <div className="ksq-line">
          <h2>发送步骤</h2>
          <small>{template.steps.length} 步</small>
        </div>
        {template.steps.map((step, i) => {
          const prior = { ...inherited }
          const overrides = stepVars[step.index] ?? {}
          for (const [key, value] of Object.entries(overrides)) if (value.trim()) inherited[key] = value
          const upcomingKeys = keysFor(template.steps.slice(i))
          const count = Object.values(overrides).filter(value => value.trim()).length
          return <div className="ksq-block" key={template.id + '-' + step.index}>
            <strong>{stepCaption(step)}</strong>
            <p className="ksq-text">{step.text}</p>
            {!viewer && !!upcomingKeys.length && <details>
              <summary>分步变量{count ? ' · 已设置 ' + count + ' 项' : ''}</summary>
              <Fields keys={upcomingKeys} values={overrides} inherited={prior}
                change={values => setStepVars({ ...stepVars, [step.index]: values })} />
            </details>}
          </div>
        })}
      </div>

      {!viewer && <div className="ksq-foot">
        {error && !plan && <p role="alert">{error}</p>}
        <div className="ksq-foot-row">
          <small>{running ? '此群已有序列执行中' : '无可用账号的步骤将跳过'}</small>
          <button type="button" className="ksq-primary" disabled={!canStart} onClick={() => void submit(false)}>
            {busy && !plan ? '预检中…' : '预检序列'}
          </button>
        </div>
      </div>}
    </>}
  </fieldset>

  return <section className="ksq" aria-label="定时序列">
    <div className="ksq-context">
      <div className="ksq-context-main">
        <span className="ksq-context-kicker">发往当前群</span>
        <div className="ksq-context-group">
          <span className="ksq-context-name" title={groupLabel}>{groupLabel}</span>
          {group && group.status !== 'active' &&
            <span className={'ksq-tag is-' + group.status}>{labels[group.status] ?? group.status}</span>}
        </div>
      </div>
      {!viewer && <button type="button" className="ksq-primary ksq-sm" disabled={busy} onClick={() => setCreating(true)}>
        ＋ 新建序列
      </button>}
    </div>

    {loadError && <p role="alert">{loadError}</p>}

    <div className="ksq-stack">
      {running ? <>{progressCard}{setupCard}</> : <>{setupCard}{progressCard}</>}
    </div>

    {!viewer && creating && <Creator api={api} close={() => setCreating(false)} saved={item => {
      setTemplates(list => [...list.filter(t => t.id !== item.id), item])
      setSequenceId(item.id)
      resetValues()
      setCreating(false)
      setRefresh(n => n + 1)
    }} />}

    {!viewer && plan && <Modal title="启动前预检" busy={busy} close={() => { setPlan(null); setError('') }}>
      <div className="ksq-scroll">
        <div className={'ksq-preflight-head' + (plan.ok ? '' : ' is-err')}>
          <strong>{groupLabel} · {template?.name}</strong>
          <p className={plan.ok ? 'ksq-success' : 'ksq-error'}>
            {plan.ok ? '全部 ' + plan.steps.length + ' 步变量已就绪，请核对发送内容。' :
              '有 ' + plan.errors.length + ' 处缺少变量，请返回补充。'}
          </p>
        </div>
        {plan.steps.map(step => {
          const stepErrors = plan.errors.filter(item => item.stepIndex === step.index)
          return <div key={step.index} className={'ksq-block' + (stepErrors.length ? ' is-missing' : '')}>
            <strong>{stepCaption(step)}</strong>
            <p className="ksq-text">{step.text}</p>
            <Values step={step} />
            {stepErrors.map(item =>
              <p className="ksq-missing-line" key={item.stepIndex + '-' + item.key}>
                第 {item.stepIndex} 步缺少变量 {'{' + item.key + '}'}
              </p>)}
          </div>
        })}
      </div>
      {error && <div className="ksq-modal-alert"><p role="alert">{error}</p></div>}
      <div className="ksq-actions">
        <button type="button" disabled={busy} onClick={() => { setPlan(null); setError('') }}>返回修改</button>
        <button type="button" className="ksq-primary" disabled={!canStart || !plan.ok} onClick={() => void submit(true)}>
          {busy ? '启动中…' : '确认启动'}
        </button>
      </div>
    </Modal>}
  </section>
}
