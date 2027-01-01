import { distanceText, marginRisk } from '../../../src/dual-leg/margin-risk.ts';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { hasAsterLeg } from '../../../src/crossex/aster-rules.ts';
import { BN_PEPE_CONTRACT, OK_PEPE_CONTRACT } from '../../../src/crossex/pepe.ts';
import { useDeskJump } from './desk-navigation.ts';
import { lazy, memo, Suspense, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { BalanceStrategy, LegacyVenue, PairConfig, State } from '../../../src/crossex/types.ts';
import {
  accountDetailFor, accountLevFor, baseCoinOf, isLegacyKoruPair, isLegacyVenue, legacyKoruSymbol, ownedSymbolMap, parseSymbolInfo, residualInfoForPair, samePair, type PairResidualState,
} from '../../../src/crossex/pair.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import {
  adlPhaseLabel, adlRankView, adlStopReasonLabel, availableToClose, availableToCloseForPair, balanceBarrier, calibratedLegView, canHandoffConflict, canSettleLeverage, closeSwitchPatch,
  formatDecimal, koruQuote, legFundingInfo, leverageBarrier, num, positionMetrics, positionRiskThermometer, positionRows, positionValuation,
  spreadTone, summarizeLegFunding, VENUE,
  type RebalanceDraftEnvelope, type ResidualSummary, type RiskLevel, type RiskThermometerView, type RiskTrack,
} from './crossex-form.ts';
import { Callout, TableEmpty } from '../StateViews.tsx';
import { VenueMark } from './VenueMark.tsx';
import { clock, stamp } from '../labels.ts';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { HistoryMetric } from './CrossExOrderRows.tsx';
import { CrossExAdlPools } from './CrossExAdlPools.tsx';
import type { CrossExVM } from './use-crossex.ts';

