import { RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { parseFundingRankingSnapshot, type FundingRankingSnapshot } from '../../../src/funding-ranking/snapshot.ts';
import { Callout, StatePanel } from '../StateViews.tsx';
import { scannerPercent, scannerPolarity } from '../monitor-perpetual/perpetual-scanner-parts.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import {
  buildFundingRankingPath,
  formatRankingCompactUsd,
  loadFundingRankingPrefs,
  saveFundingRankingPrefs,
  type FundingRankingQuery,
} from './funding-ranking-form.ts';

const displayTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const statusLabels: Record<FundingRankingSnapshot['status'], string> = {
  connecting: '等待公开行情', live: '实时', partial: '部分数据可用', snapshot: '上次快照', unavailable: '暂无有效行情',
};

function Time({ at }: { at: number }) {
  return <time dateTime={new Date(at).toISOString()}>{displayTime.format(at)}</time>;
}

export default function FundingRanking({ onExpired }: { onExpired: () => void }) {
  const [query, setQuery] = useState<FundingRankingQuery>(() => loadFundingRankingPrefs());
  useEffect(() => { saveFundingRankingPrefs(query); }, [query]);
  const path = useMemo(() => buildFundingRankingPath(query), [query]);
  const { data, error, status, refresh } = useLiveResource(path, {
    intervalMs: 10_000, timeoutMs: 5_000, parse: parseFundingRankingSnapshot, onExpired,
  });
  const offline = status === 'offline';
  const failed = offline || status === 'error';
  const live = status === 'ready' && data?.status === 'live';
  const waiting = status === 'loading' || status === 'paused';
  const stale = Boolean(data?.rows.length && failed);
  const historical = stale || waiting || data?.status === 'snapshot';
  const label = stale ? '已陈旧' : offline ? '网络离线' : failed ? '读取失败'
    : status === 'paused' ? '已暂停更新' : waiting ? (data ? '等待更新' : '读取中')
      : data ? statusLabels[data.status] : '读取中';
  const coverage = data?.coverage;
  const curated = query.mode === 'curated';

  return <section aria-label="公开资金费率排行">
    <div className="scanner-curated-bar" role="region" aria-label="资金费率排行筛选模式">
      <div className="scanner-var-seg" role="group" aria-label="精选与全市场切换">
        <button
          type="button"
          className={curated ? 'is-active' : undefined}
          aria-pressed={curated}
          onClick={() => setQuery(prev => ({ ...prev, mode: 'curated' }))}
        >
          精选：高FDV强流动
        </button>
        <button
          type="button"
          className={!curated ? 'is-active' : undefined}
          aria-pressed={!curated}
          onClick={() => setQuery(prev => ({ ...prev, mode: 'all' }))}
        >
          全市场
        </button>
      </div>
      <span className="scanner-curated-summary">
        {curated
          ? 'Top100 / FDV≥$1B · 24h量/OI≥$5M · 排除 Kraken（先精选过滤再取前 30）'
          : '全市场所有永续合约实时费率前 30'}
      </span>
      {curated ? (
        <div className="scanner-curated-checks">
          <label className="scanner-curated-check" title="全部已接入永续场所均已提供单边 OI；若存在无合约 OI 场所则按 24h 成交额 ≥ 门槛核验">
            <input
              type="checkbox"
              checked={query.allowUnsupportedOiByVolume}
              onChange={e => setQuery(prev => ({ ...prev, allowUnsupportedOiByVolume: e.target.checked }))}
            />
            无合约OI场所按24h量核验
          </label>
          <label className="scanner-curated-check">
            <input
              type="checkbox"
              checked={query.excludeKraken}
              onChange={e => setQuery(prev => ({ ...prev, excludeKraken: e.target.checked }))}
            />
            排除 Kraken
          </label>
        </div>
      ) : null}
    </div>
    <div className="scanner-status">
      <div className={`perp-connection${live ? '' : ' is-warning'}`} role="status"><i aria-hidden="true"/>
        {label}
      </div>
      {coverage && data ? <span>{historical ? '快照时 · ' : ''}{coverage.onlineVenues} / {coverage.venues} 场所在线 · {coverage.eligible} / {coverage.contracts} 合约有效 · 缺失 {coverage.missing} · 过期或断线 {coverage.stale} · 更新 <Time at={data.generatedAt}/> 北京时间</span> : null}
      <button type="button" className="perp-refresh" onClick={() => void refresh()} disabled={status === 'loading' || offline}><RefreshCw size={15} aria-hidden="true"/>刷新</button>
    </div>
    {stale ? <Callout tone="warning" role="status">{offline ? '网络已断开，显示上次收到的排行。' : '排行暂不可用，显示上次收到的排行。'}</Callout> : null}
    {curated && data?.fundamentalsStatus && !data.fundamentalsStatus.ready ? (
      <Callout tone={data.fundamentalsStatus.error ? 'warning' : 'info'} role="status">
        {data.fundamentalsStatus.error
          ? `Top100 / FDV 基本面同步暂时受限（${data.fundamentalsStatus.error}），可先切换至「全市场」查看。`
          : 'Top100 / FDV 基本面正在预热，完成后将自动刷新高FDV 精选排行。'}
      </Callout>
    ) : null}
    {data?.rows.length ? <>
      <p className="scanner-data-note">展示前 {data.rows.length} 条。年化按当前费率外推，时间均为北京时间。</p>
      <div className="perp-table-wrap scanner-table-wrap" tabIndex={0} role="region" aria-label="资金费率表格，可横向滚动">
        <table className="perp-table perp-scanner-table" aria-label="按 8 小时费率降序排列">
          <thead><tr><th scope="col">合约 / 场所</th><th scope="col">FDV / 排名</th><th scope="col">24h 量 / OI</th><th scope="col">原周期费率</th><th scope="col" aria-sort="descending">8 小时费率</th><th scope="col">预估年化</th><th scope="col">来源时间</th><th scope="col">采集时间</th></tr></thead>
          <tbody>{data.rows.map(row => <tr key={`${row.exchange}:${row.symbol}`}>
            <th scope="row" className="perp-base-cell"><div><strong>{row.symbol}</strong><small>{row.exchangeName} · {row.quoteCurrency}</small></div></th>
            <td className="perp-time">
              <span>{row.fdvUsd != null ? formatRankingCompactUsd(row.fdvUsd) : '—'}</span>
              {row.marketCapRank != null ? <small>#{row.marketCapRank}</small> : null}
            </td>
            <td className="perp-time">
              <span>{formatRankingCompactUsd(row.volume24hUsd)}</span>
              <small>
                OI {row.openInterestUsd != null ? formatRankingCompactUsd(row.openInterestUsd) : (row.oiSupported === false ? '未披露' : '—')}
                {row.oiFallback ? ' · 按量核验' : ''}
              </small>
            </td>
            <td className="perp-time"><span className={scannerPolarity(row.fundingRate)}>{scannerPercent(row.fundingRate * 100)}</span><small>每 {row.intervalHours} 小时</small></td>
            <td><strong className={scannerPolarity(row.rate8h)}>{scannerPercent(row.rate8h * 100)}</strong></td>
            <td>{scannerPercent(row.annualizedRate * 100, 2)}</td>
            <td className="perp-time">{row.sourceAt === null ? '未提供' : <Time at={row.sourceAt}/>}</td>
            <td className="perp-time"><Time at={row.receivedAt}/><small>{row.transport === 'ws' ? 'WS' : 'REST'}</small></td>
          </tr>)}</tbody>
        </table>
      </div>
    </> : failed ? <StatePanel kind="error" title={offline ? '网络已断开' : '资金费率排行暂不可用'} detail={error?.message}/>
      : data?.status === 'unavailable' ? <StatePanel kind="empty" title={curated ? '当前精选门槛下暂无匹配合约，可切换「全市场」查看' : '暂无符合时效的费率'}/>
        : <StatePanel kind="loading" title="等待公开资金费率"/>}
  </section>;
}
