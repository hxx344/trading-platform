// 资产页签（#/varlighter/accounts，docs/dexspread.md 第 75 节）：DEX 价差各实盘账户（Lighter 主网、Lighter RH、Entropy、XYZ、Entropy 剥头皮）
// 的权益、可用余额、未实现盈亏，以及每个账户的权益走势与交易所盈亏曲线。数据来自既有的 GET /api/varlighter/accounts（第 14 节），
// 本页只取资产与曲线，不展示成交、资金费与策略实盘明细；页面与接口都不含账户编号、地址或密钥。
import { useListFilters } from '../shared/use-list-filters.ts';
import { useEffect } from 'react';
import { LoaderCircle, RefreshCw } from 'lucide-react';
import { api } from '../api.ts';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import type { LighterAccountTierStatus, LighterTierAlert } from '../../../src/varlighter/lighter-tier.ts';
import type { AccountsRefreshResult, AccountsView, VenueAccountView } from '../../../src/varlighter/views.ts';
import { AccountLineChart, Badge, Metric, stampText, useWrite } from './parts.tsx';
import {
  ACCOUNTS_VIEW_PATH, VARLIGHTER_BASE, accountHealthBadge, age, duplicateAccountNote, equityChartPoints, formatCurrencyAmount, parseAccountsView, signedCurrencyAmount, summaryCoverage, tone, usd,
  varLighterHref, venueEquityEmpty, venuePnlChart,
} from './varlighter-form.ts';

export type LighterAwareVenueAccountView = VenueAccountView & {
  lighterTier?: LighterAccountTierStatus | null;
  lighterShardCount?: number | null;
};

export interface LighterTierCardModel {
  badgeTone: 'ok' | 'warn' | 'bad' | 'info';
  badgeLabel: string;
  feeLatencyText: string;
  throughputText: string;
  leaseStatusText: string;
  litBufferText: string;
  litBufferDanger: 'bad' | 'warn' | null;
  callouts: { tone: 'error' | 'warning' | 'info'; text: string }[];
  betaNote: string;
}

export function buildLighterTierCardModel(venue: LighterAwareVenueAccountView): LighterTierCardModel | null {
  if (venue.venue !== 'lighter' && venue.venue !== 'rh') return null;
  const tier = venue.lighterTier ?? null;
  if (!tier) {
    const spotLitAsset = venue.assets.find(a => a.symbol.trim().toUpperCase() === 'LIT');
    const spotLitAvail = spotLitAsset ? Math.max(0, spotLitAsset.balance - spotLitAsset.locked) : null;
    if (spotLitAvail === null && (venue.lighterShardCount ?? 1) <= 1) return null;
    const shards = Math.max(1, venue.lighterShardCount ?? 1);
    return {
      badgeTone: 'info',
      badgeLabel: shards > 1 ? `standard · ${shards} 分片` : 'standard 默认轨',
      feeLatencyText: '0.00 / 0.00 bps · 300ms 减速带',
      throughputText: `${shards} × 40 = ${shards * 40} tx/min`,
      leaseStatusText: '待同步档位详情',
      litBufferText: spotLitAvail !== null ? `${formatCurrencyAmount(spotLitAvail, 'LIT', 2)}` : '—',
      litBufferDanger: null,
      callouts: [],
      betaNote: '提示：通过 litLease 零质押租借高频档位可免除 LIT 跌价 Beta 风险；若自行质押 LIT 则须配 1:1 永续空单对冲。',
    };
  }

  const unlockLabel = tier.unlockSource === 'lit_lease'
    ? 'litLease 租借'
    : tier.unlockSource === 'self_staked'
      ? '自质押解锁'
      : tier.track === 'standard'
        ? '零费率轨'
        : '高频轨';
  const badgeTone: 'ok' | 'warn' | 'bad' | 'info' = tier.lease.bufferCritical
    ? 'bad'
    : (tier.lease.bufferLow || tier.lease.expiringSoon || (tier.stakedLit > 0 && tier.unhedgedStakedLit > 1e-6))
      ? 'warn'
      : tier.track === 'advanced'
        ? 'ok'
        : 'info';
  const badgeLabel = `${tier.tierName} · ${unlockLabel} · ${tier.takerLatencyMs}ms`;
  const feeLatencyText = `${tier.makerFeeBps.toFixed(2)} / ${tier.takerFeeBps.toFixed(2)} bps · ${tier.takerLatencyMs}ms`;
  const throughputText = tier.shardCount > 1
    ? `${tier.shardCount} 分片 × ${tier.sendTxRateLimit} = ${tier.effectiveShardedTxPerMin} tx/min`
    : `${tier.sendTxRateLimit.toLocaleString('en-US')} tx/min（上限 ${tier.maxSubAccounts} 子号）`;

  let leaseStatusText: string;
  if (tier.lease.active) {
    const ratePart = tier.lease.annualRatePct !== null ? `年化 ${tier.lease.annualRatePct}%` : '租借生效';
    const expiryPart = tier.lease.expiresAt !== null ? ` · 到期 ${stampText(tier.lease.expiresAt)}` : '';
    leaseStatusText = `litLease 生效 · ${ratePart}${expiryPart}`;
  } else if (tier.unlockSource === 'self_staked') {
    leaseStatusText = `自质押 ${formatCurrencyAmount(tier.stakedLit, 'LIT', 0)}`;
  } else if (tier.lease.expired) {
    leaseStatusText = 'litLease 已到期（已退回基础轨）';
  } else {
    leaseStatusText = '未启用 litLease（standard 300ms 轨）';
  }

  const daysSuffix = tier.lease.active && tier.lease.estimatedBufferDays !== null
    ? `（约 ${tier.lease.estimatedBufferDays.toFixed(1)} 天）`
    : '';
  const litBufferText = `${formatCurrencyAmount(tier.lease.spotLitAvailable, 'LIT', 2)}${daysSuffix}`;
  const litBufferDanger: 'bad' | 'warn' | null = tier.lease.bufferCritical ? 'bad' : tier.lease.bufferLow ? 'warn' : null;

  const mapTone = (alert: LighterTierAlert): 'error' | 'warning' | 'info' | null => {
    if (alert.tone === 'bad') return 'error';
    if (alert.tone === 'warn') return 'warning';
    return null;
  };
  const callouts: { tone: 'error' | 'warning' | 'info'; text: string }[] = [];
  for (const alert of tier.alerts) {
    const mapped = mapTone(alert);
    if (mapped) callouts.push({ tone: mapped, text: alert.message });
  }

  const betaNote = tier.unlockSource === 'lit_lease' && tier.zeroStakeBetaFree
    ? '零质押 litLease 已免除持有大额 LIT 份额的跌价 staking_pnl Beta 风险；仅需维持现货 LIT 付息缓冲（对比自质押须配 1:1 永续空单对冲）。'
    : tier.stakedLit > 0
      ? '自质押 LIT 提示：质押份额承受代币市值波动（staking_pnl），须在 Hyperliquid 或 Lighter 保持 1:1 永续空单对冲，或改用零质押 litLease。'
      : '档位说明：standard 享 0/0 bps 费率但有 300ms 吃单减速带（同 L1 开满 4 子号可扩容至 160 tx/min）；双 Maker 高频可经 litLease 零质押解锁 140ms / 0.28 bps 顶档。';

  return {
    badgeTone,
    badgeLabel,
    feeLatencyText,
    throughputText,
    leaseStatusText,
    litBufferText,
    litBufferDanger,
    callouts,
    betaNote,
  };
}

