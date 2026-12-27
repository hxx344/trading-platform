// 区域一：全市场初筛雷达（支持标签、交易所、资产口径、排序与搜索过滤，并可一键加入观察池）。
import { ChevronDown } from 'lucide-react';
import { useMemo, useState } from 'react';
import { RADAR_TAG_LABELS, type RadarRowView } from '../../../src/token-regime/types.ts';
import { TableEmpty } from '../StateViews.tsx';
import {
  filterAndSortRadar,
  fmtCompactCoins,
  fmtCompactUsd,
  fmtFunding8h,
  fmtPrice,
  fmtSignedPct,
  type RadarAssetScope,
  type RadarSortKey,
  type RadarTagFilter,
} from './token-regime-form.ts';
import { signTone } from './shared.ts';

interface Props {
  radar: readonly RadarRowView[];
  stateStale: boolean;
  onSelectToken: (tokenId: string) => void;
  onQuickAdd: (row: RadarRowView) => void;
}

export function TokenRegimeRadarPanel({ radar, stateStale, onSelectToken, onQuickAdd }: Props) {
  const [radarOpen, setRadarOpen] = useState(true);
  const [radarTag, setRadarTag] = useState<RadarTagFilter>('all');
  const [radarVenue, setRadarVenue] = useState('all');
  const [radarQuery, setRadarQuery] = useState('');
  const [radarAssetScope, setRadarAssetScope] = useState<RadarAssetScope>('crypto');
  const [radarSort, setRadarSort] = useState<RadarSortKey>('intensity');

  const radarVenues = useMemo(() => {
    const set = new Set<string>();
    for (const r of radar) for (const v of r.venues) set.add(v);
    return [...set].sort();
  }, [radar]);

  const filteredRadar = useMemo(() => filterAndSortRadar(radar, {
    tag: radarTag,
    venue: radarVenue,
    query: radarQuery,
    assetScope: radarAssetScope,
    sortBy: radarSort,
  }), [radar, radarTag, radarVenue, radarQuery, radarAssetScope, radarSort]);

  return (
    <details className="panel token-regime-details" open={radarOpen} onToggle={e => setRadarOpen(e.currentTarget.open)}>
      <summary className="token-regime-section-summary">
        <div className="token-regime-alerts-summary-left">
          <ChevronDown size={15} className="token-regime-chevron" aria-hidden="true" />
          <div>
            <strong>区域一 · 全市场初筛雷达</strong>
            <small>按极端资金费率、跨所费差、短时涨跌与同覆盖所按币 OI 异动排序</small>
          </div>
        </div>
        <span className="token-regime-pill muted">显示 {filteredRadar.length} 条</span>
      </summary>

      <div className="token-regime-section-body">
        <div className="token-regime-toolbar">
          <div className="token-regime-seg" role="group" aria-label="异动标签筛选">
            {(['all', 'extreme_neg_funding', 'extreme_pos_funding', 'funding_spread', 'oi_surge', 'oi_drop', 'price_spike'] as const).map(tag => (
              <button
                key={tag}
                type="button"
                className={`token-regime-seg-btn ${radarTag === tag ? 'active' : ''}`}
                aria-pressed={radarTag === tag}
                onClick={() => setRadarTag(tag)}
              >
                {tag === 'all' ? '全部' : RADAR_TAG_LABELS[tag]}
              </button>
            ))}
          </div>
          <label className="token-regime-inline-field">
            <span>交易所</span>
            <select value={radarVenue} onChange={e => setRadarVenue(e.target.value)}>
              <option value="all">全部所</option>
              {radarVenues.map(v => <option key={v} value={v}>{v}</option>)}
            </select>
          </label>
          <label className="token-regime-inline-field">
            <span>口径</span>
            <select value={radarAssetScope} onChange={e => setRadarAssetScope(e.target.value as RadarAssetScope)}>
              <option value="crypto">仅加密</option>
              <option value="all">全部标的</option>
            </select>
          </label>
          <label className="token-regime-inline-field">
            <span>排序</span>
            <select value={radarSort} onChange={e => setRadarSort(e.target.value as RadarSortKey)}>
              <option value="intensity">综合异动</option>
              <option value="funding8h">8h 费率极值</option>
              <option value="fundingSpread">跨所费差</option>
              <option value="oi1h">1h OI 异动</option>
              <option value="change1h">1h 涨跌幅</option>
              <option value="change24h">24h 涨跌幅</option>
              <option value="oiUsd">OI 美元规模</option>
            </select>
          </label>
          <input
            type="search"
            className="token-regime-search-input"
            aria-label="搜索雷达币种"
            placeholder="搜币种符号…"
            value={radarQuery}
            onChange={e => setRadarQuery(e.target.value)}
          />
        </div>

        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>币种</th>
                <th>{stateStale ? '快照价格' : '现价'}</th>
                <th>15m / 1h / 24h</th>
                <th>8h 费率 / 跨所年化差</th>
                <th>按币 OI (主源) & 1h 异动</th>
                <th>触发标签</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {filteredRadar.length === 0 ? (
                <tr><td colSpan={7}><TableEmpty>当前筛选条件下暂无雷达候选币</TableEmpty></td></tr>
              ) : (
                filteredRadar.slice(0, 40).map(row => (
                  <tr key={row.symbol}>
                    <td>
                      <strong>{row.symbol}</strong>
                      <small className="token-regime-cell-sub">{row.venues.slice(0, 4).join(', ')}</small>
                    </td>
                    <td className="mono">{fmtPrice(row.price)}</td>
                    <td className="mono">
                      <span className={signTone(row.change15mPct)}>{fmtSignedPct(row.change15mPct, 1)}</span>
                      {' / '}
                      <span className={signTone(row.change1hPct)}>{fmtSignedPct(row.change1hPct, 1)}</span>
                      {' / '}
                      <span className={signTone(row.change24hPct)}>{fmtSignedPct(row.change24hPct, 1)}</span>
                    </td>
                    <td className="mono">
                      <span className={signTone(row.fundingRate8h)}>{fmtFunding8h(row.fundingRate8h)}</span>
                      <small className="token-regime-cell-sub">
                        差 {row.fundingSpreadAnnPct !== null ? `${row.fundingSpreadAnnPct.toFixed(1)}% 年化` : '—'}
                      </small>
                    </td>
                    <td className="mono">
                      {fmtCompactCoins(row.oiCoin)} {row.oiPrimaryVenue ? `(${row.oiPrimaryVenue})` : ''}
                      <small className={`token-regime-cell-sub ${signTone(row.oiChange1hPct)}`}>
                        1h {fmtSignedPct(row.oiChange1hPct, 1)} · {fmtCompactUsd(row.oiUsd)}
                      </small>
                    </td>
                    <td>
                      <div className="token-regime-tag-list">
                        {row.tags.length === 0 ? <span className="token-regime-meta">—</span> : row.tags.map(t => (
                          <span
                            key={t}
                            className={`token-regime-badge ${t === 'oi_drop' || t === 'extreme_pos_funding' ? 'danger' : t === 'extreme_neg_funding' || t === 'oi_surge' ? 'accent' : 'warning'}`}
                          >
                            {RADAR_TAG_LABELS[t]}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td>
                      {row.watchedTokenId ? (
                        <button type="button" className="button ghost" onClick={() => onSelectToken(row.watchedTokenId!)}>
                          查看详情
                        </button>
                      ) : (
                        <button type="button" className="button secondary" onClick={() => onQuickAdd(row)}>
                          + 加入观察池
                        </button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </details>
  );
}