function AdlProtection({ vm, state }: { vm: CrossExVM; state: State }) {
  const a = state.adl;
  if (!a) return null;
  const fresh = (at: number | null, ttl: number) => at != null && at <= vm.now && vm.now - at < ttl && !vm.stale;
  const current = fresh(a.checkedAt, 10_000);
  const incident = a.incident;
  const exposure = current && a.exposure && vm.now < a.exposure.validUntil ? a.exposure : undefined;
  const excess = exposure && parseSymbolInfo(exposure.symbol);
  const elapsed = (at?: number) => {
    if (!incident || !at || at < incident.at || at > vm.now + 1000) return '—';
    const ms = at - incident.at;
    return ms < 1000 ? ms + ' ms' : formatDecimal(ms / 1000, 2) + ' s';
  };
  const missingCross = state.ownedPair && hasAsterLeg(state.ownedPair) &&
    (state.market.gate.rule?.supportCross !== true || state.market.short.rule?.supportCross !== true);
  const canArm = !missingCross && current && a.canArm && state.account?.positionVersion && a.symbols.length === 2;
  const inactiveOpen = state.job?.plan.action === 'open' && (state.job.status === 'paused' || state.job.status === 'stopped');
  return <div className="cx-adl" aria-label="ADL 监测">
    <div className="cx-adl-head">
      <strong>ADL 自动减仓</strong>
      {a.symbols.length > 0 && <small className={current ? 'muted' : 'cx-warn'}>
        {current ? '成交核查 ' + clock(a.checkedAt!) : '成交监测待更新'} · 自动只减{a.enabled ? '已开启' : '未开启'}
        {a.enabled && <span className={a.stream === 'live' && !vm.stale ? 'cx-adl-channel' : 'cx-adl-channel cx-warn'}>
          {vm.stale ? '连接状态待更新' : a.stream === 'live' ? '订单 WS 在线' :
            a.stream === 'connecting' ? '订单 WS 连接中' : current ? '订单 WS 离线，REST 监测中' : '订单 WS 离线'}
        </span>}
        {missingCross && !a.enabled && !a.restoring && !vm.marketOnly && ' · 开启 ADL 自动只减需要两腿均支持全仓'}
        {state.job?.plan.exit && (state.job.status !== 'completed' || state.job.stopRequested) && !a.enabled && !a.restoring &&
          ' · 条件退出任务运行、暂停、停止或待核时，均不能开启 ADL 自动只减'}
        {!missingCross && inactiveOpen && current && !a.enabled && !a.restoring && !canArm && !vm.marketOnly &&
          (state.autoRecovering ? ' · 请先点「暂停」退出自动恢复' : ' · 请先核清委托和两腿持仓')}
      </small>}
      {(!vm.marketOnly || vm.canDisarmAdl) && state.ownedPair && (a.enabled || a.restoring || a.symbols.length > 0) &&
        <button type="button" className="button secondary" disabled={vm.busy || (a.enabled || a.restoring ? !vm.canDisarmAdl : vm.unavailable || !canArm)}
          onClick={() => void vm.toggleAdl()}>{a.enabled || a.restoring ? '停用' : '开启'} ADL 自动只减</button>}
    </div>
    {a.restartNote && <small role="status" className={a.enabled ? 'muted' : 'cx-warn'}>{a.restartNote}</small>}
    {a.symbols.length > 0 && <div className="cx-adl-exposure" role="status">
      <strong>剩余敞口</strong>
      {!exposure ? <span className="cx-warn">待核实</span> : exposure.qty === '0' ? <span>已配平 · 0 USD</span> :
        <span className="cx-warn">{excess ? VENUE[excess.venue] + ' ' + excess.base : exposure.symbol}
          {' 多余 '}{formatDecimal(exposure.qty, 8)} · {exposure.usd ? '约 ' + formatDecimal(exposure.usd, 2) + ' USD' : '估值待更新'}</span>}
    </div>}
    {a.symbols.length > 0 && <>
      <div className="cx-adl-legs">
        {a.symbols.map(symbol => {
          const rank = fresh(a.rankAt, 30_000) && a.ranks.find(r => r.symbol === symbol);
          const failure = fresh(a.rankAt, 30_000) && a.rankErrors?.find(r => r.symbol === symbol);
          const info = parseSymbolInfo(symbol);
          const view = rank ? adlRankView(rank) : null;
          const capacity = current && a.capacity?.find(c => c.symbol === symbol && vm.now < c.validUntil);
          const rowClass = view?.level === 'danger' ? 'cx-adl-leg-danger'
            : view?.level === 'warn' ? 'cx-adl-leg-warn' : undefined;
          const textClass = view?.detailTone === 'danger' ? 'cx-down'
            : view?.detailTone === 'warn' ? 'cx-warn' : '';
          return <div key={symbol} className={rowClass}>
            <b>{info ? VENUE[info.venue] + ' ' + info.base + '/' + info.quote : symbol}</b>
            {view ? <span className="cx-adl-meta">
              {view.badge && <span className={`cx-adl-pill cx-adl-pill-${view.level}`}>{view.badge}</span>}
              <span className={textClass}>{view.summaryText}</span>
            </span> : failure ? <span className="cx-warn">排名查询失败：{failure.message}</span>
              : <span className="muted">排名暂无数据</span>}
            <small className="cx-adl-capacity muted">{capacity
              ? '按当前盘口首批可减约 ' + formatDecimal(capacity.qty, 8) + (capacity.batches
                ? ' · 本腿全量约 ' + capacity.batches + ' 批' + (Number(capacity.batches) > 100 ? '（超过批数上限）' : '')
                : ' · 尾量待核')
              : '当前可减量待核'}</small>
          </div>;
        })}
      </div>
      <small className="muted">排名{fresh(a.rankAt, 30_000) ? ' ' + clock(a.rankAt!) : '待更新'}，仅作预警。上游触发后按 CrossEx 内部排名分摊。</small>
      <details className="cx-notes">
        <summary>三档自适应保护限价只减（LIMIT/IOC）</summary>
        <p>最高风险档为 Gate 1、Binance 4、OKX 和 Bybit 5、CrossEx 内部 5。</p>
        <table className="cx-compare" aria-label="ADL 只减保护参数">
          <thead><tr><th>档位</th><th>冲击上限</th><th>单批上限（USD）</th></tr></thead>
          <tbody>
            <tr><th scope="row">1</th><td>12 bp</td><td>10,000</td></tr>
            <tr><th scope="row">2</th><td>25 bp</td><td>20,000</td></tr>
            <tr><th scope="row">3</th><td>50 bp</td><td>30,000</td></tr>
          </tbody>
        </table>
        <p>按安全深度的 85% 拆批，不超过合约限额。点差和偏离均不超过 100 bp。</p>
        <p>最多 100 批，执行窗口 300 秒，单次事件上限 360 秒。同侧最多合并 50 笔，合并上限 600 秒。</p>
      </details>
    </>}
    {incident && (() => {
      const recovering = a.enabled && (incident.status === 'checking' || incident.status === 'pending') && Boolean(incident.phase);
      const waitSec = recovering && incident.nextRetryAt && incident.nextRetryAt > vm.now
        ? Math.ceil((incident.nextRetryAt - vm.now) / 1000)
        : 0;
      const phaseText = adlPhaseLabel(incident.phase);
      const stopText = adlStopReasonLabel(incident.stopReason);
      return <Callout tone={incident.status === 'done' ? 'info' : 'warning'}>
        <div className="cx-adl-incident">
          {recovering
            ? <span className="cx-adl-pill cx-adl-pill-recover">自动恢复中{phaseText ? ' · ' + phaseText : ''}</span>
            : incident.status === 'review' || (incident.status === 'pending' && !a.enabled)
              ? <span className="cx-adl-pill cx-adl-pill-danger">已硬停需人工</span>
              : null}
          <span>
            {stamp(incident.at)} · {incident.symbol} 减仓 {incident.qty}{incident.mergedEvents && incident.mergedEvents > 1 ? '（已合并 ' + incident.mergedEvents + ' 笔同侧）' : ''}{incident.orderType === 'MARKET' ? '（拆批市价只减）' : incident.orderType === 'LIMIT' ? '（保护限价 IOC' + (incident.tier ? ' · ' + incident.tier + '档' : '') + (incident.limitPrice ? ' · 限价 ' + formatDecimal(incident.limitPrice, 6) : '') + '）' : ''}。{incident.message}
            {incident.target && <> · {incident.target} 已核减 {incident.reduced ?? '待核'} / {incident.requested ?? '待核'}
              {incident.batches !== undefined && incident.maxBatches !== undefined && <> · {incident.batches} / {incident.maxBatches} 批</>}
              {incident.currentBatchQty ? <>（在途 {incident.currentBatchQty}）</> : null}
            </>}
            {recovering && incident.retryCount !== undefined && incident.maxRetries !== undefined && <> · 恢复 {incident.retryCount} / {incident.maxRetries} 次</>}
            {recovering && waitSec > 0 ? <> · {waitSec}s 后复核</> : null}
            {stopText ? <> · {stopText}</> : null}
          </span>
          <small className="cx-adl-times muted">
            <span>自首笔 ADL 起</span> <span>发现 {elapsed(incident.discoveredAt)}</span> <span>首单 {elapsed(incident.firstSentAt)}</span>
            <span>核实完成 {elapsed(incident.completedAt)}</span>
            <span>成交滑点 {incident.slippageBps == null ? '—' : formatDecimal(incident.slippageBps, 2, { signed: true }) + ' bp（相对各批对手一档，正值不利）'}</span>
          </small>
        </div>
      </Callout>;
    })()}
  </div>;
}

