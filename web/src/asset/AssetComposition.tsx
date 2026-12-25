import { memo, useMemo } from 'react';
import { ChevronRight } from 'lucide-react';
import type { Asset } from '../../../src/asset/types.ts';
import { assetComposition, badge, compositionScopeLabel, compositionTiles, compositionWarning, money, staleRow, stamp } from './asset-format.ts';
import { StatePanel } from '../StateViews.tsx';

export const AssetComposition = memo(function AssetComposition({ assets, now, onDetails }: { assets: Asset[]; now: number; onDetails: () => void }) {
  const { items, negative, warning } = useMemo(() => {
    const comp = assetComposition(assets, now);
    return { ...comp, items: compositionTiles(comp.holdings, comp.total), warning: compositionWarning(comp) };
  }, [assets, now]);
  return <section className="panel asset-composition" aria-label="持仓构成">
    <div className="panel-h"><h2>持仓构成</h2><span className="panel-h-right">{compositionScopeLabel(negative)} · 不含出金</span></div>
    {warning ? <p className="allocation-note warn-text">{warning}</p> : null}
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
