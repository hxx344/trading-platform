import { Brackets, Diamond } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import type { Book } from '../../../src/crossex/market.ts';
import { baseCoinOf } from '../../../src/crossex/pair.ts';
import { D } from '../../../src/crossex/pair-pricing.ts';
import type { MakerLeg, PairConfig, State } from '../../../src/crossex/types.ts';
import { useWorkbenchBooks } from './CrossExMarket.tsx';
import { VenueMark } from './VenueMark.tsx';
import { formatDecimal, sizeLabel, VENUE } from './crossex-form.ts';
import { bookOverlay, orderedBook, type BookOverlay } from './order-ladder.ts';
import { priceUnit } from './trade-trend.ts';
import type { CrossExVM } from './use-crossex.ts';
import './order-ladder.css';

type Leg = PairConfig['legA'];
type Depth = 1 | 3 | 5;
const value = (text: string) => formatDecimal(text, 18);
const unit = (leg: Leg) => sizeLabel(baseCoinOf(leg.symbol) ?? '份');

// 不截断更精细的原价。按本盘原始精度补零，确保同一列小数点对齐。
function priceColumn(book: Book | null, levels: number) {
  const rows = book ? [...book.bids.slice(0, levels), ...book.asks.slice(0, levels)] : [];
  const digits = Math.max(0, ...rows.map(([s]) => s.split('.')[1]?.length ?? 0));
  return (s: string) => {
    const [whole, fraction = ''] = s.split('.');
    return digits ? whole + '.' + fraction.padEnd(digits, '0') : s;
  };
}

function summaryFor(view: BookOverlay, id: MakerLeg, leg: Leg, visible: number, position: string, price: (text: string) => string) {
  const { maker, sweep, note } = view;
  if (!maker) return note && id === 'A' ? <small className="cx-warn">{note}</small> : null;
  const size = unit(leg);
  if (maker.leg === id) {
    const label = maker.live ? '本组' : '试算';
    return <div className="cxl-maker" data-live={maker.live}>
      <span><Diamond size={13} aria-hidden="true" />{label}{maker.side === 'BUY' ? '买单' : '卖单'}{maker.rpi && ' · RPI'}</span>
      <b>{price(maker.price)} × {value(maker.qty)} {size}</b>
      <small>{maker.live ? '挂单余量' : '拟挂 · 未下单'}{position && ' · ' + position}</small>
    </div>;
  }
  if (!sweep) return <small>{note}</small>;
  const count = sweep.takes.length;
  const missing = sweep.missing !== '0';
  return <div className="cxl-sweep">
    <span><Brackets size={14} aria-hidden="true" />预计市价{sweep.side === 'BUY' ? '买入' : '卖出'} {value(sweep.qty)} {size}</span>
    <b>{missing && '仅见 '}{price(sweep.first)}{count > 1 && ' → ' + price(sweep.last)}</b>
    <small>{missing ? '深度不足 · 缺 ' + value(sweep.missing) + ' ' + size
      : (maker.live ? '余量全成' : '首批全成') + ' · 预计 ' + count + ' 档'}
      {count > visible && ' · 含档外'}</small>
  </div>;
}