const REFRESH_MS = 15_000;
const READ_TIMEOUT_MS = 15_000;

export function VarLighterAccounts({ onExpired }: { onExpired: () => void }) {
  const live = useLiveResource<AccountsView>(ACCOUNTS_VIEW_PATH, { intervalMs: REFRESH_MS, timeoutMs: READ_TIMEOUT_MS, parse: parseAccountsView, onExpired });
  const { data, refresh } = live;
  const write = useWrite();

  // 手动触发后台刷新后每 2 秒读一次，直到刷新完成。
  useEffect(() => {
    if (!data?.refreshing) return;
    const timer = setTimeout(() => { void refresh(); }, 2_000);
    return () => clearTimeout(timer);
  }, [data?.refreshing, data?.now, refresh]);

  if (!data) {
    return live.error
      ? <StatePanel kind="error" title="读取账户资产失败" detail={live.error.message} />
      : <StatePanel kind="loading" title="加载账户资产中…" />;
  }

  const triggerRefresh = () => {
    void write.run('refresh', () => api<AccountsRefreshResult>(`${VARLIGHTER_BASE}/accounts/refresh`, { body: {} }), result => {
      void refresh();
      if (result.triggered) return '已触发后台刷新，稍等数秒自动更新';
      if (result.refreshing) return '后台正在读取最新账户与盈亏…';
      return `操作过于频繁，请 ${Math.max(1, Math.ceil(result.cooldownMs / 1000))} 秒后再试`;
    });
  };

  const totals = data.totals;
  const configured = data.venues.filter(item => item.configured);
  const missing = data.venues.filter(item => !item.configured);
  const busy = write.busy !== null || data.refreshing;
  const combined = equityChartPoints(data.equityCurve);
  const coverage = data.equityCoverage;
  const realized = totals.realizedPnlUsd30d, funding = totals.fundingUsd30d;
  const realizedCoverage = summaryCoverage(data, totals.realizedVenues), fundingCoverage = summaryCoverage(data, totals.fundingVenues);

  return <>
    {live.error ? <p className="vl-note err" role="status">刷新失败：{live.error.message}（停留在 {live.receivedAt ? new Date(live.receivedAt).toLocaleTimeString() : '—'}）</p> : null}
    {data.keysProblem ? <Callout tone="error">{data.keysProblem}</Callout> : null}
    {!data.keysProblem && totals.configured === 0
      ? <Callout tone="info">还没有配置 DEX 实盘账户。在 <a href={varLighterHref('settings')}>设置 · 下单凭据</a> 按场所录入后即可看到资产与曲线。Var 没有公开账户接口，不在此页展示。</Callout>
      : null}
    {data.signerProblem && configured.some(item => item.venue === 'lighter' || item.venue === 'rh')
      ? <Callout tone="warning">Lighter 签名器不可用：{data.signerProblem}。Lighter 主网与 RH 的盈亏暂时读不到。</Callout>
      : null}

    <div className="panel">
      <div className="vl-toolbar">
        <span className="muted">账户余额每分钟读取，权益每 5 分钟记一个快照，交易所盈亏每 3 分钟读取；曲线覆盖近 {data.windowDays} 天。</span>
        <span className="grow" />
        <a className="button secondary" href={varLighterHref('settings')}>管理凭据</a>
        <button
          type="button"
          className="button primary"
          aria-busy={busy || undefined}
          disabled={busy || totals.configured === 0}
          title={totals.configured === 0 ? '尚未配置任何 DEX 实盘账户凭据' : busy ? (data.refreshing ? '正在刷新账户余额与盈亏，请稍候' : data.cooldownMs > 0 ? `刷新冷却中，约 ${Math.ceil(data.cooldownMs / 1000)} 秒后可再次刷新` : '请求处理中，请稍候') : undefined}
          onClick={triggerRefresh}
        >
          {busy ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}
          {data.refreshing ? '刷新中…' : data.cooldownMs > 0 ? `刷新账户（${Math.ceil(data.cooldownMs / 1000)}s）` : '刷新账户'}
        </button>
      </div>
      {write.message ? <div className="vl-actions vl-pause"><Callout tone={write.message.tone}>{write.message.text}</Callout></div> : null}
    </div>

    <section className="vl-metrics" aria-label="账户资产汇总">
      <Metric label="账户总权益" value={formatCurrencyAmount(totals.equityUsd, 'USD')}
        foot={totals.configured === 0 ? '还没有配置实盘账户' : totals.complete ? `${totals.fresh} / ${totals.configured} 个账户已读到（RH 按 1 USDG = 1 USD 折算）` : `仅含已读到的账户（${totals.fresh} / ${totals.configured} 个最新）`} />
      <Metric label="可用余额" value={formatCurrencyAmount(totals.availableUsd, 'USD')} foot={`已用保证金 ${formatCurrencyAmount(totals.marginUsedUsd, 'USD')}`} />
      <Metric label="未实现盈亏" value={signedCurrencyAmount(totals.unrealizedPnlUsd, 'USD')} tone={tone(totals.unrealizedPnlUsd)}
        foot={`活跃持仓 ${totals.positionsCount} 个 · 名义 ${usd(totals.positionsNotionalUsd, 0)}`} />
      <Metric label={`近 ${data.windowDays} 天已实现`} value={signedCurrencyAmount(realized, 'USD')} tone={tone(realized)}
        foot={`${realizedCoverage ? `已实现${realizedCoverage}；` : ''}资金费 ${signedCurrencyAmount(funding, 'USD')}${fundingCoverage ? `，${fundingCoverage}` : ''}`} />
    </section>

    <section className="panel" aria-label="合计权益走势">
      <div className="panel-heading"><h2>合计账户权益走势</h2><span className="muted">各账户同一轮快照相加，共用保证金的只算一次</span></div>
      {combined.length >= 2
        ? <div className="vl-chart small"><AccountLineChart points={combined} label="合计账户权益走势" valueLabel="合计权益" currency="USD" /></div>
        : <TableEmpty>{totals.configured > 1 && !data.equityComplete ? '需要所有已配置账户都有至少 2 次同轮快照才画合计曲线，下面可先看单个账户' : '至少 2 个账户快照后显示走势（服务每 5 分钟记录一次）'}</TableEmpty>}
      {coverage && coverage.from !== null && coverage.to !== null ? <p className="vl-note">
        快照覆盖 {stampText(coverage.from)} 至 {stampText(coverage.to)}（{coverage.samples} 个时点）。
        {coverage.lastGap ? `期间有 ${coverage.gaps} 段缺测，最近一段为 ${stampText(coverage.lastGap.from)} 至 ${stampText(coverage.lastGap.to)}。` : ''}
      </p> : null}
    </section>

    {configured.length ? <section className="vl-acc-grid" aria-label="各账户资产与曲线">
      {configured.map(venue => <VenueCard key={venue.venue} venue={venue} now={data.now} windowDays={data.windowDays} />)}
    </section> : null}
    {missing.length && totals.configured > 0 ? <p className="vl-note">未配置：{missing.map(item => item.name).join('、')}。</p> : null}
  </>;
}

