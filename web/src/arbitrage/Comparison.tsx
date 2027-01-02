import { useCallback, useState, type ReactNode } from 'react';
import { VENUE_NAMES } from '../../../src/contracts.ts';
import type { NativePortfolioView } from '../../../src/dual-leg/native-portfolio.ts';
import type { NativeSpreadDetails } from '../../../src/native-spread/details.ts';
import { nativeBaseOf } from '../../../src/live/native-symbols.ts';
import type { CatalogResponse, PairConfig } from '../../../src/crossex/types.ts';
import { baseCoinOf, limitOnlyVenue } from '../../../src/crossex/pair.ts';
import { quoteOf } from '../../../src/crossex/price-identity.ts';
import { QuoteSource, useWorkbenchBooks } from '../crossex/CrossExMarket.tsx';
import { api } from '../api.ts';
import { catalogEntryPath, entrySymbols, resolveEntry } from '../crossex/crossex-entry.ts';
import { entryDraft, formatDecimal } from '../crossex/crossex-form.ts';
import { useCrossExRead } from '../crossex/use-crossex-read.ts';
import { useDiscardNativeDraftOnDenial } from '../native-spread/native-tab-draft.ts';
import { advanceNativePortfolio } from '../native-spread/native-spread-form.ts';
import { readAccessDenied, type ResourceSnapshot } from '../live-resource.ts';
import { useCoarseNow, useLiveResource } from '../use-live-resource.ts';
import { useCrossCatalogGuard } from './cross-tab.ts';
import { useActiveCross } from './active.ts';
import { crossEstimate } from './comparison-cross.ts';
import { commonMinimum, comparisonSkew, type Estimate, type Row, validQuantity } from './comparison-depth.ts';
import { nativeEstimate } from './comparison-native.ts';
import { comparisonIssue, mapSelection, type Mapped } from './comparison-mapping.ts';
import type { Channel, Selection } from './selection.ts';
import './comparison.css';

type Props = { selection: Selection; onExpired: () => void; onSelect: (channel: Channel) => void };
type TableProps = Props & { mapped: Mapped; native: Estimate; quantity: string; setQuantity: (value: string) => void };
type CrossProps = TableProps & { pair: PairConfig; catalog: CatalogResponse };
type Read = Pick<ReturnType<typeof useCrossExRead>, 'state' | 'resource' | 'switching' | 'mainBlocked' | 'stale' | 'marketOnly'>
  & { busy?: boolean };
const clearCatalog = () => true;
const time = (at: number) => new Date(at).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
const number = (value: string, digits = 8) => formatDecimal(value, digits);
const ready = (resource: ResourceSnapshot<unknown>) =>
  resource.status === 'ready' && !resource.resuming && !resource.error;
const waiting = (resource: ResourceSnapshot<unknown>, name: string) =>
  resource.error?.message || (resource.status === 'offline' ? '连接已中断' : '正在核对' + name + '…');