export { HistoryMetric };

const CrossExRebalanceCard = lazy(() => import('./CrossExRebalanceCard.tsx').then(m => ({ default: m.CrossExRebalanceCard })));

const side = { BUY: '买', SELL: '卖' };

function BalanceBox({ vm, state, pair, residual, genericResidual }: {
  vm: CrossExVM; state: State; pair: PairConfig; residual: ResidualSummary; genericResidual?: PairResidualState;
}) {
  const [selected, setStrategy] = useState<BalanceStrategy>(vm.balancePreview?.strategy ?? 'reduce');
  const onlyReduce = !!(state.job?.plan.exit || state.job?.conditionalExit);
  const strategy = onlyReduce ? 'reduce' : selected;
  const [slippageBps, setSlippageBps] = useState(vm.balancePreview?.slippageBps ?? '10');
  const isLegacy = isLegacyKoruPair(pair);
  const barrier = balanceBarrier(state, vm.now, strategy, vm.draft.short, isLegacy ? undefined : pair);
  // 布局切换可重挂表单。迟到的预览也必须匹配当前可见策略与有效滑点输入。
  const preview = vm.balancePreview;
  const trimmedSlip = slippageBps.trim();
  const bp = preview && preview.strategy === strategy && preview.reduceOnly === (strategy === 'reduce')
    && /^\d{1,4}(?:\.\d{1,8})?$/.test(trimmedSlip) && new Decimal(preview.slippageBps).eq(trimmedSlip) ? preview : null;
  const bpRemaining = bp ? Math.min(30, Math.ceil((bp.expiresAt - vm.now) / 1000)) : 0;
  const quoteCoin = bp?.quoteCoin ?? 'USDT';
  const marginCoin = isLegacy ? 'USDT' : 'USD';
  const bpUnit = bp ? (isLegacy ? '股' : (baseCoinOf(bp.symbol ?? pair.legA.symbol) ?? '份')) : '份';
  const summaryText = isLegacy
    ? (residual.kind === 'residual'
      ? (residual.residualSide === 'long' ? 'Gate 多头多余 ' : VENUE[residual.shortVenue] + ' 空头多余 ') + residual.residualQty + ' 股 · 支持立即单腿 FOK 拉平'
      : '检测到实仓存在残腿，请先核对订单与持仓')
    : (genericResidual?.kind === 'residual'
      ? VENUE[genericResidual.excessLeg.venue] + (genericResidual.residualSide === 'long' ? ' 多头多余 ' : ' 空头多余 ')
        + genericResidual.residualQty + ' ' + (baseCoinOf(genericResidual.excessLeg.symbol) ?? '份') + ' · 支持立即单腿拉平'
      : '检测到实仓存在残腿，请先核对订单与持仓');
  return <div className="cx-balance">
    <div className="cx-line">
      <b>双腿一键平衡</b>
      <span>{summaryText}</span>
    </div>
    <div className="cx-seg" role="group" aria-label="平衡方式">
      <button type="button" aria-pressed={strategy === 'reduce'} disabled={vm.busy}
        onClick={() => { setStrategy('reduce'); vm.clearBalancePreview(); }}>只减平掉多余腿（推荐）</button>
      {onlyReduce ? <span>条件退出残腿仅允许只减，请核对原仓</span> : <button type="button" aria-pressed={strategy === 'hedge'} disabled={vm.busy}
        onClick={() => { setStrategy('hedge'); vm.clearBalancePreview(); }}>补齐缺失腿（新开仓）</button>}
    </div>
    <div className="cx-balance-form">
      <label>平衡滑点上限<span className="cx-control">
        <input maxLength={12} inputMode="decimal" disabled={vm.busy} value={slippageBps}
          onChange={e => { setSlippageBps(e.target.value); vm.clearBalancePreview(); }} />
        <span>bp</span>
      </span></label>
      <button type="button" className="button primary" disabled={vm.busy || vm.unavailable || !!barrier}
        onClick={() => void vm.getBalancePreview(strategy, slippageBps)}>预览一键平衡</button>
    </div>
    {barrier && <small className="cx-warn" role="status">{barrier}</small>}
    {bp && <div className="cx-preview">
      <b>一键平衡预览 · {bpRemaining > 0 ? '剩余 ' + bpRemaining + ' 秒' : '已失效，请重新预览'}</b>
      <p>{bp.strategy === 'reduce' ? '只减平掉多余腿' : '补齐缺失腿'}：{VENUE[bp.venue]} {side[bp.side]} {bp.qty} {bpUnit}（{bp.reduceOnly ? '只减' : '开仓'} · 限价 {bp.tif}）</p>
      <p>保护限价 {bp.limitPrice} {quoteCoin} · 盘口最差价 {bp.worstPrice} {quoteCoin} · 预估名义 {num(bp.estimatedNotional, 2)} {quoteCoin}（滑点上限 {bp.slippageBps} bp）</p>
      {bp.requiredMargin && bp.requiredMargin !== '0' && <p>预计所需保证金 {num(bp.requiredMargin, 2)} {marginCoin}（可用 {num(bp.account.available, 2)} {marginCoin}）</p>}
      <div className="toolbar">
        <button type="button" className="button secondary" disabled={vm.busy} onClick={vm.clearBalancePreview}>返回修改</button>
        <button type="button" className="button danger" disabled={vm.busy || vm.unavailable || !!barrier || bpRemaining <= 0}
          onClick={() => void vm.executeBalance()}>确认一键平衡</button>
      </div>
    </div>}
  </div>;
}

