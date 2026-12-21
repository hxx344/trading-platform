import { useEffect, useState } from 'react';
import type { State } from '../../../src/crossex/types.ts';
import type { ExDivStateView } from '../../../src/exdiv-arb/types.ts';
import { nyDateYmd } from '../../../src/market/nyse-calendar.ts';
import { koreaCost, koreaFields, koreaSession, koreaView, EWY, KORU } from '../../../src/crossex/korea.ts';
import { computePairPricing } from '../../../src/crossex/pair-pricing.ts';
import { koreaPair, ownedSymbolMap } from '../../../src/crossex/pair.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { useLiveResource } from '../use-live-resource.ts';
import { stamp } from '../labels.ts';
import { closeSwitchPatch, num } from './crossex-form.ts';
import type { CrossExVM } from './use-crossex.ts';

type Props = { vm: CrossExVM; state: State };
type Field = keyof typeof koreaFields;
const value = (v?: Decimal | null, digits = 2) => v == null ? '—' : num(v.toFixed(), digits);

export function KoreaConditions({ vm, state }: Props) {
  const { draft, edit, estimate } = vm;
  const plan = estimate?.plan;
  const opening = draft.action === 'open';
  const costs = (['A', 'B'] as const).map(makerLeg => {
    if (!plan || draft.mode === 'fok' || (vm.unavailable && !vm.reviewing)) return null;
    const candidate = { ...plan, makerLeg };
    const p = computePairPricing(state.market, candidate, state.account, ownedSymbolMap(state.owned, state.ownedBySymbol), vm.now);
    return p.errors.length && !p.waitForSpread ? null : koreaCost(p);
  });
  const best = costs[0] && costs[1] ? costs[0].lte(costs[1]) ? 'A' : 'B' : null;
  return <>
    {draft.mode !== 'fok' && <div className="cx-line">
      <small>挂单成本 A {value(costs[0])} / B {value(costs[1])} bp</small>
      <button type="button" className="button secondary" disabled={!best || vm.unavailable} onClick={() => best && edit({ makerLeg: best })}>
        选低成本腿{best && ' ' + best}
      </button>
    </div>}
    <details className="cx-advanced cx-korea-conditions" key={draft.action}>
      <summary>{opening ? '条件建仓' : '止盈与条件退出'} · 风险上限{Object.values(draft.conditions ?? {}).some(Boolean) && ' · 已填写'}</summary>
      <div className="cx-advanced-body">
        <small className="muted">{opening
          ? '每批须同时达标。事件收益按主腿估算，扣除两腿基差、进场成本、退出手续费和一天净资金费。'
          : '净浮盈或贴水任一达标即启动只减计划，触发后余批继续退出。净浮盈按当前双腿持仓计算。'}
          留空即不限制。24 小时有效，等待条件期间占用任务并暂停自动调仓。</small>
        <div className="cx-two">{(Object.keys(koreaFields) as Field[]).filter(k => k.startsWith('maxNaked') ||
          (opening !== (k === 'takeProfitUsd' || k === 'exitDiscountBps'))).map(k =>
          <label key={k}>{koreaFields[k]}<input inputMode="decimal" maxLength={16} placeholder={k === 'maxNakedSec' ? '45' : '未设置'}
            value={draft.conditions?.[k] ?? ''} onChange={e => edit({ conditions: { ...draft.conditions, [k]: e.target.value } })} /></label>)}</div>
        <small className="muted">挂单超时撤余核实，FOK 不挂单等待。网络或撤单延迟可能延长敞口，仍会尝试对冲已成交量。成交后对冲超时转待核。</small>
      </div>
    </details>
  </>;
}

