import { useListFilters } from '../shared/use-list-filters.ts';
import { useCallback, useContext, useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Scale, WalletCards } from 'lucide-react';
import type Decimal from '../../../src/vendor/decimal.mjs';
import type { FundingHistory } from '../../../src/crossex/funding-history.ts';
import { pairKey } from '../../../src/crossex/pair.ts';
import { onlyMarketIssues } from '../../../src/crossex/pricing.ts';
import type { PortfolioRow, State } from '../../../src/crossex/types.ts';
import { api } from '../api.ts';
import { stamp } from '../labels.ts';
import { Callout } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import { currentTaskAccount } from './crossex-display.ts';
import { formatDecimal, marginLegLabels } from './crossex-form.ts';
import { entryBasisView, flatFundingRate, holdingResult, holdingView, orderImpact, tradeResult } from './desk-insights.ts';
import { feeRates, previewFees, rateLabel, type CostRates } from './entry-costs.ts';
import { CostLeader, MakerBookContext, useEntryComparison } from './CrossExMakerAdvice.tsx';
import { CrossExExitEstimate } from './CrossExExitEstimate.tsx';
import type { CrossExVM } from './use-crossex.ts';

const money = (n?: Decimal | null, signed = false, places = 2) => formatDecimal(n?.toFixed(), places, { signed });
const tone = (n?: Decimal | null) => !n || n.isZero() ? '' : n.gt(0) ? 'cx-up' : 'cx-down';
const annualText = (rate?: Decimal | null) => rate ? money(rate.times(100), true, 2) + '%' : '—';
const amounts = (values: Record<string, string>) => Object.entries(values)
  .map(([coin, value]) => formatDecimal(value, 8, { signed: true }) + ' ' + coin).join(' · ') || '—';
const discard = () => true;
// 两个入口订阅同一份响应。待核解除后，只有新取得的账单才能再次确认归属。
const pendingLedgers = new WeakSet<FundingHistory>();
const fundingReads = new Map<string, { pending: boolean }>();

// 历史账单独立于实时盈亏。仍要求当前会话的账户快照和所选组合一致。
export function canReadFundingLedger(row: PortfolioRow, state: State, vm: CrossExVM) {
  return !vm.marketOnly && !vm.unavailable && !vm.switchingPair && !vm.switchingShort &&
    !!currentTaskAccount(state, vm.now) && row.key === vm.activeKey && row.key === pairKey(row.pair) &&
    (!state.activePair || pairKey(state.activePair) === row.key) &&
    (row.revision > 0 || !!row.job || row.realizedByCoin !== undefined || !!row.entryBasis);
}