function Ladder({ leg, id, book, view, levels, source, picker, summary }: {
  leg: Leg; id: MakerLeg; book: Book | null; view: BookOverlay; levels: Depth;
  source: string; picker?: ReactNode; summary?: boolean;
}) {
  const own = view.maker?.leg === id ? view.maker : null;
  const sweep = !own && view.sweep;
  const side = own?.side === 'BUY' ? 'bids' : 'asks';
  const makerIndex = own && book ? book[side].slice(0, levels).findIndex(row => new D(row[0]).eq(own.price)) : -1;
  const price = priceColumn(book, levels);
  const edge = book?.[side][levels - 1];
  const position = !own || makerIndex >= 0 ? '' : !book ? '位置待刷新'
    : edge && (side === 'bids' ? new D(own.price).lt(edge[0]) : new D(own.price).gt(edge[0]))
      ? '当前档位外' : '当前档未见同价';
  const description = summaryFor(view, id, leg, levels, position, price);
  const venue = VENUE[leg.venue], long = leg.side === 'LONG';
  const symbol = baseCoinOf(leg.symbol);
  const header = <span className="cxl-title"><VenueMark venue={leg.venue} />{venue}
    <b className={long ? 'cx-up' : 'cx-down'}>{long ? '多' : '空'}</b></span>;
  if (summary) return description && <div>{header}{description}</div>;
  const maximum = book ? Math.max(...[...book.asks.slice(0, levels), ...book.bids.slice(0, levels)].map(row => Number(row[1]))) : 1;
  const name = venue + ' ' + symbol + (long ? ' 多' : ' 空') + '普通盘';
  function rows(key: 'asks' | 'bids') {
    const ask = key === 'asks';
    return Array.from({ length: levels }, (_, i) => {
      const index = ask ? levels - i - 1 : i;
      const row = book?.[key][index];
      const marker = side === key && index === makerIndex ? own : null;
      const take = sweep && (sweep.side === 'BUY') === ask && sweep.takes[index];
      const kind = marker ? marker.live ? 'live' : 'draft' : take ? 'take' : undefined;
      const label = (ask ? '卖' : '买') + (index + 1);
      return <tr key={label} data-side={key} data-order={kind}>
        <th scope="row">{label}</th>
        <td title={row?.[0]}>{row ? price(row[0]) : '—'}</td>
        <td title={row?.[1]}>{row ? <>
          <progress aria-hidden="true" value={Number(row[1])} max={maximum} />
          <span>{value(row[1])}</span></> : '—'}</td>
        {(own || sweep) && <td>{marker ? <b>{value(marker.qty)}</b> : take ? value(take) : '—'}</td>}
      </tr>;
    });
  }
  return <section className="cxl-book" data-leg={id} aria-label={name}>
    <header>{header}{picker}</header>
    <div className="cxl-meta"><span>{own ? '挂单腿' : view.maker ? '对冲腿' : '普通盘'}</span>
      <span>{priceUnit(leg.symbol)} / {unit(leg)}</span></div>
    <table aria-label={name + '订单簿'}>
      <thead><tr><th>档位</th><th>价格</th><th>数量</th>
        {own ? <th>{own.live ? '我的' : '拟挂'}</th> : sweep ? <th>预估</th> : null}</tr></thead>
      <tbody>
        {rows('asks')}
        <tr className="cxl-gap"><td colSpan={own || sweep ? 4 : 3}>
          {book ? <>价差 <b>{value(new D(book.asks[0][0]).minus(book.bids[0][0]).toFixed())}</b></> : source}
        </td></tr>
        {rows('bids')}
      </tbody>
    </table>
    <footer>{description || <small>{source} · {symbol}</small>}</footer>
  </section>;
}

export function WorkbenchBooks({ state, vm, summary }: { state: State; vm: CrossExVM; summary?: boolean }) {
  const { gate, hedge, books, displayDepth, changeDepth, status, regressedA, regressedB } = useWorkbenchBooks();
  const a = useMemo(() => orderedBook(books?.a ?? null), [books?.a]);
  const b = useMemo(() => orderedBook(books?.b ?? null), [books?.b]);
  const view = bookOverlay(state, vm, books && { a, b, time: books.time });
  if (summary && !view.maker) return null;
  const props = { view, levels: displayDepth, summary };
  const source = (book: Book | null, feed: typeof gate, regressed: boolean) =>
    !books ? status === '已暂停' ? status : '等待盘口' : regressed ? '回退待刷新' : !book && feed.book ? '盘口异常' : feed.source;
  const picker = <select aria-label="双腿订单簿档位" value={displayDepth}
    onChange={e => changeDepth({ displayDepth: Number(e.target.value) as Depth })}>
    {[1, 3, 5].map(n => <option key={n} value={n}>{n} 档</option>)}
  </select>;
  const pair = vm.activePair;
  const legs = <>
    <Ladder {...props} id="A" leg={pair.legA} book={a} source={source(a, gate, regressedA)} />
    <Ladder {...props} id="B" leg={pair.legB} book={b} source={source(b, hedge, regressedB)} picker={picker} />
  </>;
  return summary ? <div className="cxl-summary">{legs}</div> : legs;
}
