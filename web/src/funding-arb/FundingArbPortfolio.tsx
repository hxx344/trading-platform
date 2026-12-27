import { useMemo, useRef, useState } from 'react';
import type { HubPositions } from '../../../src/asset/positions-types.ts';
import { compare } from '../../../src/asset/positions-cycle.ts';
import { compareHolding, fresh, ledgerHoldings, type Holding } from '../../../src/funding-arb/portfolio.ts';
import { allocateFunding, settlementOf, type FundingBudget } from '../../../src/funding-arb/portfolio-allocation.ts';
import type { FundingArbDetailView, FundingArbStateView, FundingArbVenueId } from '../../../src/funding-arb/types.ts';
import {
  accountSlotCapitalUsd,
  accountUsedCapitalUsd,
  buildFundingArbDetailPath,
  fmtAnnPct,
  fmtBps,
  fmtDateTime,
  FUNDING_ARB_STRATEGY_DEFAULTS,
  FUNDING_ARB_VENUES,
  fundingArbDetailHash,
  venueLabel,
} from './funding-arb-form.ts';
import { fundingDraftFor, nativeFundingView, stageFundingDraft, type FundingDesk } from './funding-arb-portfolio.ts';
import { Callout, TableEmpty } from '../StateViews.tsx';
import { useCoarseNow, useLiveResource, type LiveResource } from '../use-live-resource.ts';
import { useDiscardNativeDraftOnDenial } from '../native-spread/native-tab-draft.ts';
import './funding-arb-portfolio.css';

interface Props {
  data: FundingArbStateView;
  hasNativeSpread: boolean;
  stale?: boolean;
  onExpired: () => void;
  onOpenDetail: (assetKey: string, long: FundingArbVenueId, short: FundingArbVenueId) => void;
}
const fmt = (n: number | null | undefined) => n == null || !Number.isFinite(n) ? '未核实'
  : n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 5 });
const current = <T,>(r: LiveResource<T>) => !r.error && r.status !== 'offline' && (r.status !== 'paused' || r.resuming) ? r.data : null;

function HoldingCard({ holding: h, now, slippage, onExpired, onOpenDetail }: {
  holding: Holding; now: number; slippage: number; onExpired: () => void;
  onOpenDetail: Props['onOpenDetail'];
}) {
  const assetKey = 'crypto:' + h.base;
  const quotes = useLiveResource<FundingArbDetailView>(buildFundingArbDetailPath({
    assetKey, longVenue: h.longVenue, shortVenue: h.shortVenue, hours: 72, slippageBps: slippage,
  }), { onExpired, intervalMs: 15_000, timeoutMs: 15_000 });
  const result = compareHolding(h, current(quotes), now, slippage);
  const alt = result.replacement, gap = h.liquidationDistance;
  return <article className="funding-arb-watch-card">
    <div className="funding-arb-watch-top">
      <strong>{h.base} · 每腿 {h.quantity} {h.base}</strong>
      <span>多 {h.longAccount} / 空 {h.shortAccount}</span>
      <a className="funding-arb-mini-btn" href={fundingArbDetailHash(assetKey)}
        onClick={() => onOpenDetail(assetKey, h.longVenue, h.shortVenue)}>行情详情</a>
    </div>
    <div className="funding-arb-subtitle">{h.cash
      ? `本轮实收已核对 · 开仓 ${fmtDateTime(h.cash.since)} · 实收截至 ${fmtDateTime(h.cash.at)} · USDT`
      : h.note}</div>
    <div className="funding-arb-watch-metrics">
      <div className="funding-arb-watch-metric"><span>累计实收资金费</span><strong>{fmt(h.cash?.funding)}</strong></div>
      <div className="funding-arb-watch-metric"><span>{h.cash ? '双腿价格盈亏（含已实现）' : '仅双腿浮盈亏'}</span>
        <strong>{fmt(h.floating === null ? null : h.cash ? h.floating + h.cash.realized : h.floating)}</strong></div>
      <div className="funding-arb-watch-metric"><span>已付手续费（返佣为负）</span><strong>{fmt(h.cash ? -h.cash.fees : null)}</strong></div>
      <div className="funding-arb-watch-metric"><span>预计平仓成本（含价格偏移）</span><strong>{fmt(result.exitCost)}</strong></div>
    </div>
    <div className="funding-arb-form-grid">
      <div className="funding-arb-watch-metric"><span>现在平仓 · 预计净利润</span><strong>{fmt(result.exitNet)}</strong></div>
      <div className="funding-arb-watch-metric"><span>续持 72 小时 · 预计增加</span><strong>{fmt(result.holdExtra)}</strong></div>
      <div className="funding-arb-watch-metric"><span>换腿 72 小时 · 较续持多赚</span>
        <strong>{alt ? `${fmt(alt.extra)} · ${alt.side === 'long' ? '多' : '空'}换 ${venueLabel(alt.venue)}`
          : result.holdExtra === null ? '未核实' : '暂无可核实的正增益'}</strong>
        {alt && <span>已扣新腿往返成本 {fmt(alt.cost)}</span>}
      </div>
    </div>
    <div className="funding-arb-watch-top">
      <span className={gap !== null && gap <= 10 ? 'funding-arb-neg' : 'funding-arb-subtitle'}>
        {gap === null ? '强平距离未核实' : `最近强平距离 ${fmt(gap)}%${gap <= 10 ? ' · 请核对保证金与退出条件' : ''}`}
      </span>
      {result.warning && <span role="status" className="funding-arb-warn">{quotes.error ? '行情读取失败' : result.warning}</span>}
    </div>
  </article>;
}