const OVERALL_RISK_LABEL: Record<RiskLevel, string> = {
  normal: '整体安全',
  warn: '风险注意',
  danger: '风险高危',
  unknown: '待核实',
};

function RiskMeterTrack({
  kind,
  title,
  hint,
  track,
}: {
  kind: 'mmr' | 'imr';
  title: string;
  hint: string;
  track: RiskTrack;
}) {
  const uid = useId().replace(/:/g, '');
  const gradId = `cx-thermo-${kind}-${uid}`;
  const warnX = track.warnAt * 4;
  const dangerX = track.dangerAt * 4;
  const fillWidth = track.pct === null || track.pct <= 0
    ? 0
    : Math.min(400, Math.max(4, track.pct * 4));
  const cursorX = Math.min(397, Math.max(0, fillWidth - 2));
  const pctText = track.pct !== null ? track.pct.toFixed(2) + '%' : '—';
  const ariaValueText = track.pct !== null
    ? `${pctText}，${track.label}${track.exceeded ? '（已超过 100%）' : ''}`
    : '待核实';
  return <div className={`cx-thermo-item cx-thermo-${track.level}`}>
    <div className="cx-thermo-head">
      <div className="cx-thermo-title">
        <span>{title}</span>
        <small>{hint}</small>
      </div>
      <div className="cx-thermo-reading">
        <strong className={`cx-thermo-pct cx-thermo-text-${track.level}`}>{pctText}</strong>
        <span className={`cx-thermo-pill cx-thermo-pill-${track.level}`}>{track.label}</span>
      </div>
    </div>
    <div
      className="cx-thermo-track"
      role="meter"
      aria-label={title}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={track.pct !== null ? Math.min(100, track.pct) : undefined}
      aria-valuetext={ariaValueText}
    >
      <svg className="cx-thermo-svg" viewBox="0 0 400 12" preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id={gradId} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="400" y2="0">
            {kind === 'mmr' ? <>
              <stop offset="0%" className="cx-thermo-stop-low" />
              <stop offset="45%" className="cx-thermo-stop-low" />
              <stop offset="62%" className="cx-thermo-stop-mid" />
              <stop offset="82%" className="cx-thermo-stop-high" />
              <stop offset="100%" className="cx-thermo-stop-high" />
            </> : <>
              <stop offset="0%" className="cx-thermo-stop-low" />
              <stop offset="60%" className="cx-thermo-stop-low" />
              <stop offset="77%" className="cx-thermo-stop-mid" />
              <stop offset="92%" className="cx-thermo-stop-high" />
              <stop offset="100%" className="cx-thermo-stop-high" />
            </>}
          </linearGradient>
        </defs>
        <rect x={0} y={0} width={400} height={12} rx={3} className="cx-thermo-bg" />
        <rect x={warnX} y={0} width={dangerX - warnX} height={12} className="cx-thermo-zone-warn" />
        <rect x={dangerX} y={0} width={400 - dangerX} height={12} className="cx-thermo-zone-danger" />
        {fillWidth > 0 && <rect x={0} y={0} width={fillWidth} height={12} rx={3} fill={`url(#${gradId})`} />}
        {fillWidth > 0 && <rect x={cursorX} y={0} width={3} height={12} rx={1} className={`cx-thermo-cursor cx-thermo-cursor-${track.level}`} />}
        <line x1={warnX} y1={0} x2={warnX} y2={12} className="cx-thermo-tick" />
        <line x1={dangerX} y1={0} x2={dangerX} y2={12} className="cx-thermo-tick" />
        <line x1={399.5} y1={0} x2={399.5} y2={12} className="cx-thermo-tick-max" />
      </svg>
    </div>
    <div className="cx-thermo-ticks" aria-hidden="true">
      <span className="cx-tick-0">0%</span>
      {kind === 'mmr' ? <>
        <span className="cx-tick-55">55%</span>
        <span className="cx-tick-75">75%</span>
      </> : <>
        <span className="cx-tick-70">70%</span>
        <span className="cx-tick-85">85%</span>
      </>}
      <span className="cx-tick-100">100%</span>
    </div>
    {track.exceeded && <small className="cx-thermo-over">已超过 100%（按实际与倒数口径保守取大）</small>}
  </div>;
}

function RiskThermometer({
  thermo,
  imrText,
  mmrText,
  fundingSummary,
}: {
  thermo: RiskThermometerView;
  imrText: string;
  mmrText: string;
  fundingSummary: ReturnType<typeof summarizeLegFunding> | null;
}) {
  const fs = fundingSummary?.summary;
  return <div className="cx-risk-thermo">
    <div className="cx-thermo-bar-head">
      <div className="cx-thermo-bar-title">
        <b>统一账户风险温度计</b>
        <span className={`cx-thermo-pill cx-thermo-pill-${thermo.overall}`}>{OVERALL_RISK_LABEL[thermo.overall]}</span>
      </div>
      <small className="muted">占用越接近 100%，风险越高。原生 IMR / MMR 为倒数。</small>
    </div>
    <div className="cx-thermo-grid">
      <RiskMeterTrack
        kind="mmr"
        title="维持保证金率 · 强平风险"
        hint={'MM / 净值 · 原生 MMR ' + mmrText}
        track={thermo.mmr}
      />
      <RiskMeterTrack
        kind="imr"
        title="初始保证金占用率 · 满仓风险"
        hint={'IM / 净值 · 原生 IMR ' + imrText}
        track={thermo.imr}
      />
    </div>
    {thermo.openBlocked && <div className="cx-thermo-blocked" role="status">
      禁开仓保护：{thermo.openBlocked}{thermo.openBlocked.includes('保证金率') ? '（此处指 Gate 原生倒数口径）' : ''}
    </div>}
    {fundingSummary && <div className="cx-funding-strip">
      {fs?.kind === 'same-window' && fs.netFee !== null ? <span className="cx-funding-net">
        KORU 同窗单期净预估 <b className={fs.tone && 'cx-' + fs.tone}>{formatDecimal(fs.netFee, 4, { signed: true })} USDT</b>
      </span> : <b>KORU 持仓资费</b>}
      <small className="muted">{fundingSummary.note}</small>
    </div>}
  </div>;
}

