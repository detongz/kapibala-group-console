import { useEffect, useRef, useState } from 'react'
import {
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
} from './timeoutReplayData.ts'
import type { ReplayScenarioId, ReplayState } from './timeoutReplayData.ts'
import './timeoutReplay.css'

type TimeoutReplayProps = {
  standalone?: boolean
  onBack?: () => void
  backLabel?: string
}

export default function TimeoutReplay({
  standalone = false,
  onBack,
  backLabel = '返回',
}: TimeoutReplayProps) {
  const [state, setState] = useState<ReplayState>(() => initialReplayState('A'))
  const eventsBoxRef = useRef<HTMLDivElement | null>(null)
  const currentRowRef = useRef<HTMLButtonElement | null>(null)

  const scenario = getReplayScenario(state.scenarioId)
  const step = scenario.steps[state.stepIndex] ?? scenario.steps[0]!
  const record = step.record
  const atStart = state.stepIndex <= 0
  const atEnd = isAtEnd(state)
  const progressPct =
    scenario.steps.length <= 1 ? 100 : Math.round((state.stepIndex / (scenario.steps.length - 1)) * 100)

  // Auto-advance timer: strictly cleaned up on pause, step change, scenario switch, and unmount.
  useEffect(() => {
    if (!state.playing || atEnd) return
    const timer = window.setTimeout(() => {
      setState((prev) => stepNext(prev))
    }, step.demoDelayMs)
    return () => {
      window.clearTimeout(timer)
    }
  }, [state.playing, state.scenarioId, state.stepIndex, atEnd, step.demoDelayMs])

  useEffect(() => {
    const box = eventsBoxRef.current
    const row = currentRowRef.current
    if (!box || !row) return
    const rowTop = row.offsetTop
    const rowBottom = rowTop + row.offsetHeight
    if (rowTop < box.scrollTop) {
      box.scrollTop = Math.max(0, rowTop - 8)
    } else if (rowBottom > box.scrollTop + box.clientHeight) {
      box.scrollTop = rowBottom - box.clientHeight + 8
    }
  }, [state.scenarioId, state.stepIndex])

  function handleSelectScenario(id: ReplayScenarioId) {
    setState((prev) => selectScenario(prev, id))
  }

  return (
    <section
      className={'tr-pane' + (standalone ? ' tr-pane--standalone' : '')}
      aria-label="超时重试实测时间线回放"
      data-testid="timeout-replay"
    >
      <div className="tr-inner">
        <header className="tr-head">
          <div className="tr-head-main">
            <div className="tr-kicker-row">
              <span className="tr-pill tr-pill--mono">{REPLAY_META.sha}</span>
              <span className="tr-pill tr-pill--ok">离线静态回放 · 模拟网关实测</span>
              <span className="tr-pill tr-pill--info">{REPLAY_META.recordCount} 条脱敏记录</span>
            </div>
            <h1 className="tr-title">超时以后，先查原消息再决定是否补发</h1>
          </div>
          {onBack && (
            <button type="button" className="tr-btn" onClick={onBack}>
              ← {backLabel}
            </button>
          )}
        </header>

        <p className="tr-disclaimer" role="note">
          <span>
            <strong>回放说明：</strong>
            {REPLAY_META.disclaimer}
          </span>
          <span className="tr-pace-note">{REPLAY_META.environment}</span>
        </p>

        {/* 三场景切换 */}
        <div className="tr-tabs" role="tablist" aria-label="选择超时重试场景">
          {REPLAY_SCENARIOS.map((item) => {
            const active = item.id === scenario.id
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-scenario={item.id}
                className={'tr-tab' + (active ? ' is-active' : '')}
                onClick={() => handleSelectScenario(item.id)}
              >
                <div className="tr-tab-top">
                  <span className="tr-tab-code">{item.shortLabel}</span>
                  <span className="tr-tab-seq">{item.sequenceLabel}</span>
                </div>
                <span className="tr-tab-title">{item.title}</span>
                <span className="tr-tab-sub">{item.subtitle}</span>
              </button>
            )
          })}
        </div>

        {/* 播放控制与同号标识 */}
        <div className="tr-toolbar">
          <div className="tr-toolbar-row">
            <div className="tr-controls">
              <button
                type="button"
                className="tr-btn tr-btn--primary"
                data-action="play-toggle"
                onClick={() => setState((prev) => togglePlay(prev))}
              >
                {state.playing ? '暂停' : atEnd ? '重新播放' : '播放'}
              </button>
              <button
                type="button"
                className="tr-btn"
                data-action="step-prev"
                disabled={atStart}
                onClick={() => setState((prev) => stepPrev(prev))}
              >
                上一步
              </button>
              <button
                type="button"
                className="tr-btn"
                data-action="step-next"
                disabled={atEnd}
                onClick={() => setState((prev) => stepNext(prev))}
              >
                下一步
              </button>
              <button
                type="button"
                className="tr-btn"
                data-action="replay"
                onClick={() => setState((prev) => restartScenario(prev))}
              >
                重播
              </button>
            </div>

            <div className="tr-id-strip">
              <span>同一 clientMsgId</span>
              <code className="tr-id-code" data-testid="replay-client-msg-id">
                {scenario.clientMsgId}
              </code>
            </div>
          </div>

          <div className="tr-toolbar-row">
            <span className="tr-pace-note">
              步骤 {state.stepIndex + 1} / {scenario.steps.length} · 实测时刻{' '}
              <strong>{record.ms} ms</strong>（本场景总实测 {scenario.totalRealMs} ms）
            </span>
            <span className="tr-pace-note">{REPLAY_META.demoPaceNote}</span>
          </div>

          <div className="tr-progress-track" aria-hidden="true">
            <div className="tr-progress-fill" style={{ width: `${progressPct}%` }} />
          </div>
        </div>

        {/* 主体：实测事件时间线 + 当前步骤解读与计数 */}
        <div className="tr-grid">
          <div className="tr-card">
            <div className="tr-card-head">
              <h2>实测事件时间线（{scenario.shortLabel}）</h2>
              <small>点击任意步骤可单步定位 · 实测毫秒来自 {REPLAY_META.sha}</small>
            </div>
            <div className="tr-events" role="list" ref={eventsBoxRef}>
              {scenario.steps.map((item) => {
                const isCurrent = item.index === state.stepIndex
                const isFuture = item.index > state.stepIndex
                return (
                  <button
                    key={`${item.record.scenario}-${item.index}`}
                    ref={isCurrent ? currentRowRef : null}
                    type="button"
                    role="listitem"
                    aria-current={isCurrent ? 'step' : undefined}
                    className={
                      'tr-event-row' +
                      (isCurrent ? ' is-current' : '') +
                      (isFuture ? ' is-future' : '')
                    }
                    onClick={() => setState((prev) => jumpToStep(prev, item.index))}
                  >
                    <span className="tr-ms">{item.record.ms} ms</span>
                    <span className={`tr-tag tr-tag--${item.tone}`}>{item.tag}</span>
                    <span className="tr-event-text">{item.headline}</span>
                    {item.deltaLabel && <span className="tr-event-delta">{item.deltaLabel}</span>}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="tr-side">
            <div className="tr-card">
              <div className="tr-metrics" aria-label="当前累计计数">
                <div className="tr-metric">
                  <span className="tr-metric-val" data-testid="metric-posts">
                    {record.posts}
                  </span>
                  <span className="tr-metric-label">发送请求</span>
                </div>
                <div className="tr-metric">
                  <span className="tr-metric-val" data-testid="metric-queries">
                    {record.queries}
                  </span>
                  <span className="tr-metric-label">查回执次数</span>
                </div>
                <div className="tr-metric">
                  <span className="tr-metric-val tr-metric-val--ok" data-testid="metric-landed">
                    {record.landed}
                  </span>
                  <span className="tr-metric-label">模拟网关落地</span>
                </div>
              </div>

              <div className="tr-callout" aria-live="polite">
                <div className="tr-callout-meta">
                  <span>
                    第 {state.stepIndex + 1} 步 · 实测 {record.ms} ms
                  </span>
                  <span className={`tr-tag tr-tag--${step.tone}`}>{record.action}</span>
                </div>
                <h3 className="tr-callout-title">{step.headline}</h3>
                <p className="tr-callout-desc">{step.explanation}</p>

                <div className="tr-raw-kv">
                  <span>action={record.action}</span>
                  {record.code !== null && <span>http={record.code}</span>}
                  {record.errorCode && <span>error={record.errorCode}</span>}
                  {record.attempts !== undefined && <span>attempts={record.attempts}</span>}
                  {record.since504ms !== undefined && <span>since504ms={record.since504ms}</span>}
                  {record.msgId && <span>msgId={record.msgId}</span>}
                  {record.accepted && <span>accepted=true（仅受理）</span>}
                  {record.eventId !== undefined && <span>eventId={record.eventId}</span>}
                </div>
              </div>

              <div className="tr-conclusion">
                <strong>{scenario.shortLabel} 结论</strong>
                <p>{scenario.conclusion}</p>
                <p>边界：{scenario.boundaryNote}</p>
              </div>
            </div>

            <div className="tr-card">
              <div className="tr-card-head">
                <h2>三场景实测结果对照</h2>
                <small>均落地 1 条</small>
              </div>
              <div className="tr-compare">
                <div className="tr-compare-row is-head">
                  <span>场景</span>
                  <span className="tr-compare-seq">状态路径</span>
                  <span className="tr-compare-num">发送</span>
                  <span className="tr-compare-num">查回执</span>
                  <span className="tr-compare-num">落地</span>
                </div>
                {REPLAY_SCENARIOS.map((item) => (
                  <div
                    key={item.id}
                    className={'tr-compare-row' + (item.id === scenario.id ? ' is-current' : '')}
                  >
                    <span>
                      <strong>{item.shortLabel}</strong> {item.id === 'A' ? '已到 504' : item.id === 'B' ? '未到 504' : '查回执 503'}
                    </span>
                    <span className="tr-compare-seq">{item.sequenceLabel}</span>
                    <span className="tr-compare-num">{item.finalPosts}</span>
                    <span className="tr-compare-num">{item.finalQueries}</span>
                    <span className="tr-compare-num" style={{ color: 'var(--tr-ok)' }}>
                      {item.finalLanded}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
