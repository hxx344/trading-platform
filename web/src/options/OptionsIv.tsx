// Deribit IV monitor tab (#/options/iv) inside .options-desk (docs/options.md, docs/frontend.md).
// Zero inline styles (CSP strict); charts reuse SvgPlot; alert edits stay protected across polls (L089).
import './options-iv.css';
import { useEffect, useId, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { useListFilters } from '../shared/use-list-filters.ts';
import type { PaneRefreshRef } from './options-types.ts';
import { api, ApiError } from '../api.ts';
import { niceAxis } from '../svg-plot-geometry.ts';
import { SvgPlot, type PlotLayer } from '../svg-plot.tsx';
import { useCoarseNow, useLiveResource } from '../use-live-resource.ts';
import {
  alertKindLabel, bucketLabel, coinText, configToDraft, DEFAULT_CANDIDATE_FILTER, deliveredLabel,
  draftDirty, draftToConfig, filterCandidates, historyPlotRows, historyTickFormat, IV_ALERTS_PATH,
  IV_ALERTS_TEST_PATH, IV_STALE_FALLBACK_MS, IV_WINDOW_OPTIONS, ivPath, ivPct, ivUtcTime, optionsIvRetention,
  regimeTone, signedPt, termPlotRows, termShapeText, usdText,
  type CandidateFilter, type CandidateSortKey, type HistoryPlotRow, type IvAlertDraft, type TermPlotRow,
} from './options-iv-form.ts';
import type {
  IvAlertConfig, IvAlertsView, IvCandidateBucket, IvCurrency, IvHistoryPoint, IvMonitorView, IvTermPoint,
} from './options-iv-types.ts';

const IV_REFRESH_MS = 30_000;
const IV_ALERTS_REFRESH_MS = 60_000;
const READ_TIMEOUT_MS = 10_000;
const WRITE_TIMEOUT_MS = 20_000;

const HISTORY_LAYERS: readonly PlotLayer[] = [
  { kind: 'line', key: 'dvol', color: 'var(--accent)', width: 2.3, active: true },
  { kind: 'line', key: 'rv', color: 'var(--warning)', width: 1.7, dash: '5 4' },
];

const TERM_LAYERS: readonly PlotLayer[] = [
  { kind: 'line', key: 'atmIv', color: 'var(--accent)', width: 2.4, active: true, dots: 3.5 },
  { kind: 'line', key: 'call25Iv', color: 'var(--emerald)', width: 1.5, dash: '4 3', dots: 2.5 },
  { kind: 'line', key: 'put25Iv', color: 'var(--error)', width: 1.5, dash: '4 3', dots: 2.5 },
];

function DvolHistoryChart({ history, median, currency }: { history: readonly IvHistoryPoint[]; median: number | null; currency: IvCurrency }) {
  const fillId = useId().replace(/:/g, '');
  const data = useMemo(() => historyPlotRows(history), [history]);
  const axis = useMemo(() => niceAxis(data.min, data.max), [data.min, data.max]);
  const layers = useMemo<PlotLayer[]>(() => [
    { kind: 'area', key: 'dvol', lower: axis.domain[0], fill: `url(#${fillId})` },
    ...HISTORY_LAYERS,
  ], [axis.domain, fillId]);
  const fillDef = <linearGradient id={fillId} x1="0" y1="0" x2="0" y2="1">
    <stop offset="0%" stopColor="var(--accent)" stopOpacity={0.18} />
    <stop offset="100%" stopColor="var(--accent)" stopOpacity={0.01} />
  </linearGradient>;

  if (!data.rows.length) return <div className="empty">等待 Deribit 历史 DVOL 数据同步…</div>;
  const first = data.rows[0]!.time, last = data.rows.at(-1)!.time;
  const refs = median !== null ? [{ y: median, color: 'var(--text-tertiary)', dash: '4 4' }] : [];
  return <div className="iv-plot-box">
    <SvgPlot
      rows={data.rows}
      xDomain={[first, last]}
      yDomain={axis.domain}
      yTicks={axis.ticks}
      yTick={value => `${Math.round(value)}%`}
      xTick={historyTickFormat(last - first)}
      layers={layers}
      defs={fillDef}
      references={refs}
      margin={{ top: 18, right: 48, bottom: 28 }}
      height={240}
      label={`${currency} Deribit DVOL 与 RV 历史曲线`}
      tooltip={raw => {
        const row = raw as HistoryPlotRow;
        return <div className="chart-tip">
          <strong>{ivUtcTime(row.time)} UTC</strong>
          <span>DVOL {ivPct(row.dvol)}（高 {ivPct(row.high)} / 低 {ivPct(row.low)}）</span>
          <span>15D RV {ivPct(row.rv)}</span>
        </div>;
      }}
    />
  </div>;
}

function TermStructureChart({ points, currency }: { points: readonly IvTermPoint[]; currency: IvCurrency }) {
  const data = useMemo(() => termPlotRows(points), [points]);
  const axis = useMemo(() => niceAxis(data.min, data.max), [data.min, data.max]);
  if (!data.rows.length) return <div className="empty">等待 Deribit 期权链期限结构数据…</div>;
  const first = data.rows[0]!.time, last = data.rows.at(-1)!.time;
  const xEnd = last === first ? first + 1 : last;
  return <div className="iv-plot-box">
    <SvgPlot
      rows={data.rows}
      xDomain={[first, xEnd]}
      yDomain={axis.domain}
      yTicks={axis.ticks}
      yTick={value => `${Math.round(value)}%`}
      xTick={dte => `${Math.round(dte)}D`}
      layers={TERM_LAYERS}
      margin={{ top: 18, right: 48, bottom: 28 }}
      height={240}
      label={`${currency} Deribit 期限结构与 25Δ 偏度曲线`}
      tooltip={raw => {
        const row = raw as TermPlotRow;
        const p = row.point;
        return <div className="chart-tip">
          <strong>{p.expiryLabel}（{p.dte.toFixed(1)} 天）</strong>
          <span>ATM IV {ivPct(p.atmIv)} · 远期 {usdText(p.forward)}</span>
          <span>25Δ Call {ivPct(p.call25Iv)} · 25Δ Put {ivPct(p.put25Iv)}</span>
          <span>RR25 {signedPt(p.rr25)} · BF25 {signedPt(p.bf25)}</span>
        </div>;
      }}
    />
  </div>;
}

function AlertsDrawer({ onExpired, onSaved }: { onExpired: () => void; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const alerts = useLiveResource<IvAlertsView>(IV_ALERTS_PATH, {
    intervalMs: IV_ALERTS_REFRESH_MS, timeoutMs: READ_TIMEOUT_MS, enabled: open, onExpired,
  });
  // Bind every draft to the revision it started from so background refreshes never silently bypass optimistic locking (L089).
  const [editor, setEditor] = useState<{ baseRevision: number; baseConfig: IvAlertConfig; draft: IvAlertDraft } | null>(null);
  const [saving, setSaving] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [testing, setTesting] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const [staleConflict, setStaleConflict] = useState(false);
  const savingRef = useRef(false);
  savingRef.current = saving;

  const data = alerts.data;
  const dirty = editor !== null && draftDirty(editor.draft, editor.baseConfig);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const remoteChanged = Boolean(editor && data && data.revision !== editor.baseRevision);

  // Adopt server data on first load or when the draft is clean and idle; never overwrite unsaved edits (L089).
  useEffect(() => {
    if (!data) return;
    if (!editor || (!dirtyRef.current && !savingRef.current && editor.baseRevision !== data.revision)) {
      setEditor({ baseRevision: data.revision, baseConfig: data.config, draft: configToDraft(data.config) });
      setStaleConflict(false);
    }
  }, [data, editor]);

  const mountedRef = useRef(true);
  const reloadingRef = useRef(false);
  const testingRef = useRef(false);
  const editSeqRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const setDraft = (next: IvAlertDraft) => {
    editSeqRef.current += 1;
    setEditor(prev => prev ? { ...prev, draft: next } : prev);
  };

  async function save() {
    if (!editor || !data || savingRef.current || reloadingRef.current) return;
    const parsed = draftToConfig(editor.draft);
    if ('error' in parsed) {
      setNotice({ tone: 'error', text: parsed.error });
      return;
    }
    const saveSeq = editSeqRef.current;
    savingRef.current = true;
    setSaving(true);
    setNotice(null);
    setStaleConflict(false);
    try {
      const updated = await api<IvAlertsView>(IV_ALERTS_PATH, {
        body: { expectedRevision: editor.baseRevision, config: parsed.config },
        timeoutMs: WRITE_TIMEOUT_MS,
      });
      if (!mountedRef.current) return;
      // L089: commit the confirmed write immediately so any earlier in-flight GET is discarded.
      alerts.commit(updated);
      setEditor(prev => ({
        baseRevision: updated.revision,
        baseConfig: updated.config,
        draft: editSeqRef.current === saveSeq || !prev ? configToDraft(updated.config) : prev.draft,
      }));
      setNotice({ tone: 'info', text: updated.config.enabled ? '告警设置已保存并启用。' : '告警设置已保存（当前为关闭状态）。' });
      onSaved();
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      if (error instanceof ApiError && error.status === 409) setStaleConflict(true);
      setNotice({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }

  async function reloadLatest() {
    if (reloadingRef.current || savingRef.current) return;
    reloadingRef.current = true;
    setReloading(true);
    setNotice(null);
    try {
      const latest = await api<IvAlertsView>(IV_ALERTS_PATH, { timeoutMs: READ_TIMEOUT_MS });
      if (!mountedRef.current) return;
      alerts.commit(latest);
      editSeqRef.current += 1;
      setEditor({ baseRevision: latest.revision, baseConfig: latest.config, draft: configToDraft(latest.config) });
      setStaleConflict(false);
      setNotice({ tone: 'info', text: '已载入服务端最新告警设置。' });
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setNotice({ tone: 'error', text: `载入最新设置失败：${error instanceof Error ? error.message : String(error)}` });
    } finally {
      reloadingRef.current = false;
      if (mountedRef.current) setReloading(false);
    }
  }

  async function sendTest() {
    if (testingRef.current) return;
    testingRef.current = true;
    setTesting(true);
    setNotice(null);
    try {
      const reply = await api<{ ok: true; robot: string; sentAt: number }>(IV_ALERTS_TEST_PATH, { body: {}, timeoutMs: WRITE_TIMEOUT_MS });
      if (!mountedRef.current) return;
      setNotice({ tone: 'info', text: `已通过「${reply.robot}」发送测试飞书消息（${ivUtcTime(reply.sentAt)} UTC）。` });
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setNotice({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
    } finally {
      testingRef.current = false;
      if (mountedRef.current) setTesting(false);
    }
  }

  const draft = editor?.draft ?? null;
  const saveBlocker = !data
    ? '正在读取告警设置'
    : !data.storageAvailable
      ? (data.storageError ?? '存储不可用，暂不能保存设置')
      : saving
        ? '正在保存设置'
        : reloading
          ? '正在载入最新设置'
          : !dirty
            ? '尚未修改设置'
            : null;
  const disabledSave = saveBlocker !== null;
  const inputsDisabled = saving || reloading;
  return <details className="panel iv-alerts-panel" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="panel-h iv-alerts-summary">
      <h2>飞书阈值告警<span className="heading-detail">低波窗口 / 飙升 / 倒挂提醒（默认关闭，带冷却与回差）</span></h2>
      <div className="right">
        <span className="source-tag">{data ? (data.config.enabled ? '已开启' : '未开启') : '点击展开配置'}</span>
      </div>
    </summary>
    <div className="iv-alerts-body">
      {alerts.error ? <p className="loss" role="status">读取告警设置失败：{alerts.error.message}</p> : null}
      {data && !data.storageAvailable ? <p className="loss">{data.storageError ?? '存储不可用，暂不能保存设置。'}</p> : null}
      {data && !data.robotAvailable ? <p className="muted">当前服务未配置飞书机器人（`feishu` / `feishuMonitor`），开启后触发记录仅保存在下方历史与日志中。</p> : null}
      {remoteChanged && dirty ? <p className="loss" role="status">远端告警设置已更新（当前草稿基于旧版本），继续保存将被拒绝，请先载入最新设置。</p> : null}
      {data && draft ? <>
        <div className="iv-alert-grid">
          <label className="iv-check-field">
            <input type="checkbox" disabled={inputsDisabled} checked={draft.enabled} onChange={e => setDraft({ ...draft, enabled: e.target.checked })} />
            <span>启用 IV 阈值告警{data.robotName ? `（推送至：${data.robotName}）` : ''}</span>
          </label>
          <div className="iv-check-group" role="group" aria-label="监控币种">
            <span className="iv-field-label">监控币种</span>
            <label><input type="checkbox" disabled={inputsDisabled} checked={draft.btc} onChange={e => setDraft({ ...draft, btc: e.target.checked })} /> BTC</label>
            <label><input type="checkbox" disabled={inputsDisabled} checked={draft.eth} onChange={e => setDraft({ ...draft, eth: e.target.checked })} /> ETH</label>
          </div>
          <label className="iv-input-field">
            <span>低波 365D 分位 ≤（%，留空关闭）</span>
            <input type="text" inputMode="decimal" disabled={inputsDisabled} value={draft.lowPercentile365d} onChange={e => setDraft({ ...draft, lowPercentile365d: e.target.value })} placeholder="20" />
          </label>
          <label className="iv-input-field">
            <span>低波 DVOL 上限 ≤（%，可选叠加）</span>
            <input type="text" inputMode="decimal" disabled={inputsDisabled} value={draft.lowDvolMax} onChange={e => setDraft({ ...draft, lowDvolMax: e.target.value })} placeholder="留空不限" />
          </label>
          <label className="iv-input-field">
            <span>高波 365D 分位 ≥（%，止盈提醒）</span>
            <input type="text" inputMode="decimal" disabled={inputsDisabled} value={draft.highPercentile365d} onChange={e => setDraft({ ...draft, highPercentile365d: e.target.value })} placeholder="85" />
          </label>
          <label className="iv-input-field">
            <span>24h DVOL 飙升 ≥（vol pt）</span>
            <input type="text" inputMode="decimal" disabled={inputsDisabled} value={draft.spike24hPts} onChange={e => setDraft({ ...draft, spike24hPts: e.target.value })} placeholder="8" />
          </label>
          <label className="iv-input-field">
            <span>期限倒挂 远−近 ≤（vol pt）</span>
            <input type="text" inputMode="decimal" disabled={inputsDisabled} value={draft.backwardationSlopePts} onChange={e => setDraft({ ...draft, backwardationSlopePts: e.target.value })} placeholder="-5" />
          </label>
          <label className="iv-input-field">
            <span>同规则冷却时间（分钟，5–10080）</span>
            <input type="text" inputMode="numeric" disabled={inputsDisabled} value={draft.cooldownMinutes} onChange={e => setDraft({ ...draft, cooldownMinutes: e.target.value })} placeholder="240" />
          </label>
          <label className="iv-input-field">
            <span>回差幅度（退出区间后重武装）</span>
            <input type="text" inputMode="decimal" disabled={inputsDisabled} value={draft.hysteresisPts} onChange={e => setDraft({ ...draft, hysteresisPts: e.target.value })} placeholder="3" />
          </label>
        </div>
        <div className="iv-alert-actions">
          <button type="button" className="button primary" disabled={disabledSave} title={saveBlocker ?? undefined} data-busy={saving ? '' : undefined} onClick={() => void save()}>{saving ? '保存中…' : '保存设置'}</button>
          <button type="button" className="button ghost" disabled={!dirty || inputsDisabled} title={inputsDisabled ? '操作进行中' : !dirty ? '尚未修改设置' : undefined} onClick={() => { if (editor) { setEditor({ ...editor, draft: configToDraft(editor.baseConfig) }); setNotice(null); setStaleConflict(false); } }}>撤销修改</button>
          <button type="button" className="button ghost" disabled={!data.robotAvailable || testing} title={testing ? '正在发送测试消息' : !data.robotAvailable ? '当前服务未配置飞书机器人' : undefined} data-busy={testing ? '' : undefined} onClick={() => void sendTest()}>{testing ? '发送中…' : '发送测试飞书'}</button>
          {staleConflict || remoteChanged ? <button type="button" className="link-button" disabled={inputsDisabled} title={inputsDisabled ? '操作进行中' : undefined} onClick={() => void reloadLatest()}>{reloading ? '载入中…' : '载入最新设置'}</button> : null}
          {dirty ? <span className="muted">有未保存修改</span> : data.updatedAt ? <span className="muted">上次保存 {ivUtcTime(data.updatedAt)} UTC</span> : null}
        </div>
        {notice ? <p className={notice.tone === 'error' ? 'loss' : 'muted'} role="status">{notice.text}</p> : null}
        <div className="iv-history-block">
          <h3>最近触发记录（最多保留 100 条）</h3>
          {data.history.length ? <div className="iv-table-wrap">
            <table className="iv-table" aria-label="IV 告警触发历史">
              <thead><tr><th>时间 · UTC</th><th>币种</th><th>类型</th><th>投递</th><th>内容</th></tr></thead>
              <tbody>{data.history.slice(0, 20).map(item => <tr key={item.id}>
                <td className="num">{ivUtcTime(item.at)}</td>
                <td>{item.currency}</td>
                <td>{alertKindLabel(item.kind)}</td>
                <td>{deliveredLabel(item.delivered)}</td>
                <td className="iv-msg-cell">{item.message}</td>
              </tr>)}</tbody>
            </table>
          </div> : <p className="muted">暂无告警触发记录。</p>}
        </div>
      </> : !alerts.error ? <div className="empty">读取告警配置中…</div> : null}
    </div>
  </details>;
}

export function IvPane({ onExpired, refreshRef }: { onExpired: () => void; refreshRef: PaneRefreshRef }) {
  const [filter, setFilter] = useListFilters('optionsIv', {
    currency: ['BTC', 'ETH'], window: ['90d', ...IV_WINDOW_OPTIONS.map(option => option.value)],
    side: [DEFAULT_CANDIDATE_FILTER.side, 'call', 'put'],
    bucket: [DEFAULT_CANDIDATE_FILTER.bucket, 'atm', 'otm25', 'tail'],
    sortBy: [DEFAULT_CANDIDATE_FILTER.sortBy, 'ivVsAtm', 'spread', 'oi', 'dte'],
    quotedOnly: DEFAULT_CANDIDATE_FILTER.quotedOnly,
  });
  const { currency, window } = filter;
  const read = useLiveResource<IvMonitorView>(ivPath(currency, window), {
    intervalMs: IV_REFRESH_MS, timeoutMs: READ_TIMEOUT_MS, retain: optionsIvRetention, onExpired,
  });
  useImperativeHandle(refreshRef, () => read.refresh, [read.refresh]);
  const data = read.data;
  const detail = data?.detail ?? null;
  const staleMs = data && Number.isFinite(data.staleSeconds) && data.staleSeconds > 0
    ? data.staleSeconds * 1000
    : IV_STALE_FALLBACK_MS;
  const now = useCoarseNow(15_000, read.receivedAt);
  const localStale = (read.receivedAt !== null && now - read.receivedAt > staleMs)
    || (detail?.receivedAt != null && now - detail.receivedAt >= staleMs);
  const isStale = (detail?.stale ?? true) || localStale || read.status === 'offline' || read.error !== null;
  const syncingCached = read.cached === true && read.status === 'loading' && !read.error;
  const filtered = useMemo(() => detail ? filterCandidates(detail.candidates, filter) : [], [detail, filter]);

  const front = detail?.termSummary.front ?? null;
  const far = detail?.termSummary.far ?? null;
  const tone = detail ? regimeTone(detail.regime.regime) : 'neutral';

  return <div className="tab-pane iv-pane">
    <section className="panel iv-overview-panel" aria-label="Deribit 双币波动率总览">
      <div className="panel-h">
        <h2>Deribit IV 监控<span className="heading-detail">BTC / ETH 公开波动率与远期低波筛选</span></h2>
        <span className="source-tag">{data ? `Deribit · 每 ${data.pollSeconds} 秒采集` : '同步中'}</span>
        <div className="right">
          <span className="update-state">
            <i data-stale={String(isStale)} />
            {detail?.receivedAt ? `更新 ${ivUtcTime(detail.receivedAt)} UTC${isStale ? ' · 已过期' : syncingCached ? ' · 同步中' : ''}` : '等待首次采集'}
          </span>
          <button type="button" className="link-button" onClick={() => void read.refresh()}>立即刷新 ↗</button>
        </div>
      </div>
      {read.error ? <p className="panel-f loss" role="status">读取失败：{read.error.message}（保留上次快照）</p> : null}
      {!read.error && data && read.status === 'offline' ? <p className="panel-f loss" role="status">网络离线（当前展示上次快照）</p> : null}
      {!read.error && data && syncingCached ? <p className="panel-f" role="status">正在后台同步最新波动率快照（当前先展示缓存）…</p> : null}
      {detail?.errors.length ? <p className="panel-f loss" role="status">上游部分读取异常：{detail.errors.join('；')}</p> : null}
      <div className="iv-coin-switch" role="tablist" aria-label="切换监控币种">
        {(['BTC', 'ETH'] as const).map(coin => {
          const ov = data?.overview[coin] ?? null;
          const active = coin === currency;
          const coinTone = ov ? regimeTone(ov.regime.regime) : 'neutral';
          return <button
            key={coin}
            type="button"
            role="tab"
            aria-selected={active}
            className={`iv-coin-card${active ? ' active' : ''}`}
            onClick={() => setFilter({ currency: coin })}
          >
            <div className="iv-coin-head">
              <strong>{coin}</strong>
              <span className="iv-regime-badge" data-tone={coinTone}>{ov?.regime.label ?? '等待数据'}</span>
            </div>
            <div className="iv-coin-nums">
              <span>DVOL <b>{ivPct(ov?.dvol)}</b> <small>{signedPt(ov?.dvolChange24h)}</small></span>
              <span>365D 分位 <b>{ivPct(ov?.percentile365d)}</b>{ov && !ov.d365Complete ? <small>（样本不全）</small> : null}</span>
              <span>远−近坡度 <b>{signedPt(ov?.slopeFarMinusFront)}</b></span>
            </div>
          </button>;
        })}
      </div>
    </section>

    {detail ? <>
      <div className="iv-signal-banner" data-tone={tone} role="status">
        <strong>{currency} 当前信号：{detail.regime.label}</strong>
        <span>{detail.regime.reasons.length ? detail.regime.reasons.join(' · ') : '等待完整指标计算'}</span>
      </div>

      <section className="panel kpi-panel" aria-label="核心波动率指标">
        <div className="kpis">
          <article className="kpi">
            <span className="l">DVOL 指数</span>
            <strong>{ivPct(detail.dvol)}</strong>
            <small>24h {signedPt(detail.dvolChange24h)} · 7d {signedPt(detail.dvolChange7d)}</small>
          </article>
          <article className="kpi">
            <span className="l">365D 分位 / Rank</span>
            <strong>{ivPct(detail.stats.d365.percentile)} / {ivPct(detail.stats.d365.ivRank, 0)}</strong>
            <small>30D {ivPct(detail.stats.d30.percentile)} · 90D {ivPct(detail.stats.d90.percentile)}{detail.stats.d365.complete ? '' : `（样本 ${detail.stats.d365.sampleDays} 天）`}</small>
          </article>
          <article className="kpi">
            <span className="l">15D RV 与 IV−RV</span>
            <strong>{ivPct(detail.rv)}</strong>
            <small>溢价 {signedPt(detail.ivMinusRv)}{detail.ivRvRatio !== null ? ` · 比值 ${detail.ivRvRatio.toFixed(2)}x` : ''}</small>
          </article>
          <article className="kpi">
            <span className="l">近月 vs 远期 ATM IV</span>
            <strong>{ivPct(front?.atmIv)} / {ivPct(far?.atmIv)}</strong>
            <small>{front ? `${front.dte.toFixed(0)}D` : '--'} 对比 {far ? `${far.dte.toFixed(0)}D` : '--'}</small>
          </article>
          <article className="kpi">
            <span className="l">期限结构坡度</span>
            <strong>{signedPt(detail.termSummary.slopeFarMinusFront)}</strong>
            <small>{termShapeText(detail.termSummary.shape)}</small>
          </article>
          <article className="kpi">
            <span className="l">远期 25Δ 偏度（估算）</span>
            <strong>{signedPt(far?.rr25)}</strong>
            <small>BF25 {signedPt(far?.bf25)} · 标的 {usdText(detail.spot)}</small>
          </article>
        </div>
      </section>

      <div className="iv-charts-grid">
        <section className="panel" aria-label="DVOL 与 RV 历史走势">
          <div className="panel-h">
            <h2>{currency} DVOL 与 RV 历史</h2>
            <div className="right iv-window-group" role="group" aria-label="历史时间范围">
              {IV_WINDOW_OPTIONS.map(opt => <button
                key={opt.value}
                type="button"
                className={`table-toggle${window === opt.value ? ' active' : ''}`}
                aria-pressed={window === opt.value}
                onClick={() => setFilter({ window: opt.value })}
              >{opt.label}</button>)}
            </div>
          </div>
          <div className="panel-b">
            <div className="chart-legend">
              <span><i className="swatch long" />DVOL 隐含波动率</span>
              <span><i className="swatch short" />15D RV 实际波动率</span>
              <span className="muted">虚横线为 365D 中位 {ivPct(detail.stats.d365.median)}（区间 {ivPct(detail.stats.d365.low)}–{ivPct(detail.stats.d365.high)}）</span>
            </div>
            <DvolHistoryChart history={detail.history} median={detail.stats.d365.median} currency={currency} />
          </div>
        </section>

        <section className="panel" aria-label="期限结构与 25Δ 偏度">
          <div className="panel-h">
            <h2>{currency} 期限结构曲线</h2>
            <span className="muted">横轴为剩余天数 DTE</span>
          </div>
          <div className="panel-b">
            <div className="chart-legend">
              <span><i className="swatch long" />ATM IV</span>
              <span><i className="swatch iv-call" />25Δ Call IV</span>
              <span><i className="swatch iv-put" />25Δ Put IV</span>
            </div>
            <TermStructureChart points={detail.termStructure} currency={currency} />
          </div>
        </section>
      </div>

      <section className="panel" aria-label="远期 ATM 跨式参考">
        <div className="panel-h">
          <h2>远期平值跨式参考<span className="heading-detail">60–210 天到期 · 同时买 Call + Put 成本与盈亏平衡</span></h2>
          <span className="source-tag">{detail.straddles.length} 个远期到期日</span>
        </div>
        <div className="panel-b">
          {detail.straddles.length ? <div className="iv-table-wrap" tabIndex={0} role="region" aria-label="远期平值跨式表，可横向滚动">
            <table className="iv-table">
              <thead><tr>
                <th>到期日</th><th className="r">DTE</th><th className="r">ATM 行权价</th><th className="r">均 IV</th>
                <th className="r">相对 DVOL</th><th className="r">Ask 成本（USD）</th><th className="r">Mark 估值（USD）</th>
                <th className="r">到期盈亏平衡幅度</th><th className="r">双边价差</th><th className="r">合计 OI</th>
              </tr></thead>
              <tbody>{detail.straddles.map(item => <tr key={item.expiry}>
                <td className="num">{item.expiryLabel}</td>
                <td className="r num">{item.dte.toFixed(0)}D</td>
                <td className="r num">{item.strike.toLocaleString('en-US')}</td>
                <td className="r num">{ivPct(item.avgIv)}</td>
                <td className="r num">{signedPt(item.ivVsDvol)}</td>
                <td className="r num">{usdText(item.askUsd)}</td>
                <td className="r num">{usdText(item.markUsd)}</td>
                <td className="r num">{item.breakevenMovePct === null ? '--' : `±${item.breakevenMovePct.toFixed(1)}%`}</td>
                <td className="r num">{ivPct(item.spreadPct)}</td>
                <td className="r num">{item.totalOi === null ? '—' : item.totalOi.toLocaleString('en-US', { maximumFractionDigits: 1 })}</td>
              </tr>)}</tbody>
            </table>
          </div> : <div className="empty">当前 60–210 天到期区间暂无完整的平值双侧跨式报价。</div>}
        </div>
      </section>

      <section className="panel" aria-label="远期低波候选合约">
        <div className="panel-h">
          <h2>远期低波候选合约<span className="heading-detail">60–210 天到期 · 0.10–0.55 估算 |Δ|</span></h2>
          <span className="source-tag">展示 {filtered.length} / {detail.candidates.length} 个合约</span>
        </div>
        <div className="iv-filter-bar">
          <label>方向
            <select aria-label="按期权方向筛选" value={filter.side} onChange={e => setFilter({ side: e.target.value as CandidateFilter['side'] })}>
              <option value="all">全部（Call + Put）</option>
              <option value="call">仅看涨 Call</option>
              <option value="put">仅看跌 Put</option>
            </select>
          </label>
          <label>档位
            <select aria-label="按 Delta 档位筛选" value={filter.bucket} onChange={e => setFilter({ bucket: e.target.value as 'all' | IvCandidateBucket })}>
              <option value="all">全部档位</option>
              <option value="atm">平值 ATM（|Δ|≥0.40）</option>
              <option value="otm25">~25Δ 虚值（0.18–0.40）</option>
              <option value="tail">尾部虚值（0.10–0.18）</option>
            </select>
          </label>
          <label>排序
            <select aria-label="候选合约排序" value={filter.sortBy} onChange={e => setFilter({ sortBy: e.target.value as CandidateSortKey })}>
              <option value="iv">Mark IV 从低到高</option>
              <option value="ivVsAtm">相对本到期 ATM 便宜</option>
              <option value="spread">买卖价差从窄到宽</option>
              <option value="oi">持仓量 OI 从高到低</option>
              <option value="dte">到期天数从近到远</option>
            </select>
          </label>
          <label className="iv-inline-check">
            <input type="checkbox" checked={filter.quotedOnly} onChange={e => setFilter({ quotedOnly: e.target.checked })} />
            <span>仅看双边有报价</span>
          </label>
        </div>
        <div className="panel-b">
          {filtered.length ? <div className="iv-table-wrap" tabIndex={0} role="region" aria-label="远期低波候选合约表，可横向滚动">
            <table className="iv-table">
              <thead><tr>
                <th>合约</th><th>方向 / 档位</th><th className="r">DTE</th><th className="r">行权价（虚实度）</th>
                <th className="r">估算 Δ</th><th className="r">Mark IV</th><th className="r">相对 ATM</th>
                <th className="r">Ask 成本（USD / 币）</th><th className="r">价差</th><th className="r">OI</th><th className="r">24h 成交额</th>
              </tr></thead>
              <tbody>{filtered.map(row => <tr key={row.instrumentName}>
                <td className="num"><strong>{row.instrumentName}</strong></td>
                <td><span className={`iv-side-tag ${row.optionType}`}>{row.optionType === 'call' ? 'Call' : 'Put'}</span> <small className="muted">{bucketLabel(row.bucket)}</small></td>
                <td className="r num">{row.dte.toFixed(0)}D</td>
                <td className="r num">{row.strike.toLocaleString('en-US')} <small className="muted">({row.moneynessPct >= 0 ? '+' : ''}{row.moneynessPct.toFixed(1)}%)</small></td>
                <td className="r num">{row.estDelta >= 0 ? `+${row.estDelta.toFixed(2)}` : row.estDelta.toFixed(2)}</td>
                <td className="r num"><b>{ivPct(row.markIv)}</b></td>
                <td className="r num">{signedPt(row.ivVsAtm)}</td>
                <td className="r num">{usdText(row.askUsd)} <small className="muted">/ {coinText(row.askCoin)}</small></td>
                <td className="r num">{ivPct(row.spreadPct)}</td>
                <td className="r num">{row.openInterest === null ? '—' : row.openInterest.toLocaleString('en-US', { maximumFractionDigits: 1 })}</td>
                <td className="r num">{usdText(row.volumeUsd)}</td>
              </tr>)}</tbody>
            </table>
          </div> : <div className="empty">当前筛选条件下无匹配合约（可取消「仅看双边有报价」或切换档位查看）。</div>}
        </div>
        <p className="panel-f">口径说明：数据来自 Deribit 公开行情；Δ 为按各到期日远期价格与 Mark IV 计算的 Black-76 估算值；USD 成本按币本位报价乘以对应到期日远期价格折算；缺单边报价时价差显示 -- 不按 0 计。</p>
      </section>
    </> : <div className="empty">{read.error ? `读取失败：${read.error.message}` : '正在同步 Deribit 公开波动率数据…'}</div>}

    <AlertsDrawer onExpired={onExpired} onSaved={() => void read.refresh()} />
  </div>;
}
