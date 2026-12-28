// 持仓页（#/positions，A-5）：资产账本已接入交易所账户的可读持仓。排版、文案与状态规则照工作台
// src/TradingPositions.tsx（提交 7745181），样式见 positions.css。与工作台的差异：
// - 工作台汇总多个 Asset 项目（来源），本服务只有自己的资产账本：来源卡片只有一张，指向资产页；来源筛选去掉；
// - 读取用 use-live-resource.ts（每 5 秒，页面隐藏时暂停、失败保留上次结果并标为旧值、401 提示重新登录），
//   代替工作台的 positions-cache 与它自己的唤醒/离线处理；
// - 筛选只放在页面状态里（工作台写进地址栏查询参数，本服务的路由在 hash 里）；
// - 服务没有配置资产账本（404）时显示与资产页相同含义的空状态。
import { useListFilters } from '../shared/use-list-filters.ts';
import './positions.css';
import { memo, useMemo, useState } from 'react';
import { ArrowUpRight, ChevronDown, CircleAlert, LoaderCircle, RefreshCw, Search, ShieldCheck } from 'lucide-react';
import { Callout, StatePanel } from '../StateViews.tsx';
import { useCoarseNow, useLiveResource } from '../use-live-resource.ts';
import { ApiError } from '../api.ts';
import { amount, beijingTime } from './positions-format.ts';
import type { HubPositions, Position, PositionsAccount, PositionsScope, PositionsStatus } from '../../../src/asset/positions-types.ts';