export function FundingLedger({ row, state, onExpired }: { row: PortfolioRow; state: State; onExpired: () => void }) {
  const [{ days }, changeWindow] = useListFilters('crossex.funding', { days: [30, 7, 90] });
  const [ends, setEnds] = useState<number[]>([]);
  const [page, setPage] = useState(0);
  const before = ends.at(-1), bindingVersion = state.bindingVersion;
  const path = '/api/crossex/funding-history?' + new URLSearchParams({ pairKey: row.key, bindingVersion, days: String(days),
    ...(before && { before: String(before) }) });
  const scope = path + '#' + state.sessionScope + '/' + (row.job?.id ?? '');
  const read = useCallback(async (signal: AbortSignal) => {
    const request = { pending: false };
    fundingReads.set(scope, request);
    try {
      const data = await api<FundingHistory>(path, { signal, timeoutMs: 25000 });
      if (data.key !== row.key || data.bindingVersion !== bindingVersion) throw new Error('账户或配对已变化');
      if (request.pending) pendingLedgers.add(data);
      return data;
    } finally {
      if (fundingReads.get(scope) === request) fundingReads.delete(scope);
    }
  }, [scope, path, bindingVersion, row.key]);
  const { data, error, refresh, status } = useLiveResource(scope, {
    intervalMs: null, read, onExpired, clearOnError: discard,
  });
  const checking = row.pending || row.pendingLeverage || row.job?.status === 'review';
  useLayoutEffect(() => {
    if (!checking) return;
    if (data) pendingLedgers.add(data);
    // 进入和离开待核时都检查共享请求，覆盖待核前发出和待核期间发出的两种迟到响应。
    const markPending = () => {
      const request = fundingReads.get(scope);
      if (request) request.pending = true;
    };
    markPending();
    return markPending;
  }, [checking, data, scope, status]);
  const pending = checking || data?.ownershipPending || (data && pendingLedgers.has(data));
  const [a, b] = marginLegLabels(row.pair);
  const offset = page * 12;
  return <div className="cx-funding-history">
    <div className="cx-line">
      <div className="cx-seg" role="group" aria-label="资金费查询窗口">
        {([7, 30, 90] as const).map(n => <button type="button" key={n} aria-pressed={days === n}
          onClick={() => { changeWindow({ days: n }); setEnds([]); setPage(0); }}>{n} 天</button>)}
      </div>
      <div className="toolbar">
        <button type="button" className="button secondary" disabled={!data} onClick={() => {
          if (data) { setEnds([...ends, data.from - 1]); setPage(0); }
        }}>更早</button>
        <button type="button" className="button secondary" disabled={!before}
          onClick={() => { setEnds(ends.slice(0, -1)); setPage(0); }}>较新</button>
        <button type="button" className="button secondary" disabled={status === 'loading'}
          onClick={() => { setPage(0); void refresh(); }}>刷新账单</button>
      </div>
    </div>
    {error ? <Callout tone="error">{error.message}</Callout> : !data ? <small role="status">正在核对交易所资金费账单…</small> : <>
      <div className="cx-line cx-funding-total">
        <span>本组已实现资金费{pending ? ' · 归属待核' : data.complete && !data.unmapped && !data.unassigned ? '合计' : ' · 已核小计'}
          <b>{pending ? '—' : amounts(data.total)}</b></span>
        <small>入账范围 {stamp(data.from)} 至 {stamp(data.to)}</small>
      </div>
      {(pending || !data.complete || data.unassigned > 0 || data.unmapped > 0) && <small className="cx-warn">
        {pending && '本次仅列已入账流水，持仓核对完成后请刷新账单。'}
        {!!data.conflicts && `合约或场所冲突，已排除 ${data.conflicts} 笔关联流水。`}
        {data.positionsIncomplete && '历史持仓未能完整核实。'}
        {!data.complete && '仅展示已读部分。'}
        {!pending && data.unassigned > 0 && `两合约有 ${data.unassigned} 笔归属待核，未计入本组。`}
        {data.unmapped > 0 && `同场所另有 ${data.unmapped} 笔缺少合约映射。`}
      </small>}
      {data.periods.length ? <div className="table-wrap"><table className="data">
        <caption className="muted">逐期资金费 · 本地时间，正收负付，按原币计</caption>
        <thead><tr><th>结算时间</th><th>{a}</th><th>{b}</th><th>当期净额</th><th>归属</th></tr></thead>
        <tbody>{data.periods.slice(offset, offset + 12).map(p => <tr key={[p.at, p.settlement, p.verified].join('/')}>
          <td>{p.settlement ? stamp(p.at) : '结算期待核'}<small>入账 {stamp(p.recordedAt)}</small></td>
          <td data-label={a}>{amounts(p.a)}</td><td data-label={b}>{amounts(p.b)}</td>
          <td data-label="当期净额"><b>{amounts(p.net)}</b></td>
          <td className={p.verified && !pending ? 'muted' : 'cx-warn'}>{p.verified && !pending ? '本组' : '未归属'}</td>
        </tr>)}</tbody>
      </table></div> : <small>该范围未查到可展示的两腿资金费流水。</small>}
      {data.periods.length > 12 && <div className="toolbar">
        <button type="button" className="button secondary" disabled={!page} onClick={() => setPage(page - 1)}>上页</button>
        <small>{page + 1} / {Math.ceil(data.periods.length / 12)}</small>
        <button type="button" className="button secondary" disabled={offset + 12 >= data.periods.length} onClick={() => setPage(page + 1)}>下页</button>
      </div>}
      <details className="cx-notes">
        <summary>资金费归属与缺单</summary>
        <p>按本组合约和方向核对，不拆分历史配比。未归属的流水不按当前仓位分摊。</p>
        <p>单腿缺单只列已入账金额。期次不明时按入账时间单列。股息调整可能计入资金费。</p>
      </details>
    </>}
  </div>;
}