export const Positions = memo(function Positions({ vm, state, onExpired }: { vm: CrossExVM; state: State; onExpired: () => void }) {
  const jump = useDeskJump();
  const { account } = state;
  const [rebalanceDraft, setRebalanceDraft] = useState<RebalanceDraftEnvelope | null>(() =>
    state.portfolio ? vm.rebalanceDrafts.get(vm.activeKey) ?? null : null);
  const [expanded, setExpanded] = useState(!!rebalanceDraft?.dirty);
  const prevFlatQuietRef = useRef<boolean | null>(null);
  const metrics = useMemo(() => positionMetrics(state, vm.draft.short, vm.now), [state, vm.draft.short, vm.now]);
  const thermo = useMemo(() => account ? positionRiskThermometer(account) : null, [account]);
  const {
    residual, accountResidual, hasMismatch, totalUnrealizedPnl, rawTotalUnrealizedPnl,
    calibratedRepairCount, calibrationUnavailableReason, pnlPartial, totalNotional, notionalPartial, imrText, mmrText,
  } = metrics;
  const pair = vm.activePair;
  const savedConfig = state.rebalance?.config;
  const isLegacyPair = isLegacyKoruPair(pair);
  const { held, unconfirmed } = useMemo(() => positionRows(state), [state]);
  const isDividendPair = Boolean(state.job?.plan.dividendMandate
    || state.portfolio?.pairs.some(row => samePair(row.pair, pair) && row.dividendOwned));
  const genericResidual = useMemo(() => (!isLegacyPair && pair.ratioMode === 'qty' && !isDividendPair
    ? residualInfoForPair(ownedSymbolMap(state.owned, state.ownedBySymbol), pair)
    : undefined), [isLegacyPair, pair, isDividendPair, state.owned, state.ownedBySymbol]);
  const genericAccountResidual = useMemo(() => (!isLegacyPair && pair.ratioMode === 'qty' && !isDividendPair && account?.positionsBySymbol
    ? residualInfoForPair(account.positionsBySymbol, pair)
    : undefined), [isLegacyPair, pair, isDividendPair, account]);
  const showBalance = (isLegacyPair && (residual.kind === 'residual' || accountResidual?.kind === 'residual'))
    || (!isLegacyPair && pair.ratioMode === 'qty' && !isDividendPair
      && (genericResidual?.kind === 'residual' || genericAccountResidual?.kind === 'residual'));

  // UX-1：空仓且无在途任务/残腿/待核调仓/挂单/禁开仓时，默认收敛为单行紧凑状态条，把实时盘口与下单区拉入首屏。
  const isFlatQuiet = Boolean(
    account
    && held.length === 0
    && unconfirmed.length === 0
    && !hasMismatch
    && !showBalance
    && !state.job
    && !state.rebalance?.pending
    && !account.openBlocked
    && account.openOrders.length === 0,
  );
  const hasUnsavedRebalanceDraft = Boolean(rebalanceDraft?.dirty);
  // #85 P2-5：有未保存调仓草稿期间若持仓归零切入空仓静默态，自动保持展开避免编辑途中突然收起。
  useEffect(() => {
    if (prevFlatQuietRef.current === false && isFlatQuiet && hasUnsavedRebalanceDraft) {
      setExpanded(true);
    }
    prevFlatQuietRef.current = isFlatQuiet;
  }, [isFlatQuiet, hasUnsavedRebalanceDraft]);
  const showFull = !isFlatQuiet || expanded;

  const legFundings = new Map<LegacyVenue, ReturnType<typeof legFundingInfo>>();
  if (account) for (const { symbol, legacyVenue, posQty } of held) {
    if (!legacyVenue) continue;
    const mark = accountDetailFor(account, symbol)?.markPrice;
    legFundings.set(legacyVenue, legFundingInfo(legacyVenue, posQty, mark, koruQuote(state.market, legacyVenue), vm.now));
  }
  const showKoruSummary = isLegacyPair && legFundings.size > 0;
  const useShares = isLegacyPair && legFundings.size === held.length;
  const showPairEarnings = !vm.marketOnly && !!state.portfolio?.pairs.some(row =>
    row.key === vm.activeKey && (row.ownedA !== '0' || row.ownedB !== '0'));
  const fundingSummary = account && showKoruSummary
    ? summarizeLegFunding([...legFundings.values()], account.positions, hasMismatch, showPairEarnings)
    : null;
  const pairedShort = !hasMismatch && residual.kind === 'matched' ? residual.shortVenue : null;
  const canFillClose = !vm.marketOnly && !state.job && !vm.busyJob && (
    pairedShort !== null ? Boolean(availableToClose(state, pairedShort)) : Boolean(availableToCloseForPair(state, pair))
  );
  function fillClose() {
    vm.edit(closeSwitchPatch(state, vm.draft, pair, pairedShort));
    jump('.cx-ticket');
  }
  const mismatchNote = !accountResidual ? '请先核对订单与持仓'
    : accountResidual.kind === 'residual'
      ? '实仓 ' + (accountResidual.residualSide === 'long' ? 'Gate 多头多余 ' : VENUE[accountResidual.shortVenue] + ' 空头多余 ') + formatDecimal(accountResidual.residualQty, 6) + ' 股'
      : accountResidual.kind === 'abnormal'
        ? '实仓异常：' + accountResidual.reason
        : new Decimal(accountResidual.pairedQty).isZero()
          ? '实仓已空仓，但与本模块记录不一致'
          : '实仓已配对 ' + formatDecimal(accountResidual.pairedQty, 6) + ' 股，但与本模块记录不一致';
  const pairTitle = hasMismatch
    ? '实仓与本模块不符'
    : residual.kind === 'matched'
      ? (new Decimal(residual.pairedQty).isZero() ? '空仓（0 股）' : '已配对 ' + formatDecimal(residual.pairedQty, 6) + ' 股')
      : residual.kind === 'residual'
        ? '残腿 ' + formatDecimal(residual.residualQty, 6) + ' 股'
        : '持仓异常';
  const pairNote = hasMismatch
    ? mismatchNote
    : residual.kind === 'matched'
      ? (residual.shortVenue ? '多 Gate / 空 ' + VENUE[residual.shortVenue] : '空仓')
      : residual.kind === 'residual'
        ? (residual.residualSide === 'long' ? 'Gate 多头多余' : VENUE[residual.shortVenue] + ' 空头多余') + ' · 已配对 ' + formatDecimal(residual.pairedQty, 6) + ' 股'
        : residual.reason;
  const pairTone: 'up' | 'down' | 'warn' | undefined = hasMismatch
    ? 'down'
    : residual.kind === 'residual'
      ? 'warn' : residual.kind === 'abnormal' ? 'down' : residual.shortVenue ? 'up' : undefined;

  if (!showFull && account) {
    const levA = accountLevFor(account, pair.legA.symbol) ?? '—';
    const levB = accountLevFor(account, pair.legB.symbol) ?? '—';
    const unit = isLegacyPair ? 'USDT' : 'USD';
    return <section className="panel cx-positions-panel cx-positions-compact" tabIndex={-1} data-positions-compact="true">
      <div className="cx-compact-strip">
        <div className="cx-compact-title">
          <h2>当前持仓情况{vm.marketOnly && '（不含只读腿）'}</h2>
          <span className="cx-thermo-pill cx-thermo-pill-normal">{vm.marketOnly ? '已跟踪合约暂无持仓' : '空仓'}</span>
        </div>
        <div className="cx-compact-kpis">
          <span>净值 <b>{num(account.equity, 2)} {unit}</b></span>
          <span>可用 <b>{num(account.available, 2)}</b></span>
          {!vm.marketOnly && <span>杠杆 <b>{levA}× / {levB}×</b></span>}
          <span>MMR <b>{thermo?.mmr.pct != null ? `${thermo.mmr.pct.toFixed(1)}%` : mmrText}</b></span>
          <span>{vm.marketOnly && '已保存组合'}自动调仓 <b>{state.rebalance?.config.enabled ? '开' : '关'}</b>{hasUnsavedRebalanceDraft ? <em className="cx-warn"> · 有未保存草稿</em> : null}</span>
        </div>
        <button
          type="button"
          className="button secondary cx-compact-toggle"
          aria-expanded={false}
          onClick={() => setExpanded(true)}
        >
          <span>展开详情</span>
          <ChevronDown size={14} aria-hidden="true" />
        </button>
      </div>
      <AdlProtection vm={vm} state={state} />
    </section>;
  }

  return <section className="panel cx-positions-panel" tabIndex={-1} data-positions-compact="false">
    <div className="panel-heading">
      <h2>当前持仓情况 · 跨所全仓统一账户</h2>
      <div className="toolbar">
        <small className="muted">
          {account ? 'UID ' + account.uid + ' · 读数 ' + stamp(account.at) : '等待账户快照'}
        </small>
        {isFlatQuiet && (
          <button type="button" className="button secondary cx-compact-toggle" aria-expanded={true} onClick={() => setExpanded(false)}>
            <span>收起详情</span>
            <ChevronUp size={14} aria-hidden="true" />
          </button>
        )}
        {vm.additionRow && <button type="button" className="button secondary" disabled={vm.additionDisabled}
          onClick={() => { vm.fillAddition(); jump('.cx-ticket'); }}>本组加仓</button>}
        {canFillClose && <button type="button" className="button primary" disabled={vm.busy || vm.unavailable} onClick={fillClose}>填入平仓计划</button>}
      </div>
    </div>
    <AdlProtection vm={vm} state={state} />
    <LazyBoundary what="ADL 池子容量" className="panel-note err">
      <CrossExAdlPools held={state.adl?.symbols ?? []} pair={[pair.legA.symbol, pair.legB.symbol]} onExpired={onExpired} />
    </LazyBoundary>
    <div className="panel-body">
      {state.portfolio && !vm.marketOnly && <small className="muted">本组实仓、可用保证金分别扣除其他组持仓和预留。净值和保证金率按全户计算。</small>}
      {vm.marketOnly && <p className="muted">持仓仅列已跟踪合约，{vm.mainSymbol ? '不根据只读行情推断仓位。' : '未查询只读腿仓位。'}</p>}
      {!account && vm.canDisableRebalance && savedConfig &&
        <button type="button" className="button secondary" disabled={vm.busy}
          onClick={() => void vm.saveRebalanceConfig({ ...savedConfig, enabled: false }, pair)}>关闭自动调仓</button>}
      {unconfirmed.length > 0 && <Callout tone="warning">
        {account ? '实仓中未见以下持仓，请核对本模块记录。' : '实仓待核，以下仅为本模块持仓记录。'}
        {unconfirmed.map(({ symbol, ownedQty }) => <div key={symbol}>
          {symbol} 本模块 <b>{ownedQty}</b> {parseSymbolInfo(symbol)?.base ?? '标的单位'}
        </div>)}
      </Callout>}
      {account && <>
        <div className="cx-metrics cx-positions-metrics">
          <HistoryMetric
            name="账户净值 / 可用保证金"
            value={num(account.equity, 2) + (isLegacyPair ? ' USDT' : ' USD')}
            note={'可用 ' + num(account.available, 2) + (isLegacyPair ? ' USDT' : ' USD')}
          />
          <HistoryMetric
            name="初始 / 维持保证金"
            value={num(account.initialMargin, 2) + ' / ' + num(account.maintenanceMargin, 2) + (isLegacyPair ? ' USDT' : ' USD')}
            tone={account.openBlocked ? 'warn' : undefined}
            note={'IMR ' + imrText + ' · MMR ' + mmrText}
          />
          {showKoruSummary && <><HistoryMetric
            name="KORU 配对与残腿"
            value={pairTitle}
            tone={pairTone}
            note={pairNote}
          />
          <HistoryMetric
            name="KORU 未实现盈亏"
            value={totalUnrealizedPnl !== null ? formatDecimal(totalUnrealizedPnl, 4, { signed: true }) + ' USDT' : '—'}
            tone={spreadTone(totalUnrealizedPnl)}
            note={(calibratedRepairCount > 0
              ? '已剔除 ' + calibratedRepairCount + ' 笔单腿平衡偏移（交易所原值 '
                + (rawTotalUnrealizedPnl !== null ? formatDecimal(rawTotalUnrealizedPnl, 4, { signed: true }) + ' USDT' : '—')
                + '） · '
              : '')
              + '名义 ' + (totalNotional !== null ? num(totalNotional, 2) + ' USDT' : '—')
              + (notionalPartial ? '（部分腿缺名义）' : '')
              + (pnlPartial ? '（部分腿缺浮盈）' : '')
              + (hasMismatch ? ' · 实仓与本模块有差异' : '')
              + (calibrationUnavailableReason ? ' · ' + calibrationUnavailableReason : '')}
          /></>}
        </div>
        {thermo && <RiskThermometer thermo={thermo} imrText={imrText} mmrText={mmrText} fundingSummary={fundingSummary} />}
        {account && !vm.unavailable && account.at <= vm.now && vm.now - account.at < 6000 && <small className="muted">
          全户共享 · {marginRisk({ equity: account.equity, initialMargin: account.initialMargin,
            maintMargin: account.maintenanceMargin, initialRate: account.initialMarginRate,
            maintenanceRate: account.maintenanceMarginRate, currency: 'USD' }).text} · 各腿强平距离仅供参考
        </small>}
        {held.length > 0 ? <>
          <div className="cx-scroll-hint muted">左右滑动查看完整持仓与资费列</div>
          <div className="table-wrap"><table className="data cx-pos-table">
            <thead><tr><th>场所</th><th>杠杆</th><th>实仓 / 本模块（{useShares ? '股' : '标的数量'}）</th><th>开仓均价</th><th>标记价</th><th>名义价值</th><th>未实现盈亏</th><th>强平价</th><th>资金费率 / 下次结算</th>{legFundings.size > 0 && <th>单期预估资费</th>}</tr></thead>
            <tbody>{held.map(({ symbol: sym, posQty, ownedQty, legacyVenue }) => {
              const parsed = parseSymbolInfo(sym);
              const priceDigits = sym === BN_PEPE_CONTRACT || sym === OK_PEPE_CONTRACT ? 12 : 6;
              const mismatch = !new Decimal(posQty).eq(ownedQty);
              const detail = accountDetailFor(account, sym);
              const leg = calibratedLegView(detail, state.pnlCalibrations?.[sym]);
              const lev = accountLevFor(account, sym) ?? '—';
              const quote = vm.marketOnly && sym === vm.mainSymbol ? null
                : legacyVenue ? koruQuote(state.market, legacyVenue)
                : [state.market.gate, state.market.short].find(q => q.symbol === sym);
              const { view, mark, notional } = positionValuation(posQty, detail, quote, vm.now);
              const uTone = spreadTone(leg.unrealizedPnl);
              const qCoin = parsed?.quote ?? 'USD';
              const legCalTitle = leg.calibrated
                ? '已剔除 ' + leg.repairCount + ' 笔单腿平衡均价偏移'
                  + (leg.pnlDelta !== undefined ? '（校准 ' + formatDecimal(leg.pnlDelta, 4, { signed: true }) + ' ' + qCoin + '）' : '')
                  + (leg.repairRealizedPnl !== undefined ? '，单腿实际已实现 ' + formatDecimal(leg.repairRealizedPnl, 4, { signed: true }) + ' ' + qCoin : '')
                : undefined;
              const fund = legacyVenue && legFundings.get(legacyVenue);
              const settleText = fund?.status === 'ok' && fund.nextFunding !== null && fund.countdown !== null
                ? (fund.nextFunding - vm.now >= 86_400_000 ? stamp(fund.nextFunding) : clock(fund.nextFunding)) + ' · ' + fund.countdown
                : fund?.note;
              return <tr key={sym}>
                <td>{parsed && <VenueMark venue={parsed.venue} />}<b>{parsed ? `${VENUE[parsed.venue]} ${parsed.base}` : sym}</b><small className="cx-cell-note">{sym}</small></td>
                <td>{lev}×</td>
                <td className={mismatch ? 'cx-warn' : undefined}>{posQty} / {ownedQty}{!useShares && parsed && ' ' + parsed.base}{mismatch ? <small className="cx-cell-note">与本模块不一致</small> : null}</td>
                <td>
                  {leg.entryPrice ? formatDecimal(leg.entryPrice, priceDigits) : '—'}
                  {leg.calibrated && leg.rawEntryPrice ? <small className="cx-cell-note">交易所 {formatDecimal(leg.rawEntryPrice, priceDigits)}</small> : null}
                </td>
                <td>{mark ? formatDecimal(mark, 12) : '—'}</td>
                <td>{notional !== null ? `${num(notional, 2)} ${qCoin}` : '—'}</td>
                <td className={uTone && 'cx-' + uTone} title={legCalTitle}>
                  {leg.unrealizedPnl !== undefined ? `${formatDecimal(leg.unrealizedPnl, 4, { signed: true })} ${qCoin}` : '—'}
                  {leg.calibrated && leg.rawUnrealizedPnl !== undefined
                    ? <small className="cx-cell-note">交易所 {formatDecimal(leg.rawUnrealizedPnl, 4, { signed: true })}</small>
                    : leg.unavailableReason
                      ? <small className="cx-cell-note cx-warn">{leg.unavailableReason}</small>
                      : null}
                </td>
                <td>{detail?.liqPrice ? formatDecimal(detail.liqPrice, priceDigits) : '—'}<small>{account && !vm.unavailable && account.at <= vm.now && vm.now - account.at < 6000
                    ? distanceText(detail?.markPrice, detail?.liqPrice, new Decimal(posQty).gt(0) ? 'long' : 'short') : '距强平待核'}</small></td>
                {fund ? <td>
                  {fund.rateText}
                  {settleText && <small className="cx-cell-note">{settleText}</small>}
                </td> : <td>{view?.rate ?? '—'}{view && <small className="cx-cell-note">
                  {view.period && view.period + ' · '}{view.continuous ? '连续结算' : view.next ? stamp(view.next) : '—'}
                </small>}</td>}
                {legFundings.size > 0 && <td className={fund?.tone && 'cx-' + fund.tone}>
                  {fund?.estimatedFee != null ? formatDecimal(fund.estimatedFee, 4, { signed: true }) + ' USDT' : '—'}
                  {fund?.estimatedFee === null && fund.status === 'ok' && fund.note ? <small className="cx-cell-note">{fund.note}</small> : null}
                </td>}
              </tr>;
            })}</tbody>
          </table></div>
        </> : unconfirmed.length === 0 && <TableEmpty>{vm.marketOnly ? '已跟踪合约暂无持仓' : '当前没有持仓'}</TableEmpty>}
        <LazyBoundary what="自动调仓卡片" className="panel-note err">
          <Suspense fallback={<small className="muted" role="status">正在载入调仓面板…</small>}>
            <CrossExRebalanceCard
              vm={vm}
              state={state}
              pair={pair}
              persistedDraft={rebalanceDraft}
              onPersistedDraftChange={next => {
                if (state.portfolio) {
                  if (next) vm.rebalanceDrafts.set(vm.activeKey, next);
                  else vm.rebalanceDrafts.delete(vm.activeKey);
                }
                setRebalanceDraft(next);
              }}
            />
          </Suspense>
        </LazyBoundary>
      </>}
      {state.rebalance?.pending?.conflict && state.conflictHandoffAfter != null && <Callout tone="warning">
        <div className="cx-line">
          <span>调仓原号 <code>{state.rebalance.pending.clientOrderId}</code> 有冲突。{stamp(state.conflictHandoffAfter)} 起，可在撤清挂单、外部平掉本组份额后申请交接。共享合约须保留其他组份额。</span>
          <button type="button" className="button danger" disabled={vm.busy || vm.unavailable || !canHandoffConflict(state, vm.now, true)}
            onClick={() => void vm.handoffConflict(true)}>调仓冲突已在外部全平交接</button>
        </div>
      </Callout>}
      {showBalance && <BalanceBox key={(state.job?.id ?? 'none') + ':' + vm.activeKey} vm={vm} state={state} pair={pair} residual={residual} genericResidual={genericResidual} />}
    </div>
  </section>;
}, (prev, next) =>
  prev.state === next.state
  && prev.onExpired === next.onExpired
  && prev.vm.now === next.vm.now
  && prev.vm.busy === next.vm.busy
  && prev.vm.unavailable === next.vm.unavailable
  && prev.vm.canDisarmAdl === next.vm.canDisarmAdl
  && prev.vm.canDisableRebalance === next.vm.canDisableRebalance
  && prev.vm.stale === next.vm.stale
  && prev.vm.marketOnly === next.vm.marketOnly
  && prev.vm.activeKey === next.vm.activeKey
  && prev.vm.draft.short === next.vm.draft.short
  && prev.vm.busyJob === next.vm.busyJob
  && prev.vm.mainSymbol === next.vm.mainSymbol
  && prev.vm.balancePreview === next.vm.balancePreview
);

export function PendingLeverage({ vm, state }: { vm: CrossExVM; state: State }) {
  const pending = state.pendingLeverage;
  if (!pending) return null;
  const sym = pending.symbol ?? (isLegacyVenue(pending.venue) ? legacyKoruSymbol(pending.venue) : pending.venue);
  const currentLev = state.account ? (accountLevFor(state.account, sym) ?? '—') : '—';
  return <Callout tone="warning">
    <p>{VENUE[pending.venue]}（{sym}）杠杆待核实，目标 {pending.target}×，当前 {currentLev}×。暂不能开仓、移除连接或再次调整。可只减平仓或更换同一账户的密钥。</p>
    <div className="toolbar">
      <span>{leverageBarrier(state, vm.now) ?? stamp(pending.requestedAt + 120000) + ' 起可在 CrossEx 核实后手动结清。'}</span>
      <button type="button" className="button danger" disabled={vm.busy || vm.unavailable || !canSettleLeverage(state, vm.now)}
        onClick={() => void vm.settleLeverage()}>核实未决杠杆</button>
    </div>
  </Callout>;
}
