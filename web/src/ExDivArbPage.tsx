// 除息套利前端工作区（#/exdiv-arb，docs/exdiv-arb.md）。
// 覆盖路径 A/B/C 机会榜与日历、双腿预览与手动/自动执行、持仓与异常核对、账户与风控设置。
// 严格零内联样式与脚本（满足 CSP），编号写请求经 submitDomainTrade / writeTradeRequest 发送。
import {
  AlertTriangle, ArrowLeftRight, CalendarClock, CheckCircle2, Plus, RefreshCw,
  Scale, ShieldAlert, SlidersHorizontal, Trash2, Wallet,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ExDivAutoRule, ExDivBinanceSource, ExDivEvent, ExDivEventRowView, ExDivJob, ExDivMode,
  ExDivPath, ExDivPlanPrices, ExDivPlanView, ExDivPosition, ExDivPreview, ExDivRebalancePreview,
  ExDivSettings, ExDivSide, ExDivStateView,
} from '../../src/exdiv-arb/types.ts';
import { api, ApiError, writeTradeRequest } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { submitDomainTrade } from './domain-trade-requests.ts';
import { DomainTradeRecovery } from './DomainTradeRecovery.tsx';
import {
  autoRuleToDraft, defaultEventDraft, EXDIV_TABS, filterAndSortEvents, formatBp, formatCountdown,
  formatCutoffUtc8, formatFundingFlow, formatFundingNet, formatPlanCountdown, formatPlanQty, formatSignedQty, formatUsd,
  type ExDivSortMode, PATH_LABELS, PATH_SHORT_LABELS, PLAN_HEDGE_STATUS_LABELS, PLAN_PHASES, planPriceLabel, settingsToDraft,
  validateAutoRuleDraft, validateEventDraft, validatePlanPrices, validateSettingsDraft, WARNING_LABELS,
  type AutoRuleDraft, type EventDraft, type ExDivTab, type SettingsDraft,
} from './exdiv-arb-form.ts';
import { Callout, StatePanel, TableEmpty } from './StateViews.tsx';
import { useLiveResource } from './use-live-resource.ts';

const REFRESH_MS = 5_000;

function dividendLabel(event: ExDivEvent): string {
  if (event.path === 'A' && !event.leg1.dividendUsd) return '本期分红待核';
  if (event.path !== 'C' && event.dividendHighUsd !== undefined) {
    return `推算每股 $${event.leg1.dividendUsd}（保守）至 $${event.dividendHighUsd}（高情景），发行方未公告`;
  }
  if (event.path !== 'C') {
    return `每股 $${event.leg1.dividendUsd}` + (event.leg2.dividendUsd ? ` / $${event.leg2.dividendUsd}` : '');
  }
  const reference = event.capitalGainHighUsd !== undefined
    ? `11/10 资本利得估算 $${event.leg1.dividendUsd}–${event.capitalGainHighUsd.toFixed(2)}，不含普通股息`
    : event.leg2.symbol === 'URNMUSDT' && event.exDate === '2026-12-17' && event.leg1.dividendUsd === 0
      ? '10/31 发行方估算 $0' : `每股参考 $${event.leg1.dividendUsd}`;
  return event.binanceDividendUsd === undefined ? reference : `币安公告已录 $${event.binanceDividendUsd}/股 · ${reference}`;
}

function DividendWindow({ row }: { row: ExDivEventRowView }) {
  const w = row.pricing.binanceWindow;
  if (!w) return null;
  const time = (ms: number) => formatCutoffUtc8(ms).slice(11, 16);
  const deadline = time(w.entryDeadline) + ':' + String(new Date(w.entryDeadline).getUTCSeconds()).padStart(2, '0');
  return (
    <span className="muted">
      {time(w.hourlyFrom)}–{time(w.settlement)} 每小时<br />
      {deadline} 停止新开<br />
      {time(w.reduceOnlyFrom)}–{time(w.settlement + 60_000)} 只减仓
    </span>
  );
}

function yieldLabel({ event, pricing }: ExDivEventRowView): string {
  if (pricing.warnings.includes('quote_missing') || pricing.warnings.includes('quote_stale')) return '—';
  if (event.path === 'A' && !event.leg1.dividendUsd) return '待公告';
  const low = formatBp(pricing.netYieldLeg1Bp);
  const high = pricing.netYieldHighBp === undefined ? '' : ` 至 ${formatBp(pricing.netYieldHighBp)}`;
  if (event.path !== 'C' && event.dividendHighUsd !== undefined) return `推算 ${low}${high}`;
  return event.path === 'C' && event.binanceDividendUsd === undefined ? `情景 ${low}${high}` : low;
}

function jobActionLabel(action: ExDivJob['action']): string {
  return action === 'open' ? '开仓' : action === 'rebalance' ? '调仓' : '平仓';
}

/** 成本类金额：不带正负号。 */
function costUsd(v: number): string {
  return `$${Math.abs(v).toFixed(2)}`;
}

/** 资金费金额：正数为支出（付），负数为净收入（收）。 */
function fundingUsdLabel(v: number | null): string {
  if (v === null) return '—';
  if (Math.abs(v) < 0.005) return '$0.00';
  return `${v > 0 ? '付' : '收'} $${Math.abs(v).toFixed(2)}`;
}

function bpOrDash(v: number | null): string {
  return v === null ? '—' : formatBp(v);
}

type PlanPriceKind = 'anchor' | 'rebalance';

function PlanPriceCard({ label, closeUtcMs, current, leg1Symbol, leg2Symbol, nowMs, disabled, onSave, onClear }: {
  label: string;
  closeUtcMs: number;
  current: ExDivPlanPrices | null;
  leg1Symbol: string;
  leg2Symbol: string;
  nowMs: number;
  disabled: boolean;
  onSave: (leg1: string, leg2: string, done: () => void) => void;
  onClear: () => void;
}) {
  const [leg1, setLeg1] = useState('');
  const [leg2, setLeg2] = useState('');
  const closed = nowMs >= closeUtcMs;
  return (
    <div className="exdiv-leg-card">
      <div className="muted">{label} · {formatCutoffUtc8(closeUtcMs)}</div>
      <strong className="exdiv-plan-price">{planPriceLabel(current, leg1Symbol, leg2Symbol)}</strong>
      {closed ? (
        <>
          <div className="exdiv-grid">
            <label className="exdiv-field">
              <span>{leg1Symbol} 收盘价</span>
              <input value={leg1} inputMode="decimal" onChange={e => setLeg1(e.target.value)} placeholder={current?.leg1 ?? ''} />
            </label>
            <label className="exdiv-field">
              <span>{leg2Symbol} 收盘价</span>
              <input value={leg2} inputMode="decimal" onChange={e => setLeg2(e.target.value)} placeholder={current?.leg2 ?? ''} />
            </label>
          </div>
          <div className="exdiv-form-actions">
            <button
              type="button"
              className="button secondary exdiv-btn-sm"
              disabled={disabled}
              onClick={() => onSave(leg1, leg2, () => { setLeg1(''); setLeg2(''); })}
            >
              人工录入{label}价
            </button>
            {current?.source === 'manual' ? (
              <button type="button" className="button secondary exdiv-btn-sm" disabled={disabled} onClick={onClear}>
                清空并重新采集
              </button>
            ) : null}
          </div>
        </>
      ) : (
        <div className="muted">收盘后 2 分钟自动采集币安指数价，采集失败时可在此人工录入。</div>
      )}
    </div>
  );
}

