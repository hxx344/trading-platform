// CEX 接针选币与挂单网页签：双所入选标的池与懒展开的已排除合约清单。
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { WickStateView } from '../../../src/cex-wick/engine.ts';
import type { CatchVenueId, UniverseSnapshot } from '../../../src/cex-wick/types.ts';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import { Badge } from '../varlighter/parts.tsx';
import {
  BUDGET_STATE_LABELS,
  CATCH_VENUE_LABELS,
  catchVenueLabel,
  filterUniverseEntries,
  fmtBps,
  fmtDateTime,
  fmtPct,
  fmtUsd,
} from '../cex-wick-form.ts';
import { UNIVERSE_PATH } from './CexWickShared.tsx';

export function UniverseTab({
  state,
  reloadKey,
  onExpired,
}: {
  state: WickStateView;
  reloadKey: number;
  onExpired: () => void;
}) {
  const [venueFilter, setVenueFilter] = useState<CatchVenueId | 'all'>('all');
  const [query, setQuery] = useState('');
  const [excludedOpen, setExcludedOpen] = useState(false);
  const [excludedShowAll, setExcludedShowAll] = useState(false);
  const searchId = useId();
  const res = useLiveResource<UniverseSnapshot>(UNIVERSE_PATH, { intervalMs: 10_000, timeoutMs: 10_000, onExpired });
  const refreshUniverse = res.refresh;
  const prevReloadKeyRef = useRef(reloadKey);

  useEffect(() => {
    if (reloadKey !== prevReloadKeyRef.current) {
      prevReloadKeyRef.current = reloadKey;
      void refreshUniverse();
    }
  }, [reloadKey, refreshUniverse]);

  const data = res.data;
  const activeRows = useMemo(
    () => (data ? filterUniverseEntries(data.active, venueFilter, query) : []),
    [data, venueFilter, query],
  );
  const excludedRows = useMemo(() => {
    if (!data) return [];
    const q = query.trim().toUpperCase();
    return data.excluded.filter(item => {
      if (venueFilter !== 'all' && item.venue !== 'shared' && item.venue !== venueFilter) return false;
      if (!q) return true;
      return item.symbol.includes(q) || item.reason.toUpperCase().includes(q);
    });
  }, [data, venueFilter, query]);

  return <div className="cw-stack" data-cex-wick-universe>
    {!data ? (
      res.status === 'error' || res.status === 'offline'
        ? <StatePanel kind="error" title="读取选币池失败" detail={res.error?.message} />
        : <StatePanel kind="loading" title="加载双所选币池…" />
    ) : (
      <>
        {data.error ? <Callout tone="warning">最近一轮选币刷新异常：{data.error}</Callout> : null}
        {data.venueErrors?.gate ? <Callout tone="warning">Gate 选币出错：{data.venueErrors.gate}</Callout> : null}
        {data.venueErrors?.bitget ? <Callout tone="warning">Bitget 选币出错：{data.venueErrors.bitget}</Callout> : null}

        {data.l205BlockedSymbols.length > 0 ? (
          <Callout tone="info">
            <strong>L205 同账户防撞已隔离 {data.l205BlockedSymbols.length} 个合约</strong>：
            <span className="cw-mono">{data.l205BlockedSymbols.join(', ')}</span>
          </Callout>
        ) : null}

        <section className="panel">
          <div className="section-head">
            <div>
              <h2>双所入选标的池（{activeRows.length} / {data.active.length}）</h2>
              <span className="small-note cw-mono">
                上次扫描 {fmtDateTime(data.scannedAt)} · Gate {state.universe.byVenueCount.gate} / Bitget {state.universe.byVenueCount.bitget}
              </span>
            </div>
            <div className="cw-toolbar">
              <div className="cw-seg" role="group" aria-label="按接针交易所筛选">
                {(['all', 'gate', 'bitget'] as const).map(v => (
                  <button
                    key={v}
                    type="button"
                    className={`table-toggle${venueFilter === v ? ' active' : ''}`}
                    aria-pressed={venueFilter === v}
                    onClick={() => setVenueFilter(v)}
                  >
                    {v === 'all' ? '全部所' : CATCH_VENUE_LABELS[v]}
                  </button>
                ))}
              </div>
              <label htmlFor={searchId} className="visually-hidden">筛选币种</label>
              <input
                id={searchId}
                type="search"
                className="cw-input cw-search"
                placeholder="筛选币种（如 WIF）"
                aria-label="筛选币种"
                value={query}
                onChange={e => setQuery(e.target.value)}
                data-universe-search
              />
              <button type="button" className="button secondary" onClick={() => void res.refresh()}>
                刷新
              </button>
            </div>
          </div>

          {activeRows.length === 0 ? (
            <TableEmpty>当前筛选条件下无候选标的</TableEmpty>
          ) : <div className="table-wrap">
            <table className="data cw-table">
              <thead>
                <tr>
                  <th>场所</th>
                  <th>合约</th>
                  <th>档位</th>
                  <th>评分</th>
                  <th>接针 24h 额</th>
                  <th>±50bps 深度(接/BN)</th>
                  <th>实时基差</th>
                  <th>资金费率(接/BN)</th>
                  <th>杠杆 / 预算状态</th>
                </tr>
              </thead>
              <tbody>
                {activeRows.map(item => (
                  <tr key={item.venueKey}>
                    <td><Badge tone="info">{catchVenueLabel(item.venue)}</Badge></td>
                    <td className="cw-mono"><strong>{item.symbol}</strong></td>
                    <td><Badge tone={item.tier === 'A' ? 'ok' : item.tier === 'B' ? 'info' : 'warn'}>{item.tier}</Badge></td>
                    <td className="cw-mono">{item.score.toFixed(1)}</td>
                    <td className="cw-mono">{fmtUsd(item.catchVol24hUsd, 0)}</td>
                    <td className="cw-mono">{fmtUsd(item.catchDepth50BpsUsd, 0)} / {fmtUsd(item.binanceDepth50BpsUsd, 0)}</td>
                    <td className="cw-mono">
                      {fmtBps(item.liveBasisBps)}
                      {item.basisPaused ? ' ⚠基差暂停' : ''}
                    </td>
                    <td className="cw-mono">
                      {fmtPct(item.catchFundingRatePct, 3)} / {fmtPct(item.binanceFundingRatePct, 3)}
                      {item.fundingPaused ? ' ⚠费率冻结' : ''}
                    </td>
                    <td>
                      <span className="cw-mono">
                        {item.effectiveLeverage ? `${item.effectiveLeverage}x` : '—'}
                        {item.leverageDegraded ? ' (降档)' : ''}
                      </span>{' '}
                      <Badge tone={item.budgetState === 'quoting' ? 'ok' : item.budgetState === 'budget_skipped' ? 'bad' : 'warn'}>
                        {item.budgetState ? BUDGET_STATE_LABELS[item.budgetState] : '—'}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>}
        </section>

        <section className="panel">
          <details className="cw-disclosure" onToggle={e => setExcludedOpen(e.currentTarget.open)}>
            <summary className="section-head">
              <span>已排除合约清单（{excludedRows.length}）</span>
              <span className="cw-disclosure-cue">点击展开查看过滤明细</span>
            </summary>
            {excludedOpen ? (excludedRows.length === 0 ? (
              <TableEmpty>无排除记录</TableEmpty>
            ) : <>
              <div className="table-wrap">
                <table className="data cw-table">
                  <thead>
                    <tr>
                      <th>场所</th>
                      <th>合约</th>
                      <th>分类</th>
                      <th>排除原因</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(excludedShowAll ? excludedRows : excludedRows.slice(0, 100)).map((item, idx) => (
                      <tr key={`${item.venue}:${item.symbol}:${idx}`}>
                        <td>{item.venue === 'shared' ? '共享' : catchVenueLabel(item.venue)}</td>
                        <td className="cw-mono">{item.symbol}</td>
                        <td><Badge>{item.category}</Badge></td>
                        <td>{item.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {excludedRows.length > 100 && (
                <div className="cw-toolbar">
                  <button type="button" className="button secondary" onClick={() => setExcludedShowAll(v => !v)}>
                    {excludedShowAll ? '仅看前 100 条' : `显示全部 ${excludedRows.length} 条`}
                  </button>
                </div>
              )}
            </>) : null}
          </details>
        </section>
      </>
    )}
  </div>;
}