type Sample = { t: number; a: number; b: number };
// 同一美东交易日内，按同步指数收益估算斜率。只作观察，不给交易任务授权。
function useSensitivity(now: number, ia?: string, ib?: string) {
  const [samples, setSamples] = useState<Sample[]>([]);
  useEffect(() => {
    if (!ia || !ib || koreaSession(now) !== '常规交易') return;
    const na = Number(ia), nb = Number(ib);
    if (!Number.isFinite(na) || na <= 0 || !Number.isFinite(nb) || nb <= 0) return;
    setSamples(old => {
      const prev = old.at(-1);
      if (prev && now >= prev.t && now - prev.t < 10000) return old;
      const kept = prev && now >= prev.t && now - prev.t <= 30000 && nyDateYmd(now) === nyDateYmd(prev.t) ? old.slice(-89) : [];
      return [...kept, { t: now, a: na, b: nb }];
    });
  }, [now, ia, ib]);
  if (!ia || !ib || samples.length < 13 || now < samples.at(-1)!.t || now - samples.at(-1)!.t > 30000 || koreaSession(now) !== '常规交易') return null;
  let x = 0, y = 0, xx = 0, xy = 0;
  for (let i = 1; i < samples.length; i++) {
    const dx = samples[i].b / samples[i - 1].b - 1, dy = samples[i].a / samples[i - 1].a - 1;
    x += dx; y += dy; xx += dx * dx; xy += dx * dy;
  }
  const n = samples.length - 1;
  return n * xx - x * x > 1e-10 ? (n * xy - x * y) / (n * xx - x * x) : null;
}

