import { memo, useMemo } from 'react';
import { ChevronRight } from 'lucide-react';
import { knownAssetValue } from '../../../src/asset/asset-values.ts';
import type { Asset } from '../../../src/asset/types.ts';
import { EXCHANGE_NAMES, isExchangeMode } from '../../../src/asset/views.ts';
import { badge, money, staleRow, stamp } from './asset-format.ts';
import { StatePanel } from '../StateViews.tsx';

type Holding = { name: string; value: number; count: number; asset?: Asset };

// Only ledger rows contribute. Exchange balance details can describe the same equity several ways.
function composition(assets: Asset[], now: number) {
  let missing = 0, stale = 0, negative = 0, total = 0;
  const holdings: Holding[] = [];
  for (const asset of assets) {
    const project = asset.project.trim();
    if (project === '出金') continue;
    const value = knownAssetValue(asset);
    if (value === null) { missing++; continue; }
    if (staleRow(asset, badge(asset, now))) stale++;
    if (value <= 0) { negative += value; continue; }
    const name = isExchangeMode(asset.mode) && project.toLowerCase() === asset.mode ? EXCHANGE_NAMES[asset.mode] : project;
    holdings.push({ name, asset, value, count: 1 });
    total += value;
  }
  holdings.sort((a, b) => b.value - a.value);
  if (holdings.length > 4) {
    const other = holdings.splice(3);
    holdings.push({ name: '其他', count: other.length, value: other.reduce((sum, row) => sum + row.value, 0) });
  }
  return { holdings, total, missing, stale, negative };
}

// Slice the first project on the left, then divide the remaining area from the top.
// A narrow remainder stays stacked. The list supplies full names and shares for small tiles.
function tiles(holdings: Holding[], total: number) {
  let x = 0, y = 0;
  return holdings.map((row, index) => {
    const remaining = holdings.slice(index).reduce((sum, item) => sum + item.value, 0);
    const fraction = row.value / remaining;
    const vertical = index === 0 || (index === 2 && 360 - x > 180 - y);
    const width = (360 - x) * (vertical ? fraction : 1);
    const height = (180 - y) * (vertical ? 1 : fraction);
    const percent = row.value / total * 100;
    const share = percent < 0.1 ? '<0.1%' : percent.toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + '%';
    const tile = { ...row, x, y, width, height, share };
    if (vertical) x += width;
    else y += height;
    return tile;
  });
}

export const AssetComposition = memo(function AssetComposition({ assets, now, onDetails }: { assets: Asset[]; now: number; onDetails: () => void }) {
  const { items, missing, stale, negative } = useMemo(() => {
    const comp = composition(assets, now);
    return { ...comp, items: tiles(comp.holdings, comp.total) };
  }, [assets, now]);
  return <section className="panel asset-composition" aria-label="持仓构成">
    <div className="panel-h"><h2>持仓构成</h2><span className="panel-h-right">{negative < 0 ? '仅正估值' : '实际持有'} · 不含出金</span></div>
    {missing || stale || negative < 0 ? <p className="allocation-note warn-text">
      {[missing ? `部分估值，缺失 ${missing} 项` : '', stale ? `${stale} 项沿用旧值` : '', negative < 0 ? `负值合计 $${money(negative)}，已计入实际持有，未计入占比` : ''].filter(Boolean).join(' · ')}
    </p> : null}
    {items.length ? <div className="allocation-map">
      <svg viewBox="0 0 360 180" role="img" aria-label={'按项目估值占比，' + items.map(item => item.name + ' ' + item.share).join('，')}>
        {items.map(({ name, value, share, x, y, width, height }, index) => {
          const large = width >= 140 && height >= 80;
          const showName = height >= 54 && width >= Array.from(name).reduce((n, c) => n + (c.charCodeAt(0) > 127 ? 1 : 0.7), 0) * (large ? 19 : 14) + 12;
          return <svg className={large ? 'tile large' : 'tile'} key={index} x={x} y={y} width={width} height={height}>
            <title>{name} · ${money(value)} · {share}</title>
            <rect width="100%" height="100%" />
            {showName ? <text x="50%" y="50%" dy="-.26em">{name}</text> : null}
            {width >= 60 && height >= 24 ? <text x="50%" y="50%" dy={showName ? '1em' : '.35em'}>{share}</text> : null}
          </svg>;
        })}
      </svg>
    </div> : <StatePanel kind="empty" title="暂无可绘制的持仓" detail="尚无估值为正的持有项目。" />}
    <div className="panel-h"><h2>主要资产</h2><button type="button" className="text-button" onClick={onDetails}>全部明细<ChevronRight size={15} aria-hidden="true" /></button></div>
    {items.length ? <div className="table-wrap"><table className="allocation-list">
      <thead><tr><th scope="col">项目 / 类型</th><th scope="col">估值 / USD</th><th scope="col">更新时间</th></tr></thead>
      <tbody>{items.map(({ name, asset, share, value, count }, index) => <tr key={index}>
        <th scope="row"><strong>{name}</strong><small>{asset?.kind ?? count + ' 项合计'}</small></th>
        <td>{money(value)}<small>{share}</small></td>
        <td>{asset ? stamp(asset.updatedAt) : '—'}{asset && staleRow(asset, badge(asset, now)) ? <small className="warn-text">旧值</small> : null}</td>
      </tr>)}</tbody>
    </table></div> : null}
  </section>;
});
