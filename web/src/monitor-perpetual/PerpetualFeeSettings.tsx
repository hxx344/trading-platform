// 复制自 project-aggregation 工作台 modules/monitor/app/perpetual-fee-settings.tsx（提交 c84ba27）。改动：去掉 "use client"，导入改为本仓库路径。

import { memo, type Dispatch, type SetStateAction } from 'react';
import { ChevronDown } from 'lucide-react';
import { DEFAULT_MAKER_PERCENT, defaultQualityBudget, takerFeeVenues, validFeePercent, type QualityBudget, type TakerFeeVenue } from '../../../src/vendor/perpetual-fees.ts';

function PerpetualFeeSettings({ budget, onChange }: { budget: QualityBudget; onChange: Dispatch<SetStateAction<QualityBudget>> }) {
  function updateFee(venue: TakerFeeVenue, text: string, field: 'takerOverrides' | 'makerOverrides') {
    const value = text.trim() === '' ? undefined : Number(text);
    if (value !== undefined && !validFeePercent(value)) return;
    onChange(previous => {
      const overrides: Partial<Record<TakerFeeVenue, number>> = { ...previous[field] };
      if (value === undefined) delete overrides[venue]; else overrides[venue] = value;
      return { ...previous, [field]: overrides };
    });
  }
  const customCount = new Set([...Object.keys(budget.takerOverrides), ...Object.keys(budget.makerOverrides ?? {})]).size;
  return <details className="perp-quality-budget">
    <summary>Maker / Taker 手续费与滑点<span>{customCount ? `${customCount} 家账户费率` : '默认费率'} · 滑点 {budget.slippagePercent.toFixed(2)}%</span><ChevronDown size={14}/></summary>
    <p>默认使用已核对的普通账户公开 taker 费率。VIP、代币抵扣、Premium 或入口附加费，请填写账户显示的单次合计费率；留空恢复自动。覆盖值适用于该平台全部合约，仅保存在当前浏览器。</p>
    <div className="perp-taker-settings">{takerFeeVenues.map(venue => <label key={venue.id}><span>{venue.name}<small>单次 taker / %</small></span><input aria-label={`${venue.name} 账户单次 taker 费率 / %`} type="number" min={0} max={10} step="0.0001" placeholder="自动按合约" value={budget.takerOverrides[venue.id] ?? ''} onChange={event => updateFee(venue.id, event.target.value, 'takerOverrides')}/></label>)}</div>
    <p>分批回本按单次 Maker {DEFAULT_MAKER_PERCENT}% 假设，开平各一次。可按平台填写实际挂单费率，零费填 0，留空使用假设值。分批只计吃单腿一档点差和跨币换汇成本，不叠加整笔滑点。</p>
    <div className="perp-taker-settings">{takerFeeVenues.map(venue => <label key={venue.id}><span>{venue.name}<small>单次 Maker / %</small></span>
      <input aria-label={`${venue.name} 账户单次 Maker 费率 / %`} type="number" min={0} max={10} step="0.0001" placeholder={`假设 ${DEFAULT_MAKER_PERCENT}`} value={budget.makerOverrides?.[venue.id] ?? ''} onChange={event => updateFee(venue.id, event.target.value, 'makerOverrides')}/>
    </label>)}</div>
    <div className="perp-quality-budget-fields">
      <label>双腿往返滑点 / %<input type="number" min={0} max={10} step="0.01" value={budget.slippagePercent} onChange={event => { const value = event.target.valueAsNumber; if (validFeePercent(value)) onChange(previous => ({ ...previous, slippagePercent: value })); }}/></label>
      <button type="button" onClick={() => onChange({ ...defaultQualityBudget, takerOverrides: {} })}>恢复默认费率与滑点</button>
    </div>
    <p>净价差和持有期情景按双腿开平共 4 次 taker 计算，往返手续费 = 2 ×（做多费率 + 做空费率）。按每腿相同名义本金估算；滑点默认 0.10%。具体费率、来源和扣费价差见展开详情。</p>
  </details>;
}

export default memo(PerpetualFeeSettings);