function Holdings({ ledger, native, now, slippage, onExpired, onOpenDetail }: {
  ledger: ReturnType<typeof ledgerHoldings>; native: ReturnType<typeof nativeFundingView> | null;
  now: number; slippage: number; onExpired: () => void;
  onOpenDetail: Props['onOpenDetail'];
}) {
  const [page, changePage] = useState(0);
  const all = [...ledger.holdings.map(h => ({ h, source: '资产账本' })), ...(native?.holdings ?? []).map(h => ({ h, source: '原生账户' }))];
  const pages = Math.max(1, Math.ceil(all.length / 4)), at = Math.min(page, pages - 1);
  const issues = [...ledger.issues, ...native?.issues ?? []];
  return <>
    <p className="funding-arb-subtitle">资产账本核对 Binance、Bybit、OKX 的 USDT 永续。仅在同标的多空唯一、数量相等且成交变化逐笔配平时合计实收。原生账户单列，可能与账本重复，两处不合计。</p>
    <p className="funding-arb-subtitle">估算单位为 USDT。按一档盘口、吃单费和双腿往返额外滑点 {slippage} bp 测算，未核实整仓深度。假定价格和当前费率不变，按各腿实际结算时点推算未来 72 小时。换腿只比较同币合约，原腿在两种情景均平一次。</p>
    {all.slice(at * 4, at * 4 + 4).map(({ h, source }, i) => <div className="funding-arb-cell-stack" key={source + h.base + i}>
      <span className="funding-arb-subtitle">{source}</span>
      <HoldingCard holding={h} now={now} slippage={slippage} onExpired={onExpired} onOpenDetail={onOpenDetail} />
    </div>)}
    {!all.length && <TableEmpty>暂无已核实的双腿组合。未配对仓位和读取状态可在<a href="#/positions">持仓页</a>核对。</TableEmpty>}
    {pages > 1 && <div className="funding-arb-actions">
      <button type="button" className="funding-arb-mini-btn" disabled={!at} onClick={() => changePage(at - 1)}>上一组</button>
      {at + 1} / {pages}
      <button type="button" className="funding-arb-mini-btn" disabled={at + 1 === pages} onClick={() => changePage(at + 1)}>下一组</button>
    </div>}
    {issues.length > 0 && <details><summary className="funding-arb-warn">未核实或未配对（{issues.length}）</summary>
      {issues.map((issue, i) => <div className="funding-arb-subtitle" key={i}>{issue}</div>)}
    </details>}
  </>;
}

