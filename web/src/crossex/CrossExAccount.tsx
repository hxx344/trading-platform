import { ChevronDown, ChevronUp } from 'lucide-react';
import { BN_PEPE_CONTRACT, OK_PEPE_CONTRACT } from '../../../src/crossex/pepe.ts';
import { useDeskJump } from './desk-navigation.ts';
import { lazy, memo, Suspense, useEffect, useId, useMemo, useRef, useState } from 'react';
import { isTradingVenue, type BalanceStrategy, type LegacyVenue, type State } from '../../../src/crossex/types.ts';
import {
  accountDetailFor, accountLevFor, accountPosFor, koreaPair, isLegacyKoruPair, isLegacyVenue,
  legacyKoruSymbol, ownedSymbolMap, parseSymbolInfo,
} from '../../../src/crossex/pair.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import {
  adlPhaseLabel, adlRankView, adlStopReasonLabel, availableToClose, availableToCloseForPair, balanceBarrier, calibratedLegView, canHandoffConflict, canSettleLeverage, closeSwitchPatch,
  formatDecimal, koruQuote, legFundingInfo, leverageBarrier, num, positionMetrics, positionRiskThermometer, quoteView,
  spreadTone, summarizeLegFunding, VENUE,
  type RebalanceDraftEnvelope, type ResidualSummary, type RiskLevel, type RiskThermometerView, type RiskTrack,
} from './crossex-form.ts';
import { Callout } from '../StateViews.tsx';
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
  const canArm = current && a.canArm && state.account?.positionVersion && a.symbols.length === 2;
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
        {inactiveOpen && current && !a.enabled && !a.restoring && !canArm && !vm.marketOnly &&
          (state.autoRecovering ? ' · 请先点「暂停」退出自动恢复' : ' · 请先核清委托和两腿持仓')}
      </small>}
      {!vm.marketOnly && state.ownedPair && (a.enabled || a.symbols.length > 0) &&
        <button type="button" className="button secondary" disabled={vm.busy || vm.unavailable || (!a.enabled && !a.restoring && !canArm)}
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
      <small className="muted">排名查询{fresh(a.rankAt, 30_000) ? ' ' + clock(a.rankAt!) : '待更新'} · 上游先触发才会按 CrossEx 内部（5最高）分摊；Gate 1最高、BN 4最高、OKX/Bybit 5最高。排名仅预警。</small>
      <small className="muted">保护规则：三档自适应保护限价只减（LIMIT/IOC），按安全深度 85% 拆批 · 1/2/3 档冲击 12/25/50 bp、单批 ≤ 10,000/20,000/30,000 USD（不超 maxLimit） · 最多 100 批 · 执行窗 ≤ 300 秒（单事件 360 秒 / 同侧合并 50 笔 · 600 秒） · 点差/偏离 ≤ 100 bp · 订单 WS 极速重连与满成快结、L234 挂单滞留与瞬时抖动自动短退避续跑。</small>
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

const VENUES: LegacyVenue[] = ['GATE', 'BINANCE', 'OKX'];
const side = { BUY: '买', SELL: '卖' };

function BalanceBox({ vm, state, residual }: { vm: CrossExVM; state: State; residual: ResidualSummary }) {
  const [strategy, setStrategy] = useState<BalanceStrategy>('reduce');
  const [slippageBps, setSlippageBps] = useState('10');
  const barrier = balanceBarrier(state, vm.now, strategy, vm.draft.short);
  const bp = vm.balancePreview;
  const bpRemaining = bp ? Math.min(30, Math.ceil((bp.expiresAt - vm.now) / 1000)) : 0;
  return <div className="cx-balance">
    <div className="cx-line">
      <b>双腿一键平衡</b>
      <span>
        {residual.kind === 'residual'
          ? (residual.residualSide === 'long' ? 'Gate 多头多余 ' : VENUE[residual.shortVenue] + ' 空头多余 ') + residual.residualQty + ' 股 · 支持立即单腿 FOK 拉平'
          : '检测到实仓存在残腿，请先核对订单与持仓'}
      </span>
    </div>
    <div className="cx-seg" role="group" aria-label="平衡方式">
      <button type="button" aria-pressed={strategy === 'reduce'} disabled={vm.busy}
        onClick={() => { setStrategy('reduce'); vm.clearBalancePreview(); }}>只减平掉多余腿（推荐）</button>
      <button type="button" aria-pressed={strategy === 'hedge'} disabled={vm.busy}
        onClick={() => { setStrategy('hedge'); vm.clearBalancePreview(); }}>补齐缺失腿（新开仓）</button>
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
      <p>{bp.strategy === 'reduce' ? '只减平掉多余腿' : '补齐缺失腿'}：{VENUE[bp.venue]} {side[bp.side]} {bp.qty} 股（{bp.reduceOnly ? '只减' : '开仓'} · 限价 FOK）</p>
      <p>保护限价 {bp.limitPrice} USDT · 盘口最差价 {bp.worstPrice} USDT · 预估名义 {num(bp.estimatedNotional, 2)} USDT（滑点上限 {bp.slippageBps} bp）</p>
      {bp.requiredMargin && bp.requiredMargin !== '0' && <p>预计所需保证金 {num(bp.requiredMargin, 2)} USDT（可用 {num(bp.account.available, 2)} USDT）</p>}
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
  fundingSummary, showLegacy,
}: {
  showLegacy: boolean;
  thermo: RiskThermometerView;
  imrText: string;
  mmrText: string;
  fundingSummary: ReturnType<typeof summarizeLegFunding>;
}) {
  const { summary: fs, note } = fundingSummary;
  return <div className="cx-risk-thermo">
    <div className="cx-thermo-bar-head">
      <div className="cx-thermo-bar-title">
        <b>统一账户风险温度计</b>
        <span className={`cx-thermo-pill cx-thermo-pill-${thermo.overall}`}>{OVERALL_RISK_LABEL[thermo.overall]}</span>
      </div>
      <small className="muted">越接近 100% 风险越高（与上方原生倒数 IMR/MMR 互为倒数）</small>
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
    {showLegacy && <div className="cx-funding-strip">
      {fs.kind === 'same-window' && fs.netFee !== null ? <span className="cx-funding-net">
        KORU 三腿同窗单期净预估 <b className={fs.tone && 'cx-' + fs.tone}>{formatDecimal(fs.netFee, 4, { signed: true })} USDT</b>
      </span> : <b>KORU 三腿资费</b>}
      <small className="muted">{note}</small>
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
  const metrics = useMemo(() => positionMetrics(state, vm.draft.short), [state, vm.draft.short]);
  const thermo = useMemo(() => account ? positionRiskThermometer(account) : null, [account]);
  const {
    residual, accountResidual, hasMismatch, totalUnrealizedPnl, rawTotalUnrealizedPnl,
    calibratedRepairCount, calibrationUnavailableReason, pnlPartial, totalNotional, notionalPartial, imrText, mmrText,
  } = metrics;
  const pair = vm.activePair;
  const isLegacyPair = isLegacyKoruPair(pair);
  const ownedMap = useMemo(() => ownedSymbolMap(state.owned, state.ownedBySymbol), [state.owned, state.ownedBySymbol]);
  const extraSymbols = useMemo(() => {
    const legacy = new Set(VENUES.map(legacyKoruSymbol));
    const all = new Set<string>([
      ...Object.entries(ownedMap).filter(([, q]) => !new Decimal(q).isZero()).map(([s]) => s),
      ...Object.entries(account?.positionsBySymbol ?? {}).filter(([, q]) => !new Decimal(q).isZero()).map(([s]) => s),
    ]);
    // 只读合约不加入账户追踪。没有账户证据时不能把未读取的持仓显示成零。
    if (!isLegacyPair) for (const leg of [pair.legA, pair.legB]) {
      if (isTradingVenue(leg.venue) && (!vm.marketOnly || leg.symbol !== vm.mainSymbol)) all.add(leg.symbol);
    }
    return [...all].filter(s => !legacy.has(s)).sort();
  }, [ownedMap, account?.positionsBySymbol, pair, isLegacyPair, vm.mainSymbol, vm.marketOnly]);
  const showBalance = isLegacyPair && (residual.kind === 'residual' || accountResidual?.kind === 'residual');

  // UX-1：空仓且无在途任务/残腿/待核调仓/挂单/禁开仓时，默认收敛为单行紧凑状态条，把实时盘口与下单区拉入首屏。
  const hasNonZeroLegacy = VENUES.some(v =>
    !new Decimal(account?.positions[v] ?? '0').isZero() || !new Decimal(state.owned[v]).isZero(),
  );
  const hasNonZeroGeneric = Object.values(ownedMap).some(q => !new Decimal(q).isZero())
    || Object.values(account?.positionsBySymbol ?? {}).some(q => !new Decimal(q).isZero());
  const isFlatQuiet = Boolean(
    account
    && !hasNonZeroLegacy
    && !hasNonZeroGeneric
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

  const legFundings = account && showFull
    ? VENUES.map(v => {
      const detail = account.positionDetails?.[v];
      const quote = koruQuote(state.market, v);
      return legFundingInfo(v, account.positions[v], detail?.markPrice, quote, vm.now);
    })
    : [];
  const fundingSummary = account && showFull
    ? summarizeLegFunding(legFundings, account.positions, hasMismatch)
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
      ? (residual.shortVenue ? '多 Gate / 空 ' + VENUE[residual.shortVenue] : '三腿均已空仓')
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
          <h2>{vm.marketOnly ? 'KORU 持仓（不含只读腿）' : '当前持仓情况'}</h2>
          <span className="cx-thermo-pill cx-thermo-pill-normal">{isLegacyPair ? pairTitle : '空仓'}</span>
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
        {canFillClose && <button type="button" className="button primary" disabled={vm.busy || vm.unavailable} onClick={fillClose}>填入平仓计划</button>}
      </div>
    </div>
    <AdlProtection vm={vm} state={state} />
    <LazyBoundary what="ADL 池子容量" className="panel-note err">
      <CrossExAdlPools held={state.adl?.symbols ?? []} pair={[pair.legA.symbol, pair.legB.symbol]} onExpired={onExpired} />
    </LazyBoundary>
    <div className="panel-body">
      {state.portfolio && !vm.marketOnly && <small className="muted">本组实仓已扣除其他组合归属的数量，可用保证金已扣除其他组预留。净值和保证金率按全户计算。</small>}
      {vm.marketOnly && <p className="muted">持仓仅列已跟踪合约，{vm.mainSymbol ? '不根据只读行情推断仓位。' : '未查询只读腿仓位。'}配对、残腿和盈亏摘要仅统计 KORU 三腿。</p>}
      {account ? <>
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
          {!koreaPair(pair) && <><HistoryMetric
            name="KORU 三腿配对与残腿"
            value={pairTitle}
            tone={pairTone}
            note={pairNote}
          />
          <HistoryMetric
            name="KORU 三腿未实现盈亏"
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
        {thermo && fundingSummary && <RiskThermometer showLegacy={!koreaPair(pair)} thermo={thermo} imrText={imrText} mmrText={mmrText} fundingSummary={fundingSummary} />}
        <div className="cx-scroll-hint muted">左右滑动查看完整持仓与资费列</div>
        <div className="table-wrap"><table className="data cx-pos-table">
          <thead><tr><th>场所</th><th>杠杆</th><th>实仓 / 本模块（{isLegacyPair ? '股' : '标的数量'}）</th><th>开仓均价</th><th>标记价</th><th>名义价值</th><th>未实现盈亏</th><th>强平价</th><th>资金费率 / 下次结算</th><th>单期预估资费</th></tr></thead>
          <tbody>{VENUES.map((v, idx) => {
            const posQty = account.positions[v], ownedQty = state.owned[v];
            const mismatch = !new Decimal(posQty).eq(ownedQty);
            const detail = account.positionDetails?.[v];
            const leg = calibratedLegView(detail, state.pnlCalibrations?.[legacyKoruSymbol(v)]);
            const mark = detail?.markPrice ?? koruQuote(state.market, v)?.mark;
            const notional = detail?.notional ?? (!new Decimal(posQty).isZero() && mark ? new Decimal(posQty).abs().times(mark).toFixed() : null);
            const uTone = spreadTone(leg.unrealizedPnl);
            const legCalTitle = leg.calibrated
              ? '已剔除 ' + leg.repairCount + ' 笔单腿平衡均价偏移'
                + (leg.pnlDelta !== undefined ? '（校准 ' + formatDecimal(leg.pnlDelta, 4, { signed: true }) + ' USDT）' : '')
                + (leg.repairRealizedPnl !== undefined ? '，单腿实际已实现 ' + formatDecimal(leg.repairRealizedPnl, 4, { signed: true }) + ' USDT' : '')
              : undefined;
            const fund = legFundings[idx]!;
            const settleText = fund.status === 'ok' && fund.nextFunding !== null && fund.countdown !== null
              ? (fund.nextFunding - vm.now >= 86_400_000 ? stamp(fund.nextFunding) : clock(fund.nextFunding)) + ' · ' + fund.countdown
              : fund.note;
            return <tr key={v}>
              <td><VenueMark venue={v} /><b>{VENUE[v]}{!isLegacyPair && ' KORU'}</b></td>
              <td>{account.leverage[v]}×</td>
              <td className={mismatch ? 'cx-warn' : undefined}>
                {posQty} / {ownedQty}
                {mismatch ? <small className="cx-cell-note">与本模块不一致</small> : null}
              </td>
              <td>
                {leg.entryPrice ? formatDecimal(leg.entryPrice, 6) : '—'}
                {leg.calibrated && leg.rawEntryPrice ? <small className="cx-cell-note">交易所 {formatDecimal(leg.rawEntryPrice, 6)}</small> : null}
              </td>
              <td>{mark ? formatDecimal(mark, 6) : '—'}</td>
              <td>{notional !== null ? num(notional, 2) + ' USDT' : '—'}</td>
              <td className={uTone && 'cx-' + uTone} title={legCalTitle}>
                {leg.unrealizedPnl !== undefined ? formatDecimal(leg.unrealizedPnl, 4, { signed: true }) + ' USDT' : '—'}
                {leg.calibrated && leg.rawUnrealizedPnl !== undefined
                  ? <small className="cx-cell-note">交易所 {formatDecimal(leg.rawUnrealizedPnl, 4, { signed: true })}</small>
                  : leg.unavailableReason
                    ? <small className="cx-cell-note cx-warn">{leg.unavailableReason}</small>
                    : null}
              </td>
              <td>{detail?.liqPrice ? formatDecimal(detail.liqPrice, 6) : '—'}</td>
              <td>
                {fund.rateText}
                {settleText ? <small className="cx-cell-note">{settleText}</small> : null}
              </td>
              <td className={fund.tone && 'cx-' + fund.tone}>
                {fund.estimatedFee !== null ? formatDecimal(fund.estimatedFee, 4, { signed: true }) + ' USDT' : '—'}
                {fund.estimatedFee === null && fund.status === 'ok' && fund.note ? <small className="cx-cell-note">{fund.note}</small> : null}
              </td>
            </tr>;
          })}{extraSymbols.map(sym => {
            const parsed = parseSymbolInfo(sym);
            const priceDigits = sym === BN_PEPE_CONTRACT || sym === OK_PEPE_CONTRACT ? 12 : 6;
            const posQty = accountPosFor(account, sym);
            const ownedQty = ownedMap[sym] ?? '0';
            const mismatch = !new Decimal(posQty).eq(ownedQty);
            const detail = accountDetailFor(account, sym);
            const leg = calibratedLegView(detail, state.pnlCalibrations?.[sym]);
            const lev = accountLevFor(account, sym) ?? '—';
            const quote = vm.marketOnly && sym === vm.mainSymbol ? null : state.market.gate.symbol === sym ? state.market.gate : state.market.short.symbol === sym ? state.market.short : null;
            const view = quote && quoteView(quote, vm.now);
            const mark = detail?.markPrice ?? (view && !view.expired ? quote?.mark : null);
            const notional = detail?.notional ?? (!new Decimal(posQty).isZero() && mark ? new Decimal(posQty).abs().times(mark).toFixed() : null);
            const uTone = spreadTone(leg.unrealizedPnl);
            const qCoin = parsed?.quote ?? 'USD';
            const legCalTitle = leg.calibrated
              ? '已剔除 ' + leg.repairCount + ' 笔单腿平衡均价偏移'
                + (leg.pnlDelta !== undefined ? '（校准 ' + formatDecimal(leg.pnlDelta, 4, { signed: true }) + ' ' + qCoin + '）' : '')
                + (leg.repairRealizedPnl !== undefined ? '，单腿实际已实现 ' + formatDecimal(leg.repairRealizedPnl, 4, { signed: true }) + ' ' + qCoin : '')
              : undefined;
            return <tr key={sym}>
              <td>{parsed && <VenueMark venue={parsed.venue} />}<b>{parsed ? `${VENUE[parsed.venue]} ${parsed.base}` : sym}</b><small className="cx-cell-note">{sym}</small></td>
              <td>{lev}×</td>
              <td className={mismatch ? 'cx-warn' : undefined}>{posQty} / {ownedQty}{!isLegacyPair && parsed && ' ' + parsed.base}{mismatch ? <small className="cx-cell-note">与本模块不一致</small> : null}</td>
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
              <td>{detail?.liqPrice ? formatDecimal(detail.liqPrice, priceDigits) : '—'}</td>
              <td>{view?.rate ?? '—'}{view && <small className="cx-cell-note">
                {view.period && view.period + ' · '}{view.continuous ? '连续结算' : view.next ? stamp(view.next) : '—'}
              </small>}</td>
              <td>—</td>
            </tr>;
          })}</tbody>
        </table></div>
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
      </> : <div className="cx-line">
        {VENUES.map(v => <span key={v}>{VENUE[v]} 本模块 <b>{state.owned[v]}</b> 股</span>)}
        {extraSymbols.map(sym => <span key={sym}>{sym} 本模块 <b>{ownedMap[sym] ?? '0'}</b> {parseSymbolInfo(sym)?.base ?? '标的单位'}</span>)}
      </div>}
      {state.rebalance?.pending?.conflict && state.conflictHandoffAfter != null && <Callout tone="warning">
        <div className="cx-line">
          <span>调仓原号 <code>{state.rebalance.pending.clientOrderId}</code> 有冲突。{stamp(state.conflictHandoffAfter)} 起，可在撤清挂单、外部平掉本组份额后申请交接。共享合约须保留其他组份额。</span>
          <button type="button" className="button danger" disabled={vm.busy || vm.unavailable || !canHandoffConflict(state, vm.now, true)}
            onClick={() => void vm.handoffConflict(true)}>调仓冲突已在外部全平交接</button>
        </div>
      </Callout>}
      {showBalance && <BalanceBox key={state.job?.id ?? 'none'} vm={vm} state={state} residual={residual} />}
    </div>
  </section>;
}, (prev, next) =>
  prev.state === next.state
  && prev.onExpired === next.onExpired
  && prev.vm.now === next.vm.now
  && prev.vm.busy === next.vm.busy
  && prev.vm.unavailable === next.vm.unavailable
  && prev.vm.stale === next.vm.stale
  && prev.vm.marketOnly === next.vm.marketOnly
  && prev.vm.activeKey === next.vm.activeKey
  && prev.vm.draft.short === next.vm.draft.short
  && prev.vm.busyJob === next.vm.busyJob
  && prev.vm.mainSymbol === next.vm.mainSymbol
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