function fundingValues(row: PortfolioRow | undefined, vm: CrossExVM, state: State) {
  const ready = !vm.unavailable && !vm.switchingShort;
  const view = ready && row ? holdingView(state, row, vm.now) : null;
  const flat = !row || (row.ownedA === '0' && row.ownedB === '0');
  const estimate = ready && flat && !row?.pending && !row?.pendingLeverage && row?.job?.status !== 'review'
    ? flatFundingRate(state, vm.activePair, vm.now) : null;
  return { view, flat, annual: view?.annual ?? estimate };
}

export function PairNetSummary({ row, vm }: { row: PortfolioRow; vm: CrossExVM }) {
  if (row.ownedA === '0' && row.ownedB === '0') return null;
  const value = vm.state && !vm.unavailable && !vm.switchingShort ? holdingResult(vm.state, row, vm.now) : null;
  return <>
    <small>综合净收益 <b className={tone(value?.net)}>{value?.net ? money(value.net, true, 4) : '待核'}</b></small>
    <small>资金费净额 <b className={tone(value?.funding)}>{money(value?.funding, true, 4)}</b></small>
    {value?.net && <small>实收手续费 {money(value.fees, false, 4)}</small>}
  </>;
}

export function PairFundingSummary({ row, vm, state }: { row?: PortfolioRow; vm: CrossExVM; state: State }) {
  if (state.configured && !state.portfolio && !row) {
    return <div className="cx-pair-funding">单组持仓和资金费请在「风险」中核对。</div>;
  }
  const { view, flat, annual } = fundingValues(row, vm, state);
  return <div className="cx-pair-funding" aria-label="配对资金费">
    {!flat && <>
      <span>在仓累计资金费 <b className={tone(view?.paid)}>{money(view?.paid, true, 4)} USD</b></span>
      <span>下期预估 <b className={tone(view?.next)}>{view?.separate ? '分期结算' : money(view?.next, true, 4) + ' USD'}</b></span>
    </>}
    <span>下期净年化 <b className={tone(annual)}>{annualText(annual)}</b></span>
    <span>下期杠杆年化 <b className={tone(view?.marginAnnual)}>{annualText(view?.marginAnnual)}</b></span>
    <small>{flat ? '空仓仅按配比试算净年化' : '净年化按主腿名义，杠杆年化按两腿占用保证金'}
      {view?.shared && ' · 共享腿的累计资金费和保证金不分摊'}</small>
  </div>;
}