type Editable = Pick<FundingBudget, 'budget' | 'notionalLimit'>;
function Allocation({ data, native, stale, now }: {
  data: FundingArbStateView; native: ReturnType<typeof nativeFundingView> | null; stale: boolean; now: number;
}) {
  const { query } = data;
  const [maxPairs, setMax] = useState('4');
  const [estimates, setEstimates] = useState(false);
  const [venue, choose] = useState<FundingArbVenueId>('binance');
  const counter = useRef(0);
  const [manual, setManual] = useState<FundingBudget[]>([]);
  const [edits, setEdits] = useState<Record<string, Partial<Editable>>>({});
  const original = [...native?.budgets ?? [], ...manual];
  const accounts = original.map(a => {
    const edit = edits[a.id];
    const limit = edit?.notionalLimit ?? (a.native ? String(query.notional) : a.notionalLimit);
    let budget = edit?.budget ?? a.budget;
    if (a.native) {
      try { if (compare(budget, a.budget) > 0) budget = a.budget; }
      catch { budget = ''; }
    }
    return { ...a, budget, notionalLimit: limit };
  });
  const rows = [...data.rows, ...data.watchlist.flatMap(w => w.status === 'ok' && w.opportunity ? [w.opportunity] : [])];
  const blocked = stale || !fresh(data.capturedAt, now, 60_000);
  const plan = allocateFunding(blocked ? [] : rows, accounts, query, Number(maxPairs), estimates, now);
  function addBudget() {
    const id = ++counter.current;
    setManual(prev => [...prev, { venue, id: 'manual-' + id, label: '规划账户 ' + id, native: false,
      budget: '', notionalLimit: String(query.notional), blocked: [] }]);
  }
  function field(a: FundingBudget, key: keyof Editable, label: string) {
    const value = edits[a.id]?.[key] ?? a[key];
    return <label className="funding-arb-field">{label}
      <input className="funding-arb-input num-sm" aria-label={venueLabel(a.venue) + ' ' + a.label + ' ' + label}
        inputMode="decimal" value={value} onChange={event => {
          const text = event.target.value;
          setEdits(prev => ({ ...prev, [a.id]: { ...prev[a.id], [key]: text } }));
        }} />
    </label>;
  }
  const perpCapital = accountSlotCapitalUsd('binance', query, { spotPerpShort: false });
  const spotCapital = accountSlotCapitalUsd('hl-spot', query);
  const spotShortCapital = accountSlotCapitalUsd('binance', query, { spotPerpShort: true });
  const perpLev = query.perpLeverage ?? FUNDING_ARB_STRATEGY_DEFAULTS.perpLeverage;
  const spotBuf = query.spotUsdcBufferPct ?? FUNDING_ARB_STRATEGY_DEFAULTS.spotUsdcBufferPct;
  return <>
    <p className="funding-arb-subtitle">从本页和自选中按 {query.holdingHours} 小时预计净收益分配，每个标的最多一组，每腿 {fmt(query.notional)}，永续按 {query.leverage} 倍杠杆及 {query.bufferPct}% 缓冲单腿占用 {fmt(perpCapital)}（期现现货腿含 {spotBuf}% 热备占用 {fmt(spotCapital)}，配对空腿 {perpLev} 倍杠杆占用 {fmt(spotShortCapital)}）。按结算币分户限额，不换汇、不划转、不修改实际杠杆。</p>
    <div className="funding-arb-actions">
      <label className="funding-arb-field">规划场所<select className="funding-arb-select" value={venue} onChange={e => choose(e.target.value as FundingArbVenueId)}>
        {FUNDING_ARB_VENUES.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
      </select></label>
      <button type="button" className="funding-arb-mini-btn" disabled={manual.length >= 8} onClick={addBudget}>添加规划账户</button>
      <label className="funding-arb-field">组合上限<input className="funding-arb-input num-sm" type="number" min="1" max="20" value={maxPairs} onChange={e => setMax(e.target.value)} /></label>
      <label className="funding-arb-check-label"><input type="checkbox" checked={estimates} onChange={e => setEstimates(e.target.checked)} />纳入待核深度的一档估算</label>
    </div>
    <p className="funding-arb-subtitle">原生账户按实时可用余额封顶，排除同账户同合约的持仓、未完成任务和运行中规则。新增账户仅用于本页规划。同所多户不导入原生规则。</p>
    {native?.issues.length ? <div className="funding-arb-warn">{native.issues.join(' · ')}</div> : null}
    {accounts.map((a, i) => <div className="funding-arb-watch-card" key={a.id}>
      <div className="funding-arb-watch-top">
        <strong>{venueLabel(a.venue)} · {a.label} · {settlementOf(a.venue)}</strong>
        {a.native ? <span>可用 {original[i].budget}</span>
          : <button type="button" className="funding-arb-mini-btn danger" onClick={() => setManual(prev => prev.filter(m => m.id !== a.id))}>移除</button>}
      </div>
      <div className="funding-arb-actions">
        {field(a, 'budget', '资金预算')}{field(a, 'notionalLimit', '总名义上限')}
        <span className="funding-arb-subtitle">{plan.limits[i] ? `使用 ${plan.used[i]}/${plan.limits[i]} 份 · 占用 ${fmt((plan as { capitalUsed?: readonly number[] }).capitalUsed?.[i] ?? accountUsedCapitalUsd(a, plan.used[i] ?? 0, plan.allocations, query))}` : '预算或上限不足一份'}</span>
      </div>
    </div>)}
    {!accounts.length && <TableEmpty>添加两个不同场所的规划账户，或在原生跨所绑定执行账户。</TableEmpty>}
    {blocked ? <Callout tone="warning">行情中断或过期，暂停分配。</Callout>
      : !plan.allocations.length ? <TableEmpty>暂无符合预算的正净收益组合。请核对吃单模式、目标金额深度和账户限额。</TableEmpty>
        : <>
          <div className="funding-arb-watch-top">
            <strong>{plan.allocations.length} 组 · 预计净收益 {fmt(plan.income)} USD</strong>
            <span className="funding-arb-subtitle">{plan.eligibleAssets} 个候选标的{plan.truncated && ' · 已限制搜索规模，结果为近似值'}</span>
          </div>
          {plan.allocations.map(({ row, long, short, canDraft }) => {
            const draft = canDraft && fundingDraftFor(row, query.notional, now);
            return <div className="funding-arb-watch-card" key={row.assetKey}>
              <div className="funding-arb-watch-top">
                <strong>{row.symbol} · 预计 {fmt(row.economics.netUsd)} USD</strong>
                <span>多 {venueLabel(long.venue)} {long.label} / 空 {venueLabel(short.venue)} {short.label}</span>
                {draft ? <button type="button" className="funding-arb-mini-btn accent" onClick={() => {
                  const currentDraft = fundingDraftFor(row, query.notional);
                  if (currentDraft) { stageFundingDraft(currentDraft); location.hash = currentDraft.href; }
                }}>自动草稿</button> : <span className="funding-arb-badge">{row.economics.feasible ? '仅规划' : '待核深度 · 仅规划'}</span>}
              </div>
              {draft && <span className="funding-arb-subtitle">一轮草稿 · 开仓价差 ≥ {draft.form.open}% 且年化费差 ≥ {draft.form.funding.openAnnPct}%。平仓价差 ≤ {draft.form.close}%，或费差 ≤ 0% 且价差 ≤ {draft.form.funding.exitSpreadCapPercent}%。需在原生跨所预览并确认。</span>}
            </div>;
          })}
        </>}
    {!blocked && plan.adlSplits && plan.adlSplits.length > 0 ? (
      <div className="funding-arb-cell-stack" aria-label="双所空单抗 ADL 分仓方案">
        <strong>HL + Lighter 50/50 双所空单抗 ADL 分仓方案（单标的名义 ≥ ${(query.adlSplitMinUsd ?? 50_000).toLocaleString('en-US')}）</strong>
        {plan.adlSplits.map(split => (
          <div className="funding-arb-adl-banner" key={split.assetKey}>
            <div className="funding-arb-watch-top">
              <strong>{split.symbol} · 50/50 双 DEX 分仓（总名义 ${split.totalNotionalUsd.toLocaleString('en-US')}）</strong>
              <span>
                加权毛净年化 <strong className="funding-arb-pos">{fmtAnnPct(split.weightedNetAnn)}</strong>
                {' · '}扣费加权净年化 <strong className="funding-arb-pos">{fmtAnnPct(split.weightedNetCapitalApr ?? split.weightedNetAprAfterCost)}</strong>
                {split.weightedNetCapitalApr !== null ? ' (91/9 净资本口径)' : ''}
              </span>
            </div>
            <div className="funding-arb-subtitle">
              多 {split.longVenueName} 100% (${split.totalNotionalUsd.toLocaleString('en-US')}, {fmtAnnPct(split.longAnn)})
              {' ↔ '}空 {split.hlLeg.venueName} 50% (${split.hlLeg.notionalUsd.toLocaleString('en-US')}, {fmtAnnPct(split.hlLeg.shortAnn)})
              {' + '}空 {split.lighterLeg.venueName} 50% (${split.lighterLeg.notionalUsd.toLocaleString('en-US')}, {fmtAnnPct(split.lighterLeg.shortAnn)})
              {split.weightedRoundTripBps !== null ? ` · 综合摩擦 ${fmtBps(split.weightedRoundTripBps)}` : ''}
            </div>
          </div>
        ))}
      </div>
    ) : null}
  </>;
}

export function FundingArbPortfolio({ data, hasNativeSpread, stale = false, onExpired, onOpenDetail }: Props) {
  const [tab, select] = useState<'holdings' | 'allocation'>('holdings');
  const now = useCoarseNow(5_000, data.generatedAt);
  const options = { onExpired, intervalMs: 15_000, timeoutMs: 15_000, enabled: tab === 'holdings' };
  const binance = useLiveResource<HubPositions>('/api/asset/positions?exchange=binance', options);
  const bybit = useLiveResource<HubPositions>('/api/asset/positions?exchange=bybit', options);
  const okx = useLiveResource<HubPositions>('/api/asset/positions?exchange=okx', options);
  const accounts = useLiveResource<FundingDesk>('/api/native-spread/state', { onExpired, enabled: hasNativeSpread, intervalMs: 10_000 });
  useDiscardNativeDraftOnDenial(accounts.error);
  const a = current(binance), b = current(bybit), c = current(okx);
  const ledger = useMemo(() => ledgerHoldings([a, b, c], now), [a, b, c, now]);
  const native = hasNativeSpread ? nativeFundingView(current(accounts), now) : null;
  return <section className="panel funding-arb-portfolio" aria-label="持仓与资金分配">
    <div className="panel-heading">
      <h2>持仓与资金分配</h2>
      <div className="funding-arb-seg">
        <button type="button" aria-pressed={tab === 'holdings'} onClick={() => select('holdings')}>持仓归因</button>
        <button type="button" aria-pressed={tab === 'allocation'} onClick={() => select('allocation')}>账户分配</button>
      </div>
    </div>
    <div className="funding-arb-watch-list">
      {hasNativeSpread && <div className="funding-arb-subtitle">
        原生账户 · {current(accounts)?.transport === 'live' ? '实盘' : current(accounts)?.transport === 'simulated' ? '模拟盘' : '待核实'} · <a href="#/native-spread">查看规则与执行</a>
      </div>}
      {tab === 'holdings' ? <>
        {(!a || !b || !c) && <Callout tone="warning">部分资产账本仓位尚未读到，请检查资产模块与各所只读连接。</Callout>}
        <Holdings ledger={ledger} native={native} now={now} slippage={data.query.slippageBps} onExpired={onExpired} onOpenDetail={onOpenDetail} />
      </> : <Allocation data={data} native={native} stale={stale} now={now} />}
    </div>
  </section>;
}
