import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { NativePortfolioView } from '../../../src/dual-leg/native-portfolio.ts';
import { NativeOrderBooks } from './NativeOrderBooks.tsx';
import { matchesNativeDetails } from './native-spread-series.ts';
import { completeOpenDepth, nativeBookNow, nativeQuoteStale } from './native-book.ts';
import { recent } from './native-amount.ts';
import { useListFilters } from '../shared/use-list-filters.ts';
import { ArrowDownRight, ArrowUpRight, ChevronsDown, RefreshCw } from 'lucide-react';
import { focusSpreadSection, SpreadVenue } from '../SpreadDesk.tsx';
import type { Venue } from '../../../src/contracts.ts';
import type { DepthLevel, NativeLegDetail, NativeSpreadDetails as NativeSpreadDetailsView } from '../../../src/native-spread/details.ts';
import { isDynamicNativeSymbol, normalizeNativeSymbol } from '../../../src/live/native-symbols.ts';
import { formatNativeLegPosition, formatNativePercent, formatNativePrice, nativeLegLive } from './native-spread-form.ts';
import { NativeDirections } from './NativeWorkbench.tsx';
import { useCoarseNow, useLiveResource } from '../use-live-resource.ts';

const refreshLabels = {
  ready: '每 5 秒更新',
  offline: '网络离线 · 待刷新',
  paused: '更新已暂停',
  loading: '刷新中 · 上次数据',
  error: '刷新失败 · 上次数据',
};

function timeLabel(at: number | null): string {
  if (!at || !Number.isFinite(at)) return '—';
  return new Date(at).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

function formatSpreadPct(value: string | null): string {
  if (value === null) return '—';
  const num = Number(value);
  if (!Number.isFinite(num)) return value + '%';
  return `${num >= 0 ? '+' : ''}${num.toFixed(4)}%`;
}

function formatBpsSigned(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)} bp`;
}

function formatBpsAbs(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${value.toFixed(2)} bp`;
}