export function PairEarnings({ row, vm, state, onExpired }: {
  row: PortfolioRow; vm: CrossExVM; state: State; onExpired: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const account = vm.unavailable || vm.switchingShort ? null : currentTaskAccount(state, vm.now);
  const { view, annual, flat } = fundingValues(row, vm, state);
  const trading = tradeResult(row, account);
  const canReadLedger = canReadFundingLedger(row, state, vm);
  const [a, b] = marginLegLabels(row.pair);
  const active = Number(row.ownedA) !== 0 || Number(row.ownedB) !== 0;
  const waiting = !trading || (active && !view);
  const balance = waiting ? '归属待核' : row.residual ? '待配平' : active ? '已配平' : '已空仓';
  const net = waiting ? null : trading.net;
  const income = !waiting && active ? holdingResult(state, row, vm.now) : null;
  const entry = entryBasisView(row, !!account);
  return <section className="cx-earnings" aria-label="当前组合收益">
    <div className="cx-line">
      <h3><WalletCards size={16} aria-hidden="true" />{a} / {b}
        <small className={waiting || row.residual ? 'cx-warn' : 'muted'}>{balance}</small></h3>
      <small>本组 · USD</small>
    </div>
    {active && <div className="cx-line">
      <span>本轮综合净收益 <b className={tone(income?.net)}>{income?.net ? money(income.net, true, 4) : '待核'}</b> USD</span>
      <small>{income?.net
        ? '自 ' + stamp(income.from) + ' · 本轮毛盈亏 ' + money(income.gross, true, 4) + '　实收手续费 ' + money(income.fees, false, 4)
        : '两腿须独占，按本轮成交、手续费及资金费核对'}</small>
    </div>}
    {active && <div ref={vm.setEarningsExitHost} />}
    {entry && <dl className="cx-entry-basis" aria-label="开仓均价与实际价差">
      <div>
        <dt>实际开仓价差</dt>
        <dd className={entry.spreadTone || undefined}>{entry.spreadText}</dd>
        <small className={!entry.available ? 'cx-warn' : undefined}>{entry.note ?? '当前持仓周期加权'}</small>
      </div>
      <div>
        <dt>A 腿开仓均价{entry.quoteA && !entry.crossQuote ? ' · ' + entry.quoteA : ''}</dt>
        <dd>{entry.avgPriceA}</dd>
        <small>{a}</small>
      </div>
      <div>
        <dt>B 腿开仓均价{entry.quoteB && !entry.crossQuote ? ' · ' + entry.quoteB : ''}</dt>
        <dd>{entry.avgPriceB}</dd>
        <small>{b}</small>
      </div>
    </dl>}
    <dl className="cx-earning-values">
      <div><dt>累计交易损益</dt><dd className={tone(net)}>{money(net, true)}</dd><small>扣手续费，未含资金费</small></div>
      <div><dt>持仓浮盈</dt><dd className={tone(view?.floating)}>{money(view?.floating, true)}</dd>
        <small>已实现毛利 {money(trading?.realized, true)}　费用 {money(trading?.fees)}</small></div>
      <div><dt>在仓累计资金费</dt><dd className={tone(income?.funding ?? view?.paid)}>{money(income?.funding ?? view?.paid, true, 4)}</dd>
        <small>{view?.shared ? '共享腿不分摊' : '当前仓位周期'}</small></div>
      <div><dt>下期资金费预估</dt><dd className={tone(view?.next)}>{view?.separate ? '分期结算' : money(view?.next, true, 4)}</dd>
        <small>{view?.next ? stamp(view.a.next?.at) : '按两腿结算时间核对'}</small></div>
      <div><dt>下期净年化</dt><dd className={tone(annual)}>{annualText(annual)}</dd>
        <small>{flat ? '空仓按配比试算' : '按主腿名义 · 未乘杠杆'}</small></div>
      <div><dt>下期杠杆年化</dt><dd className={tone(view?.marginAnnual)}>{annualText(view?.marginAnnual)}</dd>
        <small>{flat ? '空仓无保证金占用' : view?.shared ? '共享腿不分摊'
          : annual && !view?.marginAnnual ? '保证金待核' : '按两腿占用保证金'}</small></div>
    </dl>
    <div className="cx-line">
      <span>在仓初始保证金 <b>{money(view?.im)}</b> USD</span>
      <small>任务预留 {formatDecimal(row.reservedUsd, 2)} USD</small>
    </div>
    <div className="cx-line">
      <details><summary>逐腿收支与口径</summary>
        {view && [view.a, view.b].map(leg => <p key={leg.name}>{leg.name}　本组 {money(leg.qty, true, 8)}　
          在仓资金费 {money(leg.paid, true, 4)}　下期 {money(leg.next?.value, true, 4)}　{stamp(leg.next?.at)} · 周期 {leg.next?.hours ?? '—'} 小时</p>)}
        <p>累计资金费按当前持仓周期汇总，正收负付。两腿下期预估收付分别除以各自的结算小时数，合计乘 8,760 得到全年预估净额。周期缺失或过期时不折算。</p>
        <p>下期净年化按全年预估净额除以主腿名义金额计算。下期杠杆年化改用两腿在仓初始保证金之和作分母，不含任务预留。两腿保证金须均可独立核实且大于零。</p>
        <p>交易损益 = 已实现毛盈亏 + 浮盈 − 手续费，按账户汇率折算。两腿结算相差不超过 60 秒才汇总下期预估。缺数据或汇率时显示 —。</p>
        <p>综合净收益 = 本轮已实现毛利 + 浮盈 − 本轮实收手续费 + 在仓资金费净额。按当前标记价和账户汇率估值，不含预计平仓成本、下期预估及以往轮次。负手续费为返佣。</p>
        <p>开仓均价按本组当前持仓周期的已核实成交移动加权计算（减仓保持剩余均价），并与成本账本及实时账户交叉核对；仅等量同标的且同计价币组合折算实际开仓价差（按多空单位价差折算 bp），跨计价币或非价差配比只列两腿均价。未决委托、单腿修复、实仓不符或本地成交记录截断时降级为 —。</p>
      </details>
      <button type="button" className="button secondary" aria-expanded={expanded} disabled={!expanded && !canReadLedger}
        onClick={() => setExpanded(!expanded)}>历史已实现资金费 <ChevronDown size={14} aria-hidden="true" /></button>
    </div>
    {expanded && (!canReadLedger ? <small className="cx-warn">账户或组合待核，暂停展示账单。</small>
      : <FundingLedger row={row} state={state} onExpired={onExpired} />)}
  </section>;
}

export function ImpactTable({ state, vm }: { state: State; vm: CrossExVM }) {
  const source = vm.preview ?? vm.estimate;
  const account = vm.preview?.account ?? currentTaskAccount(state, vm.now);
  if (!source?.plan || !source.pricing || !account || vm.unavailable || vm.switchingShort || vm.busyJob ||
      (source.pricing.errors.length && !source.pricing.waitForSpread) ||
      vm.now >= (vm.preview?.expiresAt ?? source.pricing.expiresAt) || (!vm.preview && vm.estimate?.error)) return null;
  const view = orderImpact(source.plan, source.pricing, account);
  if (!view) return null;
  const batched = source.pricing.next !== source.plan.qty;
  const preview = vm.preview && vm.preview.account.uid === state.account?.uid
    ? previewFees(state, vm.activePair, vm.preview.plan, vm.preview.pricing, vm.preview.account, vm.now) : null;
  return <section className="cx-impact" aria-label="下单前后对照">
    <h3>{vm.preview ? '预览快照' : '持仓试算'} · {batched ? '首批成交后' : '全部成交后'}</h3>
    <table className="cx-compare"><thead><tr><th>本组仓位</th><th>当前</th><th>变动</th><th>预计</th></tr></thead>
      <tbody>{view.rows.map(r => <tr key={r.name}><th>{r.name}</th><td>{money(r.before, true, 8)}</td>
        <td className={tone(r.delta)}>{money(r.delta, true, 8)}</td><td><b>{money(r.after, true, 8)}</b></td></tr>)}</tbody>
    </table>
    {preview && <>
      <div className="cx-line"><span>首批手续费参考</span><b>{money(preview.total, false, 4)} USD</b></div>
      {preview.note && <small>{preview.note}</small>}
      {preview.rates.map((r, i) => <small key={i}>{view.rows[i]?.name} · {rateLabel(r)}</small>)}
      <small>账户费率优先，缺失时参考近 24 小时同合约同角色实收，再用委托假设。负数为返佣。委托假设仍为每腿 {source.plan.feeBps} bp。</small>
    </>}
    {view.buffer ? <div className="cx-line"><span>整笔预留后可用 · {view.unit}</span>
      <span>{money(view.available)} − {money(view.required)} → <b className={view.buffer.lt(0) ? 'cx-down' : ''}>{money(view.buffer)}</b></span>
    </div> : source.plan.action === 'close' && <small>只减仓，释放保证金以成交后账户回报为准。</small>}
    <small>标的数量，正多负空。{batched && '后续逐批试算。'}{vm.preview && '数值取自预览快照。'}</small>
  </section>;
}

export function CostComparison({ vm, state, visible }: { vm: CrossExVM; state: State; visible: boolean }) {
  return <>
    <ExitPortals vm={vm} state={state} />
    {!vm.preview && !vm.unavailable && !vm.switchingShort && state.configured &&
      <AccountRates vm={vm} state={state} />}
    <CostTable vm={vm} state={state} visible={visible} />
  </>;
}

// 未填数量或某模式缺深度时也能查费用。此处不读取模拟表的输入。
function AccountRates({ vm, state }: { vm: CrossExVM; state: State }) {
  const { activePair, draft, now } = vm;
  if (!currentTaskAccount(state, now)) return <small className="muted">账户手续费率 · 等待账户更新</small>;
  const legs = marginLegLabels(activePair).map((label, i) => {
    const rates = (['maker', 'taker', 'rpi'] as const).map(role => feeRates(state, activePair, {
      mode: role === 'taker' ? 'fok' : role, makerLeg: i ? 'B' : 'A', feeBps: draft.feeBps,
    }, now)[i]);
    return { label, rates };
  });
  const official = legs.some(leg => leg.rates.some(r => r.source === '合约特例' || r.source === '场所默认'));
  return <details className="cx-account-rates">
    <summary>账户手续费率 · {official ? '按合约和角色' : '暂无有效报价'}</summary>
    {legs.map(({ label, rates }) => <div key={label}>
      <b>{label}</b>
      {rates.map(rate => <small key={rate.role}>{rateLabel(rate)}</small>)}
    </div>)}
    <small>缺少账户费率时用近 24 小时同角色实收，再用委托假设。实收偏差为实收减所列费率。负数为返佣。列出 RPI 费率不代表有挂单权限。</small>
  </details>;
}

// 即使票据隐藏，工作台与收益卡也会收到盘口撤销和规格变化，不用旧盘继续估算。
function ExitPortals({ vm, state }: { vm: CrossExVM; state: State }) {
  const books = useContext(MakerBookContext);
  const { boardExitHost, earningsExitHost, activeKey } = vm;
  if (!boardExitHost && !earningsExitHost) return null;
  const row = state.portfolio?.pairs.find(r => r.key === activeKey);
  if (!row || (row.ownedA === '0' && row.ownedB === '0')) return null;
  const view = <CrossExExitEstimate row={row} vm={vm} state={state} books={books} />;
  return <>
    {boardExitHost && createPortal(view, boardExitHost)}
    {earningsExitHost && createPortal(view, earningsExitHost)}
  </>;
}

function CostTable({ vm, state, visible }: { vm: CrossExVM; state: State; visible: boolean }) {
  const [rates, setRates] = useState<CostRates>({ maker: '', taker: '', rpi: '' });
  const custom = Object.values(rates).some(v => v.trim());
  const { activePair, draft } = vm;
  const labels = marginLegLabels(activePair);
  // 当前方式仅因行情被拒，仍可列出通过各自校验的同量方式；归属、输入或预览门禁照旧。
  const pricing = vm.estimate?.pricing;
  const alternatives = !!pricing && !vm.preview && !vm.unavailable && !vm.switchingShort && !vm.estimate?.error &&
    vm.now < pricing.expiresAt && onlyMarketIssues(pricing);
  // 备选是否可比较只看原费率，避免输入返佣的负号或小数点时卸载模拟表。
  const base = useEntryComparison(visible ? !custom : alternatives, activePair, draft, state);
  const available = visible || !!(base && typeof base !== 'string' && base.best.length);
  const simulation = useEntryComparison(available && custom, activePair, draft, state, rates);
  const result = custom ? simulation : base;
  if (!available || !result) return null;
  if (typeof result === 'string') return <small className="muted">首批成本 · {result}</small>;
  const first = result.rows[0]?.value;
  const commonError = typeof first === 'string' && result.rows.every(row => row.value === first) ? first : null;
  const selected = result.rows.find(r => r.mode === draft.mode && (r.mode === 'fok' || r.makerLeg === draft.makerLeg))?.value;
  return <section className="cx-costs" aria-label="首批成本比较">
    <div className="cx-line">
      <h3><Scale size={15} aria-hidden="true" />首批成本 · USD</h3>
      {result.saving && <b className={tone(result.saving)}>较双 FOK {result.saving.lt(0) ? '多花' : '节省'} {money(result.saving.abs(), false, 4)}</b>}
    </div>
    {!commonError && <CostLeader result={result} pair={activePair} custom={custom} />}
    {commonError ? <small className="cx-warn">各模式均无法试算。{commonError}</small> :
    <table className="cx-compare"><thead><tr><th>执行方式</th><th>手续费</th><th>盘口成本</th><th>合计</th></tr></thead>
      <tbody>{result.rows.map(({ mode, makerLeg, value }) => {
        const selected = draft.mode === mode && (mode === 'fok' || draft.makerLeg === makerLeg);
        const best = result.best.some(r => r.value === value);
        return <tr key={mode + makerLeg} data-selected={selected} data-best={best}>
          <th>{mode === 'fok' ? '双 FOK' : (mode === 'rpi' ? 'RPI ' : 'Maker ') + labels[makerLeg === 'A' ? 0 : 1]}
            <small>{[selected && '已选', best && '最省'].filter(Boolean).join(' · ')}</small></th>
          {typeof value === 'string' ? <td colSpan={3}><small>{value}</small></td> : <>
            <td>{money(value.fee, false, 4)}</td><td>{money(value.impact, false, 4)}</td>
            <td><b>{money(value.total, false, 4)}</b>{value.waiting && <small>等待价差</small>}
              {result.sizes && value.sizes !== result.sizes && <small>首批量不同</small>}</td>
          </>}
        </tr>;
      })}</tbody>
    </table>}
    {selected && typeof selected !== 'string' && selected.rates.map((r, i) =>
      <small key={i}>{labels[i]} · {rateLabel(r)}</small>)}
    <details><summary>模拟费率与数量 · {custom ? '自定义，仅影响此表' : '账户优先，缺失查实收或按 ' + draft.feeBps + ' bp'}</summary>
      <div className="cx-cost-rates">
        {(['maker', 'taker', 'rpi'] as const).map(k => <label key={k}>{k === 'rpi' ? 'RPI' : k === 'maker' ? 'Maker' : 'Taker'} (bp)
          <input inputMode="decimal" value={rates[k]} maxLength={15} placeholder={draft.feeBps}
            onKeyDown={e => { if (e.key === 'Enter') e.preventDefault(); }}
            onChange={e => setRates({ ...rates, [k]: e.target.value })} /></label>)}
      </div>
      {result.rows.map(r => typeof r.value !== 'string' && <p key={r.mode + r.makerLeg}>
        {r.mode === 'fok' ? '双 FOK' : r.mode + ' ' + labels[r.makerLeg === 'A' ? 0 : 1]}　A / B　{r.value.sizes}
        <br />{r.value.rates.map(rateLabel).join(' / ')}</p>)}
      <p>留空时依次取本账户合约特例、场所默认、近 24 小时同合约同角色最近结清订单实收、委托假设。RPI 独立取费率，须有做市权限。</p>
      <p>正数扣费，负数返佣。实收偏差 = 实收手续费 ÷ 成交额折算的 bp − 当前采用的 bp。自定义只影响本表，不更改挂单建议、委托或保证金。</p>
      <p>按普通盘口中价衡量双腿成交偏离，负值为改善。假设挂单按试算价成交，未计等待期间变化。各模式按各自首批量试算，仅同量比较节省。</p>
    </details>
  </section>;
}