export const POSITIONS_PATH = '/api/asset/positions';
export const POSITIONS_READ_TIMEOUT_MS = 15_000;
const POSITIONS_EVERY_MS = 5_000;
const staleAfterMs = 90_000;
const statusNames: Record<PositionsStatus, string> = { unconfigured: '未配置', loading: '首次读取中', live: '已同步', stale: '旧值', error: '读取失败', unsupported: '暂不支持' };
type Filters = { exchange: string; account: string; query: string; nonEmptyOnly: boolean };
const EMPTY_FILTERS: Filters = { exchange: '', account: '', query: '', nonEmptyOnly: false };
const accountKey = (exchangeId: string, account: PositionsAccount) => JSON.stringify([exchangeId, account.id]);
const accountAnchor = (exchangeId: string, accountId: string) => `pos-acc-${exchangeId}-${accountId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
const formatDate = (value: string | null) => beijingTime(value);
const oldTime = (value: string | null, now: number) => !value || !Number.isFinite(Date.parse(value)) || now - Date.parse(value) > staleAfterMs;
const USD_PEGGED = new Set(['USD', 'USDT', 'USDC', 'USDG', 'USDE', 'DAI', 'FDUSD']);
const isUsdCurrency = (currency: string | null) => !currency || USD_PEGGED.has(currency.trim().toUpperCase());
const usdMoneyFmt = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function formatUsdMetric(value: number, signed = false): string {
  const abs = usdMoneyFmt.format(Math.abs(value));
  if (value < -0.0049) return `−$${abs}`;
  if (signed && value > 0.0049) return `+$${abs}`;
  return `$${abs}`;
}

function Money({ value, currency, signed = false }: { value: string | null; currency: string | null; signed?: boolean }) {
  return <>{amount(value, signed)}{value !== null ? <small className="positions-unit">{currency || '币种未提供'}</small> : null}</>;
}
const PositionRow = memo(function PositionRow({ position }: { position: Position }) {
  const pnlClass = position.unrealizedPnl && /[1-9]/.test(position.unrealizedPnl) ? position.unrealizedPnl.startsWith('-') ? 'positions-negative' : 'positions-positive' : '';
  const quantityUnit = position.quantityUnit === 'contracts' ? '张' : position.quantityUnit;
  return <tr data-position-id={position.id}>
    <th scope="row"><strong>{position.symbol}</strong>{position.instrumentId !== position.symbol ? <small>{position.instrumentId}</small> : null}</th>
    <td><span className={`positions-side ${position.side}`}>{position.side === 'long' ? '做多' : '做空'}</span></td>
    <td className="num">{amount(position.quantity)}<small className="positions-unit">{quantityUnit}</small></td>
    <td className="num"><Money value={position.entryPrice} currency={position.priceCurrency} /></td>
    <td className="num"><Money value={position.markPrice} currency={position.priceCurrency} /></td>
    <td className="num"><Money value={position.notional} currency={position.notionalCurrency} /></td>
    <td className={`num${pnlClass ? ` ${pnlClass}` : ''}`}><Money value={position.unrealizedPnl} currency={position.pnlCurrency} signed /></td>
    <td><details className="positions-details"><summary>详情<ChevronDown size={13} /></summary><dl>
      <div><dt>合约</dt><dd>{position.instrumentId}</dd></div>
      <div><dt>保证金模式</dt><dd>{position.marginMode === 'cross' ? '全仓' : position.marginMode === 'isolated' ? '逐仓' : position.marginMode || '未提供'}</dd></div>
      <div><dt>杠杆</dt><dd>{amount(position.leverage)}{position.leverage !== null ? '×' : ''}</dd></div>
      {position.contractSize !== null ? <div><dt>合约乘数</dt><dd>{amount(position.contractSize)}</dd></div> : null}
      <div><dt>强平价</dt><dd><Money value={position.liquidationPrice} currency={position.priceCurrency} /></dd></div>
      <div><dt>交易所变更时间 · 北京时间</dt><dd>{position.sourceUpdatedAt ? formatDate(position.sourceUpdatedAt) : '未提供'}</dd></div>
    </dl></details></td>
  </tr>;
});
const ScopePositions = memo(function ScopePositions({ scope, positions, hasQuery, stale, now, context }: { scope: PositionsScope; positions: readonly Position[]; hasQuery: boolean; stale: boolean; now: number; context: string }) {
  const status = scope.status === 'live' && (stale || oldTime(scope.fetchedAt, now)) ? 'stale' : scope.status;
  const emptyText = hasQuery && scope.positions.length > 0
    ? '无匹配搜索词的合约持仓'
    : status === 'live' ? '当前无持仓' : status === 'unconfigured' ? '在资产页配置此账户后显示仓位。' : status === 'unsupported' ? '资产账本暂不支持读取此产品范围。' : status === 'loading' ? '正在首次读取，尚未确认仓位。' : '尚无可确认的仓位数据。';
  return <section className="positions-scope" data-scope={scope.id}>
    <div className="positions-scope-heading"><div><h4>{scope.label}</h4><span className={`positions-status ${status}`}>{statusNames[status]}{status === 'error' && scope.positions.length ? ' · 旧值' : ''}</span>{scope.refreshing ? <span className="positions-muted">后台更新中</span> : null}</div><p>仓位读取：<time dateTime={scope.fetchedAt || undefined}>{formatDate(scope.fetchedAt)}</time>（北京时间）</p></div>
    {scope.error ? <p className="positions-warning"><CircleAlert size={15} />{scope.error}</p> : null}
    {positions.length ? <div className="positions-table-scroll" role="region" tabIndex={0} aria-label={`${context} · ${scope.label}仓位`}><table className="positions-table"><thead><tr><th scope="col">合约</th><th scope="col">方向</th><th scope="col" className="num">数量 / 单位</th><th scope="col" className="num">开仓均价</th><th scope="col" className="num">标记价格</th><th scope="col" className="num">名义价值</th><th scope="col" className="num">未实现盈亏</th><th scope="col"><span className="visually-hidden">仓位详情</span></th></tr></thead><tbody>{positions.map(position => <PositionRow key={position.id} position={position} />)}</tbody></table></div> : <p className={`positions-scope-empty ${status === 'live' && !hasQuery ? 'confirmed' : ''}`}>{emptyText}</p>}
  </section>;
});

export function AssetPositions({ onExpired }: { onExpired: () => void }) {
  const live = useLiveResource<HubPositions>(POSITIONS_PATH, { intervalMs: POSITIONS_EVERY_MS, timeoutMs: POSITIONS_READ_TIMEOUT_MS, onExpired });
  const [saved, saveFilters] = useListFilters('asset.positions', EMPTY_FILTERS);
  // 异常定位临时展开全部持仓，不改写手动筛选。只读账户条件只用于本页列表。
  const [locating, setLocating] = useState(false);
  const now = useCoarseNow(20_000, live.receivedAt);
  const { data, status } = live;
  const offline = status === 'offline';
  const reading = status === 'loading' && !live.resuming;
  const error = offline ? '网络已断开，恢复连接后自动更新。' : live.error?.message;
  const stale = offline || !!live.resuming || status === 'paused' || !!error || !!data && oldTime(data.generatedAt, now);
  const exchanges = data?.exchanges ?? [];
  const exchangeFilter = exchanges.find(exchange => exchange.id === saved.exchange);
  const hasAccount = saved.account && (exchangeFilter ? [exchangeFilter] : exchanges)
    .some(exchange => exchange.accounts.some(account => accountKey(exchange.id, account) === saved.account));
  const filters = locating ? EMPTY_FILTERS : {
    ...saved, exchange: exchangeFilter?.id ?? '', account: hasAccount ? saved.account : '',
  };
  const normalizedQuery = filters.query.trim().toLowerCase();

  const summary = useMemo(() => {
    let positionCount = 0;
    let notionalUsd = 0;
    let hasNotional = false;
    let uPnlUsd = 0;
    let hasUPnl = false;
    let nonUsdCount = 0;
    let activeAccountCount = 0;
    const issueAccounts: { anchor: string; label: string; detail: string }[] = [];
    for (const exchange of exchanges) {
      for (const account of exchange.accounts) {
        let accHasPos = false;
        let accIssue: string | null = null;
        for (const scope of account.scopes) {
          if (scope.status === 'error' || scope.error) {
            accIssue = scope.error ? `${scope.label}读取失败` : `${scope.label}异常`;
          } else if (scope.status !== 'live' && scope.status !== 'unconfigured' && scope.status !== 'unsupported' && !accIssue) {
            accIssue = `${scope.label}${statusNames[scope.status]}`;
          } else if (scope.status === 'live' && oldTime(scope.fetchedAt, now) && !accIssue) {
            accIssue = `${scope.label}旧值`;
          }
          for (const pos of scope.positions) {
            positionCount += 1;
            accHasPos = true;
            if (pos.notional !== null) {
              const n = Number(pos.notional);
              if (Number.isFinite(n)) {
                if (isUsdCurrency(pos.notionalCurrency)) { notionalUsd += Math.abs(n); hasNotional = true; }
                else nonUsdCount += 1;
              }
            }
            if (pos.unrealizedPnl !== null) {
              const p = Number(pos.unrealizedPnl);
              if (Number.isFinite(p) && isUsdCurrency(pos.pnlCurrency)) { uPnlUsd += p; hasUPnl = true; }
            }
          }
        }
        if (accHasPos) activeAccountCount += 1;
        if (accIssue) {
          issueAccounts.push({
            anchor: accountAnchor(exchange.id, account.id),
            label: `${exchange.name} · ${account.name}`,
            detail: accIssue,
          });
        }
      }
    }
    return { positionCount, notionalUsd, hasNotional, uPnlUsd, hasUPnl, nonUsdCount, activeAccountCount, issueAccounts };
  }, [exchanges, now]);

  if (live.error instanceof ApiError && live.error.status === 404) return <StatePanel kind="empty" title="本服务没有配置资产账本" detail="在「设置」页「从工作台导入」启用资产账本后，这里显示各交易所账户的持仓。" />;
  const changeFilter = <K extends keyof Filters>(key: K, value: Filters[K]) => {
    setLocating(false);
    saveFilters({ ...filters, [key]: value, ...(key === 'exchange' ? { account: '' } : {}) });
  };
  const hasAnyFilter = Boolean(filters.exchange || filters.account || filters.query.trim() || filters.nonEmptyOnly);
  const exchangeOptions = exchanges.map(exchange => [exchange.id, exchange.name] as const);
  const groups = exchanges.filter(exchange => !filters.exchange || exchange.id === filters.exchange);
  const accountOptions = groups.flatMap(exchange => exchange.accounts.map(account => ({ id: accountKey(exchange.id, account), label: `${exchange.name} · ${account.name}` })));
  const visibleGroups = groups.map(exchange => ({
    exchange,
    accounts: exchange.accounts
      .filter(account => !filters.account || accountKey(exchange.id, account) === filters.account)
      .map(account => {
        const filteredScopes = account.scopes.map(scope => ({
          scope,
          positions: normalizedQuery
            ? scope.positions.filter(p => p.symbol.toLowerCase().includes(normalizedQuery) || p.instrumentId.toLowerCase().includes(normalizedQuery))
            : scope.positions,
        })).filter(({ scope, positions }) => {
          if (filters.nonEmptyOnly && positions.length === 0 && scope.status !== 'error') return false;
          if (normalizedQuery && positions.length === 0) return false;
          return true;
        });
        return { account, filteredScopes };
      })
      .filter(({ account, filteredScopes }) => {
        if (filters.nonEmptyOnly || normalizedQuery) return filteredScopes.length > 0;
        return account.scopes.length === 0 || filteredScopes.length > 0;
      }),
  })).filter(group => group.accounts.length > 0);
  const invalidFilter = !!filters.exchange && !exchangeOptions.some(([id]) => id === filters.exchange) || !!filters.account && !accountOptions.some(account => account.id === filters.account);
  const issues = summary.issueAccounts.length > 0;
  const jumpToAccount = (anchor: string) => {
    if (hasAnyFilter) setLocating(true);
    requestAnimationFrame(() => {
      document.getElementById(anchor)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    });
  };
  return <div className="positions-page">
    <div className="trading-toolbar">
      <div className="positions-title">
        <h1>持仓</h1>
        <p className="positions-readonly"><ShieldCheck size={15} /><span>资产账本已接入的持仓 · 只读查看</span><a className="positions-project-link" href="#/asset/connections" aria-label="在资产页管理账户">在资产页管理账户<ArrowUpRight size={14} /></a></p>
      </div>
      <button type="button" className="button secondary" onClick={() => void live.refresh()} disabled={reading || offline}>{reading ? <LoaderCircle size={16} className="spin" /> : <RefreshCw size={16} />}刷新仓位</button>
    </div>
    {data && error ? <Callout tone="warning">{error} 当前保留上次数据，已标记为旧值。</Callout> : null}
    {data && reading && !error ? <Callout tone="info">已显示上次读取的仓位，正在后台更新。</Callout> : null}
    {data ? <>
      <div className={`positions-overview ${stale || issues ? 'attention' : ''}`} role="status">
        <div className="positions-overview-main">
          <span className="positions-overview-state">{stale ? '当前显示旧值' : issues ? '部分账户待核对' : '仓位状态已更新'}</span>
          {summary.issueAccounts.length > 0 ? (
            <div className="positions-issue-links" aria-label="待核对账户直达">
              {summary.issueAccounts.map(item => (
                <button key={item.anchor} type="button" className="positions-issue-chip" onClick={() => jumpToAccount(item.anchor)}>
                  {item.label}（{item.detail}）
                </button>
              ))}
            </div>
          ) : null}
        </div>
        <small>服务读取：{formatDate(data.generatedAt)}（北京时间）· 每 5 秒检查更新</small>
      </div>
      <section className="positions-kpis" aria-label="持仓组合汇总">
        <div className="positions-kpi"><span>活跃持仓笔数</span><strong>{summary.positionCount}</strong><small>{summary.activeAccountCount} 个账户有持仓</small></div>
        <div className="positions-kpi"><span>总名义敞口（USD 口径）</span><strong>{summary.hasNotional ? formatUsdMetric(summary.notionalUsd) : '—'}</strong><small>{summary.nonUsdCount > 0 ? `另有 ${summary.nonUsdCount} 笔非美元计价` : '按各腿绝对名义价值合计'}</small></div>
        <div className="positions-kpi"><span>未实现总盈亏（USD 口径）</span><strong className={summary.hasUPnl ? (summary.uPnlUsd > 0.0049 ? 'positions-positive' : summary.uPnlUsd < -0.0049 ? 'positions-negative' : '') : ''}>{summary.hasUPnl ? formatUsdMetric(summary.uPnlUsd, true) : '—'}</strong><small>仅汇总美元稳定币计价仓位</small></div>
      </section>
      <div className="positions-filters" role="group" aria-label="仓位筛选">
        <label>交易所<select value={filters.exchange} onChange={event => changeFilter('exchange', event.target.value)}><option value="">全部交易所</option>{filters.exchange && !exchangeOptions.some(([id]) => id === filters.exchange) ? <option value={filters.exchange}>交易所已变更</option> : null}{exchangeOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label>
        <label>账户<select value={filters.account} onChange={event => changeFilter('account', event.target.value)}><option value="">全部账户</option>{filters.account && !accountOptions.some(account => account.id === filters.account) ? <option value={filters.account}>账户已变更</option> : null}{accountOptions.map(account => <option key={account.id} value={account.id}>{account.label}</option>)}</select></label>
        <label className="positions-search">币种 / 合约<div className="positions-search-box"><Search size={14} aria-hidden="true" /><input type="search" placeholder="搜索 BTC、ETH…" value={filters.query} onChange={event => changeFilter('query', event.target.value)} /></div></label>
        <label className="positions-toggle"><input type="checkbox" checked={filters.nonEmptyOnly} onChange={event => changeFilter('nonEmptyOnly', event.target.checked)} /><span>仅看有持仓</span></label>
        {hasAnyFilter ? <button type="button" className="button secondary" onClick={() => { setLocating(false); saveFilters(EMPTY_FILTERS); }}>清除筛选</button> : null}
      </div>
      {invalidFilter ? <Callout tone="warning" role="status">所选交易所或账户已变更，请清除筛选后重新选择。</Callout> : null}
      {visibleGroups.map(({ exchange, accounts }) => <section className="positions-exchange" key={exchange.id} aria-label={exchange.name}><div className="positions-exchange-heading"><h2>{exchange.name}</h2><span>本服务资产账本</span></div>{accounts.map(({ account, filteredScopes }) => <section className="positions-account" id={accountAnchor(exchange.id, account.id)} key={account.id}><div className="positions-account-heading"><h3>{account.name}</h3>{!account.configured ? <span className="positions-status unconfigured">未配置账户</span> : null}</div>{account.scopes.length ? filteredScopes.map(({ scope, positions }) => <ScopePositions key={scope.id} scope={scope} positions={positions} hasQuery={Boolean(normalizedQuery)} stale={stale} now={now} context={`${exchange.name} · ${account.name}`} />) : <p className="positions-scope-empty">{account.configured ? '资产账本尚未提供此账户的产品范围。' : '在资产页配置此账户后显示仓位。'}</p>}</section>)}</section>)}
      {!visibleGroups.length ? <StatePanel kind="empty" title={invalidFilter ? '没有符合筛选的账户' : hasAnyFilter ? '没有匹配的持仓' : '暂未取得账户目录'} detail={invalidFilter || hasAnyFilter ? '清除筛选条件后可查看全部已接入账户。' : '可进入资产页检查连接与账户配置。'} /> : <p className="positions-footnote">数量和金额沿用交易所单位；不同币种分别显示。仅“已同步”的产品范围可确认空仓，旧值与读取失败不代表无持仓。</p>}
    </> : error ? <StatePanel kind="error" title="读取持仓失败" detail={error} /> : <StatePanel kind="loading" title="正在读取资产账本仓位目录…" />}
  </div>;
}
