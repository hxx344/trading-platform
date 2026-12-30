import { useState } from 'react';
import { VENUE_NAMES, VENUE_SETTLE_ASSET } from '../../../src/contracts.ts';
import { fromUnits, units } from '../../../src/decimal.ts';
import type { NativePortfolioView } from '../../../src/dual-leg/native-portfolio.ts';
import type { NativeSpreadDetails } from '../../../src/native-spread/details.ts';
import { nativeCost, nativeMakerSuggestion, type CostDraft } from './native-cost.ts';
import { formatNativeMoney, formatNativePercent, formatNativeQty, type NativeForm } from './native-spread-form.ts';
import type { NativePreview } from './native-spread-requests.ts';
import './native-cost.css';

export function NativeMakerHint({ form, quantity, details, now }: {
  form: NativeForm; quantity: string | null; details: NativeSpreadDetails | null; now: number;
}) {
  if (!quantity?.trim()) return null;
  const pick = nativeMakerSuggestion(form, quantity, details, now);
  return <div className="ns-span-all ns-sized">
    {pick ? <>
      <strong>挂单建议 · {VENUE_NAMES[form[`${pick.side}Venue`]]} {pick.side === 'long' ? '多腿' : '空腿'}{pick.buy ? '挂买一' : '挂卖一'} {pick.price}</strong>
      <small>{VENUE_NAMES[pick.hedge]} 在保护范围内的前十档可{pick.buy ? '卖' : '买'} {formatNativeQty(pick.batch)} {details!.base}，估算均价 {pick.vwap}。
        {form.timed ? '按首批预估量比较可选挂单腿。' : form.increase ? '按可选首腿的双腿毛价比较。' : '仅考察当前可用首腿。'}不计排队和手续费，选择需手动确认。</small>
    </> : <small>暂无挂单建议。需同币结算、有效数量和新鲜双边盘口，对冲腿前十档须在保护范围内覆盖整批。</small>}
  </div>;
}

const money = (value: bigint | null, currency: string | null, signed = false) => {
  if (value === null || !currency) return '—';
  if (value !== 0n && value > -units('0.0001') && value < units('0.0001')) return `${fromUnits(value)} ${currency}`;
  return `${formatNativeMoney(fromUnits(value), signed)} ${currency}`;
};
const percent = (value: bigint | null) => value === null ? '—' : formatNativePercent(fromUnits(value), true);
const hours = (value: bigint) => value === 0n ? '0 小时' : value < units('0.01') ? '< 0.01 小时' : Number(fromUnits(value)).toFixed(2) + ' 小时';

export function NativeCostPanel({ plan, details, portfolio, stale }: {
  plan: NativePreview; details: NativeSpreadDetails | null; portfolio?: NativePortfolioView; stale: boolean;
}) {
  const [draft, setDraft] = useState<CostDraft>({});
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const calc = nativeCost(plan, details, portfolio, draft, stale);
  if (!calc) return <p className="muted">首批测算不可用，需有效预览、最新账户状态及两腿同量报价。</p>;
  const { fields, legs, currency, open, margin, fees, slippage, netSpread, outcome } = calc;
  const incomplete = fields.some(field => field.invalid);
  return <section className="ns-cost" aria-label="首批成本测算">
    <header><strong>{open ? '首批开仓与退出测算' : '首批平仓成本'}</strong>
      <span>仅供试算，修改假设不会改变委托</span></header>
    <dl className="ns-cost-summary">
      {open && <div><dt>预计净收益</dt><dd>{money(outcome?.net ?? null, currency, true)}</dd></div>}
      <div><dt>{open ? '费后开仓价差' : '含费平仓价差'}</dt><dd>{percent(netSpread)}</dd></div>
      {open && <div><dt>预计保证金</dt><dd>{money(margin, currency)}</dd></div>}
      <div><dt>本次手续费</dt><dd>{money(fees, currency)}</dd></div>
      <div><dt>本次滑点</dt><dd>{money(slippage, currency)}</dd></div>
      {open && <>
        <div><dt>持有期净资金费</dt><dd>{money(outcome?.carry ?? null, currency, true)}</dd></div>
        <div><dt>资金费回本</dt><dd>{outcome?.payback != null ? hours(outcome.payback) : outcome?.hourly != null ? '无法回本' : '—'}</dd></div>
        <div><dt>平衡平仓价差</dt><dd>{percent(outcome?.breakEven ?? null)}</dd></div>
      </>}
    </dl>
    <div className="ns-cost-legs">{legs.map(leg => {
      const unit = VENUE_SETTLE_ASSET[leg.venue];
      return <div key={leg.side}>
        <strong>{leg.side === 'long' ? '多' : '空'} · {VENUE_NAMES[leg.venue]} · {leg.maker ? '挂单' : '吃单'} {leg.price}</strong>
        <span>名义 {money(leg.notional, unit)}{open && ` · 保证金 ${money(leg.margin, unit)}`}</span>
        <span>费用 {money(leg.entryCost, unit)} · 滑点 {money(leg.slippage, unit)}</span>
      </div>;
    })}</div>
    {!currency && <p className="trading-warning">跨币结算未换汇，仅列各腿成本，不合并收益和保证金。</p>}
    {outcome && <p>退出手续费 {money(outcome.exitFees, currency)} · 退出滑点 {money(outcome.exitSlippage, currency)} · 不含资金费的往返净额 {money(outcome.beforeFunding, currency, true)}</p>}
    {incomplete && <p className="trading-warning">请补齐或修正{fields.filter(field => field.invalid).map(field => field.label).join('、')}。缺项不按零计算。</p>}
    <details open={expanded ?? incomplete} onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>查看与调整测算假设</summary>
      <div className="ns-cost-fields">{fields.map(field => <label key={field.key} className="execution-choice">
        {field.label}
        <input inputMode={field.key === 'maker' || field.key.endsWith('Rate') || field.key === 'exit' ? 'text' : 'decimal'}
          value={field.value} aria-invalid={field.invalid} onChange={event => setDraft({ ...draft, [field.key]: event.target.value })} />
        <small>{field.source}</small>
      </label>)}</div>
      <p>按预览首批基础币数量和一档价，挂单取己方价且不计滑点，吃单按名义扣除假设滑点。价差以多腿价为分母。公开费率未计账户优惠。</p>
      {open ? <>
        <p>保证金按各腿名义除以杠杆估算，不调整账户杠杆。假设平仓均吃单，多腿卖出价固定为预览买一，空腿买入价按退出毛价差推算。</p>
        <p>资金费按各腿开仓名义金额和 8 小时费率估算。正费率时空收多付，负费率相反。实际费率与结算时间可能变化。回本时间按净资金费抵消往返亏损估算，平衡价差对应净收益为零。</p>
      </> : <p>仅估算本次平仓成本，未计原仓成本与历史资金费。</p>}
      <button type="button" className="button secondary" onClick={() => setDraft({})}>恢复测算假设</button>
    </details>
  </section>;
}
