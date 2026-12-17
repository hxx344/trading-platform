import './options.css';
import { m50SignalDay } from '../../src/options/m50-day.ts';
import { lazy, memo, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { LazyBoundary } from './LazyBoundary.tsx';
import { api, ApiError } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import {
  autoOpenConfirm, chainLegSummary, chainLines, chainStrikeRefs, customPreviewBody, fallbackStrategyExpiry, formatExpiryOption, formatPlanLimit, HEDGE_PRESETS, hedgePlanLines, hedgeTaskLine, isActive, marketPath, normalizeTrackedGroups, parseCustomStrategyJson, parseHedgeRatio, parseOptionSymbolMeta, money, orderState, payoffAt, payoffCurve, planBody, planFigures, planLimit, parseQuantity, quantityText, QUANTITY_PRESETS,
  resolveChainRequestExpiry, resolveViewingExpiry, signedMoney, startBody, sumCustomOptionQty, takerAvailable, STATUS_TEXT, stickyStrategyExpiry, scheduleTime, strategyLegsText, strategyName, legWord, m50Summary, taskSummary, utcDate, utcTime, validateCustomDraft,
} from './options-form.ts';
import { isCustomMode, type ChainRow, type CustomPreview, type CustomPreviewView, type DeskStrategyMode, type GreekName, type OptionsMarket, type OptionsState, type OptionType, type Plan, type Preview, type PreviewView, type ScheduleView, type Side, type Task, type TaskAccepted } from './options-types.ts';
import { tradeRequestWritePath } from '../../src/trade-request.ts';
import { confirmedDomainTrade, hasPendingDomainTrade, scopedStopQuestion, submitDomainTrade } from './domain-trade-requests.ts';
import { DomainTradeRecovery } from './DomainTradeRecovery.tsx';
import { startCoarseClock, useCoarseNow, useLiveResource } from './use-live-resource.ts';
import type { PerformanceChoice } from './OptionsPerformance.tsx';
import { useOptionsAiNotice } from './options-ai-resource.ts';

const PerformancePane = lazy(() => import('./OptionsPerformance.tsx').then(m => ({ default: memo(m.PerformancePane) })));
const RfqPane = lazy(() => import('./OptionsRfq.tsx').then(m => ({ default: m.RfqPane })));
const IvPane = lazy(() => import('./OptionsIv.tsx').then(m => ({ default: memo(m.IvPane) })));
const AiPane = lazy(() => import('./OptionsAi.tsx').then(m => ({ default: m.OptionsAiPane })));

// The options page follows the workbench Greeks desk (modules/greeks/app/static/index.html and app.js, 2f0593d): the
// page header, five tabs (执行台, 持仓, 组合执行, 收益 in OptionsPerformance.tsx, 组合询价 in OptionsRfq.tsx), the alert strip, then the desk grid — strategy figures, the chain, the
// legs with the expiry payoff, the Greeks of the positions, the execution control and the account health. A trade is
// planned on the server, checked in the confirmation dialog and started with a request id kept until an answer arrives.
// 组合询价 asks for this desk selection (strategy and quantity) and is executed per quote (docs/options.md, G2c).

export const OPTIONS_STATE_PATH = '/api/options/state';
export const OPTIONS_READ_TIMEOUT_MS = 10_000;
const ACTIVE_MS = 1_000;
const IDLE_MS = 5_000;
const MARKET_MS = 10_000;
const WRITE_TIMEOUT_MS = 30_000;
const previewConflict = (error: unknown) => error instanceof ApiError && error.status === 409;
export type OptionsTab = 'desk' | 'positions' | 'orders' | 'performance' | 'rfq' | 'iv' | 'ai';
const TABS: { tab: OptionsTab; href: string; text: string }[] = [
  { tab: 'desk', href: '#/options', text: '执行台' }, { tab: 'positions', href: '#/options/positions', text: '持仓' }, { tab: 'orders', href: '#/options/orders', text: '组合执行' },
  { tab: 'performance', href: '#/options/performance', text: '收益' }, { tab: 'rfq', href: '#/options/rfq', text: '组合询价' }, { tab: 'ai', href: '#/options/ai', text: 'AI 提案' }, { tab: 'iv', href: '#/options/iv', text: 'IV 监控' },
];
const STOP_CONFIRM = '停止只撤未成交委托，已成交部分保留。确认停止？';
const acceptsTask = (answer: TaskAccepted, planId: string) => answer?.planId === planId && /^[0-9a-f]{16}$/.test(answer.taskId)
  && (answer.operation === 'open' || answer.operation === 'close') && Object.hasOwn(STATUS_TEXT, answer.status);
const UNKNOWN_START = '提交结果未知：请求可能已被受理。可以关闭对话框，在交易回执中按原编号查询。';
const LEAVE_UNANSWERED = '上次提交没有收到应答，任务可能已被受理。关闭后请到“组合执行”核对，不要重复开仓。确定关闭？';
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
const fixed = (value: number, digits: number): string => `${value > 0 ? '+' : ''}${value.toFixed(digits)}`;
const GREEK_TEXT: Record<GreekName, (value: number) => string> = {
  delta: value => fixed(value, 4),
  gamma: value => value !== 0 && Math.abs(value) < 0.001 ? `${value > 0 ? '+' : ''}${value.toExponential(2)}` : fixed(value, 6),
  vega: value => fixed(value, 2), theta: value => fixed(value, 2),
};
const usNumberFormats = new Map<number, Intl.NumberFormat>();
const formatUs = (value: number, digits = 0): string => {
  let fmt = usNumberFormats.get(digits);
  if (!fmt) {
    fmt = new Intl.NumberFormat('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
    usNumberFormats.set(digits, fmt);
  }
  return fmt.format(value);
};
const number = (value: number | null | undefined, digits = 2): string => value === null || value === undefined || !Number.isFinite(value) ? '--' : formatUs(value, digits);
const marginLabel = (value: string | null | undefined): string => ({ REGULAR_MARGIN: '常规保证金', PORTFOLIO_MARGIN: '组合保证金', ISOLATED_MARGIN: '逐仓保证金' } as Record<string, string>)[value ?? ''] ?? value ?? 'UTA';

/** A bar whose length is set by an SVG attribute: the page's CSP allows no style attributes. */
function Bar({ ratio, className }: { ratio: number | null; className: string }) {
  const width = ratio === null ? 0 : Math.max(0, Math.min(1, ratio)) * 100;
  return <span className={className} aria-hidden="true"><svg viewBox="0 0 100 1" preserveAspectRatio="none"><rect width={width} height="1" /></svg></span>;
}

function Panel({ className, title, detail, right, children, label }: { className: string; title: ReactNode; detail?: ReactNode; right?: ReactNode; children: ReactNode; label?: string }) {
  const id = useId();
  return <section className={`panel ${className}`} aria-labelledby={label ? undefined : id} aria-label={label}>
    <div className="panel-h"><h2 id={id}>{title}</h2>{detail}{right !== undefined ? <div className="right">{right}</div> : null}</div>
    {children}
  </section>;
}

function quoteCell(row: ChainRow | null, value: (row: ChainRow) => string, className = '') {
  return row ? <td className={className}>{value(row)}</td> : <td className="empty-cell">--</td>;
}
function deltaCell(row: ChainRow | null, side: 'call' | 'put') {
  if (!row) return <td className="empty-cell">--</td>;
  const delta = typeof row.delta === 'number' && Number.isFinite(row.delta) ? row.delta : null;
  return <td className={`delta ${side}`}><span className="delta-value">{delta === null ? '--' : delta.toFixed(3)}</span><Bar className="delta-track" ratio={delta === null ? null : Math.abs(delta)} /></td>;
}
function legCell(
  row: ChainRow | null,
  legs: Map<string, 'Buy' | 'Sell'>,
  manualCustom = false,
  customLegFull = false,
  onQuickToggleLeg?: (row: ChainRow, side: Side) => void,
) {
  if (!manualCustom) {
    const side = row ? legs.get(row.symbol) : undefined;
    return <td className="position">{side ? <span className={`selected-mark ${side.toLowerCase()}`}>{side === 'Sell' ? 'S' : 'B'}</span> : '--'}</td>;
  }
  if (!row) return <td className="empty-cell">--</td>;
  const picked = legs.get(row.symbol);
  return <td className="position">
    <span className="chain-quick-actions">
      <button
        type="button"
        className={`chain-quick-btn buy${picked === 'Buy' ? ' active' : ''}`}
        disabled={!picked && customLegFull}
        title={picked === 'Buy' ? `移除买入 ${row.symbol}` : customLegFull && !picked ? '最多添加 4 条腿' : `添加买入 ${row.symbol}`}
        onClick={() => onQuickToggleLeg?.(row, 'Buy')}
      >买</button>
      <button
        type="button"
        className={`chain-quick-btn sell${picked === 'Sell' ? ' active' : ''}`}
        disabled={!picked && customLegFull}
        title={picked === 'Sell' ? `移除卖出 ${row.symbol}` : customLegFull && !picked ? '最多添加 4 条腿' : `添加卖出 ${row.symbol}`}
        onClick={() => onQuickToggleLeg?.(row, 'Sell')}
      >卖</button>
    </span>
  </td>;
}

interface ChainPanelProps {
  market: OptionsMarket | null;
  marketStatus: 'loading' | 'ready' | 'error' | 'paused' | 'offline';
  marketReadError: string | null;
  expiries: readonly number[];
  viewingExpiry: number | null;
  recommendedExpiry: number | null;
  referenceAt: number | null;
  canReset: boolean;
  onSelectExpiry: (expiry: number | null) => void;
  preview: Pick<Preview, 'expiry' | 'index'> & { legs: readonly { symbol: string; side: Side; optionType: OptionType; strike: number }[] } | null;
  manualCustom?: boolean;
  customLegs?: readonly { symbol: string; side: Side; optionType: OptionType; strike: number | null; expiry: number | null }[];
  onQuickToggleLeg?: (row: ChainRow, side: Side) => void;
}

function ChainPanel({ market, marketStatus, marketReadError, expiries, viewingExpiry, recommendedExpiry, referenceAt, canReset, onSelectExpiry, preview, manualCustom = false, customLegs = [], onQuickToggleLeg }: ChainPanelProps) {
  const [full, setFull] = useState(false);
  const rows = market?.rows ?? [];
  const customLegFull = manualCustom && customLegs.length >= 4;
  const legSummary = useMemo(
    () => (manualCustom
      ? {
        text: customLegs.length ? `已选 ${customLegs.length}/4 腿 · BUY ${customLegs.filter(leg => leg.side === 'Buy').length} · SELL ${customLegs.filter(leg => leg.side === 'Sell').length}` : '自定义组合 · 点「买/卖」加腿',
        sameExpiry: true,
        otherExpiry: false,
      }
      : chainLegSummary(preview?.legs ?? [], preview?.expiry ?? null, viewingExpiry)),
    [manualCustom, customLegs, preview?.legs, preview?.expiry, viewingExpiry],
  );
  const otherExpiry = !manualCustom && viewingExpiry !== null && ((preview !== null && preview.expiry !== viewingExpiry) || (preview === null && recommendedExpiry !== null && recommendedExpiry !== viewingExpiry));
  const activeLegs = useMemo(
    () => (manualCustom
      ? new Map(customLegs.filter(leg => leg.expiry === null || leg.expiry === viewingExpiry || rows.some(row => row.symbol === leg.symbol)).map(leg => [leg.symbol, leg.side] as const))
      : otherExpiry ? new Map<string, 'Buy' | 'Sell'>() : new Map((preview?.legs ?? []).map(leg => [leg.symbol, leg.side] as const))),
    [manualCustom, customLegs, viewingExpiry, rows, otherExpiry, preview?.legs],
  );
  const referenceStrikes = useMemo(
    () => (manualCustom
      ? customLegs.filter(leg => leg.expiry !== viewingExpiry && leg.strike !== null).map(leg => leg.strike!)
      : legSummary.otherExpiry && preview ? preview.legs.map(leg => leg.strike) : []),
    [manualCustom, customLegs, viewingExpiry, legSummary.otherExpiry, preview],
  );
  const strikeRefs = useMemo(
    () => (manualCustom
      ? chainStrikeRefs(customLegs.filter(leg => leg.expiry !== viewingExpiry && leg.strike !== null).map(leg => ({ side: leg.side, optionType: leg.optionType, strike: leg.strike! })))
      : legSummary.otherExpiry && preview ? chainStrikeRefs(preview.legs) : new Map<number, string>()),
    [manualCustom, customLegs, viewingExpiry, legSummary.otherExpiry, preview],
  );
  const lines = useMemo(
    () => chainLines(rows, market?.index ?? null, [...activeLegs.keys()], referenceStrikes),
    [rows, market?.index, activeLegs, referenceStrikes],
  );
  const n = (row: ChainRow, key: 'volume' | 'openInterest' | 'bidSize' | 'askSize' | 'bid' | 'ask' | 'mark') => number(row[key]);
  const selectValue = viewingExpiry !== null && expiries.includes(viewingExpiry) ? String(viewingExpiry) : expiries.length ? String(expiries[0]!) : '';
  const marketError = market?.error ?? marketReadError;
  const indexValue = market?.index ?? preview?.index ?? null;
  const emptyText = marketError ? `期权链读取失败：${marketError}` : marketStatus === 'loading' && expiries.length ? `正在读取 ${utcDate(viewingExpiry)} 期权链…` : '等待合约数据';
  return <section className="panel chain-panel" data-depth={full ? 'full' : 'compact'} data-availability={rows.length ? undefined : 'unavailable'} aria-label="盘口">
    <div className="panel-h">
      <h2>期权链<span className="heading-detail">双侧盘口</span></h2>
      <span className="source-tag">Bybit</span>
      <span className={`expiry-tag${otherExpiry ? ' chain-expiry-other' : ''}`}>
        {otherExpiry ? `仅查看 ${utcDate(viewingExpiry)} · 非下单腿` : `到期 ${utcDate(viewingExpiry)}${!manualCustom && recommendedExpiry !== null && viewingExpiry === recommendedExpiry ? ' · 策略推荐' : ''}`}
      </span>
      <div className="right"><span className="spot-tag">BTC <b>{indexValue ? number(indexValue, 0) : '--'}</b></span></div>
    </div>
    <div className="chain-toolbar">
      <span className="chain-expiry-control">
        <label htmlFor="optionsChainExpiry">到期日</label>
        <select
          id="optionsChainExpiry"
          className="chain-expiry-select"
          aria-label="选择期权链到期日"
          disabled={!expiries.length}
          value={selectValue}
          onChange={event => {
            const next = Number(event.target.value);
            if (!Number.isSafeInteger(next) || next <= 0) return;
            onSelectExpiry(!manualCustom && next === recommendedExpiry ? null : next);
          }}
        >
          {expiries.length ? expiries.map(expiry => (
            <option key={expiry} value={String(expiry)}>
              {formatExpiryOption(expiry, referenceAt, manualCustom ? null : recommendedExpiry)}
            </option>
          )) : <option value="">等待到期日…</option>}
        </select>
        {canReset ? (
          <button type="button" className="chain-reset-btn" onClick={() => onSelectExpiry(null)}>
            {recommendedExpiry !== null ? '切回策略推荐' : '恢复默认跟随'}
          </button>
        ) : null}
      </span>
      <span className="sep" aria-hidden="true" />
      <span>每 <b>10</b> 秒更新</span>
      <span className={`leg-summary${legSummary.otherExpiry ? ' other-expiry' : ''}`}>{legSummary.text}</span>
      <span className="toolbar-right">
        <span className="legend"><i className="legend-buy" />Bid 买价<i className="legend-sell" />Ask 卖价</span>
        <button className="table-toggle" type="button" aria-pressed={full} onClick={() => setFull(value => !value)}>{full ? '精简盘口 ↙' : '完整盘口 ↗'}</button>
      </span>
    </div>
    <div className="chain-wrap" tabIndex={0} role="region" aria-label="双侧期权盘口，可横向滚动">
      <table className="chain-table" aria-label="BTC 期权链">
        <thead><tr><th colSpan={9} className="call-head" scope="colgroup">CALLS <span>看涨期权</span></th><th className="strike-head" scope="col">STRIKE</th><th colSpan={9} className="put-head" scope="colgroup"><span>看跌期权</span> PUTS</th></tr>
          <tr>{['24H VOL', 'OI', 'DELTA', 'BID SIZE', 'BID', 'MARK', 'ASK', 'ASK SIZE', 'LEG', '行权价', 'LEG', 'ASK SIZE', 'ASK', 'MARK', 'BID', 'BID SIZE', 'DELTA', 'OI', '24H VOL'].map((text, index) => <th key={index} scope="col">{text}</th>)}</tr></thead>
        <tbody>{lines.length ? lines.map(line => {
          const refLabel = line.reference ? strikeRefs.get(line.strike) : undefined;
          const rowClass = [line.atm ? 'atm' : '', line.selected ? 'selected' : '', line.reference ? 'ref-strike' : ''].filter(Boolean).join(' ') || undefined;
          return <tr key={line.strike} className={rowClass}>
            {quoteCell(line.call, row => n(row, 'volume'))}{quoteCell(line.call, row => n(row, 'openInterest'))}{deltaCell(line.call, 'call')}{quoteCell(line.call, row => n(row, 'bidSize'))}{quoteCell(line.call, row => n(row, 'bid'), 'bid')}{quoteCell(line.call, row => n(row, 'mark'), 'mark')}{quoteCell(line.call, row => n(row, 'ask'), 'ask')}{quoteCell(line.call, row => n(row, 'askSize'))}{legCell(line.call, activeLegs, manualCustom, customLegFull, onQuickToggleLeg)}
            <td className="strike"><span>{formatUs(line.strike, 0)}</span>{refLabel ? <small className="strike-ref-tag" title={manualCustom ? '已选其他到期日参考行权价' : `策略(${utcDate(preview?.expiry)})参考行权价`}>{manualCustom ? `他期 ${refLabel}` : `策略 ${refLabel}`}</small> : null}</td>
            {legCell(line.put, activeLegs, manualCustom, customLegFull, onQuickToggleLeg)}{quoteCell(line.put, row => n(row, 'askSize'))}{quoteCell(line.put, row => n(row, 'ask'), 'ask')}{quoteCell(line.put, row => n(row, 'mark'), 'mark')}{quoteCell(line.put, row => n(row, 'bid'), 'bid')}{quoteCell(line.put, row => n(row, 'bidSize'))}{deltaCell(line.put, 'put')}{quoteCell(line.put, row => n(row, 'openInterest'))}{quoteCell(line.put, row => n(row, 'volume'))}
          </tr>;
        }) : <tr><td className="empty-cell" colSpan={19}>{emptyText}</td></tr>}</tbody>
      </table>
    </div>
    <div className="chain-foot">
      <span>{rows.length ? `${expiries.length} 个到期日 · ${rows.length} 个合约 · 展示 ${lines.length} 个行权价` : expiries.length ? `共 ${expiries.length} 个可用到期日` : '暂无到期日'}</span>
      <span>
        {manualCustom
          ? <>点击「买 / 卖」快捷添加或移除期权腿（最多 4 腿）<span className="text-divider">·</span> 可切换到期日拼跨期组合</>
          : legSummary.otherExpiry && preview
          ? `当前仅查看 ${utcDate(viewingExpiry)} 盘口 · 策略(${utcDate(preview.expiry)})：${strategyLegsText(preview.legs)}`
          : otherExpiry
            ? `当前仅查看 ${utcDate(viewingExpiry)} 盘口（开仓仍按策略推荐到期日）`
            : <>高亮为策略腿 <span className="text-divider">·</span> B 买入 / S 卖出</>}
        <span className="compact-note"> <span className="text-divider">·</span> 精简盘口隐藏 Vol / OI / Size 列</span>
      </span>
    </div>
  </section>;
}

function PayoffChart({ preview }: { preview: { netCreditUsd: number; legs: readonly { symbol: string; side: Side; optionType: OptionType; strike: number; qty: string }[]; index: number | null; unboundedLoss: boolean } }) {
  const clip = useId();
  const curve = useMemo(() => payoffCurve(preview), [preview]);
  if (!curve) return null;
  const width = 600, height = 220, left = 48, right = 15, top = preview.unboundedLoss ? 40 : 18, bottom = 28;
  const pad = Math.max(50, (curve.max - curve.min) * 0.12), yMin = curve.min - pad, yMax = curve.max + pad;
  const x = (price: number) => left + (price - curve.low) / (curve.high - curve.low) * (width - left - right);
  const y = (pnl: number) => top + (yMax - pnl) / (yMax - yMin) * (height - top - bottom);
  const line = curve.samples.map(point => `${x(point.price).toFixed(1)},${y(point.pnl).toFixed(1)}`).join(' ');
  const zero = y(0), spot = preview.index;
  return <svg className="payoff-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`到期盈亏曲线，非当前持仓浮动盈亏${preview.unboundedLoss ? '。无保护腿，亏损无上限；绘图区仅展示有限价格范围' : ''}`}>
    <defs><clipPath id={clip}><polygon points={`${line} ${x(curve.high).toFixed(1)},${zero.toFixed(1)} ${x(curve.low).toFixed(1)},${zero.toFixed(1)}`} /></clipPath></defs>
    {[0, 1, 2, 3, 4].map(step => { const pnl = yMin + (yMax - yMin) * step / 4; return <g key={step}><line className="grid" x1={left} x2={width - right} y1={y(pnl)} y2={y(pnl)} /><text className="axis" x={5} y={y(pnl) + 3}>{`${pnl >= 0 ? '+' : ''}${formatUs(Math.round(pnl), 0)}`}</text></g>; })}
    <g clipPath={`url(#${clip})`}><rect className="profit-fill" x={left} y={top} width={width - left - right} height={Math.max(0, zero - top)} /><rect className="loss-fill" x={left} y={zero} width={width - left - right} height={Math.max(0, height - bottom - zero)} /></g>
    <line className="zero" x1={left} x2={width - right} y1={zero} y2={zero} />
    <polyline className="curve" points={line} />
    {preview.legs.map(leg => <g key={leg.symbol}><line className="strike" x1={x(leg.strike)} x2={x(leg.strike)} y1={top} y2={height - bottom} /><text className="strike-label" x={x(leg.strike)} y={height - 9}>{formatUs(Math.round(leg.strike), 0)}</text></g>)}
    {spot !== null && spot >= curve.low && spot <= curve.high ? <g><line className="spot" x1={x(spot)} x2={x(spot)} y1={top} y2={height - bottom} /><text className="spot-label" x={x(spot)} y={11}>BTC {formatUs(Math.round(spot), 0)}</text></g> : null}
  </svg>;
}

const CUSTOM_RISK_LABEL: Record<CustomPreview['riskType'], string> = {
  defined: '限定风险',
  calendar_covered: '跨期时间覆盖',
  naked_short: '含裸卖腿',
};

function StrategyPanel({
  strategy,
  preview,
  customPreview,
  warnings,
  problem,
}: {
  strategy: DeskStrategyMode;
  preview: Preview | null;
  customPreview: CustomPreview | null;
  warnings: readonly string[];
  problem: string | null;
}) {
  const customStats = useMemo(() => {
    if (!customPreview || customPreview.crossExpiry) return { curve: null, current: null };
    return {
      curve: payoffCurve(customPreview),
      current: customPreview.index !== null ? payoffAt(customPreview.index, customPreview) : null,
    };
  }, [customPreview]);
  const presetStats = useMemo(() => ({
    curve: preview ? payoffCurve(preview) : null,
    current: preview && preview.index !== null ? payoffAt(preview.index, preview) : null,
  }), [preview]);
  if (strategy === 'manual_custom') {
    const { curve, current } = customStats;
    const expiryLabel = customPreview
      ? customPreview.crossExpiry
        ? `跨到期日 ${utcDate(customPreview.expiry)} ~ ${utcDate(customPreview.maxExpiry)}`
        : `到期 ${utcDate(customPreview.expiry)}`
      : '';
    return <Panel
      className="strategy-panel"
      title="组合结构"
      detail={<span className="muted">{customPreview ? `自定义组合 · ${CUSTOM_RISK_LABEL[customPreview.riskType]} · ${expiryLabel}` : '自定义组合 · 1–4 腿'}</span>}
      right={customPreview?.crossExpiry ? '跨到期日保守风险估算 · USD' : '到期盈亏曲线按当前报价估算 · USD'}
    >
      {customPreview ? <>
        <div className="strategy-body">
          <div className="legs"><table className="legs-table" aria-label="策略腿"><thead><tr><th scope="col">腿</th><th scope="col">合约</th><th scope="col" className="r">Δ</th><th scope="col" className="r">标记 / 盘口</th><th scope="col" className="r">预估费 / 封顶</th></tr></thead>
            <tbody>{customPreview.legs.map(leg => <tr key={leg.symbol}>
              <td><span className={`leg-mark ${leg.side.toLowerCase()}`} title={`${leg.side === 'Sell' ? '卖出' : '买入'} ${leg.optionType}`}>{leg.side === 'Sell' ? 'S' : 'B'} {leg.optionType[0]}</span></td>
              <td className="leg-symbol">{leg.symbol}<small>{leg.side === 'Sell' ? '卖出' : '买入'} {leg.optionType} · {quantityText(leg.qty)} BTC · {utcDate(leg.expiry)}</small></td>
              <td className="r">{leg.delta === null ? '--' : leg.delta.toFixed(3)}</td>
              <td className="r">{money(leg.mark)} <small>{leg.side === 'Buy' ? `B ${number(leg.bid, 0)}` : `A ${number(leg.ask, 0)}`}</small></td>
              <td className="r">{money(leg.estimatedFeeUsd)} / {money(leg.feeCapUsd)}</td>
            </tr>)}</tbody></table></div>
          <div className="payoff">
            {!customPreview.crossExpiry ? <div className="payoff-chart-wrap"><PayoffChart preview={customPreview} />{customPreview.unboundedLoss ? <p className="payoff-risk">亏损无上限 · 图中仅展示有限价格范围，曲线边缘不是亏损上限。</p> : null}</div>
              : <div className="custom-cross-note"><strong>跨到期日组合 · 不画单一到期盈亏曲线</strong><p>{customPreview.riskType === 'calendar_covered' ? '保守最大亏损按近月到期同步结清远月口径估算；近月交割后若继续持有远月，仍受后续波动率与路径影响。' : '各腿到期日不同，近月腿先到期退役后远月腿继续跟踪。'}</p></div>}
          </div>
        </div>
        <div className="custom-preview-greeks" aria-label="自定义组合 Greeks 与永续摘要">
          <span>组合 Greeks：Δ <b>{customPreview.greeks.delta === null ? '—' : fixed(customPreview.greeks.delta, 4)}</b> · Γ <b>{customPreview.greeks.gamma === null ? '—' : fixed(customPreview.greeks.gamma, 5)}</b> · ν <b>{customPreview.greeks.vega === null ? '—' : fixed(customPreview.greeks.vega, 2)}</b> · Θ <b>{customPreview.greeks.theta === null ? '—' : fixed(customPreview.greeks.theta, 2)}</b></span>
          {customPreview.hedge ? <span className="custom-hedge-badge">同步 BTC 永续：{customPreview.hedge.side === 'Buy' ? '买入开多' : '卖出开空'} {quantityText(customPreview.hedge.qty)} BTCUSDT（按期权实成比例缩放）</span> : null}
        </div>
        <div className="payoff-stats">
          {!customPreview.crossExpiry ? <>
            <div className="payoff-stat"><span>现价对应到期盈亏</span><strong className={current !== null && current >= 0 ? 'profit' : 'loss'}>{money(current)}</strong></div>
            <div className="payoff-stat"><span>最大收益</span><strong className="profit">{customPreview.maxProfitUsd === null ? '无上限' : money(customPreview.maxProfitUsd)}</strong></div>
            <div className="payoff-stat"><span>保守最大亏损</span><strong className="loss">{customPreview.unboundedLoss ? '无上限' : money(customPreview.maxLossUsd)}</strong></div>
            <div className="payoff-stat"><span>盈亏平衡</span><strong>{curve?.breakevens.length ? curve.breakevens.map(point => formatUs(Math.round(point), 0)).join(' / ') : '--'}</strong></div>
          </> : <>
            <div className="payoff-stat"><span>净权利金（按标记）</span><strong className={customPreview.netCreditUsd >= 0 ? 'profit' : 'loss'}>{signedMoney(customPreview.netCreditUsd)}</strong></div>
            <div className="payoff-stat"><span>预估成交净额（含费）</span><strong className={customPreview.estimatedNetUsd >= 0 ? 'profit' : 'loss'}>{signedMoney(customPreview.estimatedNetUsd)}</strong></div>
            <div className="payoff-stat"><span>保守最大亏损</span><strong className="loss">{customPreview.unboundedLoss ? '无上限' : money(customPreview.maxLossUsd)}</strong></div>
            <div className="payoff-stat"><span>预估保证金</span><strong>{money(customPreview.estimatedMarginUsd)}</strong></div>
          </>}
        </div>
        {warnings.length ? <p className="panel-f custom-warnings">{warnings.join('；')}</p> : null}
        {problem ? <p className="panel-f loss" role="status">{problem}</p> : null}
      </> : <div className="strategy-empty">{problem ?? '请从右方编辑区导入策略 JSON、手动添加腿，或在上方期权链点击「买 / 卖」加腿'}</div>}
    </Panel>;
  }
  const { curve, current } = presetStats;
  return <Panel className="strategy-panel" title="组合结构" detail={<span className="muted">{preview?.mode === 'trend_m50' ? `均线择边 · 卖出 ${preview.legs[0]?.optionType ?? ''}` : preview?.mode === 'short_strangle' ? '双侧卖出 · 无保护腿' : '双侧卖出 · 远端保护'}{preview?.expiry ? ` · 到期 ${utcDate(preview.expiry)}` : ''}</span>} right="到期盈亏曲线按当前报价估算 · USD">
    {preview ? <>
      <div className="strategy-body">
        <div className="legs"><table className="legs-table" aria-label="策略腿"><thead><tr><th scope="col">腿</th><th scope="col">合约</th><th scope="col" className="r">Δ / 目标</th><th scope="col" className="r">标记价</th><th scope="col" className="r">预估费 / 封顶</th></tr></thead>
          <tbody>{preview.legs.map(leg => <tr key={leg.symbol}><td><span className={`leg-mark ${leg.side.toLowerCase()}`} title={`${leg.side === 'Sell' ? '卖出' : '买入'} ${leg.optionType}`}>{leg.side === 'Sell' ? 'S' : 'B'} {leg.optionType[0]}</span></td><td className="leg-symbol">{leg.symbol}<small>{leg.side === 'Sell' ? '卖出' : '买入'} {leg.optionType} · {quantityText(leg.qty)} BTC</small></td><td className="r">{leg.delta.toFixed(3)} / {leg.targetDelta.toFixed(2)}</td><td className="r">{money(leg.mark)}</td><td className="r">{money(leg.estimatedFeeUsd)} / {money(leg.feeCapUsd)}</td></tr>)}</tbody></table></div>
        <div className="payoff"><div className="payoff-chart-wrap"><PayoffChart preview={preview} />{preview.unboundedLoss ? <p className="payoff-risk">亏损无上限 · 图中仅展示有限价格范围，曲线边缘不是亏损上限。</p> : null}</div></div>
      </div>
      <div className="payoff-stats">
        <div className="payoff-stat"><span>现价对应到期盈亏</span><strong className={current !== null && current >= 0 ? 'profit' : 'loss'}>{money(current)}</strong></div>
        <div className="payoff-stat"><span>最大收益</span><strong className="profit">{money(preview.maxProfitUsd)}</strong></div>
        <div className="payoff-stat"><span>最大亏损</span><strong className="loss">{preview.unboundedLoss ? '无上限' : money(preview.maxLossUsd)}</strong></div>
        <div className="payoff-stat"><span>盈亏平衡</span><strong>{curve?.breakevens.length ? curve.breakevens.map(point => Math.round(point).toLocaleString('en-US')).join(' / ') : '--'}</strong></div>
      </div>
      {problem ? <p className="panel-f loss" role="status">{problem}</p> : null}
    </> : <div className="strategy-empty">{problem ?? '等待可用策略'}</div>}
  </Panel>;
}

function GreeksPanel({ state }: { state: OptionsState | null }) {
  const summary = state?.greeks ?? null;
  const missing = [...new Set(Object.values(summary?.missing ?? {}).flat())];
  const status = summary === null ? '等待同步' : summary.status === 'empty' ? summary.positionsAvailable ? '暂无持仓' : '持仓暂不可用'
    : summary.status === 'unavailable' ? summary.positionsAvailable ? '期权行情 Greeks 暂不可用' : '持仓暂不可用'
    : summary.status === 'partial' ? `${missing.length} 个合约缺少部分 Greeks` : `${summary.positionCount} 笔持仓${summary.marketAt ? ` · 行情 ${utcTime(summary.marketAt).slice(6)} UTC` : ''}`;
  const stale = summary?.stale === true && summary.status !== 'empty';
  const names: [GreekName, string][] = [['delta', 'Delta · BTC'], ['gamma', 'Gamma · BTC / USD'], ['vega', 'Vega · USD / 1% IV'], ['theta', 'Theta · USD / 天']];
  return <section className="panel greeks-panel" data-state={summary?.status ?? 'loading'} data-stale={String(stale)} aria-label="持仓 Greeks 汇总">
    <div className="panel-h"><h2>持仓 Greeks 汇总</h2><span className="muted">按当前持仓数量与 Bybit 期权行情聚合</span><div className="right" id="greeksStatus">{stale ? `${status} · 旧` : status}</div></div>
    <div className="pstat">{names.map(([name, label]) => { const value = summary?.totals[name]; const known = typeof value === 'number' && Number.isFinite(value); return <div key={name}><span>{label}</span><b className={`num${known ? '' : ' miss'}`}>{known ? GREEK_TEXT[name](value) : '—'}</b></div>; })}</div>
    <p className="panel-f">买入为正、卖出为负，按持仓数量（BTC）乘以交易所每张合约的 Greek 求和；任一持仓缺少某项 Greek 时该项显示 —，不按 0 计入。</p>
  </section>;
}

function HealthPanel({ state }: { state: OptionsState | null }) {
  const health = state?.health ?? null;
  const rate = (value: number | null | undefined) => typeof value === 'number' && Number.isFinite(value) ? value : null;
  const im = rate(health?.initialMarginRate), mm = rate(health?.maintenanceMarginRate);
  const pm = health?.portfolioMargin ?? null;
  const increment = (value: number | null) => value === null ? '—' : `${value >= 0 ? '+' : ''}${money(value)}`;
  return <section className="health panel" aria-label="账户保证金健康度">
    <div className="panel-h"><h2>账户保证金健康度</h2><span className="source-tag">{health?.available ? `Bybit ${state?.account ?? ''}` : '未连接账户'}</span></div>
    {!health?.available ? <div className="health-unavailable">{health?.message ? `账户读取失败：${health.message}` : '连接账户后，将显示余额、保证金和风险指标。'}</div> : <div className="health-content">
      <div className="health-values"><div className="balance-featured"><span>可用余额</span><strong>{number(health.availableBalanceUsd)}</strong><small>USD</small></div><div><span>保证金余额</span><strong>{number(health.marginBalanceUsd)}</strong><small>USD</small></div><div><span>总权益</span><strong>{number(health.totalEquityUsd)}</strong><small>USD</small></div></div>
      <div className="health-metric"><div><span>初始保证金率</span><b>{im === null ? '—' : `${(im * 100).toFixed(2)}%`}</b></div><Bar className="progress" ratio={im} /></div>
      <div className="health-metric"><div><span>维护保证金率</span><b>{mm === null ? '—' : `${(mm * 100).toFixed(2)}%`}</b></div><Bar className="progress danger" ratio={mm} /></div>
      <div className="health-account-mode"><span>账户模式</span><strong>{marginLabel(health.marginMode)}</strong></div>
      {health.marginMode === 'PORTFOLIO_MARGIN' ? <details className="disclosure"><summary>真实 PM 明细 · 8 项</summary><div className="pm-details">{pm ? <>
        <div><span>真实账户 IM</span><strong>{money(pm.accountIm)}</strong></div><div><span>真实账户 MM</span><strong>{money(pm.accountMm)}</strong></div>
        <div><span>BTC 风险单元 IM</span><strong>{money(pm.assetIm)}</strong></div><div><span>BTC 风险单元 MM</span><strong>{money(pm.assetMm)}</strong></div>
        <div><span>本次开仓 IM 增量</span><strong className={pm.incrementalImUsd === null ? 'muted' : pm.incrementalImUsd > 0 ? 'loss' : 'profit'}>{increment(pm.incrementalImUsd)}</strong></div>
        <div><span>本次开仓 MM 增量</span><strong className={pm.incrementalMmUsd === null ? 'muted' : pm.incrementalMmUsd > 0 ? 'loss' : 'profit'}>{increment(pm.incrementalMmUsd)}</strong></div>
        <div><span>Contingency</span><strong>{money(pm.contingency)}</strong></div>
        <div><span>最大压力场景</span><strong>{pm.maxLossPriceMove === null ? '—' : `价格 ${(pm.maxLossPriceMove * 100).toFixed(0)}% · IV ${pm.maxLossIvShock === null ? '—' : `${(pm.maxLossIvShock * 100).toFixed(0)}%`}`}</strong></div>
      </> : <div className="pm-message">真实 PM 明细不可用：{health.portfolioMarginMessage ?? '等待 Bybit 返回'}</div>}</div></details> : null}
    </div>}
  </section>;
}

function ActiveElapsed({ acceptedAt }: { acceptedAt: number }) {
  const now = useCoarseNow(1_000);
  const elapsed = Math.max(0, Math.floor((now - acceptedAt) / 1000));
  return <span>耗时 {Math.floor(elapsed / 60)}分 {elapsed % 60}秒</span>;
}

function TaskCard({ task, state, stopping, onStop }: { task: Task; state: OptionsState; stopping: boolean; onStop: (task: Task) => void }) {
  const summary = useMemo(() => taskSummary(task, state.orders, state.executions), [task, state.orders, state.executions]);
  const active = isActive(task);
  const finishedElapsed = task.finishedAt !== null ? Math.max(0, Math.floor((task.finishedAt - task.acceptedAt) / 1000)) : null;
  const amount = (value: number) => summary.amountsComplete ? signedMoney(value, summary.currency ?? 'USDT') : '待核对';
  const stopped = task.stopRequested || task.status === 'stopping';
  const unknown = summary.legs.some(leg => leg.unknown);
  const message = task.error ?? (task.netBlocked ? '净价限制已触发，未成交委托已停止。' : task.riskBlocked ? '组合风险超出上限，未成交委托已停止。' : null);
  return <article className="execution-card" data-active={String(active)}>
    <div className="execution-card-head"><div><h3>{task.scheduled ? <span className="lock-badge scheduled-tag">定时</span> : null}{task.aiProposalId ? <span className="lock-badge scheduled-tag" title={`来自 AI 提案 ${task.aiProposalId}`}>AI 提案</span> : null}{task.execution === 'taker' ? <span className="lock-badge scheduled-tag" title="确认时选了对手价立即成交：每腿一张 IOC">对手价</span> : null}{task.rfq ? <span className="lock-badge scheduled-tag" title={`询价 ${task.rfq.rfqId} · 报价 ${task.rfq.quoteId}`}>询价 · {task.rfq.deskCode || '做市商'}</span> : null}{task.type === 'close' ? '平仓组合' : '开仓组合'} · {strategyName(task.mode)}</h3><span className="execution-status">{STATUS_TEXT[task.status]}{unknown ? ' · 成交待核对' : ''}</span></div>
      {finishedElapsed === null ? <ActiveElapsed acceptedAt={task.acceptedAt} /> : <span>耗时 {Math.floor(finishedElapsed / 60)}分 {finishedElapsed % 60}秒</span>}
      {active ? <button type="button" className="button stop-execution" disabled={stopped || stopping} onClick={() => onStop(task)}>{stopped ? '已请求停止 · 等待终态' : stopping ? '停止请求待核对…' : '停止执行'}</button> : null}</div>
    <div className="execution-progress"><span>{summary.ratio === null ? `共 ${summary.totalLegs} 腿` : `完成 ${summary.completedLegs} / ${summary.totalLegs} 腿`}</span><span>{summary.ratio === null ? '进度待核对' : `${Math.round(summary.ratio * 100)}%`}</span><progress max={1} value={summary.ratio ?? undefined} aria-label="组合成交进度" /></div>
    <div className="execution-amounts"><div><span>累计成交净额（未扣费）</span><strong>{amount(summary.gross)}</strong></div><div><span>手续费</span><strong>{amount(-summary.fee)}</strong></div><div><span>累计成交净额（含费）</span><strong>{amount(summary.net)}</strong></div></div>
    {message ? <p className="execution-caveat">{message}</p> : null}
    {!summary.amountsComplete ? <p className="execution-caveat">金额与费用待核对，缺失数据未计作零。</p> : null}
    {active || summary.completedLegs !== summary.totalLegs ? <p className="execution-caveat">分腿尚未全部完成时，净价限制不代表已实现净额。停止仅撤未成交委托，已成交部分保留。</p> : null}
    <div className="execution-legs">{summary.legs.map(leg => <div className="execution-leg" key={leg.symbol}>
      <div><strong>{leg.symbol}</strong><span>{leg.side === 'Sell' ? '卖出' : '买入'}</span></div>
      <div className="execution-leg-quantity"><span>已成 <b>{quantityText(leg.filled)}</b></span><span>目标 <b>{quantityText(leg.target)}</b></span><span>剩余 <b>{quantityText(leg.remaining)}</b> BTC</span><span className={leg.unknown ? 'loss' : leg.complete ? 'profit' : 'muted'}>{leg.unknown ? '待核对' : leg.complete ? '已完成' : '未完成'}</span></div>
      <details><summary>委托详情 · {leg.orders.length} 笔</summary><div className="orders-table-wrap"><table className="orders-table" aria-label="本腿委托明细"><tbody>{leg.orders.map(order => { const phase = orderState(order, task); return <tr key={order.link}>
        <td data-label="合约 / 订单标识" className="order-contract"><strong>{order.symbol}</strong><small>关联 {order.link}</small><small>交易所 {order.orderId || '--'}</small></td>
        <td data-label="执行"><div className="order-operation">{task.type === 'close' ? '平仓' : '开仓'} <span>{order.kind === 'ioc' ? 'IOC' : order.kind === 'rfq' ? 'RFQ' : 'BBO'}</span></div><span className={`order-side ${order.side === 'Buy' ? 'buy' : 'sell'}`}>{order.side === 'Buy' ? '买入' : '卖出'}</span></td>
        <td data-label="价格 · USD"><div className="order-values"><span><small>最近</small><b>{order.price ?? '--'}</b></span></div></td>
        <td data-label="数量 · BTC"><div className="order-values"><span><small>委托</small><b>{quantityText(order.qty)}</b></span><span><small>累计成交</small><b>{quantityText(order.filledQty)}</b></span></div></td>
        <td data-label="状态阶段"><span className="order-phase" data-tone={phase.tone}>{phase.label}</span>{order.message ? <small className="order-exchange-status">{order.message}</small> : null}</td>
        <td data-label="时间 · UTC"><div className="order-values order-times"><span><small>更新</small><b>{utcTime(order.updatedAt)}</b></span><span><small>创建</small><b>{utcTime(order.createdAt)}</b></span></div></td>
      </tr>; })}</tbody></table></div></details>
    </div>)}{task.hedge ? (() => { const line = hedgeTaskLine(task.hedge); return <div className="execution-leg execution-hedge">
      <div><strong>{task.hedge.symbol} 永续</strong><span>{task.hedge.side === 'Buy' ? '买入开多' : '卖出开空'}</span></div>
      <div className="execution-leg-quantity"><span>{line.detail}</span><span className={line.tone}>{line.label}</span></div>
      {task.hedge.message ? <p className="execution-caveat">{task.hedge.message}</p> : null}
      {task.hedge.orderQty !== null ? <small className="muted">关联 {task.hedge.link} · 交易所 {task.hedge.orderId || '--'}</small> : null}
    </div>; })() : null}</div>
    <details className="execution-identifiers"><summary>执行标识与时间</summary><p>任务 {task.id}<br />请求 {task.requestId}<br />方案 {task.planId}<br />创建 {utcTime(task.acceptedAt)} UTC{task.finishedAt ? <><br />结束 {utcTime(task.finishedAt)} UTC</> : null}</p></details>
  </article>;
}

/** pending: the last start's answer was lost; re-sending the same request id only asks the service, so expiry does not lock it. */
function PlanDialog({ plan, error, sending, pending, fallback, trackedGroupCount = 0, onClose, onSubmit }: { plan: Plan | null; error: string | null; sending: boolean; pending: boolean; fallback: boolean; trackedGroupCount?: number; onClose: () => void; onSubmit: (limit: string, taker: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [limit, setLimit] = useState('');
  const [taker, setTaker] = useState(false);
  // Bind confirmation to the exact planId so switching plans is unconfirmed on the very same render frame.
  const [confirmedPlanId, setConfirmedPlanId] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  // Counted from when the plan arrived over the server's own lifetime (expiresAt − createdAt, both server clock), so a
  // browser clock that is off does not expire a fresh plan; the server still refuses a late start.
  const [deadline, setDeadline] = useState(0);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (plan && !element.open) element.showModal();
    if (!plan && element.open) element.close();
  }, [plan]);
  useEffect(() => {
    if (!plan) { setConfirmedPlanId(null); return; }
    setLimit(formatPlanLimit(planLimit(plan), plan.operation));
    setTaker(false);
    setConfirmedPlanId(null);
    setDeadline(Date.now() + Math.max(0, plan.expiresAt - plan.createdAt));
    setNow(Date.now());
    return startCoarseClock(1_000, setNow);
  }, [plan]);
  const closing = plan?.operation === 'close';
  const left = plan ? Math.max(0, Math.ceil((deadline - now) / 1000)) : 0;
  const expired = left <= 0 && !pending;
  const confirmed = plan !== null && !expired && confirmedPlanId === plan.planId;
  useEffect(() => { if (plan && expired && confirmedPlanId === plan.planId) setConfirmedPlanId(null); }, [plan, expired, confirmedPlanId]);
  const takerOn = plan !== null && takerAvailable(plan) && taker;
  const figures = plan ? planFigures(plan, takerOn) : null;
  // Switching the execution changes the prices and the default limit: the confirmation must be ticked again.
  const chooseTaker = (on: boolean) => { if (!plan) return; setTaker(on); setLimit(formatPlanLimit(planLimit(plan, on), plan.operation)); setConfirmedPlanId(null); };
  return <dialog ref={dialog} className="trade-dialog" aria-labelledby="planTitle" onCancel={event => { event.preventDefault(); onClose(); }}>
    {plan ? <>
      <div className="dialog-head"><div><div className="kicker">确认固定交易方案</div><h2 id="planTitle">{closing ? '核对平仓方案' : '核对开仓方案'}</h2></div><button className="link-button" type="button" onClick={onClose}>关闭</button></div>
      <p className="plan-environment">主网实盘 · {closing ? (plan.closeGroupId ? `平仓组合 #${plan.closeGroupId}（${strategyName(plan.mode)}）· 实际剩余数量` : '跟踪持仓的实际剩余数量') : strategyName(plan.mode)}{plan.proposalId ? ` · 提案 #${plan.proposalId}` : ''}{plan.crossExpiry ? ' · 跨到期日' : ''}{!closing && isCustomMode(plan.mode) && trackedGroupCount > 0 ? ` · 新增并发持仓（当前已有 ${trackedGroupCount} 组）` : ''}</p>
      <p className="plan-expiry" role="timer" aria-live="off">{left > 0 ? `方案 ${left} 秒后过期，过期后须重新核对` : pending ? '方案已过期；上次提交结果未知，仍可点确认用同一请求编号核对' : '方案已过期，请关闭后重新核对'}</p>
      <div className="plan-legs">{plan.legs.map(leg => <div className="plan-leg" key={leg.symbol}><strong>{leg.symbol}</strong><span className={`order-side ${leg.side === 'Buy' ? 'buy' : 'sell'}`}>{leg.side === 'Buy' ? '买入' : '卖出'}</span><span>数量 {quantityText(leg.qty)} BTC</span><small>到期 {utcTime(leg.expiry)} UTC · 行权价 {formatUs(leg.strike, 0)} · {leg.optionType}</small><small>{takerOn ? '对手价' : '参考价'} {number(figures!.price(leg.symbol, leg.referencePrice))} USD</small></div>)}{plan.hedge ? (() => { const lines = hedgePlanLines(plan.hedge); return <div className="plan-leg plan-hedge"><strong>{plan.hedge.symbol} 永续</strong><span className={`order-side${Number(plan.hedge.orderQty) > 0 ? plan.hedge.side === 'Buy' ? ' buy' : ' sell' : ''}`}>{lines.order}</span><small>{lines.detail}</small>{lines.note ? <small className="loss">{lines.note}</small> : null}</div>; })() : null}</div>
      <div className="plan-amounts"><div><span>预估成交净额（未扣费）</span><strong>{signedMoney(figures!.grossUsd)}</strong></div><div><span>预估手续费</span><strong>{money(figures!.feeUsd)}</strong></div><div><span>预估成交净额（含费）</span><strong>{signedMoney(figures!.netUsd)}</strong></div><div><span>预估保证金{takerOn ? '（按被动价）' : ''}</span><strong>{money(plan.estimatedMarginUsd)}</strong></div>{!closing && isCustomMode(plan.mode) ? <div><span>保守最大亏损{takerOn ? '（按被动价）' : ''}</span><strong className="loss">{plan.unboundedLoss ? '无上限' : money(plan.maxLossUsd ?? null)}</strong></div> : null}</div>
      {takerAvailable(plan) ? <label className="confirm plan-taker"><input id="planTaker" type="checkbox" checked={takerOn} disabled={pending || sending} onChange={event => chooseTaker(event.target.checked)} /><span>对手价立即成交：每腿只发一张 IOC 限价单（买入按卖一、卖出按买一），不挂单等待；没成交的部分自动撤销、不补单。</span></label> : null}
      <label id="planNetLabel" htmlFor="planNetLimit">{closing ? '最多接受的平仓净支出（含预估手续费）· USD' : '最低接受的开仓净收入（扣预估手续费，负数表示最多净支出）· USD'}</label>
      <input id="planNetLimit" type="text" autoComplete="off" value={limit} readOnly={pending} onChange={event => setLimit(event.target.value)} aria-describedby="planRisk planError" />
      <p id="planRisk" className="execution-caveat">{plan.unboundedLoss && !closing ? '无保护腿，亏损无上限。' : plan.riskType === 'naked_short' && !closing ? '含未对冲卖出腿，按保证金上限控制风险。' : ''}{plan.crossExpiry && !closing ? (plan.riskType === 'calendar_covered' ? '跨到期日组合：保守最大亏损按近月到期同步结清远月口径估算；近月交割退役后若继续持有远月，仍存在二次波动路径风险；整组不纳入单一到期日综合曲线。' : '跨到期日组合：近月腿先到期退役后，远月腿继续跟踪且可手动平仓，整组不纳入单一到期日综合曲线。') : ''}{takerOn ? `已选对手价立即成交：以上价格与金额按当前卖一 / 买一估算，比被动挂单${plan.taker!.estimatedNetUsd < plan.estimatedNetUsd ? `少 ${money(plan.estimatedNetUsd - plan.taker!.estimatedNetUsd)}` : '没有更差'}，保证金与最大亏损仍是被动价口径的估算（对手价下净收入更少，实际亏损上限相应更大，服务端按对手价核对上限）；发单时盘口变差、超出下面的限制就不下单（此时买入腿可能已经成交）。${plan.taker!.thin.length ? `第一档数量不足计划数量：${plan.taker!.thin.join('、')}；提交时仍不足会被拒绝、不下单。` : ''}某腿只成交一部分时任务以部分成交结束，需自行处理。` : ''}各腿分别执行（先买后卖）；净价限制不等于部分成交时已实现的净额。停止仅撤未成交委托，已成交部分保留。{closing ? '净支出为负数表示平仓应取得净收入。' : figures!.netUsd < 0 ? '当前为净支出组合：最低净收入填负数（如 -1500 表示最多净支出 1500 USD）。' : ''}{!closing && fallback && !takerOn ? 'IOC 兜底已打开：超时未成交的腿会按对手价补发一次 IOC，价格仍受上面的最低净收入限制。' : ''}{plan.hedge ? 'BTC 永续在期权腿结束后下一张对手价 IOC 限价单：数量按期权实际成交量比例及届时的持仓重新计算，不受净价限制和保证金上限约束；没成交的部分不重发，平仓时永续不会自动平。' : ''}</p>
      <p id="planError" className="loss" role="status">{error ?? ''}</p>
      <label className="confirm"><input type="checkbox" checked={confirmed} disabled={expired} onChange={event => setConfirmedPlanId(event.target.checked && plan ? plan.planId : null)} /><span>{closing ? '我确认按以上合约、方向和实际剩余数量平仓。' : `我确认以上固定合约、方向、数量与净价限制${plan.unboundedLoss ? '，并了解无保护腿、亏损无上限' : plan.riskType === 'naked_short' ? '，并了解含未对冲卖出腿的组合风险' : plan.riskType === 'calendar_covered' ? '，并了解跨到期日路径风险' : '及组合风险'}${plan.hedge ? '，以及同时下的 BTC 永续单' : ''}。`}</span></label>
      <button className="button primary" type="button" disabled={!confirmed || sending || expired} data-busy={sending ? '' : undefined} onClick={() => onSubmit(limit, takerOn)}>{sending ? '提交中…' : `确认并${closing ? '平仓' : '开仓'}`}</button>
    </> : null}
  </dialog>;
}

interface CustomLegDraft {
  key: string;
  symbol: string;
  side: Side;
  qty: string;
  expiry: number | null;
  strike: number | null;
  optionType: OptionType;
}

let customLegSeq = 0;
const nextCustomLegKey = () => `leg-${++customLegSeq}`;

function matchesCustomSelection(leg: CustomLegDraft): boolean {
  const meta = parseOptionSymbolMeta(leg.symbol);
  return meta !== null && leg.expiry !== null && meta.expiryMs === leg.expiry
    && meta.optionType === leg.optionType && meta.strike === leg.strike;
}

function draftFromSymbol(symbol: string, side: Side, qty: string, expiryOverride?: number | null): CustomLegDraft {
  const clean = symbol.trim().toUpperCase();
  const meta = parseOptionSymbolMeta(clean);
  return {
    key: nextCustomLegKey(),
    symbol: clean,
    side,
    qty,
    expiry: expiryOverride ?? meta?.expiryMs ?? null,
    strike: meta?.strike ?? null,
    optionType: meta?.optionType ?? 'Put',
  };
}

export function OptionsPage({ tab, hasDesk, hasIv, onExpired }: { tab: OptionsTab; hasDesk?: boolean | null; hasIv?: boolean | null; onExpired: () => void }) {
  // While /api/shell is still loading (null), do not poll Bybit /api/options/* so IV-only deployments emit zero 404s.
  const shellPending = hasDesk === null;
  const deskEnabled = hasDesk === undefined ? true : hasDesk === true;
  const ivEnabled = hasIv === undefined ? true : hasIv === true;
  const activeTab: OptionsTab = shellPending ? (tab === 'iv' ? 'iv' : 'desk') : !deskEnabled && ivEnabled ? 'iv' : tab === 'iv' && !ivEnabled ? 'desk' : tab;
  const visibleTabs = shellPending ? (tab === 'iv' ? TABS.filter(item => item.tab === 'iv') : []) : TABS.filter(item => item.tab === 'iv' ? ivEnabled : deskEnabled);
  // The same read as the navigation's dot (App.tsx), shared by path: the AI tab is marked while a proposal differs from the holdings.
  const aiNotice = useOptionsAiNotice(!shellPending && deskEnabled, onExpired);
  const paneRefresh = useRef<(() => Promise<void>) | null>(null);
  const [mode, setMode] = useState<DeskStrategyMode | null>(null);
  const [preset, setPreset] = useState<string>('');
  const [custom, setCustom] = useState('');
  const [riskChecked, setRiskChecked] = useState(false);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  // The plan whose start got no answer: it may have been accepted, so leaving it asks first.
  const [unanswered, setUnanswered] = useState<string | null>(null);
  const [preparing, setPreparing] = useState<'open' | 'close' | null>(null);
  const [notice, setNotice] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const [stops, setStops] = useState<Set<string>>(() => new Set());
  const [performanceChoice, setPerformanceChoice] = useState<PerformanceChoice>(() => ({ currency: null, expanded: new Set() }));
  const [toggling, setToggling] = useState(false);
  const [selectedCloseGroup, setSelectedCloseGroup] = useState('');
  // M50: the BTC perpetual beside the opening, off unless picked; 'custom' takes the typed percentage.
  const [hedgePreset, setHedgePreset] = useState<string>('off');
  const [hedgeCustom, setHedgeCustom] = useState('100');
  // manual_custom: pasted JSON, 1-4 editable legs, cached rows by expiry, and optional fixed-target perpetual.
  const [customJsonText, setCustomJsonText] = useState('');
  const [customImportNotice, setCustomImportNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [customLegs, setCustomLegs] = useState<CustomLegDraft[]>([]);
  const [customHedgeSide, setCustomHedgeSide] = useState<'off' | Side>('off');
  const [customHedgeQty, setCustomHedgeQty] = useState('');
  const [rowsByExpiry, setRowsByExpiry] = useState<Record<number, ChainRow[]>>({});
  const [expiryRowErrors, setExpiryRowErrors] = useState<Record<number, string>>({});
  const fetchingExpiriesRef = useRef<Set<number>>(new Set());
  const [customPreviewState, setCustomPreviewState] = useState<{ key: string; data: CustomPreviewView | null; error: string | null; loading: boolean }>({ key: '', data: null, error: null, loading: false });
  const customPreviewSeq = useRef(0);
  const dialog = useDialogGuard();
  const sendingRef = useRef(false);
  sendingRef.current = sending;
  const togglingRef = useRef(false);
  togglingRef.current = toggling;
  const stopsRef = useRef(stops);
  stopsRef.current = stops;
  const planRef = useRef(plan);
  planRef.current = plan;
  const busyRef = useRef(false);
  const state = useLiveResource<OptionsState>(OPTIONS_STATE_PATH, { intervalMs: busyRef.current ? ACTIVE_MS : IDLE_MS, timeoutMs: OPTIONS_READ_TIMEOUT_MS, onExpired, enabled: deskEnabled });
  const data = state.data;
  busyRef.current = data?.busy === true;
  const strategy: DeskStrategyMode = mode ?? data?.settings.strategyMode ?? 'iron_condor';
  const isManualCustom = strategy === 'manual_custom';
  const quantityInput = preset === '' ? data?.settings.legQty ?? '1' : preset === 'custom' ? custom : preset;
  const quantity = parseQuantity(quantityInput);
  // Chain expiry: null follows the active strategy's recommended expiry; picking another expiry only switches the read view.
  const [selectedChainExpiry, setSelectedChainExpiry] = useState<number | null>(null);
  const [knownExpiries, setKnownExpiries] = useState<number[]>([]);
  const [knownMarketAt, setKnownMarketAt] = useState<number | null>(null);
  // M50: the day's signal is part of the address, so a new day or a flipped side starts a fresh read instead of showing the old leg.
  const m50Key = strategy === 'trend_m50' ? `${data?.m50?.day ?? ''}|${data?.m50?.signal?.side ?? ''}` : '';
  const strategyKey = `${strategy}|${m50Key}`;
  const [lastRecommended, setLastRecommended] = useState<{ key: string; expiry: number } | null>(null);
  const previewPath = `/api/options/preview?quantity=${encodeURIComponent(quantity ?? '1')}&mode=${strategy}${m50Key ? `&signal=${encodeURIComponent(m50Key)}` : ''}`;
  const previewRead = useLiveResource<PreviewView>(previewPath, { intervalMs: MARKET_MS, timeoutMs: OPTIONS_READ_TIMEOUT_MS, onExpired, enabled: deskEnabled && activeTab === 'desk' && !isManualCustom && quantity !== null, clearOnError: strategy === 'trend_m50' ? previewConflict : undefined });
  // An M50 read refused by the service (409: no signal yet, side changed) must not leave the last day's leg on the desk;
  // a passing timeout keeps the last preview as other reads do.
  const m50Stale = strategy === 'trend_m50' && previewConflict(previewRead.error);
  const preview = !isManualCustom && quantity !== null && !m50Stale ? previewRead.data?.preview ?? null : null;
  const riskProblem = isManualCustom ? null : quantity === null ? '每腿数量须为正数（最多 8 位小数）' : m50Stale ? previewRead.error!.message : previewRead.data?.riskProblem ?? (previewRead.error && !previewRead.data ? previewRead.error.message : null);
  useEffect(() => {
    if (isManualCustom) return;
    if (preview?.expiry) setLastRecommended({ key: strategyKey, expiry: preview.expiry });
    else if (m50Stale || (previewRead.error && previewRead.data === null && quantity !== null)) {
      setLastRecommended(current => current?.key === strategyKey ? null : current);
    }
  }, [isManualCustom, strategyKey, preview?.expiry, m50Stale, previewRead.error, previewRead.data, quantity]);
  const stickyRecommended = isManualCustom ? null : stickyStrategyExpiry(
    lastRecommended,
    strategyKey,
    preview !== null,
    m50Stale || previewRead.error !== null,
  );
  const fallbackRecommended = isManualCustom
    ? (customLegs.find(leg => leg.expiry !== null && knownExpiries.includes(leg.expiry))?.expiry ?? fallbackStrategyExpiry(strategy, knownExpiries, knownMarketAt ?? data?.market.at ?? null))
    : fallbackStrategyExpiry(strategy, knownExpiries, knownMarketAt ?? data?.market.at ?? null);
  const recommendedExpiry = isManualCustom ? fallbackRecommended : (preview?.expiry ?? stickyRecommended ?? fallbackRecommended);
  const requestExpiry = resolveChainRequestExpiry(selectedChainExpiry, recommendedExpiry, strategy, knownExpiries);
  const market = useLiveResource<OptionsMarket>(marketPath(requestExpiry), { intervalMs: MARKET_MS, timeoutMs: OPTIONS_READ_TIMEOUT_MS, onExpired, enabled: deskEnabled && activeTab === 'desk' });
  useEffect(() => {
    if (!market.data) return;
    setKnownExpiries(market.data.expiries);
    setKnownMarketAt(market.data.at);
    if (market.data.expiry !== null && market.data.rows.length) {
      const exp = market.data.expiry;
      const rows = market.data.rows;
      setRowsByExpiry(prev => prev[exp] === rows ? prev : { ...prev, [exp]: rows });
    }
    if (selectedChainExpiry !== null && market.data.expiries.length > 0 && !market.data.expiries.includes(selectedChainExpiry)) {
      setSelectedChainExpiry(null);
    }
  }, [market.data, selectedChainExpiry]);

  const ensureExpiryRows = useCallback((expiry: number) => {
    if (rowsByExpiry[expiry]?.length || fetchingExpiriesRef.current.has(expiry)) return;
    fetchingExpiriesRef.current.add(expiry);
    setExpiryRowErrors(prev => {
      if (!(expiry in prev)) return prev;
      const next = { ...prev };
      delete next[expiry];
      return next;
    });
    void api<OptionsMarket>(marketPath(expiry), { timeoutMs: OPTIONS_READ_TIMEOUT_MS })
      .then(fetched => {
        if (!dialog.isAlive()) return;
        if (!fetched.rows.length) {
          setExpiryRowErrors(prev => ({ ...prev, [expiry]: fetched.error || '该到期日暂无合约盘口' }));
          return;
        }
        setRowsByExpiry(prev => ({ ...prev, [expiry]: fetched.rows }));
      })
      .catch(error => {
        if (!dialog.isAlive()) return;
        if (error instanceof ApiError && error.status === 401) onExpired();
        setExpiryRowErrors(prev => ({ ...prev, [expiry]: errorText(error) }));
      })
      .finally(() => { fetchingExpiriesRef.current.delete(expiry); });
  }, [rowsByExpiry, dialog, onExpired]);

  useEffect(() => {
    if (!isManualCustom || !deskEnabled || activeTab !== 'desk') return;
    for (const leg of customLegs) {
      if (leg.expiry !== null && !rowsByExpiry[leg.expiry]?.length && !expiryRowErrors[leg.expiry] && knownExpiries.includes(leg.expiry)) {
        ensureExpiryRows(leg.expiry);
      }
    }
    setCustomLegs(current => {
      let changed = false;
      const next = current.map(leg => {
        if (leg.expiry === null) return leg;
        const rows = rowsByExpiry[leg.expiry];
        if (!rows?.length) return leg;
        if (matchesCustomSelection(leg)) return leg;
        const matched = rows.find(r => r.expiry === leg.expiry && r.optionType === leg.optionType && r.strike === leg.strike);
        if (!matched || matched.symbol === leg.symbol) return leg;
        changed = true;
        return { ...leg, symbol: matched.symbol, expiry: matched.expiry, strike: matched.strike, optionType: matched.optionType };
      });
      return changed ? next : current;
    });
  }, [isManualCustom, deskEnabled, activeTab, customLegs, rowsByExpiry, expiryRowErrors, knownExpiries, ensureExpiryRows]);

  const pendingCustomExpiryLeg = isManualCustom
    ? customLegs.find(leg => !matchesCustomSelection(leg)) ?? null
    : null;
  const pendingExpiryError = pendingCustomExpiryLeg?.expiry != null ? expiryRowErrors[pendingCustomExpiryLeg.expiry] ?? null : null;
  const customSyncProblem = !pendingCustomExpiryLeg
    ? null
    : pendingExpiryError
      ? `${utcDate(pendingCustomExpiryLeg.expiry)} 期权链加载失败：${pendingExpiryError}（点“立即刷新”或重选到期日重试）`
      : pendingCustomExpiryLeg.expiry === null || rowsByExpiry[pendingCustomExpiryLeg.expiry]?.length
        ? '没有匹配所选到期日、类型和行权价的期权合约，请重新选择。'
        : `正在同步 ${utcDate(pendingCustomExpiryLeg.expiry)} 期权链合约，请稍候…`;

  const customDraft = validateCustomDraft(customLegs, customHedgeSide, customHedgeQty);
  const customDraftKey = isManualCustom
    ? JSON.stringify({
      legs: customDraft.legs,
      hedge: customDraft.hedge,
      err: customDraft.error,
      selection: customLegs.map(({ expiry, optionType, strike }) => [expiry, optionType, strike]),
    })
    : '';
  const customMarketTick = market.data?.at ?? data?.market.at ?? 0;
  const customPositionTick = data?.positions?.at ?? 0;
  const customTrackedCount = data?.trackedGroups?.length ?? (data?.tracked.groupId ? 1 : 0);

  useEffect(() => {
    if (!isManualCustom || !deskEnabled || activeTab !== 'desk' || customSyncProblem !== null || customDraft.error !== null) {
      customPreviewSeq.current += 1;
      setCustomPreviewState(prev => (prev.key === '' && prev.data === null && prev.error === null && !prev.loading) ? prev : { key: '', data: null, error: null, loading: false });
      return;
    }
    const seq = ++customPreviewSeq.current;
    const controller = new AbortController();
    setCustomPreviewState(prev => ({
      key: customDraftKey,
      data: prev.key === customDraftKey ? prev.data : null,
      error: prev.key === customDraftKey ? prev.error : null,
      loading: prev.key !== customDraftKey || prev.data === null,
    }));
    void api<CustomPreviewView>('/api/options/custom-preview', {
      body: customPreviewBody(customDraft.legs, customDraft.hedge),
      timeoutMs: OPTIONS_READ_TIMEOUT_MS,
      signal: controller.signal,
    }).then(view => {
      if (!dialog.isAlive() || seq !== customPreviewSeq.current) return;
      setCustomPreviewState({ key: customDraftKey, data: view, error: null, loading: false });
    }).catch(error => {
      if (!dialog.isAlive() || controller.signal.aborted || seq !== customPreviewSeq.current) return;
      if (error instanceof ApiError && error.status === 401) onExpired();
      setCustomPreviewState({ key: customDraftKey, data: null, error: errorText(error), loading: false });
    });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isManualCustom, deskEnabled, activeTab, customDraftKey, customMarketTick, customPositionTick, customTrackedCount]);

  const customPreviewView = isManualCustom && customSyncProblem === null && customDraft.error === null && customPreviewState.key === customDraftKey ? customPreviewState.data : null;
  const customPreview = customPreviewView?.preview ?? null;
  const customPreviewError = isManualCustom && customSyncProblem === null && customDraft.error === null && customPreviewState.key === customDraftKey ? customPreviewState.error : null;
  const customProblem = !isManualCustom ? null : customSyncProblem ?? customDraft.error ?? customPreviewError ?? customPreviewView?.riskProblem ?? null;

  const busy = data?.busy === true;
  const tasks = data?.tasks ?? [];
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const activeTasks = tasks.filter(isActive), history = tasks.filter(task => !isActive(task));
  const hero = activeTasks[0];
  const positionsCount = data?.positions?.rows.length ?? 0;
  // A change of strategy or quantity invalidates the risk check, as the workbench does.
  const hedgeWanted = strategy === 'trend_m50' && hedgePreset !== 'off';
  const hedgeRatio = hedgeWanted ? parseHedgeRatio(hedgePreset === 'custom' ? hedgeCustom : hedgePreset) : null;
  const openingRevision = useRef(0);
  useLayoutEffect(() => {
    openingRevision.current++;
    setRiskChecked(false);
    if (planRef.current?.operation === 'open' && (planRef.current.mode === 'trend_m50' || planRef.current.mode === 'manual_custom') && !sendingRef.current && unanswered !== planRef.current.planId) {
      setPlan(null); setPlanError(null);
    }
  }, [activeTab, strategy, quantity, m50Key, hedgeWanted, hedgeRatio, m50Stale, customDraftKey]);
  const refresh = useCallback(() => {
    void state.refresh();
    if (activeTab !== 'desk') {
      void paneRefresh.current?.();
      if (activeTab === 'ai') void aiNotice.refresh();
      return;
    }
    setExpiryRowErrors({});
    void market.refresh();
    if (!isManualCustom) void previewRead.refresh();
  }, [activeTab, state, market, previewRead, isManualCustom, aiNotice.refresh]);

  function pickContractRow(expiry: number, optionType: OptionType, targetStrike: number | null, excludeSymbols: ReadonlySet<string> = new Set()): ChainRow | null {
    const rows = rowsByExpiry[expiry] ?? (market.data?.expiry === expiry ? market.data.rows : []);
    if (!rows.length) return null;
    const typed = rows.filter(row => row.optionType === optionType && !excludeSymbols.has(row.symbol));
    const pool = typed.length ? typed : rows.filter(row => !excludeSymbols.has(row.symbol));
    if (!pool.length) return null;
    const mid = targetStrike ?? market.data?.index ?? pool[Math.floor(pool.length / 2)]!.strike;
    const spot = targetStrike ?? market.data?.index ?? mid;
    return pool.reduce((best, row) => Math.abs(row.strike - spot) < Math.abs(best.strike - spot) ? row : best);
  }

  function addCustomLeg() {
    if (customLegs.length >= 4) return;
    setCustomImportNotice(null);
    const expiry = viewingExpiry ?? recommendedExpiry ?? knownExpiries[0] ?? null;
    const taken = new Set(customLegs.map(leg => leg.symbol));
    const row = expiry !== null ? pickContractRow(expiry, customLegs.length % 2 === 0 ? 'Put' : 'Call', market.data?.index ?? null, taken) : null;
    const defaultQty = customLegs[customLegs.length - 1]?.qty || data?.settings.legQty || '0.1';
    if (row) {
      setCustomLegs(current => current.length >= 4 ? current : [...current, {
        key: nextCustomLegKey(),
        symbol: row.symbol,
        side: 'Sell',
        qty: defaultQty,
        expiry: row.expiry,
        strike: row.strike,
        optionType: row.optionType,
      }]);
    } else if (expiry !== null) {
      ensureExpiryRows(expiry);
      setNotice({ tone: 'info', text: '正在读取所选到期日期权链，请稍候再试或直接粘贴策略 JSON' });
    }
  }

  function quickToggleChainLeg(row: ChainRow, side: Side) {
    setCustomImportNotice(null);
    setCustomLegs(current => {
      const idx = current.findIndex(leg => leg.symbol === row.symbol);
      if (idx >= 0) {
        if (current[idx]!.side === side) return current.filter((_, i) => i !== idx);
        return current.map((leg, i) => i === idx ? { ...leg, side } : leg);
      }
      if (current.length >= 4) return current;
      const defaultQty = current[current.length - 1]?.qty || data?.settings.legQty || '0.1';
      return [...current, {
        key: nextCustomLegKey(),
        symbol: row.symbol,
        side,
        qty: defaultQty,
        expiry: row.expiry,
        strike: row.strike,
        optionType: row.optionType,
      }];
    });
  }

  function updateCustomLegSelection(key: string, nextExpiry: number | null, nextStrike: number | null, nextType: OptionType) {
    setCustomImportNotice(null);
    if (nextExpiry !== null) {
      setExpiryRowErrors(prev => {
        if (!(nextExpiry in prev)) return prev;
        const next = { ...prev };
        delete next[nextExpiry];
        return next;
      });
      if (!rowsByExpiry[nextExpiry]?.length) ensureExpiryRows(nextExpiry);
    }
    setCustomLegs(current => current.map(leg => {
      if (leg.key !== key) return leg;
      const rows = nextExpiry !== null ? (rowsByExpiry[nextExpiry] ?? (market.data?.expiry === nextExpiry ? market.data.rows : [])) : [];
      const matched = rows.find(r => r.expiry === nextExpiry && r.optionType === nextType && r.strike === nextStrike);
      if (!matched) return { ...leg, expiry: nextExpiry, strike: nextStrike, optionType: nextType };
      return { ...leg, symbol: matched.symbol, expiry: matched.expiry, strike: matched.strike, optionType: matched.optionType };
    }));
  }

  function applyCustomJsonImport() {
    const parsed = parseCustomStrategyJson(customJsonText);
    if (!parsed.ok) {
      setCustomImportNotice({ tone: 'error', text: parsed.error });
      return;
    }
    const drafts = parsed.legs.map(leg => draftFromSymbol(leg.symbol, leg.side, leg.qty));
    setCustomLegs(drafts);
    if (parsed.hedge) {
      setCustomHedgeSide(parsed.hedge.side);
      setCustomHedgeQty(parsed.hedge.qty);
    } else {
      setCustomHedgeSide('off');
      setCustomHedgeQty('');
    }
    const firstExpiry = drafts[0]?.expiry;
    if (firstExpiry && knownExpiries.includes(firstExpiry)) setSelectedChainExpiry(firstExpiry);
    setCustomImportNotice({
      tone: 'ok',
      text: `已导入 ${parsed.legs.length} 条期权腿${parsed.hedge ? `，BTC 永续：${parsed.hedge.side === 'Buy' ? '买入开多' : '卖出开空'} ${parsed.hedge.qty} BTC` : ''}`,
    });
  }

  async function prepare(operation: 'open' | 'close', closeGroupId?: string | null) {
    const revision = openingRevision.current;
    setPreparing(operation);
    setNotice(null);
    try {
      const created = await api<Plan>('/api/options/plans', {
        body: planBody(
          operation,
          quantity ?? '1',
          strategy,
          hedgeRatio,
          closeGroupId ?? null,
          isManualCustom ? customDraft.legs : [],
          isManualCustom ? customDraft.hedge : null,
        ),
        timeoutMs: WRITE_TIMEOUT_MS,
      });
      if (!dialog.isAlive()) return;
      if (operation === 'open' && strategy === 'trend_m50' && (revision !== openingRevision.current ||
          m50SignalDay(created.createdAt) !== data?.m50?.signal?.day || created.legs[0]?.optionType !== data?.m50?.signal?.side)) {
        setNotice({ tone: 'info', text: '开仓条件已变化，请重新核对当前方案。' });
        return;
      }
      if (operation === 'open' && strategy === 'manual_custom' && revision !== openingRevision.current) {
        setNotice({ tone: 'info', text: '自定义组合参数已变化，请重新核对当前方案。' });
        return;
      }
      setPlanError(null);
      setPlan(created);
    } catch (error) { if (dialog.isAlive()) setNotice({ tone: 'error', text: `${operation === 'open' ? '开仓' : '平仓'}方案未生成：${errorText(error)}` }); }
    finally { if (dialog.isAlive()) setPreparing(null); }
  }
  async function submit(limit: string, taker: boolean) {
    if (!plan) return;
    const submittedFrom = location.hash;
    const revision = openingRevision.current;
    const built = startBody(plan, '', limit, taker);
    if ('error' in built) { setPlanError(built.error); return; }
    setSending(true);
    try {
      const result = await submitDomainTrade('options', 'task-start', requestId =>
        api<TaskAccepted>(tradeRequestWritePath('/api/options/tasks'), { body: { ...built.body, requestId }, timeoutMs: WRITE_TIMEOUT_MS }),
      { accepts: answer => acceptsTask(answer, plan.planId) && answer.operation === plan.operation });
      if (result.state === 'cancelled') return;
      // A targeted close can consume a proposal even without a proposalId. Only a server read knows
      // whether another proposal (or another group of a close-all) still requires the reminder.
      void aiNotice.refresh();
      if (!dialog.isAlive()) return;
      setPlan(null);
      setUnanswered(null);
      setRiskChecked(false);
      if (plan.operation === 'open' && plan.mode === 'manual_custom') {
        setCustomLegs([]);
        setCustomHedgeSide('off');
        setCustomHedgeQty('');
        setCustomJsonText('');
        setCustomImportNotice(null);
      }
      setNotice({ tone: 'info', text: result.state === 'recovered' ? confirmedDomainTrade(result.requestId)
        : `${result.value.operation === 'close' ? '平仓' : '开仓'}任务已受理（${STATUS_TEXT[result.value.status]}），进度见“组合执行”。` });
      if (location.hash === submittedFrom) location.hash = '#/options/orders';
      void state.refresh();
    } catch (error) {
      if (!dialog.isAlive()) return;
      const pending = hasPendingDomainTrade('options', 'task-start');
      if (!pending && plan.operation === 'open' && plan.mode === 'trend_m50' && revision !== openingRevision.current) setPlan(null);
      setUnanswered(pending ? plan.planId : null);
      setPlanError(pending ? `${UNKNOWN_START}（${errorText(error)}）` : errorText(error));
      if (error instanceof ApiError && error.status === 401) onExpired();
    } finally { if (dialog.isAlive()) setSending(false); }
  }
  async function toggleAutoOpen(enabled: boolean) {
    if (!data?.schedule || togglingRef.current) return;
    const schedule = data.schedule;
    if (enabled && !await dialog.confirm(autoOpenConfirm(data.settings, schedule), { title: '打开定时开仓', confirmLabel: '确认打开' })) return;
    if (!dialog.isAlive() || togglingRef.current) return;
    togglingRef.current = true;
    setToggling(true);
    try {
      const result = await submitDomainTrade('options', 'auto-open', requestId =>
        api<ScheduleView>(tradeRequestWritePath('/api/options/auto-open'), { body: { enabled, requestId }, timeoutMs: WRITE_TIMEOUT_MS }), {
        accepts: answer => answer?.enabled === enabled && answer.source === 'page' && Number.isInteger(answer.hourUtc)
          && Number.isInteger(answer.minuteUtc) && Number.isInteger(answer.windowSeconds),
        stop: enabled ? undefined : {
          target: 'schedule',
          visible: dialog.isAlive,
          current: async () => {
            const latest = await api<OptionsState>(OPTIONS_STATE_PATH, { timeoutMs: OPTIONS_READ_TIMEOUT_MS });
            const current = latest?.schedule;
            return dialog.isAlive() && latest?.account === data.account && latest.settings?.strategyMode === data.settings.strategyMode
              && current?.enabled === true && current.source === schedule.source && current.hourUtc === schedule.hourUtc
              && current.minuteUtc === schedule.minuteUtc && current.windowSeconds === schedule.windowSeconds;
          },
          confirm: original => dialog.confirm(scopedStopQuestion(original, '确认关闭本账户的定时开仓？'), {
            title: '确认再次关闭定时开仓', confirmLabel: '确认关闭', tone: 'danger',
          }),
        },
      });
      if (!dialog.isAlive() || result.state === 'cancelled') return;
      const running = tasksRef.current.some(task => task.scheduled && isActive(task));
      setNotice({ tone: 'info', text: result.state === 'recovered' ? confirmedDomainTrade(result.requestId)
        : enabled ? `定时开仓已打开：${scheduleTime(schedule)}。` : running ? '定时开仓已关闭；已受理的定时任务仍在执行，要停下请在“组合执行”里停止。' : '定时开仓已关闭。' });
      void state.refresh();
    } catch (error) {
      if (!dialog.isAlive()) return;
      setNotice({ tone: 'error', text: `定时开仓开关未确认：${errorText(error)}；请刷新核对后再试` });
      if (error instanceof ApiError && error.status === 401) onExpired();
    } finally { togglingRef.current = false; if (dialog.isAlive()) setToggling(false); }
  }
  async function stop(task: Task) {
    if (stopsRef.current.has(task.id)) return;
    const adding = new Set(stopsRef.current).add(task.id);
    stopsRef.current = adding;
    setStops(adding);
    try {
      const result = await submitDomainTrade('options', 'task-stop', requestId =>
        api<TaskAccepted>(tradeRequestWritePath(`/api/options/tasks/${task.id}/stop`), { body: { requestId }, timeoutMs: WRITE_TIMEOUT_MS }), {
        accepts: answer => acceptsTask(answer, task.planId) && answer.taskId === task.id,
        stop: {
          target: task.id,
          visible: () => {
            const target = tasksRef.current.find(item => item.id === task.id);
            return dialog.isAlive() && !!target && target.planId === task.planId && isActive(target) && target.stopRequested === false;
          },
          current: async () => {
            const latest = await api<OptionsState>(OPTIONS_STATE_PATH, { timeoutMs: OPTIONS_READ_TIMEOUT_MS });
            const target = latest?.tasks?.find(item => item.id === task.id);
            return dialog.isAlive() && !!target && target.planId === task.planId && isActive(target) && target.stopRequested === false;
          },
          confirmFirst: true,
          confirm: original => dialog.confirm(scopedStopQuestion(original, STOP_CONFIRM), {
            title: '停止组合执行', confirmLabel: '确认停止', tone: 'danger',
          }),
        },
      });
      if (dialog.isAlive() && result.state !== 'cancelled') {
        if (result.state === 'recovered') setNotice({ tone: 'info', text: confirmedDomainTrade(result.requestId) });
        void state.refresh();
      }
    } catch (error) { if (dialog.isAlive()) setNotice({ tone: 'error', text: `停止请求未确认：${errorText(error)}；请刷新核对后再试` }); }
    finally {
      const next = new Set(stopsRef.current);
      next.delete(task.id);
      stopsRef.current = next;
      if (dialog.isAlive()) setStops(next);
    }
  }

  const marketAt = market.data?.at ?? knownMarketAt ?? data?.market.at ?? null;
  // Off the desk tab the market is not read; the state carries the server's own verdict.
  const marketStale = market.data?.stale ?? data?.market.stale ?? true;
  const chainExpiries = market.data?.expiries.length ? market.data.expiries : knownExpiries;
  const viewingExpiry = resolveViewingExpiry(market.data?.expiry, requestExpiry, recommendedExpiry, chainExpiries);
  const canResetChain = selectedChainExpiry !== null && (recommendedExpiry === null || selectedChainExpiry !== recommendedExpiry);
  const strip: string[] = [];
  if (data?.market.error) strip.push(`行情读取失败：${data.market.error}`);
  if (data?.reconciliation.error) strip.push(`对账：${data.reconciliation.error}`);
  if (data?.positionsError) strip.push(`持仓：${data.positionsError}`);
  if (data?.health && !data.health.available) strip.push(`账户：${data.health.message ?? '读取失败'}`);
  if (state.error) strip.push(`刷新失败：${state.error.message}`);
  const missed = data?.schedule?.lastError;
  if (missed) strip.push(`本周定时开仓未执行（${missed.week}）：${missed.message ?? '原因未知'}`);
  const schedule = data?.schedule ?? null;
  const m50 = m50Summary(data?.m50);
  const trackedGroups = normalizeTrackedGroups(data);
  const totalTrackedLegs = trackedGroups.reduce((sum, group) => sum + group.legs.length, 0);
  const effectiveCloseGroupId = trackedGroups.length === 0 ? null : trackedGroups.some(group => group.groupId === selectedCloseGroup) ? selectedCloseGroup : trackedGroups[0]!.groupId;
  const activePreview = isManualCustom ? customPreview : preview;
  const canOpen = isManualCustom
    ? !busy && riskChecked && customSyncProblem === null && customDraft.error === null && customPreview !== null && !customPreviewView?.riskProblem && !customPreviewState.loading && !customPreviewError && preparing === null
    : !busy && riskChecked && preview !== null && !riskProblem && quantity !== null && preparing === null && trackedGroups.length === 0 && (!hedgeWanted || hedgeRatio !== null);
  const canClose = !busy && preparing === null && trackedGroups.length > 0;
  const plannedCustomTotal = sumCustomOptionQty(customLegs);
  return <div className="options-desk">
    <header className="ph">
      <div className="ph-main">
        {deskEnabled ? <>
          <div className="ph-title"><h1>BTC 期权执行台</h1><span className="status-chip" data-mode="live">主网实盘 · {data?.account ?? '--'}</span></div>
          <div className="ph-meta"><span>{strategy === 'trend_m50' ? 'M50 每日 08:15 信号 / 约 14 天到期' : strategy === 'manual_custom' ? '自定义多腿 / 跨期 / 同步永续' : '周五开仓 / 周日到期'}</span><span className="sep" aria-hidden="true" /><a href="#/options/orders">{hero ? `${hero.type === 'close' ? '平仓' : '开仓'}执行中 · ${STATUS_TEXT[hero.status]}` : '当前无活动执行'}</a><span className="sep" aria-hidden="true" /><span>时间统一为 UTC</span></div>
        </> : ivEnabled ? <>
          <div className="ph-title"><h1>期权 IV 监控</h1><span className="status-chip" data-mode="live">Deribit 公开行情 · 只读</span></div>
          <div className="ph-meta"><span>BTC / ETH 隐含波动率、期限结构与远期低波候选</span><span className="sep" aria-hidden="true" /><span>时间统一为 UTC</span></div>
        </> : <>
          <div className="ph-title"><h1>期权</h1></div>
          <div className="ph-meta"><span>当前未启用 Bybit 期权或 Deribit IV 监控模块</span></div>
        </>}
      </div>
      {deskEnabled ? <div className="ph-actions"><span className="update-state"><i data-stale={String(marketStale)} />{marketAt ? `行情 ${utcTime(marketAt).slice(6)} UTC${marketStale ? ' · 已过期' : ''}` : '行情同步中'}</span><button type="button" className="button ghost" onClick={refresh}>立即刷新</button></div> : null}
    </header>
    <nav className="subnav" aria-label="期权页面">
      {visibleTabs.map(item => <a key={item.tab} className={`tab${item.tab === activeTab ? ' active' : ''}`} href={item.href} aria-current={item.tab === activeTab ? 'page' : undefined}>{item.text}{item.tab === 'positions' && positionsCount ? <span className="count">{positionsCount}</span> : null}{item.tab === 'orders' && activeTasks.length ? <span className="count">{activeTasks.length}</span> : null}{item.tab === 'rfq' && data?.rfqActive ? <span className="count">进行中</span> : null}{item.tab === 'ai' && aiNotice.data?.pending ? <span className="count" title={aiNotice.data.pending.title}>新提案</span> : null}</a>)}
    </nav>
    {deskEnabled && activeTab !== 'iv' ? <div className="strip">
      {data?.reconciliation.pendingOrders ? <span className="item strip-count">{data.reconciliation.pendingOrders} 笔订单未结束</span> : null}
      {strip.map(text => <span key={text} className="item strip-alert">{text}</span>)}
      <span className="item">{schedule?.applicable === false ? 'M50 按每日信号手动确认' : schedule?.enabled ? `定时开仓 ${scheduleTime(schedule)}` : '只手动开仓'}{schedule?.marketFallback ? ' + IOC 兜底' : ''} · 每腿 {data?.settings.legQty ?? '--'} BTC · 最大亏损上限 {data ? money(data.settings.maxRiskUsd) : '--'} · 保证金上限 {data ? money(data.settings.maxMarginUsd) : '--'}</span>
    </div> : null}
    <main className="shell">
      {deskEnabled ? <DomainTradeRecovery domain="options" onAcknowledged={() => { setPlan(null); setPlanError(null); setUnanswered(null); void state.refresh(); void aiNotice.refresh(); }} /> : null}
      {notice && activeTab !== 'iv' ? <p className={`orders-notice${notice.tone === 'error' ? ' loss' : ''}`} role="status">{notice.text}</p> : null}
      {activeTab === 'iv' ? <LazyBoundary key="iv" what="IV 历史" className="empty"><Suspense fallback={<div className="empty" role="status">正在加载 IV 历史…</div>}><IvPane refreshRef={paneRefresh} onExpired={onExpired} /></Suspense></LazyBoundary> : shellPending ? <div className="empty">等待服务模块状态…</div> : !deskEnabled && !ivEnabled ? <div className="tab-pane"><div className="empty">当前未启用 Bybit 期权或 IV 监控模块。</div></div> : activeTab === 'desk' ? <div className="tab-pane">
        <section className="panel kpi-panel" aria-label="策略指标"><div className="kpis">
          <article className="kpi"><span className="l">净权利金 <small>USD</small></span><strong>{money(activePreview?.netCreditUsd)}</strong><small>每组策略</small></article>
          <article className="kpi"><span className="l">最大亏损</span><strong>{activePreview?.unboundedLoss ? '无上限' : money(activePreview?.maxLossUsd)}</strong><small>{strategy === 'trend_m50' ? 'M50 只展示，按保证金上限拦截' : isManualCustom && customPreview?.hasNakedShort ? '含裸卖，按保证金上限拦截' : `风险上限 ${data ? money(data.settings.maxRiskUsd) : '--'}`}</small></article>
          <article className="kpi"><span className="l">保证金需求</span><strong>{money(activePreview?.estimatedMarginUsd)}</strong><small>{activePreview ? marginLabel(activePreview.marginMode) : '官方公式估算'}</small></article>
          <article className="kpi"><span className="l">维护保证金</span><strong>{money(activePreview?.estimatedMaintenanceMarginUsd)}</strong><small>短期权 MM</small></article>
          <article className="kpi"><span className="l">交易成本</span><strong>{money(activePreview?.estimatedTradingCostUsd)}</strong><small>手续费率 {activePreview ? `${(activePreview.feeRate * 100).toFixed(3)}%` : '--'}</small></article>
          <article className="kpi metric-status"><span className="l">行情状态</span><strong>{market.data?.error || market.error ? '读取失败' : !marketAt ? '准备中' : marketStale ? '已过期' : '正常'}</strong><small>{marketAt ? `${utcTime(marketAt).slice(6)} UTC` : '等待行情'}</small></article>
        </div></section>
        <div className="desk-grid">
          <div className="stack desk-main">
            <ChainPanel
              market={market.data}
              marketStatus={market.status}
              marketReadError={market.error?.message ?? null}
              expiries={chainExpiries}
              viewingExpiry={viewingExpiry}
              recommendedExpiry={recommendedExpiry}
              referenceAt={marketAt ?? activePreview?.marketAt ?? null}
              canReset={!isManualCustom && canResetChain}
              onSelectExpiry={setSelectedChainExpiry}
              preview={activePreview}
              manualCustom={isManualCustom}
              customLegs={customLegs}
              onQuickToggleLeg={quickToggleChainLeg}
            />
            <StrategyPanel
              strategy={strategy}
              preview={preview}
              customPreview={customPreview}
              warnings={customPreviewView?.warnings ?? []}
              problem={isManualCustom ? customProblem : riskProblem}
            />
            <GreeksPanel state={data} />
          </div>
          <div className="stack desk-side">
            <aside className="panel execution" aria-label="执行控制">
              <div className="panel-h"><h2>执行控制</h2><span className="lock-badge">{schedule?.marketFallback ? 'LIMIT / BBO + IOC' : 'LIMIT / BBO'}</span></div>
              <div className="execution-body">
                <div className="mode-box" data-mode="live"><span className="mode-icon" aria-hidden="true">!</span><div><strong>主网实盘</strong><p>确认后向 Bybit 发送真实期权限价单，按盘口最优价跟价。</p></div></div>
                <div className="execution-inputs">
                  <div className="field"><label htmlFor="optionsStrategy">开仓结构 <span>STRATEGY</span></label>
                    <select id="optionsStrategy" value={strategy} onChange={event => { setMode(event.target.value as DeskStrategyMode); setSelectedChainExpiry(null); }}><option value="iron_condor">四腿铁鹰 · 带保护腿</option><option value="short_strangle">双腿卖出 · 无保护腿</option><option value="trend_m50">M50 均线择边 · 单腿卖出</option><option value="manual_custom">自定义组合 · 1–4 腿 / 跨期 / 永续</option></select>
                    <small className="field-hint strategy-risk" data-unbounded={String(strategy === 'short_strangle' || strategy === 'trend_m50' || (isManualCustom && (customPreview?.hasNakedShort ?? false)))} role="status">{strategy === 'short_strangle' ? '不买保护腿，亏损无上限；按保证金上限控制风险。' : strategy === 'trend_m50' ? '指数在 MA50 上方卖 Put、下方卖 Call，约 14 天到期 |Δ| 0.30；无保护腿，按保证金上限控制风险。' : isManualCustom ? '手动编排或 JSON 导入 1–4 条 Bybit BTC 期权腿（支持跨期与并发多组），可选同时开固定目标 BTCUSDT 永续。' : '买入远端保护腿，按最大亏损控制风险。'}</small></div>
                  {isManualCustom ? <>
                    <div className="field custom-import-box">
                      <label htmlFor="customStrategyJson">策略 JSON 一键导入 <span>PASTE JSON</span></label>
                      <textarea
                        id="customStrategyJson"
                        className="custom-json-input"
                        rows={3}
                        value={customJsonText}
                        placeholder='{"legs":[{"symbol":"BTC-25DEC26-47000-P-USDT","side":"Sell","qty":"1"}],"hedge":{"side":"Sell","qty":"0.73"}}'
                        onChange={event => setCustomJsonText(event.target.value)}
                      />
                      <div className="custom-json-actions">
                        <button type="button" id="customJsonImportBtn" className="button ghost" onClick={applyCustomJsonImport}>解析填充</button>
                        {customJsonText ? <button type="button" className="link-button" onClick={() => { setCustomJsonText(''); setCustomImportNotice(null); }}>清空</button> : null}
                      </div>
                      {customImportNotice ? <small className={`field-hint ${customImportNotice.tone === 'error' ? 'loss' : 'profit'}`} role="status">{customImportNotice.text}</small> : null}
                    </div>
                    <div className="field custom-legs-editor">
                      <div className="custom-legs-head">
                        <label>自定义合约腿 <span>{customLegs.length}/4 腿{plannedCustomTotal ? ` · 合计 ${plannedCustomTotal} BTC` : ''}</span></label>
                        <button type="button" id="customAddLegBtn" className="link-button" disabled={customLegs.length >= 4 || !knownExpiries.length} onClick={addCustomLeg}>+ 添加腿</button>
                      </div>
                      {customLegs.length ? <div className="custom-legs-list">
                        {customLegs.map((leg, idx) => {
                          const expiryRows = leg.expiry !== null ? (rowsByExpiry[leg.expiry] ?? (market.data?.expiry === leg.expiry ? market.data.rows : [])) : [];
                          const availableStrikes = [...new Set(expiryRows.filter(r => r.optionType === leg.optionType).map(r => r.strike))].sort((a, b) => a - b);
                          return <div className="custom-leg-card" key={leg.key}>
                            <div className="custom-leg-top">
                              <strong className="custom-leg-symbol">#{idx + 1} {leg.symbol}</strong>
                              <button type="button" className="link-button custom-leg-remove" aria-label={`删除第 ${idx + 1} 条腿 ${leg.symbol}`} onClick={() => { setCustomImportNotice(null); setCustomLegs(cur => cur.filter(item => item.key !== leg.key)); }}>移除</button>
                            </div>
                            <div className="custom-leg-controls">
                              <select
                                aria-label={`第 ${idx + 1} 条腿方向`}
                                value={leg.side}
                                onChange={event => {
                                  const side = event.target.value as Side;
                                  setCustomImportNotice(null);
                                  setCustomLegs(cur => cur.map(item => item.key === leg.key ? { ...item, side } : item));
                                }}
                              >
                                <option value="Buy">买入 Buy</option>
                                <option value="Sell">卖出 Sell</option>
                              </select>
                              <input
                                aria-label={`第 ${idx + 1} 条腿数量`}
                                type="text"
                                inputMode="decimal"
                                value={leg.qty}
                                placeholder="数量 BTC"
                                onChange={event => {
                                  const qty = event.target.value;
                                  setCustomImportNotice(null);
                                  setCustomLegs(cur => cur.map(item => item.key === leg.key ? { ...item, qty } : item));
                                }}
                              />
                              <select
                                aria-label={`第 ${idx + 1} 条腿到期日`}
                                value={leg.expiry !== null && knownExpiries.includes(leg.expiry) ? String(leg.expiry) : ''}
                                disabled={!knownExpiries.length}
                                onChange={event => {
                                  const exp = Number(event.target.value);
                                  if (!Number.isSafeInteger(exp) || exp <= 0) return;
                                  updateCustomLegSelection(leg.key, exp, leg.strike, leg.optionType);
                                }}
                              >
                                {!leg.expiry || !knownExpiries.includes(leg.expiry) ? <option value="">{leg.expiry ? utcDate(leg.expiry) : '到期日'}</option> : null}
                                {knownExpiries.map(exp => <option key={exp} value={String(exp)}>{utcDate(exp)}</option>)}
                              </select>
                              <select
                                aria-label={`第 ${idx + 1} 条腿类型`}
                                value={leg.optionType}
                                onChange={event => updateCustomLegSelection(leg.key, leg.expiry, leg.strike, event.target.value as OptionType)}
                              >
                                <option value="Call">Call</option>
                                <option value="Put">Put</option>
                              </select>
                              <select
                                aria-label={`第 ${idx + 1} 条腿行权价`}
                                value={leg.strike !== null && availableStrikes.includes(leg.strike) ? String(leg.strike) : ''}
                                disabled={!availableStrikes.length}
                                onChange={event => {
                                  const strike = Number(event.target.value);
                                  if (!Number.isFinite(strike) || strike <= 0) return;
                                  updateCustomLegSelection(leg.key, leg.expiry, strike, leg.optionType);
                                }}
                              >
                                {!availableStrikes.length || leg.strike === null || !availableStrikes.includes(leg.strike)
                                  ? <option value="">{leg.strike ? formatUs(leg.strike, 0) : '行权价'}</option>
                                  : null}
                                {availableStrikes.map(strike => <option key={strike} value={String(strike)}>{formatUs(strike, 0)}</option>)}
                              </select>
                            </div>
                          </div>;
                        })}
                      </div> : <div className="custom-legs-empty">暂无合约腿：请粘贴 JSON、点击「+ 添加腿」，或在期权链行内点击「买 / 卖」。</div>}
                    </div>
                    <div className="field">
                      <label htmlFor="customHedgeSide">同时开 BTC 永续 <span>FIXED QTY</span></label>
                      <div className="quantity-row custom-hedge-row">
                        <select
                          id="customHedgeSide"
                          value={customHedgeSide}
                          onChange={event => {
                            const next = event.target.value as 'off' | Side;
                            setCustomHedgeSide(next);
                            if (next === 'off') setCustomHedgeQty('');
                          }}
                        >
                          <option value="off">不开</option>
                          <option value="Buy">买入开多</option>
                          <option value="Sell">卖出开空</option>
                        </select>
                        <input
                          id="customHedgeQty"
                          aria-label="BTC 永续目标数量"
                          type="text"
                          inputMode="decimal"
                          disabled={customHedgeSide === 'off'}
                          aria-invalid={customHedgeSide !== 'off' && customDraft.error !== null}
                          value={customHedgeSide === 'off' ? '' : customHedgeQty}
                          placeholder={customHedgeSide === 'off' ? '—' : '目标 BTC'}
                          onChange={event => setCustomHedgeQty(event.target.value)}
                        />
                      </div>
                      <small className="field-hint" role="status">
                        {customHedgeSide === 'off'
                          ? '可选填入固定目标 BTCUSDT 永续数量（不超过期权腿合计数量）；只在当前页面会话有效，不写进配置。'
                          : customDraft.error && customDraft.error.includes('永续')
                            ? customDraft.error
                            : '期权腿结束后按实际成交比例缩放目标，只补同向差额（IOC 限价），反向或已满足不下单；平仓时永续须手动平。'}
                      </small>
                    </div>
                  </> : <>
                    <div className="field"><label htmlFor="optionsQuantity">每腿数量 <span>BTC</span></label>
                      <div className="quantity-row"><select aria-label="每腿数量预设" value={preset === '' ? (QUANTITY_PRESETS as readonly string[]).includes(quantityInput) ? quantityInput : 'custom' : preset} onChange={event => { setPreset(event.target.value); if (event.target.value === 'custom') setCustom(quantityInput); }}>
                        {QUANTITY_PRESETS.map(value => <option key={value} value={value}>{Number(value).toFixed(2)}</option>)}<option value="custom">自定义</option></select>
                        <input id="optionsQuantity" aria-label="自定义每腿数量" type="text" inputMode="decimal" value={preset === 'custom' ? custom : quantityInput} onChange={event => { setPreset('custom'); setCustom(event.target.value); }} /></div>
                      <small className="field-hint">调整数量后，自动重算保证金与交易成本。</small></div>
                    {strategy === 'trend_m50' ? <div className="field"><label htmlFor="optionsHedge">同时开 BTC 永续 <span>% OF QTY</span></label>
                      <div className="quantity-row"><select id="optionsHedge" value={hedgePreset} onChange={event => { if (event.target.value === 'custom' && hedgePreset !== 'off' && hedgePreset !== 'custom') setHedgeCustom(hedgePreset); setHedgePreset(event.target.value); }}>
                        <option value="off">不开</option>{HEDGE_PRESETS.map(value => <option key={value} value={value}>{value}%</option>)}<option value="custom">自定义</option></select>
                        <input aria-label="BTC 永续占期权数量的百分比" type="text" inputMode="numeric" disabled={!hedgeWanted} aria-invalid={hedgeWanted && hedgeRatio === null} value={!hedgeWanted ? '' : hedgePreset === 'custom' ? hedgeCustom : hedgePreset} placeholder={hedgeWanted ? '1–100' : '—'} onChange={event => { setHedgePreset('custom'); setHedgeCustom(event.target.value); }} /></div>
                      <small className="field-hint" role="status">{!hedgeWanted ? '选择比例后，期权成交时同时开 BTCUSDT 永续：卖 Call 开多，卖 Put 开空。' : hedgeRatio === null ? '比例须为 1 到 100 的整数。' : `${preview?.legs[0]?.optionType === 'Call' ? '卖 Call 开多' : preview?.legs[0]?.optionType === 'Put' ? '卖 Put 开空' : '卖 Call 开多 / 卖 Put 开空'}，目标为期权成交数量的 ${hedgeRatio}%。已有同向持仓只补差额，已满足或持仓反向时不下单；平仓时永续须手动平。`}</small></div> : null}
                  </>}
                </div>
                <label className="confirm"><input type="checkbox" checked={riskChecked} onChange={event => setRiskChecked(event.target.checked)} /><span>{strategy === 'short_strangle' ? '我已核对两腿、报价和保证金上限，了解亏损无上限' : strategy === 'trend_m50' ? `我已核对信号方向、合约、报价和保证金上限，了解无保护腿${preview?.unboundedLoss ? '、亏损无上限' : ''}` : isManualCustom ? `我已核对自定义合约腿、盘口报价与风控上限${customPreview?.unboundedLoss ? '，了解含裸卖腿亏损无上限' : customPreview?.hasNakedShort ? '，了解含未对冲卖出腿风险' : ''}${customDraft.hedge ? '及同步 BTC 永续对冲' : ''}` : '我已核对四腿、报价和风险上限'}</span></label>
                <button type="button" className="button primary" disabled={!canOpen} data-busy={preparing === 'open' ? '' : undefined} onClick={() => void prepare('open')}>{preparing === 'open' ? '正在生成方案…' : `实盘开仓${legWord(strategy)}`}</button>
                {trackedGroups.length > 1 ? <div className="close-group-field">
                  <label htmlFor="optionsCloseGroup">选择平仓组合</label>
                  <select id="optionsCloseGroup" value={effectiveCloseGroupId ?? ''} disabled={busy || preparing !== null} onChange={event => setSelectedCloseGroup(event.target.value)}>
                    {trackedGroups.map(group => <option key={group.groupId} value={group.groupId}>#{group.groupId} · {strategyName(group.mode)}（{group.legs.length} 腿）</option>)}
                  </select>
                </div> : null}
                <button type="button" className="button close-button" disabled={!canClose} data-busy={preparing === 'close' ? '' : undefined} onClick={() => void prepare('close', effectiveCloseGroupId)}>{preparing === 'close' ? '正在生成方案…' : trackedGroups.length > 1 && effectiveCloseGroupId ? `实盘平仓组合 #${effectiveCloseGroupId}` : '实盘平仓已跟踪持仓'}</button>
                <p className="microcopy">{busy ? '有任务或订单未结束，结束前不能开始新的开仓或平仓。' : trackedGroups.length > 0 ? `当前有 ${trackedGroups.length} 组跟踪策略：传统策略须先平清或在交易所平掉后才能再开仓；自定义组合与 AI 提案支持并发新增不重叠组合。` : strategy === 'trend_m50' ? '开仓与平仓先核对固定方案，再独立确认提交。M50 按当天信号开仓；换边须先平仓再开仓。' : isManualCustom ? '开仓与平仓先核对固定方案，再独立确认提交；自定义组合不限制周五开仓，并支持多组不重叠并发持仓。' : '开仓与平仓先核对固定方案，再独立确认提交。实盘开仓只在周五（UTC）。'}</p>
              </div>
              {strategy === 'trend_m50' || data?.m50?.configured ? <div className="schedule m50-signal" role="status"><span>M50 信号 <small>{m50.signal}</small></span>
                <span className="schedule-side"><strong>{m50.action}</strong></span></div> : null}
              {schedule && schedule.applicable === false ? <div className="schedule"><span>计划开仓 <small>M50 模式下周五定时开仓不执行</small></span><span className="schedule-side"><strong>每日信号 · 手动</strong></span></div> : <div className="schedule"><span>计划开仓 <small>{!schedule ? '读取中' : schedule.enabled ? schedule.waiting ? schedule.lastError ? '窗口中 · 本周未能开仓' : '窗口中 · 正在开仓' : `下次 ${utcTime(schedule.nextAt)} UTC` : schedule.source === 'page' && schedule.configEnabled ? '已在页面关闭（覆盖配置）' : '定时开仓已关闭'}</small></span>
                <span className="schedule-side"><strong>{schedule?.enabled ? `${scheduleTime(schedule)} · 自动` : '周五 · 手动'}</strong>
                  <button type="button" className="link-button" disabled={!schedule || toggling} data-busy={toggling ? '' : undefined} onClick={() => void toggleAutoOpen(!schedule?.enabled)}>{toggling ? '提交中…' : schedule?.enabled ? '关闭定时' : '打开定时'}</button></span></div>}
            </aside>
            <HealthPanel state={data} />
          </div>
        </div>
      </div> : activeTab === 'positions' ? <div className="tab-pane"><div className="pos-grid">
        <Panel className="tracked-panel" title="跟踪策略" detail={<span className="muted">{trackedGroups.length ? `${trackedGroups.length} 组 · ${totalTrackedLegs} 腿` : '无'}</span>} right={trackedGroups.length === 1 ? `开仓任务 ${trackedGroups[0]!.groupId}` : undefined}>
          {trackedGroups.length ? <div className="tracked-groups-list">{trackedGroups.map(group => <div className="tracked-group-card" key={group.groupId}>
            <div className="tracked-group-head">
              <div className="tracked-group-meta">
                <strong>#{group.groupId}</strong>
                <span>{strategyName(group.mode)}</span>
                {group.aiProposalId ? <span>提案 #{group.aiProposalId}</span> : null}
                {group.acceptedAt ? <span>{utcTime(group.acceptedAt)} UTC</span> : null}
              </div>
              <button type="button" className="button close-button tracked-group-close" disabled={busy || preparing !== null} onClick={() => void prepare('close', group.groupId)}>平仓此组</button>
            </div>
            <div className="positions">{group.legs.map(leg => <div className="position-row" key={`${group.groupId}|${leg.symbol}|${leg.side}`}><strong>{leg.symbol}</strong><span>{leg.side} · {quantityText(leg.size)}</span><span className="muted">跟踪数量</span></div>)}</div>
          </div>)}</div> : <div className="empty">没有跟踪中的策略</div>}
          <p className="panel-f">每次平仓针对单个跟踪组合并只平其跟踪数量。持仓在交易所被手动平掉时，须有交易所平仓历史且再读持仓仍不在，才会退役对应的腿。</p>
        </Panel>
        <section className="panel activity-panel" aria-label="仓位与事件">
          <div className="panel-h"><h2>仓位与事件</h2><div className="right"><button type="button" className="link-button" onClick={() => void state.refresh()}>刷新 ↗</button></div></div>
          <div className="subhead">当前仓位<span>POSITIONS</span></div>
          {data?.positions?.rows.length ? <div className="positions">{data.positions.rows.map(position => <div className="position-row" key={`${position.symbol}|${position.side}`}><strong>{position.symbol}</strong><span>{position.side} · {quantityText(position.size)}</span><span className={position.unrealisedPnl >= 0 ? 'pnl-positive' : 'pnl-negative'}>{money(position.unrealisedPnl)}</span></div>)}</div> : <div className="positions empty">{data?.positions ? '暂无持仓' : data?.positionsError ? `持仓读取失败：${data.positionsError}` : '等待持仓同步…'}</div>}
          <div className="subhead log-title">成交与手续费<span>FILLS</span></div>
          {data?.executions.length ? <div className="executions">{data.executions.map(item => <div className="execution-row" key={item.execId}><strong>{item.symbol}</strong><span>{item.side} {item.execQty.toFixed(4)} · {money(item.execPrice)}{item.chainPrice !== null ? ` · 链基准 ${item.chainPrice.toFixed(4)}` : ''} · {utcTime(item.execTime)}</span><span className="exec-fee">-{item.execFee.toFixed(6)} {item.feeCurrency}</span></div>)}</div> : <div className="executions empty">暂无成交记录</div>}
        </section>
      </div></div> : activeTab === 'performance' ? <div className="tab-pane"><LazyBoundary key="performance" what="期权收益统计" className="empty"><Suspense fallback={<div className="empty" role="status">正在加载收益统计…</div>}><PerformancePane refreshRef={paneRefresh} onExpired={onExpired} choice={performanceChoice} onChoice={setPerformanceChoice} /></Suspense></LazyBoundary></div> : activeTab === 'rfq' ? <LazyBoundary key="rfq" what="组合询价" className="empty"><Suspense fallback={<div className="empty" role="status">正在加载组合询价…</div>}><RfqPane refreshRef={paneRefresh} strategy={strategy} quantity={quantity} onExpired={onExpired} onChanged={() => void state.refresh()} /></Suspense></LazyBoundary> : activeTab === 'ai' ? <LazyBoundary key="ai" what="期权 AI 提案" className="empty"><Suspense fallback={<div className="empty" role="status">正在加载 AI 提案…</div>}><AiPane refreshRef={paneRefresh} refreshNotice={aiNotice.refresh} onExpired={onExpired} onOpenPlan={created => { if (planRef.current || sendingRef.current) return; setPlanError(null); setPlan(created); }} onChanged={() => void state.refresh()} /></Suspense></LazyBoundary> : <div className="tab-pane">
        <section className="panel orders-panel" aria-label="组合执行" data-state={state.error ? 'stale' : 'ready'}>
          <div className="panel-h"><h2>组合执行<span className="heading-detail">当前进度与净额</span></h2><span className="source-tag" id="ordersSyncState">{state.error ? '刷新失败' : state.receivedAt ? `已同步 ${utcTime(state.receivedAt).slice(6)}` : '等待同步'}</span></div>
          <div className="orders-toolbar"><span>执行中 {activeTasks.length} 组 · 最近结束 {history.length} 组</span><span>前台每 {busy ? 1 : 5} 秒</span></div>
          <div className="panel-b">
            {data ? <>
              <div className="execution-groups">{activeTasks.map(task => <TaskCard key={task.id} task={task} state={data} stopping={stops.has(task.id)} onStop={item => void stop(item)} />)}</div>
              {!activeTasks.length ? <div className="empty">当前无活动执行</div> : null}
              {history.length ? <details className="execution-history"><summary>最近结束的组合 · {history.length} 笔</summary><div className="execution-groups">{history.map(task => <TaskCard key={task.id} task={task} state={data} stopping={false} onStop={() => undefined} />)}</div></details> : null}
            </> : <div className="empty">{state.error ? `读取失败：${state.error.message}` : '等待执行任务同步…'}</div>}
          </div>
          <p className="orders-note">每次开仓或平仓按一笔组合跟踪。各腿数量单位 BTC；成交净额与手续费按实际币种展示，缺失金额待核对。停止只撤未成交委托，已成交部分保留。</p>
        </section>
      </div>}
    </main>
    <PlanDialog plan={plan} error={planError} sending={sending} pending={plan !== null && unanswered === plan.planId} fallback={data?.schedule?.marketFallback ?? false} trackedGroupCount={trackedGroups.length} onClose={() => {
      if (sendingRef.current) return;
      const currentPlan = planRef.current;
      if (currentPlan && unanswered === currentPlan.planId) {
        const currentPlanId = currentPlan.planId;
        void dialog.confirm(LEAVE_UNANSWERED, { title: '离开确认', confirmLabel: '确定返回', tone: 'danger' }).then(ok => {
          if (!ok || !dialog.isAlive() || sendingRef.current || planRef.current?.planId !== currentPlanId) return;
          setPlan(null); setPlanError(null); setUnanswered(null); void state.refresh();
        });
        return;
      }
      setPlan(null); setPlanError(null); setUnanswered(null); void state.refresh();
    }} onSubmit={(limit, taker) => void submit(limit, taker)} />
  </div>;
}
