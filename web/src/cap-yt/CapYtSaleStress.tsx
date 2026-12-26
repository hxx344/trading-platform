import { useState } from 'react';
import { fmtCompactNum, fmtPriceUsd, fmtSignedPct, fmtSignedUsd } from './cap-yt-form.ts';
import { capDrops, type saleStress } from './cap-yt-sale.ts';

type Stress = Exclude<ReturnType<typeof saleStress>, string>;
type Row = Stress['rows'][number];
const change = (v: number, start: number) => fmtSignedPct((v / start - 1) * 100, 1);
const tone = (n: number) => Math.abs(n) < .005 ? '' : n > 0 ? 'capyt-pos' : 'capyt-neg';
const amount = (n: number) => Math.abs(n) < .005 ? '约持平' : fmtSignedUsd(n);
const priceLabel = (n: number) => n < .000001 ? '$' + n.toExponential(3) : fmtPriceUsd(n, 6);
const dropLabel = (drop: number) => drop ? '跌 ' + drop + '%' : '现价';

function boundaryText({ boundary, values }: Row) {
  if (boundary.price !== null) return priceLabel(boundary.price);
  if (Math.abs(values[0]!) < .005 && !boundary.direction) return '均持平';
  return values[0]! > 0 ? '持有占优' : '现卖占优';
}

export function CapYtSaleStress({ result }: { result: Stress | string }) {
  const [selected, select] = useState<number>(20);
  if (typeof result === 'string') return <p className="capyt-note err">{result}</p>;
  const { rows, price, total, crossings, base, limit, expansion } = result;
  const current = rows[0]!, { boundary } = current;
  const first = crossings[0];
  return <>
    <dl className="capyt-kv-grid capyt-stress-stats">
      <div>
        <dt>维持现值 · 持有到期比现在卖出</dt>
        <dd><span className={'num ' + tone(base)}>{amount(base)}</span>
          <span className="capyt-note">CAP {priceLabel(price)} · 全网合格 YT {fmtCompactNum(total)}</span>
        </dd>
      </div>
      <div>
        <dt>CAP 持平价 · 全网 YT 不变</dt>
        <dd><span className="num">{boundaryText(current)} {boundary.price !== null && <small>{change(boundary.price, price)}</small>}</span>
          <span className="capyt-note">{boundary.price !== null
            ? (boundary.direction > 0 ? '低于此价，持有到期少得' : '高于此价，持有到期少得')
            : boundary.direction === 0 ? '差额不随 CAP 价格变化' : '正价范围内没有持平点'}</span>
        </dd>
      </div>
      <div>
        <dt>全网 YT 临界规模 · CAP 现价</dt>
        <dd><span className="num">{first ? <>{fmtCompactNum(first.size)} <small>{change(first.size, total)}</small></>
          : base > 0 ? '未见优势消失' : '未见持有占优'}</span>
          <span className="capyt-note">{first ? (first.ahead ? '增至此处后，持有开始占优' : '增至此处，持有失去优势')
            : '已采样至 ' + fmtCompactNum(limit) + ' YT'}</span>
        </dd>
      </div>
    </dl>
    {crossings.length > 1 && <p className="capyt-note-text">
      CAP 维持现价时，持有优势随全网 YT 增长多次变化。{crossings.map(c =>
        fmtCompactNum(c.size, 3) + (c.ahead ? ' 起占优' : ' 起不再占优')).join('，')}。
    </p>}
    <div className="capyt-chart-head">
      <span className="capyt-note-text">持有到期比现在卖出多得（+）或少得（−）多少美元</span>
      <div className="capyt-seg capyt-drop-select" role="group" aria-label="到期 CAP 跌幅">
        {capDrops.map(drop => <button key={drop} type="button" aria-pressed={selected === drop}
          className={'capyt-seg-btn' + (selected === drop ? ' active' : '')} onClick={() => select(drop)}>{dropLabel(drop)}</button>)}
      </div>
    </div>
    <div className="capyt-table-wrap">
      <table className="data capyt-stress" aria-label="到期 CAP 价格与全网合格 YT 对持有差额的影响">
        <thead><tr>
          <th scope="col">到期全网 YT</th>
          <th scope="col" className="num">持平 CAP 价</th>
          {capDrops.map(drop => <th key={drop} scope="col" className={'num' + (selected === drop ? '' : ' capyt-other-drop')}>
            CAP {dropLabel(drop)}<span>{priceLabel(price * (1 - drop / 100))}</span>
          </th>)}
        </tr></thead>
        <tbody>{rows.map(row => <tr key={row.size}>
          <th scope="row" className="num">{fmtCompactNum(row.size)}
            <span>{row.size === total ? '当前规模' : change(row.size, total)}</span>
          </th>
          <td className="num">{boundaryText(row)}
            {row.boundary.price !== null && <span>{change(row.boundary.price, price)}{row.boundary.direction < 0 ? ' · 高于少得' : ''}</span>}
          </td>
          {capDrops.map((drop, i) => <td key={drop} className={'num ' + tone(row.values[i]!) + (selected === drop ? '' : ' capyt-other-drop')}>
            {amount(row.values[i]!)}
          </td>)}
        </tr>)}</tbody>
      </table>
    </div>
    <p className="capyt-footnote">
      价格和全网合格 YT 从现值线性变到各档到期值。临界点为估算，百分比相对现值。
      全网 YT 每增加当前规模的 5% 采样一次，测至 10 倍，采样间可能另有转折。
      {result.path.tvl === null ? 'Total TVL 暂缺，沿用已知池。'
        : `各档 Total TVL 从 $${fmtCompactNum(result.path.tvl)} 线性变到 $${fmtCompactNum(result.path.endTvl)}。`}
      {expansion !== null && `约 ${expansion.toFixed(2)} 天后 TVL 达 $65M，扩容后的余池按剩余时间分配。`}
    </p>
  </>;
}
