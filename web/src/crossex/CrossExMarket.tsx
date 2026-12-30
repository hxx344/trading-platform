import { useListFilters } from '../shared/use-list-filters.ts';
import { createPortal } from 'react-dom';
import { createContext, memo, useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import type { Quote, Market } from '../../../src/crossex/market.ts';
import { baseCoinOf, formatLegShort, isLegacyKoruPair, legacyKoruPair, legacyKoruSymbol, pairKey, quoteCoinOf, READ_ONLY_MARKET, resolvePair } from '../../../src/crossex/pair.ts';
import { compareDepth, type Pricing } from '../../../src/crossex/pricing.ts';
import { isMarketOrderVenue, type PairConfig, type Preview, type ShortVenue, type Venue } from '../../../src/crossex/types.ts';
import { pepeHedge, OK_PEPE_CONTRACT } from '../../../src/crossex/pepe.ts';
import { entrySymbols } from './crossex-entry.ts';
import { displayBook, useCrossExBooks } from './use-crossex-books.ts';
import { clock, stamp } from '../labels.ts';
import { formatDecimal, marginLegLabels, num, quoteView, VENUE } from './crossex-form.ts';
import { Callout } from '../StateViews.tsx';
import { VenueMark } from './VenueMark.tsx';
import { WorkbenchTrend } from './WorkbenchTrend.tsx';
import { priceLabel, priceUnit, tradeIdentity } from './trade-trend.ts';
import { MakerBookContext } from './CrossExMakerAdvice.tsx';
import { topSpread } from './spread-series.ts';

export function Metric({ name, value, tone }: { name: string; value: ReactNode; tone?: 'up' | 'down' | 'warn' }) {
  return <div className="cx-metric"><span>{name}</span><strong className={tone && 'cx-' + tone}>{value}</strong></div>;
}

const QuoteCard = memo(function QuoteCard({ quote, now, long, label }: { quote: Quote; now: number; long: boolean; label?: string }) {
  const { expired, continuous, next, rate, period } = quoteView(quote, now);
  const error = quote.error?.replace(READ_ONLY_MARKET, '').replace(/[、，]+$/, '');
  const title = label ?? `${VENUE[quote.venue]} · ${long ? '多' : '空'}`;
  return <section className="cx-quote">
    <div className="cx-line">
      <h3 className={long ? 'cx-up' : 'cx-down'}><VenueMark venue={quote.venue} />{title}</h3>
      <small className={expired ? 'cx-warn' : 'muted'}>标记价 {expired ? '—' : formatDecimal(quote.mark, 12)} · {expired ? quote.markAt ? '已过期' : '暂无数据' : (quote.markTimeSource === 'request' ? '请求 ' : '') + clock(quote.markAt)}</small>
    </div>
    <div className="cx-line">
      <span>{period && period + ' '}{quote.venue === 'LIGHTER' && '预估'}资金费率 <b>{rate}</b></span>
      <span>{continuous ? '连续结算' : '下次 ' + (next ? stamp(next) : '—')}</span>
    </div>
    {error && <p className="err">状态快照 · {error}</p>}
  </section>;
});

function top(level?: [string, string], unit = '股') {
  return level ? <><b>{formatDecimal(level[0], 18)}</b> <small>{formatDecimal(level[1], 18)} {unit}</small></> : '—';
}

function bookTime(at?: number) {
  if (!at) return '—';
  const date = new Date(at);
  return date.toTimeString().slice(0, 8) + '.' + String(date.getMilliseconds()).padStart(3, '0');
}

const WS_LIMIT: Partial<Record<Venue, number>> = { GATE: 100, BINANCE: 20, OKX: 5, BYBIT: 50, HYPERLIQUID: 20 };

// 工作台与详细面板共用订阅。切换布局不能丢掉撤盘、规格或已见报价时间。
function useQuoteSource(short: ShortVenue, now: number, enabled: boolean, market: Market, pair: PairConfig) {
  const isLegacy = isLegacyKoruPair(pair);
  const legAVenue: Venue = isLegacy ? 'GATE' : pair.legA.venue;
  const legBVenue: Venue = isLegacy ? short : pair.legB.venue;
  const bookPair = !isLegacy ? { legASymbol: pair.legA.symbol, legBSymbol: pair.legB.symbol } : undefined;
  const mismatched = isLegacy
    ? short !== market.short.venue || market.gate.venue !== 'GATE'
      || Boolean(market.gate.symbol && market.gate.symbol !== legacyKoruSymbol('GATE'))
      || Boolean(market.short.symbol && market.short.symbol !== legacyKoruSymbol(short))
    : (market.gate.symbol !== pair.legA.symbol || market.short.symbol !== pair.legB.symbol
      || market.gate.venue !== legAVenue || market.short.venue !== legBVenue);
  const { frame, time, status, specs, restSpecs, withdrawn, changes } = useCrossExBooks(short, now, enabled, mismatched ? null : market, bookPair);
  const symA = bookPair?.legASymbol ?? legacyKoruSymbol('GATE');
  const symB = bookPair?.legBSymbol ?? legacyKoruSymbol(short);
  const gate = displayBook(frame?.gate ?? null, mismatched ? null : market.gate, time, withdrawn.gate, specs[symA], restSpecs[symA], changes[symA]);
  const hedge = displayBook(frame?.hedge ?? null, mismatched ? null : market.short, time, withdrawn.hedge, specs[symB], restSpecs[symB], changes[symB]);
  const switching = mismatched || gate.source === '规格待确认' || hedge.source === '规格待确认';
  const gateSide = legAVenue === 'GATE' ? gate : hedge;
  const rpi = gateSide.source === '规格待确认' ? gateSide : displayBook(frame?.rpi ?? null, null, time, withdrawn.rpi);
  const latest = useRef(new Map<string, number>());
  const a = gate.book?.at ?? 0, b = hedge.book?.at ?? 0;
  const regressedA = a > 0 && a < (latest.current.get(symA) ?? 0);
  const regressedB = b > 0 && b < (latest.current.get(symB) ?? 0);
  useLayoutEffect(() => {
    if (a && !regressedA) latest.current.set(symA, a);
    if (b && !regressedB) latest.current.set(symB, b);
  }, [a, b, symA, symB, regressedA, regressedB]);
  return { isLegacy, legAVenue, legBVenue, symA, symB, gate, hedge, rpi, switching, mismatched, frame, time, status, specs, regressedA, regressedB };
}

const BookContext = createContext<ReturnType<typeof useQuoteSource> | null>(null);

export function QuoteSource({ short, now, enabled, market, pair, children }: {
  short: ShortVenue; now: number; enabled: boolean; market: Market; pair: PairConfig; children: ReactNode;
}) {
  const value = useQuoteSource(short, now, enabled, market, pair);
  return <BookContext.Provider value={value}>{children}</BookContext.Provider>;
}

export const Quotes = memo(function Quotes({ market, pricing, short, feeBps, retired, preview, pair, emptyAmount, marketOnly, mainSymbol, onMainConflict, onExpired, children, terminal, liveHost, showTrend }: {
  terminal?: boolean; liveHost?: HTMLDivElement | null; showTrend?: boolean;
  children?: ReactNode;
  onExpired: () => void;
  emptyAmount: boolean; marketOnly: boolean; mainSymbol?: string; onMainConflict: (blocked: boolean) => void;
  market: Market; pricing: Pricing | null; short: ShortVenue; feeBps?: string; retired: boolean; preview: Preview | null; pair?: PairConfig;
}) {
  const { isLegacy, legAVenue, legBVenue, symA, symB, gate, hedge, rpi, switching, mismatched, frame, time, status, specs, regressedA, regressedB } = useContext(BookContext)!;
  const [{ displayDepth }, changeDepth] = useListFilters('crossex.depth', { displayDepth: [3, 1, 5] });
  const levels = marketOnly ? 5 : displayDepth;
  const expired = pricing && time >= pricing.expiresAt;
  const previewMatches = Boolean(preview && preview.expiresAt > time && (
    isLegacy || !pair ? preview.plan.short === short : pairKey(resolvePair(preview.plan)) === pairKey(pair)
  ));
  const previewQty = previewMatches ? preview!.pricing.next : null;
  const previewNextB = previewMatches ? (preview!.pricing.nextB ?? null) : null;
  const canEstimate = !regressedA && !regressedB && !switching && !expired && feeBps && pricing;
  const next = canEstimate ? previewQty ?? pricing.next : '0';
  const nextB = canEstimate ? previewNextB ?? pricing.nextB ?? null : null;
  const showRpiA = isLegacy || (legAVenue === 'GATE' && market.gate.rule?.supportRpi !== false);
  const showRpiB = !isLegacy && legAVenue !== 'GATE' && legBVenue === 'GATE' && market.short.rule?.supportRpi !== false;
  const showRpiCol = showRpiA || showRpiB;
  const legBQty = nextB ?? next;
  const sizes = useMemo(() => pair && pepeHedge(pair), [pair]);
  const { ordinary, reference, short: other, regular, inclusive, fee, pnl } = useMemo(
    () => compareDepth(gate.book, rpi.book, hedge.book, next, feeBps ?? '0', legBQty, showRpiB ? legBQty : next, sizes),
    [gate.book, rpi.book, hedge.book, next, feeBps, legBQty, showRpiB, sizes],
  );
  const selected = useMemo(() => (isLegacy || !pair ? legacyKoruPair(short) : pair), [isLegacy, pair, short]);
  const identity = useMemo(() => tradeIdentity(selected), [selected]);
  const first = symA === mainSymbol;
  const spec = (first ? market.gate : market.short).bookSpec;
  const ws = first ? frame?.gate : frame?.hedge;
  const base = mainSymbol && baseCoinOf(mainSymbol);
  const conflict = Boolean(mainSymbol && (switching || !spec || spec.native !== base
    || !(spec.at <= time + 1000 && time - spec.at < 30_000)
    || (ws && ws.native !== base) || (specs[mainSymbol] && specs[mainSymbol].native !== base)));
  const aster = legAVenue === 'ASTER' || legBVenue === 'ASTER';
  const blocked = conflict || (aster && switching);
  useLayoutEffect(() => { onMainConflict(blocked); }, [onMainConflict, blocked]);
  if (conflict) {
    return <Callout tone="warning">暂时无法确认 Hyperliquid 主盘，已隐藏双腿盘口，等待行情刷新。</Callout>;
  }
  const legATitle = !isLegacy && pair ? `${formatLegShort(pair.legA)} · ${priceLabel(pair.legA.symbol)}` : 'Gate 普通';
  const legBTitle = !isLegacy && pair ? `${formatLegShort(pair.legB)} · ${priceLabel(pair.legB.symbol)}` : VENUE[short];
  const a = { unit: isLegacy ? '股' : baseCoinOf(symA) ?? '', rest: market.gate };
  const b = { unit: isLegacy ? '股' : baseCoinOf(symB) ?? '', rest: market.short };
  const columns = [
    { ...a, name: legATitle, feed: gate, depth: ordinary, limit: WS_LIMIT[legAVenue], qty: next },
    ...(showRpiA ? [{ ...a, name: 'Gate 含 RPI', feed: rpi, depth: reference, limit: 100, qty: next }] : []),
    { ...b, name: legBTitle, feed: hedge, depth: other, limit: WS_LIMIT[legBVenue], qty: legBQty },
    ...(showRpiB ? [{ ...b, name: 'Gate 含 RPI', feed: rpi, depth: reference, limit: 100, qty: legBQty }] : []),
  ];
  const notionalPair = Boolean(!isLegacy && pair?.ratioMode === 'notional');
  const currency = isLegacy || !pair ? 'USDT' : quoteCoinOf(pair.legA.symbol);
  const mixed = !isLegacy && priceUnit(symA) !== priceUnit(symB);
  const mixedSettlement = !isLegacy && (!currency || currency !== quoteCoinOf(symB));
  const showSpreadRows = isLegacy || (!marketOnly && !mixed && !mixedSettlement && Boolean(
    pair && pair.ratioMode === 'qty' && (sizes || (entrySymbols(symA + '/' + symB) && Number(pair.ratio) === 1 && a.unit === b.unit))
    && pair.legA.side === 'LONG' && pair.legB.side === 'SHORT',
  ));
  const skew = showSpreadRows && (regular.skew || (showRpiA && inclusive.skew));
  const gateRefBook = showRpiA ? gate.book : hedge.book;
  const gateSkew = showRpiCol && gateRefBook && rpi.book && Math.abs(gateRefBook.at - rpi.book.at) > 2000;
  const value = (v?: string | null) => num(v, 2);
  const spread = (v?: string) => v ? value(v) + ' bp' : '—';
  // 不用一档价格替代深度不足或已过期的批量试算。
  const bbo = emptyAmount && !preview;
  const topReady = !regressedA && !regressedB && bbo && showSpreadRows && !switching && !regular.skew && gate.book && hedge.book;
  const topOpen = topReady ? topSpread(hedge.book?.bids[0]?.[0], gate.book?.asks[0]?.[0], sizes?.b, sizes?.a) : undefined;
  const topClose = topReady ? topSpread(gate.book?.bids[0]?.[0], hedge.book?.asks[0]?.[0], sizes?.a, sizes?.b) : undefined;
  // 分市场与主盘可能同名，不能用主盘小时线指代带前缀的合约。
  const mainBooks = [market.gate, market.short].every(q => q.venue !== 'HYPERLIQUID' ||
    (q.bookSpec?.native === baseCoinOf(q.symbol ?? '') && q.bookSpec.at <= time + 1000 && time - q.bookSpec.at < 30_000));
  const cards = !switching && <div className="cx-two">
    <QuoteCard quote={market.gate} now={time} long={isLegacy || pair?.legA.side === 'LONG'} label={!isLegacy ? legATitle : undefined} />
    <QuoteCard quote={market.short} now={time} long={!isLegacy && pair?.legB.side === 'LONG'} label={!isLegacy ? legBTitle : undefined} />
  </div>;
  // 只向委托区的建议组件传递已核实的普通盘。推送不触发整张委托表单重新试算。
  const books = switching || retired || status === '已暂停' ? null : { a: regressedA ? null : gate.book, b: regressedB ? null : hedge.book, time };
  // 一档独立于输入数量和批量滑点试算。两腿时间、原生标识或规格未核实时不合成价差。
  const valid = mainBooks && identity && books?.a && books.b && Math.abs(books.a.at - books.b.at) <= 2000;
  const long = identity?.reverse ? books?.b : books?.a, shortBook = identity?.reverse ? books?.a : books?.b;
  const units = identity?.sizes;
  const [longSize, shortSize] = identity?.reverse ? [units?.b, units?.a] : [units?.a, units?.b];
  const open = valid ? topSpread(shortBook?.bids[0]?.[0], long?.asks[0]?.[0], shortSize, longSize) : undefined;
  const close = valid ? topSpread(long?.bids[0]?.[0], shortBook?.asks[0]?.[0], longSize, shortSize) : undefined;
  const live = liveHost && createPortal(<>
    {([['开仓一档', open], ['平仓一档', close]] as const).map(([name, raw]) =>
      <div className="cxw-metric cxw-spread" key={name}
        title={!identity ? '标的、方向、计价或配比不可比' : !valid ? '等待同步普通盘' : '普通盘卖出价 ÷ 买入价 − 1'}>
        <span>{name}</span><strong className={Number(raw) > 0 ? 'cx-up' : Number(raw) < 0 ? 'cx-down' : ''}>
          {raw == null ? '—' : formatDecimal(raw, 2, { signed: true }) + ' bp'}
        </strong>
      </div>)}
    <div className="cxw-tape" aria-label="实时盘口">
      {[selected.legA, selected.legB].map((leg, i) => {
        const book = i ? books?.b : books?.a;
        const buy = leg.side === 'LONG';
        return <div key={leg.symbol}><span>{VENUE[leg.venue]} {buy ? '卖一' : '买一'}</span>
          <b>{book?.[buy ? 'asks' : 'bids'][0]?.[0] ?? '—'}</b></div>;
      })}
      <div><span>{valid ? clock(Math.min(books.a!.at, books.b!.at)) : '实时盘口'}</span>
        <b className={valid ? 'cx-up' : 'cx-warn'}>{!books?.a || !books.b ? '待刷新' : !identity ? '独立报价' : valid ? '同步' : '待同步'}</b></div>
    </div>
  </>, liveHost);
  const depth = <section className="panel cx-quotes">
    <div className="panel-heading"><h2>双腿盘口</h2>
      <small className={status && status !== '连接中' ? 'cx-warn' : 'muted'}>{status && '推送' + status + ' · '}{isLegacy ? 'USDT / 股' : '各腿原计价币 / 标的数量'} · 本地时间</small>
      {!marketOnly && <div className="cx-seg cx-levels" role="group" aria-label="显示档位">
        {([1, 3, 5] as const).map(n => <button type="button" key={n} aria-pressed={n === levels} onClick={() => changeDepth({ displayDepth: n })}>{n} 档</button>)}
      </div>}
    </div>
    {showSpreadRows && <div className="cx-spreads">
      {(['open', 'close'] as const).map(side => {
        const raw = bbo ? (side === 'open' ? topOpen : topClose) : regular[side]?.spreadBps;
        return <div key={side} data-spread={side}>
          <span>{bbo ? '一档参考' : '本批'}{side === 'open' ? '开仓' : '平仓'}价差</span>
          <strong className={Number(raw) > 0 ? 'cx-up' : Number(raw) < 0 ? 'cx-down' : undefined}>{spread(raw)}</strong>
          {showRpiA && !bbo && <small>含 RPI <b>{spread(inclusive[side]?.spreadBps)}</b></small>}
        </div>;
      })}
      {!bbo && <div><span>即开即平净额</span><strong>{value(pnl)}</strong><small>{currency} · 每腿假设 {feeBps ?? '—'} bp</small></div>}
    </div>}
    {marketOnly && cards}
    <div className="panel-body">
      {sizes && <small className="muted">1 份 1000PEPE = 1,000 PEPE。盘口和委托沿用原单位，价差按每 PEPE 计算。</small>}
      {!marketOnly && !bbo && <div className="cx-line"><b>{previewQty ? '预览首批' : '试算本批'} {next === '0' ? '—' : num(next, 8)} {a.unit}{!isLegacy && next !== '0' && nextB ? ` / ${num(nextB, 8)} ${b.unit}` : ''}</b>
        <span>{isLegacy ? `开仓买 Gate、卖 ${VENUE[short]}，平仓反向` : pair ? `${formatLegShort(pair.legA)} + ${formatLegShort(pair.legB)}（1:${pair.ratio} ${pair.ratioMode === 'notional' ? '名义' : sizes ? '数量' : '同量'}）` : ''}</span></div>}
      <div className="table-wrap">
        <table className="cx-compare cx-depth" aria-label="双腿盘口对照">
          <thead><tr><th scope="col">原生深度</th>{columns.map(({ name, feed, limit, rest }) =>
            <th key={name} scope="col"><b>{name}</b>
              <small className={feed.source === 'WS' || feed.source === 'REST 更新' ? 'muted' : 'cx-warn'}>{feed.source}{feed.source === 'WS' && feed.book && ' · ' + (limit ?? Math.min(feed.book.bids.length, feed.book.asks.length)) + ' 档'}</small>
              <small>{feed.book === rest && rest.bookTimeSource === 'request' && '请求 '}{bookTime(feed.at)}</small>
            </th>)}</tr></thead>
          <tbody>
            {(['asks', 'bids'] as const).map(side => Array.from({ length: levels }, (_, row) => {
              const i = side === 'asks' ? levels - row - 1 : row;
              return <tr key={side + i} className={'cx-' + side}><th scope="row">{side === 'bids' ? '买' : '卖'}{'一二三四五'[i]}</th>
                {columns.map(({ name, feed, unit }) => <td key={name}>{top(feed.book?.[side][i], unit)}</td>)}
              </tr>;
            }))}
            <tr><th scope="row">点差 · bp</th>{columns.map(({ name, depth }) => <td key={name}>{value(depth?.width)}</td>)}</tr>
            {!marketOnly && !bbo && (['buyVwap', 'sellVwap'] as const).map(side =>
              <tr key={side}><th scope="row">{side === 'buyVwap' ? '买入' : '卖出'}均价</th>
                {columns.map(({ name, depth, qty }) => <td key={name}>
                  {depth && qty !== '0' && !depth[side] ? <span className="cx-warn">深度不足</span> : num(depth?.[side], sizes || aster ? 12 : 6)}
                </td>)}
              </tr>)}
            {!marketOnly && notionalPair && <tr className="cx-pair"><th scope="row">配比偏差</th>
              <td colSpan={columns.length}><b>{!regressedA && !regressedB && !switching && !expired && pricing?.worstBps ? `${num(pricing.worstBps, 2)} bp` : '—'}</b> <small className="muted">（异标的按名义比例 1:{pair?.ratio} 核对，非绝对价差）</small></td>
            </tr>}
          </tbody>
        </table>
      </div>
      {(skew || gateSkew) && <small className="cx-warn">{skew ? '两腿相差超过 2 秒，已隐藏对应价差。' : ''}{gateSkew ? '两套 Gate 盘口相差超过 2 秒。' : ''}</small>}
      {(regressedA || regressedB) && <small className="cx-warn">回退快照早于上一笔报价，等待新盘口。</small>}
      {!mixed && mixedSettlement && <small className="muted">结算币不同，批量试算不合并费用和净额。</small>}
      {mixed && <small className="muted">两腿计价币不同，原生盘口仅显示各腿价格与深度。</small>}
      {expired && <small className="cx-warn">本批试算快照已过期，等待状态刷新。</small>}
      {showRpiCol && <small className="muted">含 RPI 的深度已包含普通盘。实盘只按普通盘复核。</small>}
    </div>
    {showTrend && !terminal && !retired && mainBooks && !mismatched &&
      <WorkbenchTrend key={pairKey(selected)} pair={selected} onExpired={onExpired} />}
    {!marketOnly && cards}
    {showSpreadRows && <details className="cx-fees">
      <summary>价差口径与费用{!bbo && <span>本批往返 {value(fee)} {currency}</span>}</summary>
      {!bbo && <div className="cx-line"><span>开仓手续费 {value(regular.open?.fee)} {currency}</span><span>平仓手续费 {value(regular.close?.fee)} {currency}</span></div>}
      <p>价差 =（卖价 − 买价）÷ 买价。未填金额时取普通盘买一和卖一，试算时取本批均价。点差按中间价计算，净额不含股息差和资金费。</p>
    </details>}
    {!showSpreadRows && <div className="panel-body"><small className="muted">{marketOnly ? '展示每侧前五档，点差按本腿中间价计算。' : notionalPair ? '异标的名义对冲模式按各腿标记价与实时汇率折算 USD 后核对比例。' : '各腿点差按本腿中间价计算。'}</small></div>}
  </section>;
  return <>{live}
    {terminal ? <>
      <div className="cxw-book" aria-label="实时一档">
        {[selected.legA, selected.legB].map((leg, i) => {
          const book = i ? books?.b : books?.a, feed = i ? hedge : gate;
          return <section key={leg.symbol}>
            <h3 title={leg.symbol}><VenueMark venue={leg.venue} />{VENUE[leg.venue]} <small>{book ? feed.source : '待刷新'}</small></h3>
            {(['bids', 'asks'] as const).map(side => <div key={side} title={'价格 ' + priceLabel(leg.symbol) + ' · 数量 ' + baseCoinOf(leg.symbol)} className={side === 'bids' ? 'cx-up' : 'cx-down'}>
              <span>{side === 'bids' ? '买一' : '卖一'}</span>{top(book?.[side][0], '')}
            </div>)}
          </section>;
        })}
      </div>
      <details className="cxw-depth"><summary>盘口深度与批量试算
        <small>{books?.a && books.b ? clock(Math.min(books.a.at, books.b.at)) + ' · 本地' : '等待更新'}</small>
      </summary>{depth}</details>
    </> : depth}
    <MakerBookContext.Provider value={books}>{children}</MakerBookContext.Provider>
  </>;
});

function capacity(quote: Quote, now: number) {
  if (quote.capacityError) return <span className="cx-warn">{quote.capacityError}</span>;
  if (!quote.capacityAt || now - quote.capacityAt >= 6000) return <span className="cx-warn">待刷新</span>;
  return quote.capacity === null ? '未列低容量' : num(quote.capacity, 2);
}

export const Risk = memo(function Risk({ market, pricing, now, live, busyJob, existingQty, pair, marginUnit }: {
  market: Market; pricing: Pricing | null; now: number; live: boolean; busyJob: boolean; existingQty?: string | null; pair?: PairConfig;
  marginUnit: 'USDT' | 'USD';
}) {
  const { gate, short } = market;
  const isLegacy = !pair || isLegacyKoruPair(pair);
  const unit = isLegacy ? '股' : '标的数量';
  const mainUnit = isLegacy ? '股' : baseCoinOf(pair.legA.symbol);
  const [labelA, labelB] = isLegacy ? ['Gate 多', VENUE[short.venue] + ' 空'] : marginLegLabels(pair);
  const risk = (q: Quote) => q === gate ? pricing?.gate : pricing?.short;
  const leverage = (value?: string) => value ? value + '×' : '—';
  const rows: [string, (q: Quote) => ReactNode][] = [
    ['名义价值', q => num(risk(q)?.notional, 2)],
    ['档位 / 上限杠杆', q => risk(q) ? '第 ' + risk(q)!.tier + ' 档 / ' + leverage(risk(q)!.maxLeverage) : '—'],
    ['默认 / ' + (live ? '实际杠杆' : '模拟杠杆'), q => leverage(q.rule?.defaultLeverage) + ' / ' + leverage(risk(q)?.leverage)],
    ['挂单 IM', q => num(risk(q)?.orderIM, 2)],
    ['持仓 IM / MM', q => num(risk(q)?.positionIM, 2) + ' / ' + num(risk(q)?.positionMM, 2)],
    ['可开额度', q => capacity(q, now)],
    ['单笔限价上限 · ' + unit, q => num(q.rule?.maxLimit, 8)],
    ['单笔市价上限 · ' + unit, q => !isMarketOrderVenue(q.venue) ? '不支持' : num(q.rule?.maxMarket, 8)],
    ['最小数量 / 步长', q => num(q.rule?.min, 8) + ' / ' + num(q.rule?.step, 8)],
    ['最低金额 / 价格步长', q => num(q.rule?.minNotional) + ' / ' + (q.symbol === OK_PEPE_CONTRACT ? formatDecimal(q.rule?.tick, 12) : num(q.rule?.tick, 8))],
  ];
  if (gate.venue === 'LIGHTER' || short.venue === 'LIGHTER') {
    rows.push(['单笔名义上限 · USDC', q => num(q.bookSpec?.lighter?.maxQuote, 6)]);
  }
  return <section className="panel cx-risk">
    <div className="panel-heading"><h2>全仓保证金与限额</h2><small className="muted">{existingQty ? '含已有 ' + num(existingQty, 8) + ' ' + mainUnit : '草稿总量'} · 两腿相加 · {marginUnit}</small></div>
    <div className="cx-metrics">
      <Metric name="挂单初始 IM" value={num(pricing?.orderIM, 2)} />
      <Metric name="持仓初始 IM" value={num(pricing?.positionIM, 2)} />
      <Metric name="维持 MM" value={num(pricing?.positionMM, 2)} />
      <Metric name={'主腿步长 · ' + mainUnit} value={num(pricing?.step, 8)} />
    </div>
    <div className="panel-body">
      {pricing && now >= pricing.expiresAt && <Callout tone="warning">行情、账户或规则已过期，等待下一次刷新。</Callout>}
      {busyJob ? <small className="muted">{existingQty ? '按已有持仓与草稿合计试算' : '按草稿总量试算'}。任务有未决委托时，不估算剩余保证金。</small>
        : <div className="cx-line"><span>草稿开仓估算（含缓冲）</span><b>{num(pricing?.requiredMargin, 2)} {marginUnit}</b></div>}
      <details className="cx-rules"><summary>查看各腿限额与保证金规则</summary>
        <table className="cx-compare">
          <thead><tr><th>CrossEx 规则</th><th>{labelA}</th><th>{labelB}</th></tr></thead>
          <tbody>{rows.map(([label, show]) => <tr key={label}><th>{label}</th><td>{show(gate)}</td><td>{show(short)}</td></tr>)}</tbody>
        </table>
        <small className="muted">未列低容量仅表示未触及平台披露阈值。开仓按限价预留每腿 0.075% × 2（市价对冲腿按标记价、对手一档与吃单末档较高者估算），持仓按标记价另加 0.075%，维持保证金扣除速算额。实际手续费另计。{existingQty ? '名义价值、档位与持仓 IM/MM 按已有持仓与本次开仓合并计算；挂单 IM 与开仓估算仅计本次新增。' : ''}</small>
      </details>
    </div>
  </section>;
});

export const Dividend = memo(function Dividend({ pricing }: { pricing: Pricing | null }) {
  return <details className="panel cx-dividend">
    <summary className="panel-heading"><h2>KORU 股息差情景</h2><strong>{num(pricing?.dividendPnl, 2)} USDT</strong></summary>
    <div className="panel-body">
      <p><a href="https://www.gate.com/zh/help/crossex/functional/103152" target="_blank" rel="noopener noreferrer">Gate 分红规则</a>　<span className="cx-warn">KORU 派息待公告</span>。按输入的每股差额试算，不计入成交收益。</p>
      <p><a href="https://www.binance.com/zh-TC/support/faq/detail/7ced719b5e9a4859a1864c2fe657309f" target="_blank" rel="noopener noreferrer">Binance 豁免 KORU</a>，<a href="https://www.okx.com/zh-hans/help/corporate-actions-handling-mechanism" target="_blank" rel="noopener noreferrer">OKX 豁免杠杆 ETF 现金分红</a>。普通资金费与除息跳空单独核算。</p>
    </div>
  </details>;
});