function Grid({ native, cross, mapped, onSelect, selection, setQuantity }: TableProps & { cross: Estimate }) {
  const base = nativeBaseOf(mapped.native.symbol);
  const { longVenue, shortVenue } = mapped.native;
  const symbols = entrySymbols(mapped.contracts)!;
  const currencyIssue = comparisonIssue(symbols);
  const a = 'error' in native ? null : native, b = 'error' in cross ? null : cross;
  const fields: [string, (r: Row) => ReactNode][] = currencyIssue ? [['试算限制', () => null]] : [
    ['可执行价差', r => r.spread ? <strong>{formatDecimal(r.spread, 2, { signed: true })} bp</strong> : <span>{r.issue}</span>],
    ['多/空均价', r => r.prices && <>{number(r.prices[0], 12)} / {number(r.prices[1], 12)}</>],
    ['开仓手续费', r => <>{r.fees ? number(r.fees) + ' ' + r.cashUnit : '—'}<small>{r.feeSource}</small></>],
    ['预估初始保证金', r => <>{r.margin ? number(r.margin) + ' ' + r.cashUnit : '—'}<small>{r.marginSource}</small></>],
    ['资金利用率', r => r.utilization && number(r.utilization, 3) + '×'],
    ['可开量估算', r => <>{r.capacity ? number(r.capacity, 18) + ' ' + base : '—'}<small>{r.capacitySource}</small></>],
    ['盘口上限', r => number(r.depth, 18) + ' ' + base],
    ['最小量/步长', r => (r.minimum ? number(r.minimum, 18) : '—') + ' / ' + number(r.step, 18)],
    ['多/空时间', r => time(r.longAt) + ' / ' + time(r.shortAt)],
  ];
  const skew = a && b && comparisonSkew(a, b);
  const minimum = a && b && !skew && commonMinimum(a, b);
  const note = currencyIssue ? '' : skew ? '四个盘口相差超过 2 秒，读数仅供单独查看。'
    : a && b && !minimum ? '当前盘口和单笔规则下没有共同可试算量。'
    : !a || !b || a.issue || b.issue ? '两边尚未同时满足足量试算条件。' : '';
  return <>
    {note && <p role="status">{note} {minimum && <button type="button" className="button secondary"
      onClick={() => setQuantity(minimum)}>共同最小量 {number(minimum, 18)} {base}</button>}</p>}
    <table aria-label="双通道开仓试算">
      <thead><tr><th scope="col">同量开仓</th><th scope="col">原生跨所</th><th scope="col">CrossEx</th></tr></thead>
      <tbody>{fields.map(([label, cell], i) => <tr key={label}><th scope="row">{label}</th>
        {[native, cross].map((r, index) => 'error' in r
          ? i === 0 && <td key={index} rowSpan={fields.length}><span>{r.error}</span></td>
          : <td key={index}>{cell(r) || '—'}</td>)}
      </tr>)}</tbody>
      <tfoot><tr><th scope="row">选择通道</th>
        {(['native-spread', 'crossex'] as const).map((channel, i) => <td key={channel}>
          <button className="button secondary" type="button" onClick={() => onSelect(channel)}
            disabled={!currencyIssue && selection.channel !== channel && !(i ? b : a)}>
            {selection.channel === channel ? '返回' : '选择'}{i ? 'CrossEx' : '原生跨所'}</button>
        </td>)}
      </tr></tfoot>
    </table>
    {currencyIssue ? <p>可以只带合约和方向切换通道，目标通道会重新核对两腿。</p>
      : <p>均价按 {quoteOf(symbols[0])}/{base} 计算，价差为（空均价 ÷ 多均价 − 1）× 10,000 bp。资金利用率为多腿成交名义额 ÷ 两腿新增初始保证金。盘口时间为北京时间。</p>}
    <details><summary>估算口径与限制</summary>
      <p>多腿扫普通卖盘，空腿扫普通买盘。手续费按多、空顺序列出。CrossEx 未找到有效费率时沿用工作台默认假设，初始保证金含预留。
        {base === 'PEPE' && [longVenue, shortVenue].includes('binance') && 'Binance 每份 1,000 PEPE，已统一折算。'}
        {symbols.some(s => limitOnlyVenue(s.venue)) && '含限价专用合约，扫盘仅作价格参考。'}</p>
      <p>盘口上限只计可见深度与步长。可开量另计单笔上限和可用余额，原生按分所杠杆，CrossEx 按专户共享余额、方向容量及组合限额。未覆盖全部在途占额、持仓冲突、滑点保护和下单时复核，实际可开量以原通道预览为准。切换只带合约和方向。</p>
    </details>
  </>;
}

function WithBooks({ read, ...props }: CrossProps & { read: Read }) {
  const books = useWorkbenchBooks();
  const local = useCoarseNow(500, read.resource.receivedAt);
  const elapsed = Math.max(0, local - (read.resource.receivedAt ?? local));
  const current = books.books && read.state
    ? { ...books.books, time: Math.max(books.time, read.state.now + elapsed) } : null;
  const { legA, legB } = props.pair;
  const conflict = [legA, legB].some(({ venue, symbol }, i) => {
    if (venue !== 'HYPERLIQUID') return false;
    const frame = i ? books.frame?.hedge : books.frame?.gate;
    const base = baseCoinOf(symbol);
    return (!!frame && frame.native !== base) || (!!books.specs[symbol] && books.specs[symbol].native !== base);
  });
  const cross = !read.state || !ready(read.resource) || read.switching || read.busy
    ? { error: waiting(read.resource, 'CrossEx 组合') }
    : read.stale ? { error: 'CrossEx 账户现场或状态已过期' }
    : read.mainBlocked || conflict ? { error: 'CrossEx 主盘或实时规格待核' }
    : crossEstimate(props.mapped, props.catalog, props.pair, read.state, current, props.quantity, read.marketOnly);
  return <Grid {...props} cross={cross} />;
}