function VenueCard({ venue, now, windowDays }: { venue: LighterAwareVenueAccountView; now: number; windowDays: number }) {
  const [{ kind }, changeChart] = useListFilters('dex.accountChart.' + venue.venue, { kind: ['equity', 'pnl'] });
  const health = accountHealthBadge(venue);
  const currency = venue.collateralAsset;
  const equity = equityChartPoints(venue.equityCurve);
  const pnl = venuePnlChart(venue);
  const realized = venue.summary.realizedPnlUsd;
  const duplicate = duplicateAccountNote(venue);
  const lighterTierModel = buildLighterTierCardModel(venue);
  return <section className="panel vl-acc-card" aria-label={`${venue.name} 账户`}>
    <div className="panel-heading">
      <h2>{venue.name} <Badge>{currency}</Badge></h2>
      <span>
        {lighterTierModel ? <Badge tone={lighterTierModel.badgeTone}>{lighterTierModel.badgeLabel}</Badge> : null}
        {venue.sharedMarginWith ? <Badge tone="info">共用保证金 · 已去重</Badge> : null}
        <Badge tone={health.tone}>{health.label}</Badge>
      </span>
    </div>
    <dl className="vl-acc-facts">
      <div><dt>账户权益</dt><dd>{formatCurrencyAmount(venue.equity, currency)}</dd></div>
      <div><dt>可用余额</dt><dd>{formatCurrencyAmount(venue.available, currency)}</dd></div>
      <div><dt>未实现盈亏</dt><dd className={tone(venue.unrealizedPnl) ? `vl-${tone(venue.unrealizedPnl)}` : undefined}>{signedCurrencyAmount(venue.unrealizedPnl, currency)}</dd></div>
      <div><dt>近 {windowDays} 天已实现</dt><dd className={tone(realized) ? `vl-${tone(realized)}` : undefined}>{signedCurrencyAmount(realized, currency)}</dd></div>
      <div><dt>已用保证金 · 持仓</dt><dd>{formatCurrencyAmount(venue.marginUsed, currency)} · {venue.positionsCount} 个</dd></div>
      <div><dt>更新</dt><dd title={venue.at ? new Date(venue.at).toLocaleString() : undefined}>余额 {age(venue.at, now)} · 盈亏 {age(venue.historyAt, now)}</dd></div>
      {lighterTierModel ? <>
        <div><dt>费率（M/T）· 吃单延迟</dt><dd>{lighterTierModel.feeLatencyText}</dd></div>
        <div><dt>发单限频 · 子号分片</dt><dd>{lighterTierModel.throughputText}</dd></div>
        <div><dt>litLease / 质押状态</dt><dd>{lighterTierModel.leaseStatusText}</dd></div>
        <div><dt>现货 LIT 租金缓冲</dt><dd className={lighterTierModel.litBufferDanger === 'bad' ? 'vl-down' : undefined}>{lighterTierModel.litBufferText}</dd></div>
      </> : null}
    </dl>
    {lighterTierModel?.callouts.map((item, idx) => (
      <div key={idx} className="vl-actions"><Callout tone={item.tone}>{item.text}</Callout></div>
    ))}
    {lighterTierModel ? <p className="vl-note">{lighterTierModel.betaNote}</p> : null}
    {venue.error ? <p className="vl-note err">{venue.error}</p> : null}
    {duplicate ? <p className="vl-note">{duplicate}</p> : null}
    <div className="panel-heading">
      <h3>{kind === 'equity' ? '权益走势' : pnl.title}</h3>
      <div className="vl-seg" role="group" aria-label={`${venue.name} 曲线口径`}>
        <button type="button" aria-pressed={kind === 'equity'} onClick={() => changeChart({ kind: 'equity' })}>权益</button>
        <button type="button" aria-pressed={kind === 'pnl'} onClick={() => changeChart({ kind: 'pnl' })}>盈亏</button>
      </div>
    </div>
    {kind === 'equity'
      ? equity.length >= 2
        ? <div className="vl-chart small"><AccountLineChart points={equity} label={`${venue.name} 权益走势`} valueLabel="账户权益" currency={currency} /></div>
        : <TableEmpty>{venueEquityEmpty(venue)}</TableEmpty>
      : pnl.empty === null
        ? <div className="vl-chart small"><AccountLineChart points={pnl.points} label={`${venue.name} ${pnl.title}`} valueLabel="盈亏" currency={currency} zeroRef /></div>
        : <TableEmpty>{pnl.empty}</TableEmpty>}
  </section>;
}