function PlanPanel({ plan, nowMs, disabled, onSavePrices, onClearPrices, onToggleAuto, onPreviewRebalance }: {
  plan: ExDivPlanView;
  nowMs: number;
  disabled: boolean;
  onSavePrices: (plan: ExDivPlanView, kind: PlanPriceKind, leg1: string, leg2: string, done: () => void) => void;
  onClearPrices: (plan: ExDivPlanView, kind: PlanPriceKind) => void;
  onToggleAuto: (plan: ExDivPlanView, next: boolean) => void;
  onPreviewRebalance: (positionId: string) => void;
}) {
  const { market, crossCheck } = plan;
  const canRebalance = plan.phase === 'rebalance' || plan.phase === 'post';
  const basisLabel = plan.estimateBasis === 'live' ? '按实盘持仓合计'
    : plan.estimateBasis === 'shadow' ? '按模拟盘持仓合计' : '尚未开仓，按默认名义额测算';
  return (
    <section className="panel">
      <div className="panel-heading">
        <h2><Scale size={15} aria-hidden="true" /> 单次调仓 · {plan.eventName}</h2>
        <div className="exdiv-toolbar">
          <span className="exdiv-countdown">{formatPlanCountdown(plan, nowMs)}</span>
          <span className={`exdiv-pill ${plan.autoRebalance ? 'warn' : 'muted-pill'}`}>自动调仓：{plan.autoRebalance ? '已开启' : '关闭'}</span>
        </div>
      </div>
      <div className="exdiv-card-body">
        <ol className="exdiv-plan-phases" aria-label="调仓计划阶段">
          {PLAN_PHASES.map(item => (
            <li
              key={item.id}
              className={`exdiv-plan-phase${item.id === plan.phase ? ' active' : ''}`}
              aria-current={item.id === plan.phase ? 'step' : undefined}
            >
              <strong>{item.label}</strong>
              <span>{item.hint}</span>
            </li>
          ))}
        </ol>
        {plan.openBlock ? <Callout tone="info">当前不能按本事件新开仓：{plan.openBlock}</Callout> : null}
        <dl className="exdiv-plan-facts">
          <div><dt>日内倍数</dt><dd>{plan.leverage}x</dd></div>
          <div><dt>{plan.leg2Symbol} 自基准收盘涨跌</dt><dd>{bpOrDash(market.leg2ChangeBp)}</dd></div>
          <div><dt>{plan.leg1Symbol} 理论价</dt><dd>{market.leg1TheoPrice === null ? '—' : market.leg1TheoPrice.toFixed(4)}</dd></div>
          <div><dt>{plan.leg1Symbol} 合约中间价</dt><dd>{market.leg1Mid === null ? '—' : market.leg1Mid.toFixed(4)}</dd></div>
          <div><dt>合约相对理论价（负为贴水）</dt><dd>{bpOrDash(market.leg1DiscountBp)}</dd></div>
          <div><dt>币安溢价指数</dt><dd>{bpOrDash(market.leg1PremiumBp)}</dd></div>
          <div>
            <dt>交叉校验（上限 150 bp）</dt>
            <dd>
              {crossCheck === null ? '待两次收盘价'
                : crossCheck.nearZero ? '1 + L·r 过低，已拒绝'
                  : `偏差 ${crossCheck.deviationBp.toFixed(0)} bp${crossCheck.exceeded ? '，超限' : ''}`}
            </dd>
          </div>
        </dl>
        <div className="exdiv-leg-pair">
          <PlanPriceCard
            label="锚定收盘"
            closeUtcMs={plan.anchorCloseUtcMs}
            current={plan.anchor}
            leg1Symbol={plan.leg1Symbol}
            leg2Symbol={plan.leg2Symbol}
            nowMs={nowMs}
            disabled={disabled}
            onSave={(leg1, leg2, done) => onSavePrices(plan, 'anchor', leg1, leg2, done)}
            onClear={() => onClearPrices(plan, 'anchor')}
          />
          <PlanPriceCard
            label="调仓收盘"
            closeUtcMs={plan.rebalanceCloseUtcMs}
            current={plan.rebalance}
            leg1Symbol={plan.leg1Symbol}
            leg2Symbol={plan.leg2Symbol}
            nowMs={nowMs}
            disabled={disabled}
            onSave={(leg1, leg2, done) => onSavePrices(plan, 'rebalance', leg1, leg2, done)}
            onClear={() => onClearPrices(plan, 'rebalance')}
          />
        </div>
        <label className="exdiv-check-inline">
          <input type="checkbox" checked={plan.autoRebalance} disabled={disabled} onChange={e => onToggleAuto(plan, e.target.checked)} />
          调仓窗口内自动执行（调仓收盘后 2–30 分钟，最多尝试 3 次；交叉校验超限或结果未知时不执行）
        </label>

        <h3 className="exdiv-plan-subtitle">持仓与对冲目标（{plan.positions.length}）</h3>
        <div className="exdiv-table-wrap">
          {plan.positions.length === 0 ? (
            <TableEmpty>该事件暂无持仓。建仓期内在「双腿预览与自动规则」开仓后，这里显示每笔持仓的目标数量与差额。</TableEmpty>
          ) : (
            <table className="data exdiv-table">
              <thead>
                <tr>
                  <th>持仓</th>
                  <th>两腿数量</th>
                  <th>目标与差额</th>
                  <th>若现在收盘</th>
                  <th>浮动盈亏 / 资金费（估算）</th>
                  <th>调仓</th>
                </tr>
              </thead>
              <tbody>
                {plan.positions.map(pos => (
                  <tr key={pos.positionId}>
                    <td className="exdiv-mono-cell">
                      <div><strong>{pos.positionId}</strong></div>
                      <div className="exdiv-cell-title">
                        <span className={`exdiv-tag ${pos.mode === 'live' ? 'warn' : 'ok'}`}>{pos.mode === 'live' ? '实盘' : 'Shadow'}</span>
                        <span className={`exdiv-status-pill st-${pos.status}`}>{positionStatusLabel(pos.status)}</span>
                      </div>
                    </td>
                    <td className="exdiv-mono-cell">
                      <div>{plan.leg1Symbol} {pos.leg1Qty}</div>
                      <div>{plan.leg2Symbol} {pos.leg2Qty}</div>
                    </td>
                    <td className="exdiv-mono-cell">
                      <div>目标 {formatPlanQty(pos.targetQty)}</div>
                      <div>
                        差额 {formatSignedQty(pos.deltaQty)}
                        {pos.deltaUsd !== null ? `（${formatUsd(pos.deltaUsd)}` : ''}
                        {pos.deltaUsd !== null && pos.deltaPct !== null ? ` · ${pos.deltaPct > 0 ? '+' : ''}${pos.deltaPct.toFixed(2)}%` : ''}
                        {pos.deltaUsd !== null ? '）' : ''}
                      </div>
                      {pos.belowFloor && pos.hedgeStatus === 'pending' ? <div className="muted">偏差低于下限，不下单</div> : null}
                    </td>
                    <td className="exdiv-mono-cell">{pos.ifCloseNowQty === null ? '—' : `预计${formatSignedQty(pos.ifCloseNowQty)}`}</td>
                    <td className="exdiv-mono-cell">
                      <div>L1 {formatUsd(pos.leg1PnlUsd)} · L2 {formatUsd(pos.leg2PnlUsd)}</div>
                      <div className="muted">
                        资金费 {fundingUsdLabel(pos.fundingUsd)}
                        {pos.rebalanceRealizedUsd ? ` · 调仓已实现 ${formatUsd(pos.rebalanceRealizedUsd)}` : ''}
                      </div>
                    </td>
                    <td>
                      <span className={`exdiv-tag ${pos.hedgeStatus === 'pending' ? 'warn' : pos.hedgeStatus === 'untracked' ? '' : 'ok'}`}>
                        {PLAN_HEDGE_STATUS_LABELS[pos.hedgeStatus]}
                      </span>
                      {pos.hedgeNote ? <div className="muted">{pos.hedgeNote}</div> : null}
                      {pos.autoAttempts > 0 ? <div className="muted">自动已尝试 {pos.autoAttempts}/3 次</div> : null}
                      {pos.hedgeStatus === 'pending' && pos.status === 'open' && canRebalance ? (
                        <div className="exdiv-row-actions">
                          <button
                            type="button"
                            className="button primary exdiv-btn-sm"
                            disabled={disabled}
                            onClick={() => onPreviewRebalance(pos.positionId)}
                          >
                            预览调仓
                          </button>
                        </div>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <h3 className="exdiv-plan-subtitle">
          收益预估（{basisLabel}，Leg 1 名义 ${plan.estimateNotionalUsd.toFixed(2)}）
        </h3>
        <div className="exdiv-table-wrap">
          {plan.estimates.length === 0 ? (
            <TableEmpty>等待双腿实时行情后给出预估。</TableEmpty>
          ) : (
            <table className="data exdiv-table">
              <thead>
                <tr>
                  <th>情景</th>
                  <th>毛收益</th>
                  <th>开仓 / 调仓 / 平仓成本</th>
                  <th>资金费（已发生 / 预计）</th>
                  <th>开仓贴水损益</th>
                  <th>预估净收益</th>
                </tr>
              </thead>
              <tbody>
                {plan.estimates.map(row => (
                  <tr key={row.label}>
                    <td className="exdiv-mono-cell">
                      <div><strong>{row.label}</strong></div>
                      <div className="muted">每股 ${row.dividendUsd}</div>
                    </td>
                    <td className="exdiv-mono-cell">{formatUsd(row.grossUsd)}</td>
                    <td className="exdiv-mono-cell">
                      {costUsd(row.openCostUsd)} / {costUsd(row.rebalanceFeeUsd)} / {costUsd(row.closeCostUsd)}
                    </td>
                    <td className="exdiv-mono-cell">
                      {fundingUsdLabel(row.fundingAccruedUsd)} / {fundingUsdLabel(row.fundingProjectedUsd)}
                    </td>
                    <td className="exdiv-mono-cell">{formatUsd(-row.entryDiscountUsd)}</td>
                    <td className="exdiv-mono-cell">
                      <div className={row.netUsd > 0 ? 'exdiv-yield-warn' : 'exdiv-yield-neg'}>{formatUsd(row.netUsd)}</div>
                      <div className="muted">{formatBp(row.netBp)}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        {plan.notes.map(note => <p key={note} className="muted exdiv-plan-note">{note}</p>)}
      </div>
    </section>
  );
}

function modeLabel(mode: ExDivMode): string {
  return mode === 'live' ? '实盘' : mode === 'shadow' ? 'Shadow 模拟盘' : '仅监控';
}

function positionStatusLabel(status: ExDivPosition['status']): string {
  if (status === 'open') return '持仓中';
  if (status === 'closing') return '平仓中';
  if (status === 'attention') return '待人工核对';
  return '已平仓';
}

function jobStatusLabel(status: string): string {
  if (status === 'completed') return '已完成';
  if (status === 'attention') return '需人工核对';
  if (status === 'failed') return '未成交/失败';
  if (status === 'running') return '执行中';
  return '排队中';
}

export function ExDivArbPage({ tab, onExpired }: { tab: ExDivTab; onExpired: () => void }) {
  const { confirm, isAlive } = useDialogGuard();
  const resource = useLiveResource<ExDivStateView>('/api/exdiv-arb/state', {
    intervalMs: REFRESH_MS,
    timeoutMs: 10_000,
    onExpired,
  });
  const { data: state, status, error, refresh } = resource;
  const pollBlocked = status === 'error' || status === 'offline' || Boolean(error);

  const [banner, setBanner] = useState<{ tone: 'info' | 'success' | 'warning' | 'error'; text: string } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Tab 1: Opportunities & Calendar state
  const [pathFilter, setPathFilter] = useState<'ALL' | ExDivPath>('ALL');
  const [onlyUpcoming, setOnlyUpcoming] = useState(true);
  const [sortMode, setSortMode] = useState<ExDivSortMode>('yield');
  const [showEventForm, setShowEventForm] = useState(false);
  const [eventDraft, setEventDraft] = useState<EventDraft>(() => defaultEventDraft('B'));

  // Tab 2: Desk (Preview + Manual Open + Auto Rule) state
  const [selectedEventId, setSelectedEventId] = useState<string>('');
  const [openNotional, setOpenNotional] = useState<string>('500');
  const [openMode, setOpenMode] = useState<'shadow' | 'live'>('shadow');
  const [openPreview, setOpenPreview] = useState<ExDivPreview | null>(null);
  const [confirmUnverified, setConfirmUnverified] = useState(false);
  const [confirmEstimated, setConfirmEstimated] = useState(false);
  const openPreviewSeqRef = useRef(0);

  const [ruleDraft, setRuleDraft] = useState<AutoRuleDraft>(() => autoRuleToDraft(null, '', undefined));
  const [ruleDirty, setRuleDirty] = useState(false);
  const lastRuleEventIdRef = useRef<string>('');

  // Tab 3: Close Preview state
  const [closePreview, setClosePreview] = useState<ExDivPreview | null>(null);
  const closePreviewSeqRef = useRef(0);
  const [rebalancePreview, setRebalancePreview] = useState<ExDivRebalancePreview | null>(null);
  const [confirmCrossCheck, setConfirmCrossCheck] = useState(false);
  const rebalancePreviewSeqRef = useRef(0);

  // Tab 4: Settings & Accounts forms
  const [settingsDraft, setSettingsDraft] = useState<SettingsDraft | null>(null);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [bnApiKey, setBnApiKey] = useState('');
  const [bnApiSecret, setBnApiSecret] = useState('');
  const [bnAccountMode, setBnAccountMode] = useState<'standard' | 'portfolio-margin'>('standard');
  const [hlAddress, setHlAddress] = useState('');
  const [hlMaster, setHlMaster] = useState('');
  const [hlPrivateKey, setHlPrivateKey] = useState('');

  const filteredEvents = useMemo(
    () => (state ? filterAndSortEvents(state.events, pathFilter, onlyUpcoming, sortMode) : []),
    [state, pathFilter, onlyUpcoming, sortMode],
  );

  // 离开设置页签时清理内存中的明文凭据输入（FP2-1）
  useEffect(() => {
    if (tab !== 'settings') {
      setBnApiSecret('');
      setHlPrivateKey('');
    }
  }, [tab]);

  // 预览存在时每秒更新倒计时，用于过期按钮禁点（FP1-2）
  useEffect(() => {
    if (!openPreview && !closePreview && !rebalancePreview) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [openPreview, closePreview, rebalancePreview]);

  // Sync selected event (including reset when deleted) & settings draft (FP1-1 / FP2-2)
  useEffect(() => {
    if (!state) return;
    const stillExists = selectedEventId && state.events.some(r => r.event.id === selectedEventId);
    if (!stillExists) {
      if (state.events.length > 0) {
        const first = filterAndSortEvents(state.events, 'ALL', true)[0] ?? state.events[0]!;
        setSelectedEventId(first.event.id);
        if (!selectedEventId) {
          setOpenNotional(String(state.settings.defaultNotionalUsd));
          setOpenMode(state.settings.mode === 'live' ? 'live' : 'shadow');
        }
      } else if (selectedEventId) {
        setSelectedEventId('');
      }
    }
    if (!settingsDraft) {
      setSettingsDraft(settingsToDraft(state.settings));
      setSettingsDirty(false);
    } else if (!settingsDirty && state.settings.revision !== settingsDraft.revision) {
      setSettingsDraft(settingsToDraft(state.settings));
    }
  }, [state, selectedEventId, settingsDraft, settingsDirty]);

  const selectedRow: ExDivEventRowView | null = useMemo(
    () => state?.events.find(r => r.event.id === selectedEventId) ?? null,
    [state, selectedEventId],
  );

  const openBlocked = !!selectedRow && (!!selectedRow.pricing.entryBlock
    || nowMs >= (selectedRow.pricing.binanceWindow?.entryDeadline ?? selectedRow.event.cutoffUtcMs));

  // 开仓预览随事件/金额/模式变更立即失效，避免旧预览串单（FP1-2）
  useEffect(() => {
    openPreviewSeqRef.current += 1;
    setOpenPreview(null);
    setConfirmUnverified(false);
    setConfirmEstimated(false);
  }, [selectedEventId, selectedRow?.event.updatedAt, openNotional, openMode]);

  const selectedPlan = useMemo(
    () => state?.plans.find(p => p.eventId === selectedEventId) ?? null,
    [state, selectedEventId],
  );
  const selectedEstimated = !!selectedRow && selectedRow.event.path !== 'C' && selectedRow.event.dividendHighUsd !== undefined;

  // 自动规则表单仅在切换事件或未编辑状态下随服务端同步，不覆盖用户正在编辑的输入（FP2-2）
  useEffect(() => {
    if (!selectedRow) return;
    const eventChanged = lastRuleEventIdRef.current !== selectedRow.event.id;
    if (eventChanged || !ruleDirty) {
      lastRuleEventIdRef.current = selectedRow.event.id;
      setRuleDraft(autoRuleToDraft(selectedRow.autoRule, selectedRow.event.id, state?.settings, selectedRow.entryTerms));
      setRuleDirty(false);
    }
  }, [selectedRow?.event.id, selectedRow?.entryTerms, selectedRow?.autoRule?.updatedAt, ruleDirty, state?.settings]);

  const ruleTermsChanged = !!selectedRow && ruleDraft.expectedEntryTerms !== selectedRow.entryTerms;

  // 平仓预览对应持仓不再为 open 时自动清空（FP1-2）
  useEffect(() => {
    if (!closePreview?.positionId || !state) return;
    const target = state.positions.find(p => p.id === closePreview.positionId);
    if (!target || target.status !== 'open') {
      closePreviewSeqRef.current += 1;
      setClosePreview(null);
    }
  }, [closePreview, state]);

  // 调仓预览对应持仓不再为 open 或数量已变时自动清空。
  useEffect(() => {
    if (!rebalancePreview || !state) return;
    const target = state.positions.find(p => p.id === rebalancePreview.positionId);
    if (!target || target.status !== 'open' || target.leg2Qty !== rebalancePreview.currentQty) {
      rebalancePreviewSeqRef.current += 1;
      setRebalancePreview(null);
      setConfirmCrossCheck(false);
    }
  }, [rebalancePreview, state]);

  const handleError = useCallback((err: unknown, fallback: string) => {
    const msg = err instanceof ApiError || err instanceof Error ? err.message : fallback;
    setBanner({ tone: 'error', text: msg });
  }, []);

  const onRefreshQuotes = async () => {
    setBusyKey('refresh');
    setBanner(null);
    try {
      await api<ExDivStateView>('/api/exdiv-arb/refresh', { body: {} });
      await refresh();
      setBanner({ tone: 'success', text: '已刷新 Binance 与 Hyperliquid xyz: 最新盘口及资金费率' });
    } catch (err) {
      handleError(err, '刷新行情失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onSaveEvent = async () => {
    const checked = validateEventDraft(eventDraft);
    if (!checked.ok) {
      setBanner({ tone: 'warning', text: checked.error });
      return;
    }
    setBusyKey('save-event');
    setBanner(null);
    try {
      const saved = await api<ExDivEvent>('/api/exdiv-arb/events', { body: checked.payload });
      setShowEventForm(false);
      setSelectedEventId(saved.id);
      await refresh();
      setBanner({ tone: 'success', text: `已保存除息事件「${saved.name}」` });
    } catch (err) {
      handleError(err, '保存除息事件失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onEditEvent = (evt: ExDivEvent) => {
    setEventDraft({
      id: evt.id,
      path: evt.path,
      name: evt.name,
      issuer: evt.issuer,
      exDate: evt.exDate,
      leg1Symbol: evt.leg1.symbol,
      leg1DividendUsd: String(evt.leg1.dividendUsd),
      dividendHighUsd: evt.dividendHighUsd === undefined ? '' : String(evt.dividendHighUsd),
      binanceDividendUsd: evt.binanceDividendUsd === undefined ? '' : String(evt.binanceDividendUsd),
      leg2Symbol: evt.leg2.symbol,
      leg2OpenSide: evt.leg2.openSide,
      leg2DividendUsd: String(evt.leg2.dividendUsd),
      hedgeRatio: String(evt.leg2.notionalRatio),
      notes: evt.notes,
      enabled: evt.enabled,
    });
    setShowEventForm(true);
  };

  const onDeleteEvent = async (evt: ExDivEvent) => {
    const ok = await confirm(`确认删除「${evt.name}」及其关联自动规则？已历史平仓记录会保留。`, {
      title: '删除除息事件',
      confirmLabel: '确认删除',
      tone: 'danger',
    });
    if (!ok || !isAlive()) return;
    setBusyKey(`del-${evt.id}`);
    setBanner(null);
    try {
      await api(`/api/exdiv-arb/events/${evt.id}/delete`, { body: {} });
      await refresh();
      setBanner({ tone: 'info', text: `已删除事件「${evt.name}」` });
    } catch (err) {
      handleError(err, '删除事件失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onPreviewOpen = async () => {
    if (!selectedEventId) return;
    const notional = Number(openNotional.trim());
    if (!openNotional.trim() || !Number.isFinite(notional) || notional < 10) {
      setBanner({ tone: 'warning', text: '请输入有效的 Leg 1 名义金额（至少 10 USD）' });
      return;
    }
    const seq = ++openPreviewSeqRef.current;
    setBusyKey('preview-open');
    setBanner(null);
    setOpenPreview(null);
    setConfirmUnverified(false);
    setConfirmEstimated(false);
    try {
      const preview = await api<ExDivPreview>('/api/exdiv-arb/preview/open', {
        body: { eventId: selectedEventId, notionalLeg1Usd: notional, mode: openMode },
      });
      if (seq !== openPreviewSeqRef.current || !isAlive()) return;
      setOpenPreview(preview);
      setNowMs(Date.now());
    } catch (err) {
      if (seq !== openPreviewSeqRef.current || !isAlive()) return;
      handleError(err, '生成双腿开仓预览失败');
    } finally {
      if (isAlive()) setBusyKey(curr => (curr === 'preview-open' ? null : curr));
    }
  };

  const onSubmitOpen = async () => {
    const activePreview = openPreview;
    if (!activePreview) return;
    if (activePreview.expiresAt <= Date.now()) {
      setBanner({ tone: 'warning', text: '该开仓预览已过期，请重新生成预览后再提交' });
      return;
    }
    if (activePreview.requiresUnverifiedConfirm && !confirmUnverified) {
      setBanner({ tone: 'warning', text: '该标的不在当前 Binance 豁免名单中，请先勾选下方风险确认框' });
      return;
    }
    if (activePreview.requiresEstimatedConfirm && !confirmEstimated) {
      setBanner({ tone: 'warning', text: '该事件的金额为推算，请先勾选下方「金额未经发行方公告」确认框' });
      return;
    }
    const seqAtStart = openPreviewSeqRef.current;
    if (activePreview.mode === 'live') {
      const ok = await confirm(
        `即将发送真实资金 IOC 双腿委托：${activePreview.leg1.symbol}（${activePreview.leg1.side === 'short' ? '做空' : '做多'} ${activePreview.leg1.quantity}）+ ${activePreview.leg2.symbol}（${activePreview.leg2.side === 'short' ? '做空' : '做多'} ${activePreview.leg2.quantity}）。`,
        {
          title: '确认提交实盘双腿委托',
          confirmLabel: '确认实盘下单',
          tone: 'danger',
        },
      );
      if (!ok || !isAlive() || seqAtStart !== openPreviewSeqRef.current) return;
      if (activePreview.expiresAt <= Date.now()) {
        setBanner({ tone: 'warning', text: '确认期间预览已过期，请重新生成预览' });
        return;
      }
    }
    setBusyKey('submit-open');
    setBanner(null);
    try {
      const res = await submitDomainTrade<{ job: { id: string; status: string; message: string | null } }>(
        'exdiv-arb',
        'open',
        requestId => writeTradeRequest('/api/exdiv-arb/open', {
          requestId,
          previewId: activePreview.previewId,
          confirmUnverifiedExemption: confirmUnverified,
          ...(activePreview.requiresEstimatedConfirm ? { confirmEstimatedDividend: confirmEstimated } : {}),
        }),
        { accepts: r => Boolean(r?.job?.id) },
      );
      setOpenPreview(null);
      await refresh();
      if (res.state === 'submitted') {
        const j = res.value.job;
        setBanner({
          tone: j.status === 'completed' ? 'success' : j.status === 'attention' ? 'warning' : 'error',
          text: j.message ?? `任务 ${j.id} 状态：${jobStatusLabel(j.status)}`,
        });
      } else if (res.state === 'recovered') {
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实受理，请在持仓与任务页签查看结果` });
      }
    } catch (err) {
      handleError(err, '提交双腿开仓失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onSaveAutoRule = async () => {
    if (!selectedRow || !state || ruleDraft.eventId !== selectedEventId) return;
    const checked = validateAutoRuleDraft(
      ruleDraft,
      {
        maxSingleNotionalUsd: state.settings.maxSingleNotionalUsd,
        unverifiedExemption: selectedRow?.event.exemptionStatus === 'unverified',
        minLeadMs: selectedRow.pricing.binanceWindow && !selectedRow.activeModes.includes(ruleDraft.mode)
          ? selectedRow.event.cutoffUtcMs - selectedRow.pricing.binanceWindow.entryDeadline : undefined,
        estimatedDividend: selectedEstimated,
        maxLeadMinutes: selectedPlan ? 10_080 : undefined,
      },
    );
    if (!checked.ok) {
      setBanner({ tone: 'warning', text: checked.error });
      return;
    }
    setBusyKey('save-rule');
    setBanner(null);
    try {
      const res = await submitDomainTrade<ExDivAutoRule>(
        'exdiv-arb',
        'auto-rule',
        requestId => writeTradeRequest('/api/exdiv-arb/auto-rules', {
          requestId,
          rule: checked.payload,
        }),
        { accepts: r => Boolean(r?.id) },
      );
      if (res.state === 'submitted') {
        setRuleDraft(autoRuleToDraft(res.value, selectedEventId, state.settings, ruleDraft.expectedEntryTerms));
      }
      setRuleDirty(false);
      await refresh();
      if (res.state === 'recovered') {
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实自动规则保存` });
      } else {
        setBanner({ tone: 'success', text: checked.payload.enabled ? '已保存并启用该事件的自动规则' : '已保存自动规则（当前未启用）' });
      }
    } catch (err) {
      handleError(err, '保存自动规则失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onDeleteAutoRule = async () => {
    if (!selectedEventId) return;
    setBusyKey('del-rule');
    setBanner(null);
    try {
      await api(`/api/exdiv-arb/auto-rules/${selectedEventId}/delete`, { body: {} });
      setRuleDirty(false);
      await refresh();
      setBanner({ tone: 'info', text: '已移除该事件的自动规则' });
    } catch (err) {
      handleError(err, '移除自动规则失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onPreviewClose = async (pos: ExDivPosition) => {
    const seq = ++closePreviewSeqRef.current;
    const closeBusyKey = `prv-close-${pos.id}`;
    setBusyKey(closeBusyKey);
    setBanner(null);
    try {
      const prv = await api<ExDivPreview>('/api/exdiv-arb/preview/close', { body: { positionId: pos.id } });
      if (seq !== closePreviewSeqRef.current || !isAlive()) return;
      setClosePreview(prv);
      setNowMs(Date.now());
    } catch (err) {
      if (seq !== closePreviewSeqRef.current || !isAlive()) return;
      handleError(err, '生成平仓预览失败');
    } finally {
      if (isAlive()) setBusyKey(curr => (curr === closeBusyKey ? null : curr));
    }
  };

  const onSubmitClose = async () => {
    const activePreview = closePreview;
    if (!activePreview) return;
    if (activePreview.expiresAt <= Date.now()) {
      setBanner({ tone: 'warning', text: '该平仓预览已过期，请重新生成平仓预览' });
      return;
    }
    const seqAtStart = closePreviewSeqRef.current;
    if (activePreview.mode === 'live') {
      const targetPos = state?.positions.find(p => p.id === activePreview.positionId);
      const ok = await confirm(
        `即将发送真实资金 reduceOnly IOC 双腿平仓委托（${targetPos?.eventName ?? activePreview.eventId} · ${activePreview.positionId ?? ''}）：${activePreview.leg1.symbol} ${activePreview.leg1.quantity} + ${activePreview.leg2.symbol} ${activePreview.leg2.quantity}。`,
        {
          title: '确认提交实盘双腿平仓',
          confirmLabel: '确认实盘平仓',
          tone: 'danger',
        },
      );
      if (!ok || !isAlive() || seqAtStart !== closePreviewSeqRef.current) return;
      if (activePreview.expiresAt <= Date.now()) {
        setBanner({ tone: 'warning', text: '确认期间平仓预览已过期，请重新生成预览' });
        return;
      }
    }
    setBusyKey('submit-close');
    setBanner(null);
    try {
      const res = await submitDomainTrade<{ job: { id: string; status: string; message: string | null } }>(
        'exdiv-arb',
        'close',
        requestId => writeTradeRequest('/api/exdiv-arb/close', { requestId, previewId: activePreview.previewId }),
        { accepts: r => Boolean(r?.job?.id) },
      );
      setClosePreview(null);
      await refresh();
      if (res.state === 'submitted') {
        const j = res.value.job;
        setBanner({
          tone: j.status === 'completed' ? 'success' : 'warning',
          text: j.message ?? `平仓任务 ${j.id} 状态：${jobStatusLabel(j.status)}`,
        });
      } else if (res.state === 'recovered') {
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实平仓受理，请查看最新持仓与任务状态` });
      }
    } catch (err) {
      handleError(err, '提交双腿平仓失败');
    } finally {
      setBusyKey(null);
    }
  };

  const savePlan = async (
    plan: ExDivPlanView,
    patch: { anchor?: { leg1: string; leg2: string } | null; rebalance?: { leg1: string; leg2: string } | null; autoRebalance?: boolean },
    okText: string,
    done?: () => void,
  ) => {
    setBusyKey(`plan-${plan.eventId}`);
    setBanner(null);
    try {
      const res = await submitDomainTrade<ExDivEvent>(
        'exdiv-arb',
        'rebalance-plan',
        requestId => writeTradeRequest(`/api/exdiv-arb/events/${plan.eventId}/rebalance-plan`, { requestId, ...patch }),
        { accepts: r => Boolean(r?.id) },
      );
      done?.();
      await refresh();
      setBanner({
        tone: res.state === 'recovered' ? 'info' : 'success',
        text: res.state === 'recovered' ? `已按原请求号 ${res.requestId} 核实调仓计划保存` : okText,
      });
    } catch (err) {
      handleError(err, '保存调仓计划失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onSavePlanPrices = async (plan: ExDivPlanView, kind: 'anchor' | 'rebalance', leg1: string, leg2: string, done: () => void) => {
    const checked = validatePlanPrices(leg1, leg2);
    if (!checked.ok) {
      setBanner({ tone: 'warning', text: checked.error });
      return;
    }
    const label = kind === 'anchor' ? '锚定收盘' : '调仓收盘';
    const ok = await confirm(
      `确认把${label}价录入为 ${plan.leg1Symbol} ${checked.payload.leg1} / ${plan.leg2Symbol} ${checked.payload.leg2}？`
      + (kind === 'anchor' ? '之后的新开仓按此价计算对冲数量，已有持仓不受影响。' : '待调仓持仓的新目标数量按此价计算，已执行过调仓的持仓不受影响。'),
      { title: `人工录入${label}价`, confirmLabel: '确认录入', tone: 'danger' },
    );
    if (!ok || !isAlive()) return;
    await savePlan(plan, { [kind]: checked.payload }, `已录入${label}价（人工）`, done);
  };

  const onClearPlanPrices = async (plan: ExDivPlanView, kind: 'anchor' | 'rebalance') => {
    const label = kind === 'anchor' ? '锚定收盘' : '调仓收盘';
    const ok = await confirm(`确认清空人工录入的${label}价？清空后由下一轮调度重新读取币安指数价。`, {
      title: `清空${label}价`, confirmLabel: '确认清空', tone: 'danger',
    });
    if (!ok || !isAlive()) return;
    await savePlan(plan, { [kind]: null }, `已清空${label}价，等待重新采集`);
  };

  const onToggleAutoRebalance = async (plan: ExDivPlanView, next: boolean) => {
    if (next) {
      const ok = await confirm(
        '开启后，调仓收盘价落定且交叉校验通过时，系统会在调仓收盘后 2–30 分钟内自动对实盘与模拟盘持仓的对冲腿发出 IOC 调仓委托，最多尝试 3 次。确认开启？',
        { title: '开启自动调仓', confirmLabel: '确认开启', tone: 'danger' },
      );
      if (!ok || !isAlive()) return;
    }
    await savePlan(plan, { autoRebalance: next }, next ? '已开启自动调仓' : '已关闭自动调仓');
  };

  const onPreviewRebalance = async (positionId: string) => {
    const seq = ++rebalancePreviewSeqRef.current;
    const key = `prv-reb-${positionId}`;
    setBusyKey(key);
    setBanner(null);
    setConfirmCrossCheck(false);
    try {
      const prv = await api<ExDivRebalancePreview>('/api/exdiv-arb/preview/rebalance', { body: { positionId } });
      if (seq !== rebalancePreviewSeqRef.current || !isAlive()) return;
      setRebalancePreview(prv);
      setNowMs(Date.now());
    } catch (err) {
      if (seq !== rebalancePreviewSeqRef.current || !isAlive()) return;
      handleError(err, '生成调仓预览失败');
    } finally {
      if (isAlive()) setBusyKey(curr => (curr === key ? null : curr));
    }
  };

  const onSubmitRebalance = async () => {
    const activePreview = rebalancePreview;
    if (!activePreview) return;
    if (activePreview.expiresAt <= Date.now()) {
      setBanner({ tone: 'warning', text: '该调仓预览已过期，请重新生成预览' });
      return;
    }
    if (activePreview.requiresCrossCheckConfirm && !confirmCrossCheck) {
      setBanner({ tone: 'warning', text: '交叉校验偏差超过 150 bp，请核对两次收盘价并勾选确认框' });
      return;
    }
    const seqAtStart = rebalancePreviewSeqRef.current;
    const verb = activePreview.leg.reduceOnly ? '减仓' : '加仓';
    if (activePreview.mode === 'live') {
      const ok = await confirm(
        `即将发送真实资金 IOC 调仓委托：${activePreview.leg.symbol} ${verb} ${activePreview.leg.quantity}（${activePreview.leg.side === 'long' ? '买入' : '卖出'}，保护限价 ${activePreview.leg.limitPrice}），对冲腿由 ${activePreview.currentQty} 调至 ${activePreview.newTargetQty}。`,
        { title: '确认提交实盘调仓', confirmLabel: '确认实盘调仓', tone: 'danger' },
      );
      if (!ok || !isAlive() || seqAtStart !== rebalancePreviewSeqRef.current) return;
      if (activePreview.expiresAt <= Date.now()) {
        setBanner({ tone: 'warning', text: '确认期间调仓预览已过期，请重新生成预览' });
        return;
      }
    }
    setBusyKey('submit-rebalance');
    setBanner(null);
    try {
      const res = await submitDomainTrade<{ job: { id: string; status: string; message: string | null } }>(
        'exdiv-arb',
        'rebalance',
        requestId => writeTradeRequest('/api/exdiv-arb/rebalance', {
          requestId,
          previewId: activePreview.previewId,
          ...(activePreview.requiresCrossCheckConfirm ? { confirmCrossCheck } : {}),
        }),
        { accepts: r => Boolean(r?.job?.id) },
      );
      setRebalancePreview(null);
      setConfirmCrossCheck(false);
      await refresh();
      if (res.state === 'submitted') {
        const j = res.value.job;
        setBanner({
          tone: j.status === 'completed' ? 'success' : j.status === 'attention' ? 'warning' : 'error',
          text: j.message ?? `调仓任务 ${j.id} 状态：${jobStatusLabel(j.status)}`,
        });
      } else if (res.state === 'recovered') {
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实调仓受理，请查看最新持仓与任务状态` });
      }
    } catch (err) {
      handleError(err, '提交调仓失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onReconcile = async (pos: ExDivPosition) => {
    setBusyKey(`rec-${pos.id}`);
    setBanner(null);
    try {
      const res = await submitDomainTrade<ExDivPosition>(
        'exdiv-arb',
        'reconcile',
        requestId => writeTradeRequest(`/api/exdiv-arb/positions/${pos.id}/reconcile`, { requestId }),
        { accepts: r => Boolean(r?.id) },
      );
      await refresh();
      setBanner({
        tone: 'info',
        text: res.state === 'recovered'
          ? `已按原请求号 ${res.requestId} 核实查单结果，请查看最新状态`
          : `已完成 ${pos.eventName} 交易所查单核对，请查看最新状态`,
      });
    } catch (err) {
      handleError(err, '查单核对失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onDismiss = async (pos: ExDivPosition) => {
    const ok = await confirm(
      `请确认你已在交易所核对并处理完毕「${pos.eventName}」的所有残余仓位。解除后将关闭异常状态并释放 L205 合约锁。`,
      {
        title: '人工确认并解除合约锁定',
        confirmLabel: '确认已手工处理',
        tone: 'danger',
      },
    );
    if (!ok || !isAlive()) return;
    setBusyKey(`dis-${pos.id}`);
    setBanner(null);
    try {
      const res = await submitDomainTrade<ExDivPosition>(
        'exdiv-arb',
        'dismiss',
        requestId => writeTradeRequest(`/api/exdiv-arb/positions/${pos.id}/dismiss`, {
          requestId,
          note: '页面人工核对后解除异常锁定',
        }),
        { accepts: r => Boolean(r?.id) },
      );
      await refresh();
      setBanner({
        tone: res.state === 'recovered' ? 'info' : 'success',
        text: res.state === 'recovered'
          ? `已按原请求号 ${res.requestId} 核实异常解除`
          : `已解除「${pos.eventName}」异常状态并释放 L205 锁定`,
      });
    } catch (err) {
      handleError(err, '解除异常失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onSaveSettings = async () => {
    if (!state || !settingsDraft) return;
    const checked = validateSettingsDraft(settingsDraft);
    if (!checked.ok) {
      setBanner({ tone: 'warning', text: checked.error });
      return;
    }
    const expectedRevision = settingsDraft.revision;
    if (checked.payload.mode === 'live' && state.settings.mode !== 'live') {
      const ok = await confirm(
        '切换为「实盘」后，页面手动实盘确认与已启用的实盘自动规则将向交易所发送真实资金委托。确认开启？',
        {
          title: '切换到实盘模式',
          confirmLabel: '确认切换实盘',
          tone: 'danger',
        },
      );
      if (!ok || !isAlive()) return;
    }
    setBusyKey('save-settings');
    setBanner(null);
    try {
      const res = await submitDomainTrade<ExDivSettings>(
        'exdiv-arb',
        'settings',
        requestId => writeTradeRequest('/api/exdiv-arb/settings', {
          requestId,
          expectedRevision,
          settings: checked.payload,
        }),
        { accepts: r => typeof r?.revision === 'number' },
      );
      if (res.state === 'submitted') {
        setSettingsDraft(settingsToDraft(res.value));
        setSettingsDirty(false);
        await refresh();
        setBanner({ tone: 'success', text: `已保存除息套利运行与风控设置（v${res.value.revision}）` });
      } else if (res.state === 'recovered') {
        setSettingsDirty(false);
        await refresh();
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实设置保存，已同步最新配置` });
      }
    } catch (err) {
      handleError(err, '保存设置失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onSaveDedicatedBinance = async () => {
    setBusyKey('save-bn');
    setBanner(null);
    try {
      await api('/api/exdiv-arb/accounts/binance', {
        body: { apiKey: bnApiKey, apiSecret: bnApiSecret, accountMode: bnAccountMode },
      });
      setBnApiKey('');
      setBnApiSecret('');
      await refresh();
      setBanner({ tone: 'success', text: '已验证并保存独立 Binance 子账号凭据（600 权限）' });
    } catch (err) {
      handleError(err, '保存独立 Binance 凭据失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onResetDedicatedBinance = async () => {
    const ok = await confirm('确认移除已保存的独立 Binance 子账号凭据文件？移除后若仍选择独立子账号来源将无法实盘下单。', {
      title: '移除独立 Binance 凭据',
      confirmLabel: '确认移除',
      tone: 'danger',
    });
    if (!ok || !isAlive()) return;
    setBusyKey('reset-bn');
    setBanner(null);
    try {
      await api('/api/exdiv-arb/accounts/binance/reset', { body: {} });
      await refresh();
      setBanner({ tone: 'info', text: '已移除独立 Binance 子账号凭据' });
    } catch (err) {
      handleError(err, '移除独立 Binance 凭据失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onSaveHl = async () => {
    setBusyKey('save-hl');
    setBanner(null);
    try {
      await api('/api/exdiv-arb/accounts/hl', {
        body: { address: hlAddress, master: hlMaster || undefined, privateKey: hlPrivateKey },
      });
      setHlPrivateKey('');
      await refresh();
      setBanner({ tone: 'success', text: '已向 Hyperliquid 核验并保存 xyz: API 钱包凭据（600 权限）' });
    } catch (err) {
      handleError(err, '保存 Hyperliquid xyz 凭据失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onResetHl = async () => {
    const ok = await confirm('确认移除 Hyperliquid xyz: API 钱包凭据？移除后路径 C 实盘下单与查单将不可用。', {
      title: '移除 Hyperliquid xyz 凭据',
      confirmLabel: '确认移除',
      tone: 'danger',
    });
    if (!ok || !isAlive()) return;
    setBusyKey('reset-hl');
    setBanner(null);
    try {
      await api('/api/exdiv-arb/accounts/hl/reset', { body: {} });
      await refresh();
      setBanner({ tone: 'info', text: '已移除 Hyperliquid xyz: API 钱包凭据' });
    } catch (err) {
      handleError(err, '移除 Hyperliquid xyz 凭据失败');
    } finally {
      setBusyKey(null);
    }
  };

  if (status === 'loading' && !state) {
    return <StatePanel kind="loading" title="正在加载除息套利模块…" />;
  }
  if (!state) {
    return <StatePanel kind="error" title="无法读取除息套利状态" detail={error?.message ?? '请检查服务连接'}>
      <button type="button" className="button primary" onClick={() => void refresh()}>重试</button>
    </StatePanel>;
  }

  // 带单次调仓计划的事件不能在页面改路径、日期、交易腿和配比（后端同样拒绝）。
  const eventDraftLocked = !!eventDraft.id && state.plans.some(p => p.eventId === eventDraft.id);
  const planBusy = busyKey !== null || pollBlocked;

  return (
    <div className="exdiv-page">
      <header className="exdiv-header panel">
        <div className="exdiv-header-main">
          <div>
            <h1 className="exdiv-title"><CalendarClock size={18} aria-hidden="true" /> 除息套利（路径 A / B / C）</h1>
            <p className="muted">
              覆盖 Binance 豁免杠杆 ETF + 正股对冲（A）、站内多空反向双空零 Delta（B）、Hyperliquid xyz: 做空 + Binance 做多 1:1（C）。
            </p>
          </div>
          <div className="exdiv-header-actions">
            <span className={`exdiv-pill mode-${state.settings.mode}`}>{modeLabel(state.settings.mode)}</span>
            <span className={`exdiv-pill ${state.accounts.activeBinanceReady ? 'ok' : 'warn'}`}>
              Binance：{state.settings.binanceSource === 'oil' ? '复用 oil' : '独立子账号'}
              {state.accounts.activeBinanceReady ? ' 就绪' : ' 未配置'}
            </span>
            <span className={`exdiv-pill ${state.accounts.activeHlReady ? 'ok' : 'muted-pill'}`}>
              HL xyz：{state.accounts.activeHlReady ? '就绪' : '未配置'}
            </span>
            {state.attentionCount > 0 ? (
              <a href="#/exdiv-arb/positions" className="exdiv-pill danger">
                <ShieldAlert size={13} aria-hidden="true" /> {state.attentionCount} 笔待核对
              </a>
            ) : null}
            <button
              type="button"
              className="button secondary"
              disabled={busyKey !== null}
              onClick={() => void onRefreshQuotes()}
            >
              <RefreshCw size={14} className={busyKey === 'refresh' ? 'spin' : undefined} aria-hidden="true" /> 刷新行情
            </button>
          </div>
        </div>
        {state.busySymbols.length > 0 ? (
          <div className="exdiv-l205-bar">
            L205 共享账户隔离已锁定合约：{state.busySymbols.join('、')}
          </div>
        ) : null}
        <nav className="exdiv-tabs" aria-label="除息套利子页签">
          {EXDIV_TABS.map(item => (
            <a
              key={item.id}
              href={item.href}
              className={`exdiv-tab${tab === item.id ? ' active' : ''}`}
              aria-current={tab === item.id ? 'page' : undefined}
            >
              {item.label}
              {item.id === 'positions' && state.attentionCount > 0 ? <span className="exdiv-badge">{state.attentionCount}</span> : null}
            </a>
          ))}
        </nav>
      </header>

      <DomainTradeRecovery domain="exdiv-arb" onAcknowledged={() => void refresh()} />
      {pollBlocked ? (
        <Callout tone="error">
          状态轮询异常，当前页面数据可能已过期（已暂停写入操作）：{error?.message ?? '服务连接中断'}{' '}
          <button type="button" className="button secondary exdiv-btn-sm" onClick={() => void refresh()}>重试连接</button>
        </Callout>
      ) : null}
      {banner ? <Callout tone={banner.tone}>{banner.text}</Callout> : null}
      {state.lastRefreshError ? <Callout tone="warning">最近行情抓取部分异常：{state.lastRefreshError}</Callout> : null}

      {/* === Tab 1: 机会榜与日历 === */}
      {tab === 'opportunities' ? (
        <section className="panel">
          <div className="panel-heading">
            <h2><ArrowLeftRight size={15} aria-hidden="true" /> 除息套利机会榜（参考 Leg 1 ${state.settings.defaultNotionalUsd}）</h2>
            <div className="exdiv-toolbar">
              <div className="exdiv-filter-group" role="group" aria-label="按路径筛选">
                {(['ALL', 'B', 'C', 'A'] as const).map(p => (
                  <button
                    key={p}
                    type="button"
                    className={`exdiv-chip${pathFilter === p ? ' active' : ''}`}
                    onClick={() => setPathFilter(p)}
                  >
                    {p === 'ALL' ? '全部路径' : PATH_SHORT_LABELS[p]}
                  </button>
                ))}
              </div>
              <div className="exdiv-filter-group" role="group" aria-label="排序方式">
                {([['yield', '按净收益'], ['time', '按时间临近']] as const).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    className={`exdiv-chip${sortMode === mode ? ' active' : ''}`}
                    aria-pressed={sortMode === mode}
                    onClick={() => setSortMode(mode)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <label className="exdiv-check-inline">
                <input type="checkbox" checked={onlyUpcoming} onChange={e => setOnlyUpcoming(e.target.checked)} />
                仅看未来 / 近期
              </label>
              <button
                type="button"
                className="button primary"
                onClick={() => {
                  setEventDraft(defaultEventDraft(pathFilter === 'ALL' ? 'B' : pathFilter));
                  setShowEventForm(v => !v);
                }}
              >
                <Plus size={14} aria-hidden="true" /> {showEventForm ? '收起表单' : '新增除息事件'}
              </button>
            </div>
          </div>

          {showEventForm ? (
            <div className="exdiv-form-box">
              <h3>{eventDraft.id ? '编辑除息事件' : '录入新的除息事件'}</h3>
              {eventDraftLocked ? (
                <Callout tone="info">该事件带单次调仓计划，路径、除息日、交易腿和配比已锁定，只能改名称、金额、备注与启用状态。</Callout>
              ) : null}
              <div className="exdiv-grid">
                <label className="exdiv-field">
                  <span>套利路径</span>
                  <select
                    value={eventDraft.path}
                    disabled={eventDraftLocked}
                    onChange={e => {
                      const nextPath = e.target.value as ExDivPath;
                      setEventDraft(d => ({
                        ...d,
                        path: nextPath,
                        binanceDividendUsd: '',
                        leg1DividendUsd: '',
                        dividendHighUsd: '',
                        leg2DividendUsd: '0',
                        hedgeRatio: nextPath === 'A' ? '2' : '1',
                        leg2OpenSide: nextPath === 'B' ? 'short' : 'long',
                        leg1Symbol: nextPath === 'C' && !d.leg1Symbol.startsWith('xyz:') ? 'xyz:' : d.leg1Symbol,
                      }));
                    }}
                  >
                    <option value="B">{PATH_LABELS.B}</option>
                    <option value="C">{PATH_LABELS.C}</option>
                    <option value="A">{PATH_LABELS.A}</option>
                  </select>
                </label>
                <label className="exdiv-field">
                  <span>事件名称</span>
                  <input value={eventDraft.name} onChange={e => setEventDraft(d => ({ ...d, name: e.target.value }))} placeholder="如 SOXS + SOXL 季度分红" />
                </label>
                <label className="exdiv-field">
                  <span>除息日（美东 YYYY-MM-DD）</span>
                  <input value={eventDraft.exDate} disabled={eventDraftLocked} onChange={e => setEventDraft(d => ({ ...d, exDate: e.target.value, binanceDividendUsd: '' }))} placeholder="2026-12-29" />
                </label>
                <label className="exdiv-field">
                  <span>发行方 / 公告来源</span>
                  <input value={eventDraft.issuer} onChange={e => setEventDraft(d => ({ ...d, issuer: e.target.value }))} placeholder="Direxion / Sprott / iShares" />
                </label>
                <label className="exdiv-field">
                  <span>Leg 1 做空合约（{eventDraft.path === 'C' ? 'HL xyz:SYM' : 'Binance SYMUSDT'}）</span>
                  <input value={eventDraft.leg1Symbol} disabled={eventDraftLocked} onChange={e => setEventDraft(d => ({ ...d, leg1Symbol: e.target.value, binanceDividendUsd: '' }))} placeholder={eventDraft.path === 'C' ? 'xyz:URNM' : 'SOXSUSDT'} />
                </label>
                <label className="exdiv-field">
                  <span>{eventDraft.path === 'C' ? '参考金额或估算下限（USD/股）' : 'Leg 1 预计每股分红（USD）'}</span>
                  <input value={eventDraft.leg1DividendUsd} onChange={e => setEventDraft(d => ({ ...d, leg1DividendUsd: e.target.value }))} placeholder="0.085" />
                </label>
                {eventDraft.path !== 'C' ? (
                  <label className="exdiv-field">
                    <span>高情景每股金额（USD，金额为推算时填）</span>
                    <input value={eventDraft.dividendHighUsd} inputMode="decimal" onChange={e => setEventDraft(d => ({ ...d, dividendHighUsd: e.target.value }))} placeholder="发行方已公告则留空" />
                    <span className="muted">填写后事件标为「推算」，实盘开仓与实盘自动规则须额外确认；按公告改写金额后清空即可。</span>
                  </label>
                ) : null}
                {eventDraft.path === 'C' ? (
                  <label className="exdiv-field">
                    <span>币安公告金额（USD/股）</span>
                    <input value={eventDraft.binanceDividendUsd} inputMode="decimal" onChange={e => setEventDraft(d => ({ ...d, binanceDividendUsd: e.target.value }))} placeholder="待核留空，公告为零填 0" />
                    <span className="muted">仅录入币安该期公告，留空或为零时只观察。</span>
                  </label>
                ) : null}
                <label className="exdiv-field">
                  <span>Leg 2 {eventDraft.path === 'B' ? '做空' : eventDraft.path === 'C' ? '做多' : (eventDraft.leg2OpenSide === 'short' ? '做空' : '做多')}合约（Binance）</span>
                  <input value={eventDraft.leg2Symbol} disabled={eventDraftLocked} onChange={e => setEventDraft(d => ({ ...d, leg2Symbol: e.target.value, binanceDividendUsd: '' }))} placeholder={eventDraft.path === 'C' ? 'URNMUSDT' : 'SOXLUSDT'} />
                </label>
                {eventDraft.path === 'A' ? (
                  <label className="exdiv-field">
                    <span>路径 A 底层对冲方向</span>
                    <select
                      value={eventDraft.leg2OpenSide}
                      disabled={eventDraftLocked}
                      onChange={e => setEventDraft(d => ({ ...d, leg2OpenSide: e.target.value as ExDivSide }))}
                    >
                      <option value="long">做多底层（正向杠杆 ETF 对冲）</option>
                      <option value="short">做空底层（反向杠杆 ETF 如 TZA/SOXS 对冲）</option>
                    </select>
                  </label>
                ) : null}
                <label className="exdiv-field">
                  <span>Leg 2 名义比例（k / r）</span>
                  <input value={eventDraft.hedgeRatio} disabled={eventDraftLocked} onChange={e => setEventDraft(d => ({ ...d, hedgeRatio: e.target.value }))} placeholder="1" />
                </label>
                {eventDraft.path === 'B' ? (
                  <label className="exdiv-field">
                    <span>Leg 2 预计每股分红（USD，可选）</span>
                    <input value={eventDraft.leg2DividendUsd} onChange={e => setEventDraft(d => ({ ...d, leg2DividendUsd: e.target.value }))} placeholder="0" />
                  </label>
                ) : null}
                <label className="exdiv-field exdiv-span-2">
                  <span>公告备注</span>
                  <input value={eventDraft.notes} onChange={e => setEventDraft(d => ({ ...d, notes: e.target.value }))} placeholder="记录发行方公告日期、流动性及风控注意点" />
                </label>
                <label className="exdiv-check-inline">
                  <input type="checkbox" checked={eventDraft.enabled} onChange={e => setEventDraft(d => ({ ...d, enabled: e.target.checked }))} />
                  启用行情监控
                </label>
              </div>
              <div className="exdiv-form-actions">
                <button type="button" className="button primary" disabled={busyKey !== null || pollBlocked} onClick={() => void onSaveEvent()}>
                  保存事件
                </button>
                <button type="button" className="button secondary" onClick={() => setShowEventForm(false)}>
                  取消
                </button>
              </div>
            </div>
          ) : null}

          {filteredEvents.some(row => row.pricing.binanceWindow) ? (
            <p className="exdiv-dividend-note muted">路径 C 待核时仅展示估算情景。币安通常提前 4–12 小时公告，核对后在「编辑」中录入。普通资金费按当前每期费率推算，切价时另结特殊分红。</p>
          ) : null}
          <div className="exdiv-table-wrap">
            {filteredEvents.length === 0 ? (
              <TableEmpty>当前筛选条件下没有除息事件。</TableEmpty>
            ) : (
              <table className="data exdiv-table exdiv-opportunities">
                <thead>
                  <tr>
                    <th>路径与标的</th>
                    <th>除息日 / 夜盘切价</th>
                    <th>实时盘口与资金费</th>
                    <th>毛除息 / 成本拆解</th>
                    <th>预计净收益</th>
                    <th>状态与操作</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredEvents.map(row => {
                    const { event, quote, pricing, autoRule } = row;
                    const positive = pricing.netYieldLeg1Bp > 0;
                    const fresh = !pricing.warnings.includes('quote_missing') && !pricing.warnings.includes('quote_stale');
                    const unverified = event.exemptionStatus === 'unverified';
                    const settleHint = event.path === 'C'
                      ? `HL ${pricing.hlFundingSettlements}期/BN ${pricing.binanceFundingSettlements}期`
                      : `${pricing.binanceFundingSettlements}期`;
                    return (
                      <tr key={event.id} className={!event.enabled ? 'exdiv-row-muted' : undefined}>
                        <td>
                          <div className="exdiv-cell-title">
                            <span className={`exdiv-path-tag path-${event.path.toLowerCase()}`}>路径 {event.path}</span>
                            {event.path === 'C' && event.binanceDividendUsd === undefined ? <span className="exdiv-tag warn">币安待核</span> : null}
                            {event.path !== 'C' && event.dividendHighUsd !== undefined ? <span className="exdiv-tag warn">推算</span> : null}
                            {event.rebalancePlan ? <span className="exdiv-tag">单次调仓</span> : null}
                            <strong>{event.name}</strong>
                          </div>
                          <div className="exdiv-mono-sub">
                            空 {event.leg1.symbol} / {event.leg2.openSide === 'short' ? '空' : '多'} {event.leg2.symbol}（1:{event.leg2.notionalRatio}）
                          </div>
                          <div className="exdiv-mono-sub">{dividendLabel(event)}</div>
                          <div className="exdiv-tags">
                            {event.path === 'C' && event.exemptionStatus === 'verified' ? <span className="exdiv-tag warn">币安不付特殊分红</span> : null}
                            {event.path !== 'C' && event.exemptionStatus === 'verified' ? <span className="exdiv-tag ok">豁免已核实</span> : null}
                            {unverified ? <span className="exdiv-tag warn">豁免未核实</span> : null}
                            {pricing.warnings.filter(w => w !== 'exemption_unverified').map(w => (
                              <span key={w} className="exdiv-tag warn">{WARNING_LABELS[w]}</span>
                            ))}
                          </div>
                        </td>
                        <td>
                          <div className="exdiv-mono-strong">{event.exDate}</div>
                          <div className="muted">{formatCutoffUtc8(event.cutoffUtcMs)}</div>
                          <DividendWindow row={row} />
                          <div className={pricing.msToCutoff < 0 ? 'muted' : 'exdiv-countdown'}>{formatCountdown(pricing.msToCutoff)}</div>
                        </td>
                        <td className="exdiv-mono-cell">
                          {fresh && quote?.leg1 && quote?.leg2 ? (
                            <>
                              <div>L1: {quote.leg1.mid.toFixed(4)} · {formatFundingFlow(event.leg1.openSide, quote.leg1.fundingRate, quote.leg1.fundingIntervalHours)}</div>
                              <div>L2: {quote.leg2.mid.toFixed(4)} · {formatFundingFlow(event.leg2.openSide, quote.leg2.fundingRate, quote.leg2.fundingIntervalHours)}</div>
                            </>
                          ) : (
                            <span className="muted">{quote?.error ?? (pricing.warnings.includes('quote_stale') ? '行情过期' : '等待刷新')}</span>
                          )}
                        </td>
                        <td className="exdiv-mono-cell">
                          {fresh ? <>
                            <div>毛除息 {formatBp(pricing.grossDividendLeg1Bp)}</div>
                            <div className="muted">
                              基差 {pricing.entryBasisBp.toFixed(1)} · 费 {pricing.feeCostLeg1Bp.toFixed(1)} · 滑 {pricing.slippageCostLeg1Bp.toFixed(1)} · {formatFundingNet(pricing.fundingCostLeg1Bp)} bp（计划窗口 {settleHint}）
                            </div>
                            {pricing.breakEvenDividendUsd !== undefined ? <div>保本需 ${pricing.breakEvenDividendUsd.toFixed(4)}/股</div> : null}
                          </> : '—'}
                        </td>
                        <td className="exdiv-mono-cell">
                          <div className={!pricing.executable ? 'muted' : positive ? (unverified ? 'exdiv-yield-warn' : 'exdiv-yield-pos') : 'exdiv-yield-neg'}>
                            {yieldLabel(row)}
                          </div>
                          {pricing.executable ? (
                            <div className="muted">合计名义 {formatBp(pricing.netYieldTotalBp)} · {formatUsd(pricing.expectedPnlUsd)}</div>
                          ) : (
                            <div className="exdiv-unverified-note">{pricing.blockReasons.join(' · ')}</div>
                          )}
                          {unverified ? (
                            <div className="exdiv-unverified-note">假设豁免理论值（未核实，若扣分红则无除息收益）</div>
                          ) : null}
                        </td>
                        <td>
                          <div className="exdiv-row-actions">
                            <a
                              href="#/exdiv-arb/desk"
                              className="button primary exdiv-btn-sm"
                              onClick={() => setSelectedEventId(event.id)}
                            >
                              去预览/规则
                            </a>
                            <button type="button" className="button secondary exdiv-btn-sm" onClick={() => onEditEvent(event)}>编辑</button>
                            <button
                              type="button"
                              className="button secondary exdiv-btn-sm"
                              disabled={busyKey !== null || pollBlocked}
                              aria-label={`删除 ${event.name}`}
                              onClick={() => void onDeleteEvent(event)}
                            >
                              <Trash2 size={13} aria-hidden="true" />
                            </button>
                          </div>
                          {autoRule ? (
                            <div className="muted">自动规则：{row.autoEntryNeedsReview ? '待复核，仅退出' : autoRule.enabled ? `已启用（${autoRule.mode}）` : '已保存未启用'}</div>
                          ) : null}
                          {row.openPositionCount > 0 ? (
                            <div className="exdiv-open-note">在持 {row.openPositionCount} 笔（${row.openNotionalLeg1Usd}）</div>
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </section>
      ) : null}

      {/* === Tab 2: 双腿预览与自动规则 === */}
      {tab === 'desk' ? (
        <div className="exdiv-two-col">
          <section className="panel">
            <div className="panel-heading">
              <h2><ArrowLeftRight size={15} aria-hidden="true" /> 手动双腿预览与提交</h2>
            </div>
            <div className="exdiv-card-body">
              <label className="exdiv-field">
                <span>选择除息事件</span>
                <select value={selectedEventId} onChange={e => setSelectedEventId(e.target.value)}>
                  {state.events.map(r => (
                    <option key={r.event.id} value={r.event.id}>
                      [路径 {r.event.path}] {r.event.name}（{r.event.exDate}）
                    </option>
                  ))}
                </select>
              </label>

              {selectedRow ? (
                <div className="exdiv-summary-strip">
                  <span>{PATH_LABELS[selectedRow.event.path]}</span>
                  <span>切价：{formatCutoffUtc8(selectedRow.event.cutoffUtcMs)}</span>
                  <span>{dividendLabel(selectedRow.event)}</span>
                  <span>净收益 {yieldLabel(selectedRow)}</span>
                  {selectedRow.pricing.binanceWindow ? (
                    <>
                      <DividendWindow row={selectedRow} />
                      <span>只减仓前预留 20 秒，普通资金费按当前每期费率估算</span>
                    </>
                  ) : null}
                  {!selectedRow.pricing.executable ? <strong>{selectedRow.pricing.blockReasons.join(' · ')}</strong> : null}
                </div>
              ) : null}
              {selectedPlan ? (
                <div className="exdiv-summary-strip">
                  <span>单次调仓计划：{PLAN_PHASES.find(p => p.id === selectedPlan.phase)?.label}</span>
                  <span>{formatPlanCountdown(selectedPlan, state.now)}</span>
                  <span>锚定收盘价：{planPriceLabel(selectedPlan.anchor, selectedPlan.leg1Symbol, selectedPlan.leg2Symbol)}</span>
                  <a href="#/exdiv-arb/positions">查看单次调仓</a>
                </div>
              ) : null}

              <div className="exdiv-grid">
                <label className="exdiv-field">
                  <span>Leg 1 名义金额（USD）</span>
                  <input value={openNotional} onChange={e => setOpenNotional(e.target.value)} />
                </label>
                <label className="exdiv-field">
                  <span>执行模式</span>
                  <select value={openMode} onChange={e => setOpenMode(e.target.value as 'shadow' | 'live')}>
                    <option value="shadow">Shadow 模拟盘（零真实下单）</option>
                    <option value="live">实盘（真实双腿 IOC）</option>
                  </select>
                </label>
              </div>

              <div className="exdiv-form-actions">
                <button type="button" className="button primary" disabled={busyKey !== null || pollBlocked || !selectedEventId || openBlocked} onClick={() => void onPreviewOpen()}>
                  生成双腿预览
                </button>
              </div>

              {openPreview ? (() => {
                const openRemainSec = Math.max(0, Math.ceil((openPreview.expiresAt - nowMs) / 1000));
                const openExpired = openRemainSec <= 0;
                return (
                <div className="exdiv-preview-box">
                  <h3>
                    预览结果（{openExpired ? '已过期，请重新生成' : `剩余 ${openRemainSec} 秒`} · {openPreview.mode === 'live' ? '实盘' : 'Shadow'}）
                  </h3>
                  <div className="exdiv-leg-pair">
                    <div className="exdiv-leg-card">
                      <div className="muted">Leg 1（先执行）· {openPreview.leg1.venue}</div>
                      <strong>{openPreview.leg1.side === 'short' ? '做空' : '做多'} {openPreview.leg1.symbol}</strong>
                      <div className="exdiv-mono-sub">数量 {openPreview.leg1.quantity} · 保护限价 {openPreview.leg1.limitPrice} · 名义 ${openPreview.leg1.notionalUsd}</div>
                    </div>
                    <div className="exdiv-leg-card">
                      <div className="muted">Leg 2（按 Leg1 实际成交比例对冲）· {openPreview.leg2.venue}</div>
                      <strong>{openPreview.leg2.side === 'short' ? '做空' : '做多'} {openPreview.leg2.symbol}</strong>
                      <div className="exdiv-mono-sub">数量 {openPreview.leg2.quantity} · 保护限价 {openPreview.leg2.limitPrice} · 名义 ${openPreview.leg2.notionalUsd}</div>
                    </div>
                  </div>
                  <div className="exdiv-mono-sub">
                    预计净收益：{formatBp(openPreview.pricing.netYieldLeg1Bp)}（约 {formatUsd(openPreview.pricing.expectedPnlUsd)} · 立刻开仓{formatFundingNet(openPreview.pricing.fundingCostLeg1Bp)} bp / {openPreview.leg1.venue === 'hyperliquid-xyz' ? `HL ${openPreview.pricing.hlFundingSettlements}期/BN ${openPreview.pricing.binanceFundingSettlements}期` : `${openPreview.pricing.binanceFundingSettlements}期`}）
                  </div>
                  {openPreview.hedgeBase ? (
                    <div className="exdiv-mono-sub">
                      对冲腿按{openPreview.hedgeBase.anchoredOn === 'anchor' ? '锚定' : '调仓'}收盘价配比（{openPreview.hedgeBase.leverage}x）：{openPreview.leg1.symbol} {openPreview.hedgeBase.leg1} / {openPreview.leg2.symbol} {openPreview.hedgeBase.leg2}
                      {openPreview.hedgeBase.anchoredOn === 'anchor' ? '，调仓收盘后需调一次' : '，已过调仓收盘，无需调仓'}
                    </div>
                  ) : null}
                  {openPreview.exemptionWarning ? <Callout tone="warning">{openPreview.exemptionWarning}</Callout> : null}
                  {openPreview.estimatedDividendWarning ? <Callout tone="warning">{openPreview.estimatedDividendWarning}</Callout> : null}
                  {openPreview.crossSettlementWarning ? <Callout tone="info">{openPreview.crossSettlementWarning}</Callout> : null}
                  {openPreview.requiresUnverifiedConfirm ? (
                    <label className="exdiv-check-inline exdiv-danger-check">
                      <input type="checkbox" checked={confirmUnverified} onChange={e => setConfirmUnverified(e.target.checked)} />
                      我已人工核实 Binance 对该合约的分红豁免规则，自愿承担非豁免扣款风险
                    </label>
                  ) : null}
                  {openPreview.requiresEstimatedConfirm ? (
                    <label className="exdiv-check-inline exdiv-danger-check">
                      <input type="checkbox" checked={confirmEstimated} onChange={e => setConfirmEstimated(e.target.checked)} />
                      金额未经发行方公告：我已知晓每股金额为推算，实际金额可能更低
                    </label>
                  ) : null}
                  <div className="exdiv-form-actions">
                    <button
                      type="button"
                      className={openPreview.mode === 'live' ? 'button danger' : 'button primary'}
                      disabled={busyKey !== null || pollBlocked || openExpired || openBlocked}
                      onClick={() => void onSubmitOpen()}
                    >
                      <CheckCircle2 size={14} aria-hidden="true" /> 确认提交{openPreview.mode === 'live' ? '实盘' : '模拟盘'}双腿委托
                    </button>
                    <button type="button" className="button secondary" onClick={() => setOpenPreview(null)}>放弃预览</button>
                  </div>
                </div>
                );
              })() : null}
            </div>
          </section>

          <section className="panel">
            <div className="panel-heading">
              <h2><SlidersHorizontal size={15} aria-hidden="true" /> 事件定时 / 条件自动规则</h2>
            </div>
            <div className="exdiv-card-body">
              <p className="muted">
                在美股夜盘切价前的建仓窗口内，若实时净收益达到门槛且负资金费不超限，自动按单批名义金额分批双腿建仓；除息切价后按延迟时间自动双腿平仓。
              </p>
              {selectedRow ? (
                <div className="exdiv-summary-strip">
                  <span>{selectedRow.event.leg1.symbol} / {selectedRow.event.leg2.symbol} · {selectedRow.event.exDate}</span>
                  <span>{dividendLabel(selectedRow.event)}</span>
                </div>
              ) : null}
              {ruleDirty && ruleTermsChanged && selectedRow ? (
                <Callout tone="warning">
                  编辑期间事件已变化，请核对上方最新标的、时间与金额。
                  <button type="button" className="button secondary exdiv-btn-sm"
                    onClick={() => setRuleDraft(d => ({ ...d, expectedEntryTerms: selectedRow.entryTerms, confirmUnverifiedExemption: false, confirmEstimatedDividend: false }))}>
                    已核对新条件
                  </button>
                </Callout>
              ) : null}
              {selectedRow?.autoEntryNeedsReview ? <Callout tone="warning">事件条件已变，原规则仅保留退出。核对金额和时间后重新保存可恢复新开。</Callout> : null}
              <div className="exdiv-grid">
                <label className="exdiv-check-inline">
                  <input
                    type="checkbox"
                    checked={ruleDraft.enabled}
                    onChange={e => { setRuleDirty(true); setRuleDraft(d => ({ ...d, enabled: e.target.checked })); }}
                  />
                  启用该事件自动规则
                </label>
                <label className="exdiv-field">
                  <span>自动规则模式</span>
                  <select
                    value={ruleDraft.mode}
                    onChange={e => { setRuleDirty(true); setRuleDraft(d => ({ ...d, mode: e.target.value as 'shadow' | 'live' })); }}
                  >
                    <option value="shadow">Shadow 模拟盘</option>
                    <option value="live">实盘</option>
                  </select>
                </label>
                <label className="exdiv-field">
                  <span>切价前多少分钟开启建仓{selectedPlan ? '（最长 7 天，且只在建仓期内执行）' : ''}</span>
                  <input value={ruleDraft.entryLeadMinutes} onChange={e => { setRuleDirty(true); setRuleDraft(d => ({ ...d, entryLeadMinutes: e.target.value })); }} />
                </label>
                <label className="exdiv-field">
                  <span>切价前多少分钟停止新开</span>
                  <input value={ruleDraft.entryStopBeforeMinutes} onChange={e => { setRuleDirty(true); setRuleDraft(d => ({ ...d, entryStopBeforeMinutes: e.target.value })); }} />
                </label>
                <label className="exdiv-field">
                  <span>最低净收益门槛（bp）</span>
                  <input value={ruleDraft.minNetYieldBp} onChange={e => { setRuleDirty(true); setRuleDraft(d => ({ ...d, minNetYieldBp: e.target.value })); }} />
                </label>
                <label className="exdiv-field">
                  <span>最大负资金费容忍（单期 bp）</span>
                  <input value={ruleDraft.maxNegFundingBp} onChange={e => { setRuleDirty(true); setRuleDraft(d => ({ ...d, maxNegFundingBp: e.target.value })); }} />
                </label>
                <label className="exdiv-field">
                  <span>单批名义金额（Leg 1 USD）</span>
                  <input value={ruleDraft.sliceNotionalUsd} onChange={e => { setRuleDirty(true); setRuleDraft(d => ({ ...d, sliceNotionalUsd: e.target.value })); }} />
                </label>
                <label className="exdiv-field">
                  <span>事件总目标名义（Leg 1 USD）</span>
                  <input value={ruleDraft.maxTotalNotionalUsd} onChange={e => { setRuleDirty(true); setRuleDraft(d => ({ ...d, maxTotalNotionalUsd: e.target.value })); }} />
                </label>
                <label className="exdiv-field">
                  <span>除息后延迟平仓（分钟）</span>
                  <input value={ruleDraft.exitAfterCutoffMinutes} onChange={e => { setRuleDirty(true); setRuleDraft(d => ({ ...d, exitAfterCutoffMinutes: e.target.value })); }} />
                </label>
              </div>
              {selectedRow?.event.exemptionStatus === 'unverified' ? (
                <label className="exdiv-check-inline exdiv-danger-check">
                  <input
                    type="checkbox"
                    checked={ruleDraft.confirmUnverifiedExemption}
                    onChange={e => { setRuleDirty(true); setRuleDraft(d => ({ ...d, confirmUnverifiedExemption: e.target.checked })); }}
                  />
                  我已人工核实该标的豁免规则，允许实盘自动规则触发
                </label>
              ) : null}
              {selectedEstimated ? (
                <label className="exdiv-check-inline exdiv-danger-check">
                  <input
                    type="checkbox"
                    checked={ruleDraft.confirmEstimatedDividend}
                    onChange={e => { setRuleDirty(true); setRuleDraft(d => ({ ...d, confirmEstimatedDividend: e.target.checked })); }}
                  />
                  金额未经发行方公告：我已知晓每股金额为推算，允许实盘自动规则按保守值触发
                </label>
              ) : null}
              {selectedRow?.autoRule?.lastAction ? (
                <Callout tone="info">最近触发：{selectedRow.autoRule.lastAction}</Callout>
              ) : null}
              {selectedRow?.autoRule?.lastError ? (
                <Callout tone="warning">最近异常：{selectedRow.autoRule.lastError}</Callout>
              ) : null}
              <div className="exdiv-form-actions">
                <button type="button" className="button primary" disabled={busyKey !== null || pollBlocked || !selectedEventId || (ruleDraft.enabled && ruleTermsChanged)} onClick={() => void onSaveAutoRule()}>
                  保存自动规则
                </button>
                {selectedRow?.autoRule ? (
                  <button type="button" className="button secondary" disabled={busyKey !== null || pollBlocked} onClick={() => void onDeleteAutoRule()}>
                    移除规则
                  </button>
                ) : null}
              </div>
            </div>
          </section>
        </div>
      ) : null}

      {/* === Tab 3: 持仓、任务与异常核对 === */}
      {tab === 'positions' ? (
        <div className="exdiv-stack">
          {closePreview ? (() => {
            const closeRemainSec = Math.max(0, Math.ceil((closePreview.expiresAt - nowMs) / 1000));
            const closeExpired = closeRemainSec <= 0;
            const targetPos = state.positions.find(p => p.id === closePreview.positionId);
            return (
            <section className="panel exdiv-preview-panel">
              <div className="panel-heading">
                <h2>
                  双腿平仓预览 · {targetPos?.eventName ?? closePreview.eventId}（{closePreview.positionId ?? ''} · {closePreview.mode === 'live' ? '实盘' : 'Shadow'} · {closeExpired ? '已过期，请重新生成' : `剩余 ${closeRemainSec} 秒`}）
                </h2>
              </div>
              <div className="exdiv-card-body">
                <div className="exdiv-leg-pair">
                  <div className="exdiv-leg-card">
                    <div className="muted">平仓 Leg 1 · {closePreview.leg1.venue}</div>
                    <strong>{closePreview.leg1.side === 'short' ? '卖出' : '买入'} {closePreview.leg1.symbol} {closePreview.leg1.quantity}</strong>
                    <div className="exdiv-mono-sub">保护限价 {closePreview.leg1.limitPrice}（reduceOnly）</div>
                  </div>
                  <div className="exdiv-leg-card">
                    <div className="muted">平仓 Leg 2 · {closePreview.leg2.venue}</div>
                    <strong>{closePreview.leg2.side === 'short' ? '卖出' : '买入'} {closePreview.leg2.symbol} {closePreview.leg2.quantity}</strong>
                    <div className="exdiv-mono-sub">保护限价 {closePreview.leg2.limitPrice}（reduceOnly）</div>
                  </div>
                </div>
                <div className="exdiv-form-actions">
                  <button type="button" className={closePreview.mode === 'live' ? 'button danger' : 'button primary'} disabled={busyKey !== null || pollBlocked || closeExpired} onClick={() => void onSubmitClose()}>
                    确认双腿平仓
                  </button>
                  <button type="button" className="button secondary" onClick={() => setClosePreview(null)}>取消</button>
                </div>
              </div>
            </section>
            );
          })() : null}

          {rebalancePreview ? (() => {
            const prv = rebalancePreview;
            const remainSec = Math.max(0, Math.ceil((prv.expiresAt - nowMs) / 1000));
            const expired = remainSec <= 0;
            const targetPos = state.positions.find(p => p.id === prv.positionId);
            return (
            <section className="panel exdiv-preview-panel">
              <div className="panel-heading">
                <h2>
                  调仓预览 · {targetPos?.eventName ?? prv.eventId}（{prv.positionId} · {prv.mode === 'live' ? '实盘' : 'Shadow'} · {expired ? '已过期，请重新生成' : `剩余 ${remainSec} 秒`}）
                </h2>
              </div>
              <div className="exdiv-card-body">
                <div className="exdiv-leg-pair">
                  <div className="exdiv-leg-card">
                    <div className="muted">对冲腿单笔 IOC 限价委托 · {prv.leg.venue}</div>
                    <strong>{prv.leg.reduceOnly ? '减仓' : '加仓'} {prv.leg.symbol} {prv.leg.quantity}（{prv.leg.side === 'long' ? '买入' : '卖出'}）</strong>
                    <div className="exdiv-mono-sub">保护限价 {prv.leg.limitPrice} · 名义 ${prv.leg.notionalUsd}{prv.leg.reduceOnly ? '（reduceOnly）' : ''}</div>
                  </div>
                  <div className="exdiv-leg-card">
                    <div className="muted">对冲腿数量</div>
                    <strong>{prv.currentQty} → 目标 {formatPlanQty(prv.newTargetQty)}</strong>
                    <div className="exdiv-mono-sub">旧目标 {formatPlanQty(prv.oldTargetQty)} · 1 + L·r = {prv.factor.toFixed(4)} · 对冲标的 {formatBp(prv.leg2ChangeBp)} · 不下单下限 ${prv.floorUsd}</div>
                  </div>
                </div>
                <div className="exdiv-mono-sub">
                  锚定收盘 {prv.anchor.leg1} / {prv.anchor.leg2} · 调仓收盘 {prv.rebalance.leg1} / {prv.rebalance.leg2}（{prv.rebalance.source === 'index' ? '指数价自动采集' : '人工录入'}）· 交叉校验偏差 {prv.crossCheckBp.toFixed(0)} bp
                </div>
                {prv.requiresCrossCheckConfirm ? (
                  <>
                    <Callout tone="warning">首腿实际涨跌与 1 + L·r 的偏差超过 150 bp，两次收盘价可能有误。请先核对价格来源，再决定是否执行。</Callout>
                    <label className="exdiv-check-inline exdiv-danger-check">
                      <input type="checkbox" checked={confirmCrossCheck} onChange={e => setConfirmCrossCheck(e.target.checked)} />
                      我已核对两次收盘价，确认按上述数量调仓
                    </label>
                  </>
                ) : null}
                <div className="exdiv-form-actions">
                  <button type="button" className={prv.mode === 'live' ? 'button danger' : 'button primary'} disabled={busyKey !== null || pollBlocked || expired} onClick={() => void onSubmitRebalance()}>
                    确认提交{prv.mode === 'live' ? '实盘' : '模拟盘'}调仓
                  </button>
                  <button type="button" className="button secondary" onClick={() => { setRebalancePreview(null); setConfirmCrossCheck(false); }}>取消</button>
                </div>
              </div>
            </section>
            );
          })() : null}

          {state.plans.map(plan => (
            <PlanPanel
              key={plan.eventId}
              plan={plan}
              nowMs={state.now}
              disabled={planBusy}
              onSavePrices={(p, kind, leg1, leg2, done) => void onSavePlanPrices(p, kind, leg1, leg2, done)}
              onClearPrices={(p, kind) => void onClearPlanPrices(p, kind)}
              onToggleAuto={(p, next) => void onToggleAutoRebalance(p, next)}
              onPreviewRebalance={positionId => void onPreviewRebalance(positionId)}
            />
          ))}

          <section className="panel">
            <div className="panel-heading">
              <h2><AlertTriangle size={15} aria-hidden="true" /> 持仓与异常核对（{state.positions.length}）</h2>
            </div>
            <div className="exdiv-table-wrap">
              {state.positions.length === 0 ? (
                <TableEmpty>暂无除息套利持仓记录。</TableEmpty>
              ) : (
                <table className="data exdiv-table">
                  <thead>
                    <tr>
                      <th>事件与模式</th>
                      <th>双腿实际持仓</th>
                      <th>状态</th>
                      <th>预估 / 已实现盈亏</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {state.positions.map(pos => (
                      <tr key={pos.id}>
                        <td>
                          <div className="exdiv-cell-title">
                            <span className={`exdiv-path-tag path-${pos.path.toLowerCase()}`}>路径 {pos.path}</span>
                            <span className={`exdiv-tag ${pos.mode === 'live' ? 'warn' : 'ok'}`}>{pos.mode === 'live' ? '实盘' : 'Shadow'}</span>
                            <strong>{pos.eventName}</strong>
                          </div>
                          {pos.attentionReason ? <div className="exdiv-attention-note">{pos.attentionReason}</div> : null}
                        </td>
                        <td className="exdiv-mono-cell">
                          <div>L1: {pos.leg1Side === 'short' ? '空' : '多'} {pos.leg1Symbol} {pos.leg1Qty} @ {pos.leg1EntryPrice.toFixed(4)}</div>
                          <div>L2: {pos.leg2Side === 'short' ? '空' : '多'} {pos.leg2Symbol} {pos.leg2Qty} @ {pos.leg2EntryPrice.toFixed(4)}</div>
                        </td>
                        <td>
                          <span className={`exdiv-status-pill st-${pos.status}`}>{positionStatusLabel(pos.status)}</span>
                        </td>
                        <td className="exdiv-mono-cell">
                          <div>{pos.status === 'closed' ? `实现 ${formatUsd(pos.realizedPnlUsd)}` : `预计 ${formatUsd(pos.estimatedPnlUsd)}`}</div>
                          <div className="muted">Leg1 名义 ${pos.notionalLeg1Usd}</div>
                        </td>
                        <td>
                          <div className="exdiv-row-actions">
                            {pos.status === 'open' ? (
                              <button type="button" className="button primary exdiv-btn-sm" disabled={busyKey !== null || pollBlocked} onClick={() => void onPreviewClose(pos)}>
                                预览平仓
                              </button>
                            ) : null}
                            {pos.status === 'attention' ? (
                              <>
                                <button type="button" className="button secondary exdiv-btn-sm" disabled={busyKey !== null || pollBlocked} onClick={() => void onReconcile(pos)}>
                                  查单核对
                                </button>
                                <button type="button" className="button danger exdiv-btn-sm" disabled={busyKey !== null || pollBlocked} onClick={() => void onDismiss(pos)}>
                                  人工解除锁定
                                </button>
                              </>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </section>

          <section className="panel">
            <div className="panel-heading">
              <h2>最近双腿执行流水（{state.recentJobs.length}）</h2>
            </div>
            <div className="exdiv-table-wrap">
              {state.recentJobs.length === 0 ? (
                <TableEmpty>暂无执行记录。</TableEmpty>
              ) : (
                <table className="data exdiv-table">
                  <thead>
                    <tr>
                      <th>任务</th>
                      <th>状态与说明</th>
                      <th>双腿明细（clientOrderId / 成交）</th>
                    </tr>
                  </thead>
                  <tbody>
                    {state.recentJobs.map(job => (
                      <tr key={job.id}>
                        <td className="exdiv-mono-cell">
                          <div><strong>{job.id}</strong></div>
                          <div className="muted">{jobActionLabel(job.action)} · {job.mode} · {job.source === 'auto' ? '自动' : '手动'}</div>
                        </td>
                        <td>
                          <span className={`exdiv-status-pill st-${job.status === 'completed' ? 'open' : job.status === 'attention' ? 'attention' : 'closed'}`}>
                            {jobStatusLabel(job.status)}
                          </span>
                          {job.message ? <div className="muted">{job.message}</div> : null}
                        </td>
                        <td className="exdiv-mono-cell">
                          {job.legs.map(leg => (
                            <div key={leg.id}>
                              L{leg.legIndex} {leg.symbol} {leg.side} {leg.filledQty}/{leg.requestedQty} ({leg.status}) · {leg.clientOrderId}
                            </div>
                          ))}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </section>
        </div>
      ) : null}

      {/* === Tab 4: 账户与风控设置 === */}
      {tab === 'settings' && settingsDraft ? (
        <div className="exdiv-stack">
          <section className="panel">
            <div className="panel-heading">
              <h2><SlidersHorizontal size={15} aria-hidden="true" /> 运行模式、Binance 来源与风控参数</h2>
            </div>
            <div className="exdiv-card-body">
              {settingsDirty && state.settings.revision !== settingsDraft.revision ? (
                <Callout tone="warning">
                  配置已在其他窗口更新为 v{state.settings.revision}（当前草稿基于 v{settingsDraft.revision}）。保存将被拒绝以避免覆盖他处修改。{' '}
                  <button
                    type="button"
                    className="button secondary exdiv-btn-sm"
                    onClick={() => {
                      setSettingsDraft(settingsToDraft(state.settings));
                      setSettingsDirty(false);
                    }}
                  >
                    载入最新设置
                  </button>
                </Callout>
              ) : null}
              <div className="exdiv-grid">
                <label className="exdiv-field">
                  <span>模块运行模式</span>
                  <select
                    value={settingsDraft.mode}
                    onChange={e => { setSettingsDirty(true); setSettingsDraft(s => s ? { ...s, mode: e.target.value as ExDivMode } : s); }}
                  >
                    <option value="monitor">仅监控与测算</option>
                    <option value="shadow">Shadow 模拟盘</option>
                    <option value="live">实盘（真实双腿下单）</option>
                  </select>
                </label>
                <label className="exdiv-field">
                  <span>Binance 账户来源</span>
                  <select
                    value={settingsDraft.binanceSource}
                    onChange={e => { setSettingsDirty(true); setSettingsDraft(s => s ? { ...s, binanceSource: e.target.value as ExDivBinanceSource } : s); }}
                  >
                    <option value="oil">复用主服务 oil Binance（带 L205 隔离）</option>
                    <option value="dedicated">使用本模块独立 Binance 子账号</option>
                  </select>
                </label>
                <label className="exdiv-field">
                  <span>榜单默认 Leg 1 名义（USD）</span>
                  <input value={settingsDraft.defaultNotionalUsd} onChange={e => { setSettingsDirty(true); setSettingsDraft(s => s ? { ...s, defaultNotionalUsd: e.target.value } : s); }} />
                </label>
                <label className="exdiv-field">
                  <span>单次最大 Leg 1 名义（USD）</span>
                  <input value={settingsDraft.maxSingleNotionalUsd} onChange={e => { setSettingsDirty(true); setSettingsDraft(s => s ? { ...s, maxSingleNotionalUsd: e.target.value } : s); }} />
                </label>
                <label className="exdiv-field">
                  <span>实盘最大滑点保护（bp）</span>
                  <input value={settingsDraft.maxSlippageBp} onChange={e => { setSettingsDirty(true); setSettingsDraft(s => s ? { ...s, maxSlippageBp: e.target.value } : s); }} />
                </label>
                <label className="exdiv-field">
                  <span>盘口新鲜度上限（ms）</span>
                  <input value={settingsDraft.maxQuoteAgeMs} onChange={e => { setSettingsDirty(true); setSettingsDraft(s => s ? { ...s, maxQuoteAgeMs: e.target.value } : s); }} />
                </label>
                <label className="exdiv-field">
                  <span>Binance Taker 费率（bp）</span>
                  <input value={settingsDraft.binanceTakerFeeBp} onChange={e => { setSettingsDirty(true); setSettingsDraft(s => s ? { ...s, binanceTakerFeeBp: e.target.value } : s); }} />
                </label>
                <label className="exdiv-field">
                  <span>Hyperliquid Taker 费率（bp）</span>
                  <input value={settingsDraft.hlTakerFeeBp} onChange={e => { setSettingsDirty(true); setSettingsDraft(s => s ? { ...s, hlTakerFeeBp: e.target.value } : s); }} />
                </label>
                <label className="exdiv-field">
                  <span>飞书机会告警阈值（bp）</span>
                  <input value={settingsDraft.alertMinNetYieldBp} onChange={e => { setSettingsDirty(true); setSettingsDraft(s => s ? { ...s, alertMinNetYieldBp: e.target.value } : s); }} />
                </label>
                <label className="exdiv-field">
                  <span>除息后默认持有（分钟）</span>
                  <input value={settingsDraft.defaultExitHoldMinutes} onChange={e => { setSettingsDirty(true); setSettingsDraft(s => s ? { ...s, defaultExitHoldMinutes: e.target.value } : s); }} />
                </label>
                <label className="exdiv-field">
                  <span>调仓计划合约贴水提醒阈值（bp，0 为关闭）</span>
                  <input value={settingsDraft.planDiscountAlertBp} onChange={e => { setSettingsDirty(true); setSettingsDraft(s => s ? { ...s, planDiscountAlertBp: e.target.value } : s); }} />
                </label>
                <label className="exdiv-check-inline">
                  <input
                    type="checkbox"
                    checked={settingsDraft.alertOpportunityEnabled}
                    onChange={e => { setSettingsDirty(true); setSettingsDraft(s => s ? { ...s, alertOpportunityEnabled: e.target.checked } : s); }}
                  />
                  启用飞书高净收益机会提醒（4h 去重）
                </label>
                <label className="exdiv-field">
                  <span>Binance 分红豁免名单（逗号或空格分隔，可省略 USDT）</span>
                  <input
                    value={settingsDraft.exemptSymbols}
                    placeholder="SOXSUSDT, SOXLUSDT, …"
                    onChange={e => { setSettingsDirty(true); setSettingsDraft(s => s ? { ...s, exemptSymbols: e.target.value } : s); }}
                  />
                  <span className="muted">路径 A/B 按此名单判定豁免，路径 C 的币安腿在名单内时禁止新开。只加入币安确认豁免的合约。</span>
                </label>
              </div>
              <div className="exdiv-form-actions">
                <button type="button" className="button primary" disabled={busyKey !== null || pollBlocked} onClick={() => void onSaveSettings()}>
                  保存设置（基于 v{settingsDraft.revision}）
                </button>
              </div>
            </div>
          </section>

          <div className="exdiv-two-col">
            <section className="panel">
              <div className="panel-heading">
                <h2><Wallet size={15} aria-hidden="true" /> Binance 账户（{state.accounts.oilBinanceAvailable ? 'oil 已可用' : 'oil 未配置'}）</h2>
              </div>
              <div className="exdiv-card-body">
                <p className="muted">
                  主服务状态：{state.accounts.oilBinanceLabel ?? '当前服务未配置 oil Binance 账户'}。
                  独立子账号状态：{state.accounts.dedicatedBinance.configured ? `${state.accounts.dedicatedBinance.maskedId}（${state.accounts.dedicatedBinance.extraMasked}）` : '未录入'}。
                </p>
                {state.accounts.dedicatedBinance.error ? <Callout tone="warning">{state.accounts.dedicatedBinance.error}</Callout> : null}
                <div className="exdiv-grid">
                  <label className="exdiv-field">
                    <span>独立子账号 API Key</span>
                    <input value={bnApiKey} onChange={e => setBnApiKey(e.target.value)} autoComplete="off" placeholder="仅在切换为独立子账号时需要" />
                  </label>
                  <label className="exdiv-field">
                    <span>独立子账号 API Secret</span>
                    <input type="password" value={bnApiSecret} onChange={e => setBnApiSecret(e.target.value)} autoComplete="off" />
                  </label>
                  <label className="exdiv-field">
                    <span>账户模式</span>
                    <select value={bnAccountMode} onChange={e => setBnAccountMode(e.target.value as 'standard' | 'portfolio-margin')}>
                      <option value="standard">标准 USDT 合约</option>
                      <option value="portfolio-margin">统一账户（Portfolio Margin）</option>
                    </select>
                  </label>
                </div>
                <div className="exdiv-form-actions">
                  <button type="button" className="button primary" disabled={busyKey !== null || pollBlocked || !bnApiKey || !bnApiSecret} onClick={() => void onSaveDedicatedBinance()}>
                    验证并保存独立 Binance
                  </button>
                  {state.accounts.dedicatedBinance.configured ? (
                    <button type="button" className="button secondary" disabled={busyKey !== null || pollBlocked} onClick={() => void onResetDedicatedBinance()}>
                      移除独立凭据
                    </button>
                  ) : null}
                </div>
              </div>
            </section>

            <section className="panel">
              <div className="panel-heading">
                <h2><Wallet size={15} aria-hidden="true" /> Hyperliquid xyz: 专用 API 钱包（路径 C）</h2>
              </div>
              <div className="exdiv-card-body">
                <p className="muted">
                  当前状态：{state.accounts.hyperliquidXyz.configured
                    ? `${state.accounts.hyperliquidXyz.maskedId} · ${state.accounts.hyperliquidXyz.extraMasked}（到期 ${state.accounts.hyperliquidXyz.validUntil?.slice(0, 10) ?? '—'}）`
                    : '未录入'}。请使用独立于原生跨所的 API 钱包私钥，确保 xyz 盘已有充足 USDC 保证金。
                </p>
                {state.accounts.hyperliquidXyz.error ? <Callout tone="warning">{state.accounts.hyperliquidXyz.error}</Callout> : null}
                <div className="exdiv-grid">
                  <label className="exdiv-field">
                    <span>交易账户地址（0x...）</span>
                    <input value={hlAddress} onChange={e => setHlAddress(e.target.value)} autoComplete="off" placeholder="主账户或子账户地址" />
                  </label>
                  <label className="exdiv-field">
                    <span>所属主账户地址（子账户时填写）</span>
                    <input value={hlMaster} onChange={e => setHlMaster(e.target.value)} autoComplete="off" placeholder="主账户直接下单时留空" />
                  </label>
                  <label className="exdiv-field exdiv-span-2">
                    <span>主账户授权的 API 钱包私钥</span>
                    <input type="password" value={hlPrivateKey} onChange={e => setHlPrivateKey(e.target.value)} autoComplete="off" placeholder="仅填写 API 钱包私钥，不要填主账户私钥" />
                  </label>
                </div>
                <div className="exdiv-form-actions">
                  <button type="button" className="button primary" disabled={busyKey !== null || pollBlocked || !hlAddress || !hlPrivateKey} onClick={() => void onSaveHl()}>
                    核验并保存 HL xyz 凭据
                  </button>
                  {state.accounts.hyperliquidXyz.configured ? (
                    <button type="button" className="button secondary" disabled={busyKey !== null || pollBlocked} onClick={() => void onResetHl()}>
                      移除 HL 凭据
                    </button>
                  ) : null}
                </div>
              </div>
            </section>
          </div>
        </div>
      ) : null}
    </div>
  );
}