function formatRatePct(rate: number | null, digits = 4): string {
  if (rate === null || !Number.isFinite(rate)) return '—';
  const pct = rate * 100;
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(digits)}%`;
}

function formatAnnualPct(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return '—';
  const pct = rate * 100;
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;
}

function formatUsdCompact(usd: number | string | null): string {
  if (usd === null || usd === '') return '—';
  const num = typeof usd === 'number' ? usd : Number(usd);
  if (!Number.isFinite(num)) return String(usd);
  if (Math.abs(num) >= 1_000_000) return `$${(num / 1_000_000).toFixed(2)}M`;
  if (Math.abs(num) >= 1_000) return `$${(num / 1_000).toFixed(2)}k`;
  return `$${num.toFixed(2)}`;
}

function formatPriceText(raw: string | null): string {
  if (raw === null) return '—';
  const trimmed = raw.trim();
  if (!trimmed) return '—';
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return trimmed;
  const abs = Math.abs(n);
  const maxDecimals = abs >= 1000 ? 2 : abs >= 1 ? 4 : abs >= 0.01 ? 6 : 8;
  const hasExp = /[eE]/.test(trimmed);
  const dot = trimmed.indexOf('.');
  if (!hasExp && (dot < 0 || trimmed.length - dot - 1 <= maxDecimals)) return trimmed;
  const fixed = n.toFixed(maxDecimals).replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
  return fixed === '-0' ? '0' : fixed;
}

function toneOf(value: number | string | null): string {
  if (value === null) return '';
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n === 0) return '';
  return n > 0 ? 'ok' : 'err';
}

function DepthTable({ leg, base, side }: { leg: NativeLegDetail; base: string; side: 'long' | 'short' }) {
  const [{ showTen }, changeDepth] = useListFilters('native.depth.' + side, { showTen: false });
  if (leg.depthKind === 'olp_tiers') {
    return <div className="ns-depth-box">
      <div className="ns-depth-head">
        <strong>{leg.venueName} 报价档位</strong>
        <span className="ns-tag info">OLP 询价分档（非 CLOB 订单簿）</span>
      </div>
      {leg.indicative ? <div className="ns-indicative-box">
        <div>
          <span className="muted">{leg.quoteSource ?? `认证询价（${leg.indicative.qty} ${base}）`}</span>
          <strong className="mono" title={`${leg.indicative.bid ?? '—'} / ${leg.indicative.ask ?? '—'}`}>{formatPriceText(leg.indicative.bid)} / {formatPriceText(leg.indicative.ask)}</strong>
        </div>
        <small className="muted">中间价 {formatPriceText(leg.indicative.mid)} · 买卖点差 {formatBpsAbs(leg.indicative.spreadBps)} · 标记价 {formatPriceText(leg.indicative.markPrice)}</small>
        {leg.indicative.qtyLimits ? <small className="muted">单笔可交易范围：{leg.indicative.qtyLimits.minQuantity} ~ {leg.indicative.qtyLimits.maxQuantity} {base}（步长 {leg.indicative.qtyLimits.quantityStep}）</small> : null}
      </div> : leg.authRequired ? <p className="ns-note muted">未登录 Var 会话，当前仅显示公开三档报价；<a href="#/native-accounts/variational">前往「交易账户」配置 Variational 会话</a>后可按目标数量向 OLP 实时认证询价。</p> : null}
      {leg.olpTiers && leg.olpTiers.length > 0 ? <div className="table-wrap"><table className="data ns-mini-table" aria-label="Variational 公开 OLP 档位">
        <thead><tr><th>档位</th><th className="num">买价 (USDC)</th><th className="num">卖价 (USDC)</th><th className="num">中间价</th><th className="num">点差</th></tr></thead>
        <tbody>{leg.olpTiers.map(tier => <tr key={tier.tier}>
          <td>{tier.label}</td>
          <td className="num" title={tier.bid ?? undefined}>{formatPriceText(tier.bid)}</td>
          <td className="num" title={tier.ask ?? undefined}>{formatPriceText(tier.ask)}</td>
          <td className="num" title={tier.mid ?? undefined}>{formatPriceText(tier.mid)}</td>
          <td className="num">{formatBpsAbs(tier.spreadBps)}</td>
        </tr>)}</tbody>
      </table></div> : <p className="muted">暂无 OLP 档位报价</p>}
    </div>;
  }

  const levels = showTen ? 10 : 5;
  const bids: DepthLevel[] = leg.topBids.slice(0, levels);
  const asks: DepthLevel[] = leg.topAsks.slice(0, levels);
  const rowCount = Math.max(bids.length, asks.length);
  return <div className="ns-depth-box">
    <div className="ns-depth-head">
      <strong>{leg.venueName} 订单簿深度</strong>
      <div className="ns-depth-meta">
        <span>5档 买/卖：{formatUsdCompact(leg.bidDepth5Usd)} / {formatUsdCompact(leg.askDepth5Usd)}</span>
        <span>10档 买/卖：{formatUsdCompact(leg.bidDepth10Usd)} / {formatUsdCompact(leg.askDepth10Usd)}</span>
        {leg.topBids.length > 5 || leg.topAsks.length > 5 ? <button type="button" className="text-button" onClick={() => changeDepth({ showTen: !showTen })}>{showTen ? '只看前 5 档' : '展开前 10 档'}</button> : null}
      </div>
    </div>
    {leg.impacts.length > 0 ? <div className="table-wrap"><table className="data ns-mini-table" aria-label={`${leg.venueName} 吃单滑点估算`}>
      <thead><tr><th>冲击规模</th><th className="num">买入均价 (VWAP)</th><th className="num">买方冲击</th><th className="num">卖出均价 (VWAP)</th><th className="num">卖方冲击</th></tr></thead>
      <tbody>{leg.impacts.map(row => <tr key={row.label}>
        <td>{row.label}{row.targetQuantity ? ` (${row.targetQuantity} ${base})` : ''}</td>
        <td className="num" title={row.buyVwap ?? undefined}>{formatPriceText(row.buyVwap)}{!row.buySufficient && row.buyVwap ? ' *' : ''}</td>
        <td className="num">{formatBpsAbs(row.buyImpactBps)}</td>
        <td className="num" title={row.sellVwap ?? undefined}>{formatPriceText(row.sellVwap)}{!row.sellSufficient && row.sellVwap ? ' *' : ''}</td>
        <td className="num">{formatBpsAbs(row.sellImpactBps)}</td>
      </tr>)}</tbody>
    </table>
    {leg.impacts.some(row => (!row.buySufficient && row.buyVwap) || (!row.sellSufficient && row.sellVwap)) ? <small className="muted">* 表示当前前 20 档深度不足以完全成交该规模</small> : null}
    </div> : null}
    {rowCount > 0 ? <div className="table-wrap"><table className="data ns-mini-table" aria-label={`${leg.venueName} L2 盘口`}>
      <thead><tr><th>买#</th><th className="num">买价</th><th className="num">买量 ({base})</th><th className="num">卖价</th><th className="num">卖量 ({base})</th></tr></thead>
      <tbody>{Array.from({ length: rowCount }, (_, i) => <tr key={i}>
        <td className="num muted">{i + 1}</td>
        <td className="num ok">{bids[i]?.price ?? '—'}</td>
        <td className="num">{bids[i]?.quantity ?? '—'}</td>
        <td className="num err">{asks[i]?.price ?? '—'}</td>
        <td className="num">{asks[i]?.quantity ?? '—'}</td>
      </tr>)}</tbody>
    </table></div> : <p className="muted">暂无 L2 深度数据</p>}
  </div>;
}

function TopQuote({ leg, old }: { leg: NativeLegDetail; old: boolean }) {
  const olp = leg.depthKind === 'olp_tiers';
  return <div className="ns-book-top" data-olp={olp} data-leg={leg.side} aria-label={leg.venueName + ' · ' + leg.settleAsset}>
    <strong>{leg.venueName} · {leg.settleAsset} <small>{timeLabel(leg.quoteTime)}</small></strong>
    <span className="ns-bid">{olp ? '买价' : '买一'} <b title={leg.bid ?? undefined}>{formatPriceText(leg.bid)}</b></span>
    <span className="ns-ask">{olp ? '卖价' : '卖一'} <b title={leg.ask ?? undefined}>{formatPriceText(leg.ask)}</b></span>
    {olp && <span className={leg.indicative ? undefined : 'ns-warn-text'}>
      {leg.quoteSource ?? '暂无询价来源'}{!leg.indicative && leg.quoteSource && ' · 仅供参考'}
    </span>}
    {!leg.bound && <small className="ns-warn-text">仅公开/未绑定</small>}
    {old && <small className="ns-warn-text">报价较旧</small>}
  </div>;
}

function LegDetailCard({ leg, base, old }: { leg: NativeLegDetail; base: string; old: boolean }) {
  const long = leg.side === 'long';
  const Direction = long ? ArrowUpRight : ArrowDownRight;
  return <article className="ns-leg-card" data-leg={leg.side} data-venue={leg.venue}>
    <header className="ns-leg-head">
      <h3><SpreadVenue venue={leg.venue} name={leg.venueName} />{leg.venueName}
        <span className="ns-direction"><Direction size={14} aria-hidden="true" />{long ? '做多' : '做空'}</span>
      </h3>
      <small className="muted">{leg.venueSymbol}</small>
    </header>
    <div className="ns-badges">
      <span className={`ns-tag ${leg.bound ? 'ok' : 'muted'}`}>{leg.bound ? '账户已绑定' : '仅公开/未绑定'}</span>
      {old ? <span className="ns-tag warn">报价较旧</span> : null}
    </div>
    <dl className="ns-kv-grid">
      <div><dt>买卖价差</dt><dd className="mono" title={leg.bidAskDiff ?? undefined}>{formatPriceText(leg.bidAskDiff)} · {formatBpsAbs(leg.bidAskBps)} {leg.bidAskPct !== null ? `(${leg.bidAskPct.toFixed(4)}%)` : ''}</dd></div>
      <div><dt>中间价 / 标记价</dt><dd className="mono" title={`${leg.mid ?? '—'} / ${leg.markPrice ?? '—'}`}>{formatPriceText(leg.mid)} / {formatPriceText(leg.markPrice)}</dd></div>
      <div>
        <dt>资金费率（{leg.funding.intervalHours !== null ? `${leg.funding.intervalHours}h 周期` : '周期未知'}）</dt>
        <dd className={`mono ${toneOf(leg.funding.rate)}`}>
          {formatRatePct(leg.funding.rate)} · 8h {formatRatePct(leg.funding.rate8h)}
          <span className="ns-annual">年化 {formatAnnualPct(leg.funding.annualized)}</span>
        </dd>
      </div>
      <div><dt>下次资金费结算</dt><dd className="mono">{timeLabel(leg.funding.nextAt)}</dd></div>
      <div>
        <dt>合约规格 / 当前持仓</dt>
        <dd className="mono">
          面值 {leg.spec.contractSize ?? '—'} · 步长 {leg.spec.quantityStep ?? '—'} · 持仓 {formatNativeLegPosition(leg, base)}
        </dd>
      </div>
      {leg.varMarket ? <div>
        <dt>Var 市场状态与规模</dt>
        <dd className="mono">
          {leg.varMarket.marketStatus === 'open' ? '开市中' : leg.varMarket.marketStatus === 'closed' ? '休市' : '未知'} · OI {formatUsdCompact(leg.varMarket.totalOiUsd)} · 24h {formatUsdCompact(leg.varMarket.volume24hUsd)}
        </dd>
      </div> : null}
    </dl>
    <footer className="ns-leg-foot muted">
      <span>来源：{leg.quoteSource ?? '未知'} · {timeLabel(leg.quoteTime)} 北京时间</span>
    </footer>
    {leg.warnings.map((w, i) => <p key={i} className="ns-warning-note" role="status">{w}</p>)}
  </article>;
}

export const NativeSpreadDetails = memo(function NativeSpreadDetails({
  symbol,
  longVenue,
  shortVenue,
  quantity,
  hasVarScreener,
  portfolio,
  serverNow,
  stalePortfolio,
  showTicket,
  refreshTrigger,
  onDetails,
  onExpired,
}: {
  symbol: string;
  longVenue: Venue;
  shortVenue: Venue;
  quantity: string;
  hasVarScreener: boolean;
  portfolio: NativePortfolioView;
  serverNow?: number;
  stalePortfolio: boolean;
  showTicket(): void;
  refreshTrigger: number;
  onDetails: (data: NativeSpreadDetailsView | null) => void;
  onExpired: () => void;
}) {
  const [debouncedQty, setDebouncedQty] = useState('');
  const [debouncedSymbol, setDebouncedSymbol] = useState(() => normalizeNativeSymbol(symbol));
  useEffect(() => {
    const trimmed = quantity.trim();
    const valid = /^\d+(?:\.\d{1,12})?$/.test(trimmed) && Number(trimmed) > 0 ? trimmed : '';
    const timer = setTimeout(() => setDebouncedQty(valid), 400);
    return () => clearTimeout(timer);
  }, [quantity]);
  useEffect(() => {
    const normalized = normalizeNativeSymbol(symbol);
    const timer = setTimeout(() => setDebouncedSymbol(normalized), 350);
    return () => clearTimeout(timer);
  }, [symbol]);

  const normalizedSym = normalizeNativeSymbol(symbol);
  const validQuery = Boolean(normalizedSym && isDynamicNativeSymbol(normalizedSym) && longVenue !== shortVenue);
  const activeSym = validQuery && debouncedSymbol && isDynamicNativeSymbol(debouncedSymbol) ? debouncedSymbol : null;
  const queryUrl = activeSym
    ? `/api/native-spread/details?symbol=${encodeURIComponent(activeSym)}&longVenue=${encodeURIComponent(longVenue)}&shortVenue=${encodeURIComponent(shortVenue)}${debouncedQty ? `&quantity=${encodeURIComponent(debouncedQty)}` : ''}`
    : null;

  const res = useLiveResource<NativeSpreadDetailsView>(queryUrl ?? '/api/native-spread/details', {
    intervalMs: 5_000,
    timeoutMs: 18_000,
    enabled: queryUrl !== null,
    onExpired,
  });

  const refresh = res.refresh;
  const lastTrigger = useRef(refreshTrigger);
  useEffect(() => {
    if (refreshTrigger !== lastTrigger.current) {
      lastTrigger.current = refreshTrigger;
      if (queryUrl !== null) void refresh();
    }
  }, [refreshTrigger, queryUrl, refresh]);

  // 输入有防抖期，此时不能把上一合约的价差挂在新标题下。
  const switching = normalizedSym !== activeSym;
  const mismatch = !switching && activeSym && res.data && !matchesNativeDetails(res.data, activeSym, longVenue, shortVenue);
  const data = switching || mismatch ? null : res.data;
  const localNow = useCoarseNow(1_000, res.receivedAt);
  const now = nativeBookNow(serverNow, data?.fetchedAt, res.receivedAt, localNow);
  // 与平仓比例共用同一份合约规格，切腿或断流后立即撤下旧规格。
  const current = res.status === 'ready' && !res.error && !res.resuming ? data : null;
  useLayoutEffect(() => { onDetails(current); }, [current, onDetails]);
  const expired = !recent(data?.fetchedAt, now);
  const oldLong = !!data && (expired || nativeQuoteStale(data.long, now));
  const oldShort = !!data && (expired || nativeQuoteStale(data.short, now));
  const oldQuotes = oldLong || oldShort;
  if (!validQuery) {
    return <section className="trading-panel execution-panel ns-details-panel" id="native-details" tabIndex={-1}>
      <header className="trading-panel-heading"><h2>标的跨所详情</h2>
        <button type="button" className="spread-shortcut ns-switch" onClick={showTicket}>返回委托</button>
      </header>
      <p className="execution-message">请先选择有效的 1:1 加密或股票/ETF 线性永续合约及两个不同的交易所。</p>
    </section>;
  }

  const stale = res.status !== 'ready' || Boolean(oldQuotes || res.error || res.resuming);
  const pairs = portfolio.pairs.filter(pair => pair.tradableNative && pair.symbol === normalizedSym
    && pair.longVenue === longVenue && pair.shortVenue === shortVenue);
  const position = pairs.length === 1 ? pairs[0] : null;
  const live = position && nativeLegLive(portfolio, position.long, stalePortfolio) && nativeLegLive(portfolio, position.short, stalePortfolio);
  return <>
    <section className="trading-panel execution-panel ns-details-panel cxw-instrument" aria-label="双边标的详情" id="native-details" tabIndex={-1}>
      <header className="trading-panel-heading cxw-title">
        <h2>{normalizedSym} <span>双边标的详情</span></h2>
        <NativeDirections longVenue={longVenue} shortVenue={shortVenue} />
      </header>

      {res.error && !data && !switching ? <p className="execution-message warning" role="status">读取标的详情失败：{res.error.message}</p> : null}
      {mismatch && <p className="execution-message warning" role="status">行情返回的合约与所选组合不符，请刷新详情。</p>}
      {res.error && data ? <p className="notice" role="status">详情刷新失败，暂保留上次数据：{res.error.message}</p> : null}
      {!data && (switching || res.status === 'loading') ? <p className="execution-message">正在读取两所盘口、深度与资金费…</p> : null}

      {data && <>
        {oldQuotes && <p className="ns-warning-note" role="status">部分报价较旧，请核对两腿报价时间。</p>}
        <div className="ns-kpi-grid" data-stale={stale}>
          <div className="ns-kpi-card">
            <span>开仓毛价差</span>
            <strong className={toneOf(data.pair.openSpreadPct)}>{formatSpreadPct(data.pair.openSpreadPct)}</strong>
            <small>{formatBpsSigned(data.pair.openSpreadBps)}{!stale && completeOpenDepth(data, quantity, now)
              ? ` · 按 ${data.quantity} ${data.base}：${formatSpreadPct(data.pair.execOpenSpreadPct)} (${formatBpsSigned(data.pair.execOpenSpreadBps)})`
              : quantity.trim() && data.quantity ? ' · 足量报价待核' : ''}</small>
          </div>
          <div className="ns-kpi-card">
            <span>平仓毛价差</span>
            <strong className={toneOf(data.pair.closeSpreadPct)}>{formatSpreadPct(data.pair.closeSpreadPct)}</strong>
            <small>{formatBpsSigned(data.pair.closeSpreadBps)}</small>
          </div>
          <div className="ns-kpi-card">
            <span>年化净资金费差</span>
            <strong className={toneOf(data.pair.funding.netAnnualized)}>
              {data.pair.funding.netAnnualized !== null ? `${data.pair.funding.direction === 'earn' ? '净收 ' : data.pair.funding.direction === 'pay' ? '净付 ' : ''}${formatAnnualPct(data.pair.funding.netAnnualized)}` : '—'}
            </strong>
            <small>8h {formatRatePct(data.pair.funding.net8h)}</small>
          </div>
        </div>
        <div className="ns-books-top" data-stale={stale}>
          <TopQuote leg={data.long} old={oldLong} /><TopQuote leg={data.short} old={oldShort} />
        </div>
        {data.pair.crossSettlement && <p className="ns-warning-note"><strong>跨币结算</strong> · {data.pair.settlementNote}</p>}
        <NativeOrderBooks data={data} now={now} stale={!current || expired} />
      </>}
      {position ? <div className="cxw-balance" aria-label="本组开仓与当前价差">
        <div><small>{!live && '上次 · '}多腿开仓均价</small><b>{formatNativePrice(position.long.entryPrice)} {position.long.quoteCurrency}</b></div>
        <div><small>空腿开仓均价</small><b>{formatNativePrice(position.short.entryPrice)} {position.short.quoteCurrency}</b></div>
        <div><small>开仓 / {live ? '当前' : '上次'}标记价差{position.crossSettlement && ' · 跨币'}</small>
          <b>{formatNativePercent(position.entrySpreadPercent, true)} / {formatNativePercent(position.markSpreadPercent, true)}</b></div>
      </div> : pairs.length > 1 && <button type="button" className="cxw-link" onClick={() => focusSpreadSection('native-positions')}>
        多组同向持仓 · 分别查看开仓均价</button>}
      <div className="ns-head-actions">
        {data && <span className={stale ? 'ns-warn-text' : 'muted'}>{res.resuming || (oldQuotes && res.status === 'ready') ? '上次数据' : refreshLabels[res.status]} · {timeLabel(data.fetchedAt)} 北京时间</span>}
        <button type="button" className="spread-shortcut ns-refresh" aria-label="刷新详情" title="刷新详情"
          disabled={switching || res.status === 'loading'} onClick={() => void refresh()}>
          <RefreshCw size={16} aria-hidden="true" />
        </button>
        <button type="button" className="spread-shortcut ns-switch" onClick={showTicket}>返回委托</button>
        {data && <>
          <button type="button" className="spread-shortcut" onClick={() => focusSpreadSection('native-legs')}>合约与费率</button>
          <button type="button" className="spread-shortcut" onClick={() => focusSpreadSection('native-depth')}>
            <ChevronsDown size={15} aria-hidden="true" />盘口深度
          </button>
        </>}
        <div className="ns-links">
          {hasVarScreener && <a href="#/var-screener">Var 标的筛选</a>}
          <a href="#/perpetual">合约价差机会</a>
        </div>
      </div>
    </section>
    {data && <section className="trading-panel ns-market-detail" aria-label="合约与费率" id="native-legs" tabIndex={-1}>
      <header className="trading-panel-heading">
        <h2>{normalizedSym} · 合约与费率</h2>
        <span>中间价差 {formatSpreadPct(data.pair.midSpreadPct)} · 双边买卖点差之和 {formatBpsAbs(data.pair.combinedBidAskBps)}</span>
        <span className={stale || data.pair.crossSettlement ? 'ns-warn-text' : ''}>
          {stale && '上次数据 · '}{data.pair.crossSettlement ? '跨币结算' : `${data.long.settleAsset} 同币结算`}
        </span>
      </header>
      <div className="ns-legs-grid">
        <LegDetailCard leg={data.long} base={data.base} old={oldLong} />
        <LegDetailCard leg={data.short} base={data.base} old={oldShort} />
      </div>

      <div className="ns-depth-grid" id="native-depth" tabIndex={-1} aria-label="双腿盘口深度" role="group">
        <h3>{normalizedSym} · 盘口深度 <small className={stale ? 'ns-warn-text' : 'muted'}>{stale && '上次数据 · '}{timeLabel(data.fetchedAt)} 北京时间</small></h3>
        <DepthTable side="long" leg={data.long} base={data.base} />
        <DepthTable side="short" leg={data.short} base={data.base} />
      </div>
    </section>}
  </>;
});