export function KoreaPanel({ vm, state, onExpired }: Props & { onExpired: () => void }) {
  const { now, draft, activePair } = vm;
  const [events, setEvents] = useState(false);
  const info = useLiveResource<ExDivStateView>('/api/exdiv-arb/state', { enabled: events, intervalMs: 60000, onExpired });
  const event = info.data?.koruMonitor;
  const registered = info.data?.events?.find(r => r.event.id === event?.eventId)?.event.leg1.dividendUsd;
  const owned = ownedSymbolMap(state.owned, state.ownedBySymbol);
  const otherOwner = Object.entries(owned).some(([symbol, qty]) => !new Decimal(qty).isZero() &&
    (!state.ownedPair || !koreaPair(state.ownedPair) || (symbol !== KORU && symbol !== EWY) ||
      (symbol === KORU ? new Decimal(qty).gt(0) : new Decimal(qty).lt(0))));
  const v = (!vm.unavailable || vm.reviewing) && !otherOwner && koreaView(state.market, now, state.account, owned[KORU] ?? '0', owned[EWY] ?? '0');
  const beta = useSensitivity(now, v ? v.ia?.toFixed() : undefined, v ? v.ib?.toFixed() : undefined);
  if (otherOwner) return <section className="panel panel-body muted">持仓属于其他组合或方向不符，请切回原组合核对。</section>;
  if (!v) return <section className="panel panel-body muted">KORU / EWY · 等待同步标记价</section>;
  const held = v.na.gt(0) || v.nb.gt(0);
  const locked = vm.unavailable || vm.busy || vm.busyJob || !state.account || !!state.rebalance?.pending;
  const plan = vm.estimate?.plan, pricing = vm.estimate?.pricing;
  const cost = pricing && plan && pricing.expiresAt > now ? koreaCost(pricing) : null;
  const edge = cost && plan?.action === 'open' && plan.korea?.dividendBps != null && v.discount && v.premium
    ? new Decimal(plan.korea.dividendBps).minus(v.discount).minus(v.premium.mul(3)).minus(cost).minus(new Decimal(plan.feeBps).mul(4)) : null;
  function fillClose(percent: number) {
    const step = state.market.gate.rule?.step;
    if (!step) return;
    const stepDec = new Decimal(step);
    if (!stepDec.isFinite() || stepDec.lte(0)) return;
    const qty = new Decimal(owned[KORU] ?? '0').abs().mul(percent).div(100).div(stepDec).floor().mul(stepDec).toFixed();
    vm.edit({ ...closeSwitchPatch(state, draft, activePair), qty });
    document.querySelector('.cx-ticket')?.scrollIntoView({ block: 'start' });
  }
  return <section className="panel cx-korea">
    <div className="panel-heading"><h2>KORU / EWY · 组合风险</h2><small className="muted">美股{ koreaSession(now) } · USD · {stamp(Math.min(state.market.gate.markAt, state.market.short.markAt))}</small></div>
    <div className="cx-rebalance-grid">
      <div className="cx-metric"><span>空 KORU / 多 EWY</span><strong>{value(v.na)} / {value(v.nb)}</strong>
        <small>标记价名义比 {v.na.gt(0) ? '1:' + value(v.nb.div(v.na), 4) : '—'} · 目标 1:3</small></div>
      <div className="cx-metric"><span>EWY 缺口 · 正值欠配</span><strong className={v.gap.isZero() ? '' : 'cx-warn'}>{value(v.gap)}</strong>
        <small>指数价缺口 {value(v.indexGap)}</small></div>
      <div className="cx-metric"><span>组合净浮盈</span><strong>{value(v.net)}</strong>
        <small>未实现 {value(v.gross)} · 持仓手续费 {value(v.fees)} · 累计资金费 {value(v.fundingTotal)}</small></div>
      <div className="cx-metric"><span>日资金费预估 · 正收负付</span><strong>{value(v.day)}</strong>
        <small>目标组合日净付 {value(v.carry)} bp · 本批执行成本 {value(cost)} bp</small></div>
    </div>
    <div className="cx-line">
      <span>KORU 贴水 <b>{value(v.discount)} bp</b>　EWY 溢价 <b>{value(v.premium)} bp</b></span>
      {held && <div className="toolbar">
        <button type="button" className="button secondary" disabled={locked} onClick={() => void vm.getRebalancePreview(activePair, 'hedge')}>补齐缺腿</button>
        <button type="button" className="button secondary" disabled={locked} onClick={() => void vm.getRebalancePreview(activePair, 'reduce')}>只减风险</button>
        {[25, 50, 100].map(n => <button type="button" key={n} className="button secondary" disabled={locked || !v.na.gt(0) || !v.nb.gt(0)} onClick={() => fillClose(n)}>
          {n === 100 ? '全部退出' : '平仓 ' + n + '%'}
        </button>)}
      </div>}
    </div>
    <details open={events} onToggle={e => setEvents(e.currentTarget.open)}>
      <summary>资金费明细、对冲敏感度与除息监控</summary>
      <div className="cx-korea-detail">
        {['KORU', 'EWY'].map((name, i) => {
          const fee = i ? v.fb : v.fa, q = i ? state.market.short : state.market.gate;
          return <span key={i}>{name} · 指数 {num(q.indexPrice, 6)} · {(q.intervalUntil ?? Infinity) > now ? q.intervalHours ?? '—' : '—'} h · 下期 {value(fee.next, 4)} USD · 日计 {value(fee.day, 4)} USD · 累计 {num(state.account && now - state.account.at < 6000 ? state.account.positionDetailsBySymbol?.[i ? EWY : KORU]?.fundingFee : null, 4)} USDT</span>;
        })}
        <span>日内有效倍数估计 {num(beta, 3)} · 常规时段约每 10 秒采样，至少 12 组指数收益，最多 89 组。跨日或断流重算，仅供观察。</span>
        <span>扣一天资金费后空间 {value(edge && v.carry ? edge.minus(v.carry) : null)} bp · 按当期费率可覆盖 {edge && edge.gt(0) && v.carry?.gt(0) ? value(edge.div(v.carry), 1) + ' 天' : '—'}</span>
        <span>{!event || info.error ? '除息资料暂不可用' : '除息日 ' + event.exDate + (now >= event.cutoffUtcMs ? ' · 已过切价' : '') +
          ' · 保守穿透估值 ' + (event.holdingsStale ? '已过期' : value(event.valuation ? new Decimal(event.valuation.conservativeLowPerShareUsd) : null, 5)) +
          ' USD/股 · 公告录入 ' + (registered ? registered + ' USD/股' : '未确认')}</span>
        <small className="muted">持仓净浮盈不含平仓已实现盈亏。分红假设不计实收，特殊资金费可能与常规资金费合并入账。未提供独立流水时不拆算。基点均按主腿名义计，成本含当前批两腿盘口与手续费假设。</small>
      </div>
    </details>
  </section>;
}