/** Only a native desk needs its own read-only CrossEx subscription. No command session is created. */
function ReadCross(props: CrossProps) {
  const draft = entryDraft(props.pair);
  const read = useCrossExRead(draft, false, props.onExpired, false, false, props.pair);
  if (!read.state || !read.bookTiming) return <Grid {...props} cross={{ error: waiting(read.resource, 'CrossEx 组合') }} />;
  return <QuoteSource key={read.sessionScope} short={draft.short} timing={read.bookTiming}
    market={read.state.market} enabled={!read.switching && ready(read.resource)} pair={read.activePair}>
    <WithBooks {...props} pair={read.activePair} read={read} />
  </QuoteSource>;
}

function Results({ mapped, ...props }: Omit<TableProps, 'native'>) {
  const { selection, onExpired } = props;
  const active = useActiveCross();
  const { symbol, longVenue, shortVenue } = mapped.native;
  const query = new URLSearchParams({ symbol, longVenue, shortVenue });
  if (selection.channel === 'native-spread' && selection.quantity &&
    /^\d+(?:\.\d{1,12})?$/.test(selection.quantity) && validQuantity(selection.quantity)) query.set('quantity', selection.quantity);
  const details = useLiveResource<NativeSpreadDetails>('/api/native-spread/details?' + query,
    { intervalMs: 5000, timeoutMs: 18000, onExpired });
  const state = useLiveResource<{ portfolio?: NativePortfolioView }>('/api/native-spread/state',
    { intervalMs: 3000, onExpired });
  useDiscardNativeDraftOnDenial(state.error);
  useDiscardNativeDraftOnDenial(details.error);
  const symbols = entrySymbols(mapped.contracts)!;
  // Do not retune or clear the page's one-shot entry read when this poll fails.
  const path = catalogEntryPath(symbols);
  const read = useCallback((signal: AbortSignal) => api<CatalogResponse>(path, { signal, timeoutMs: 20_000 }), [path]);
  const catalog = useLiveResource<CatalogResponse>(path + '#comparison',
    { intervalMs: 60_000, read, clearOnError: clearCatalog, onExpired });
  useCrossCatalogGuard(readAccessDenied(catalog.error));
  const local = useCoarseNow(500, state.receivedAt);
  const portfolio = state.data?.portfolio && ready(state)
    ? advanceNativePortfolio(state.data.portfolio, state.receivedAt, local) : null;
  // Only use elapsed browser time. Exchange, server and browser clocks need not agree.
  const now = portfolio?.now ?? active?.now ?? (details.data && details.receivedAt
    ? details.data.fetchedAt + Math.max(0, local - details.receivedAt) : NaN);
  const native = readAccessDenied(state.error) ? { error: '原生账户无读取权限' }
    : details.data && ready(details) ? nativeEstimate(mapped.native, details.data, portfolio, props.quantity, now)
      : { error: waiting(details, '原生盘口') };
  const grid = { ...props, mapped, native };
  if (!catalog.data || !ready(catalog)) return <Grid {...grid} cross={{ error: waiting(catalog, 'CrossEx 在售目录') }} />;
  let pair: PairConfig;
  // The final comparison rechecks this directory against the server clock in the CrossEx read.
  try { pair = resolveEntry(symbols, catalog.data); }
  catch (error) { return <Grid {...grid} cross={{ error: (error as Error).message }} />; }
  return active ? <WithBooks {...grid} pair={active.activePair} catalog={catalog.data} read={active} />
    : <ReadCross {...grid} pair={pair} catalog={catalog.data} />;
}

function Matched(props: Props & { mapped: Mapped }) {
  const { longVenue, shortVenue, symbol } = props.mapped.native;
  const base = nativeBaseOf(symbol);
  const error = comparisonIssue(entrySymbols(props.mapped.contracts)!);
  const [quantity, setQuantity] = useState(() => validQuantity(props.selection.quantity) ? props.selection.quantity! : '1');
  return <div className="arb-compare">
    <div className="arb-compare-size">
      <h3>{base} · {VENUE_NAMES[longVenue]} 多 / {VENUE_NAMES[shortVenue]} 空</h3>
      {!error && <label>试算数量<input aria-label="试算数量" inputMode="decimal" maxLength={43} value={quantity}
        onChange={e => setQuantity(e.target.value)} />{base}</label>}
    </div>
    {error ? <Grid {...props} quantity={quantity} setQuantity={setQuantity} native={{ error }} cross={{ error }} />
      : <Results {...props} quantity={quantity} setQuantity={setQuantity} />}
  </div>;
}

export function Comparison(props: Props) {
  const mapped = mapSelection(props.selection);
  if ('error' in mapped) return <p role="status">{mapped.error}</p>;
  return <Matched key={mapped.contracts} mapped={mapped} {...props} />;
}
