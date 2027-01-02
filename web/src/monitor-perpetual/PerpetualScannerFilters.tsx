// 复制自 project-aggregation 工作台 modules/monitor/app/perpetual-scanner-filters.tsx（提交 c84ba27）。改动：导入路径与真实性防线配置。
import type { ScannerRangeId, ScannerRangeInputs, CompiledScannerRanges } from "./perpetual-scanner-filters.ts";
import type { PerpetualExchange } from "../../../src/vendor/perpetual-types.ts";
import type { OpportunityFilters } from "./perpetual-scanner.ts";
import { breakEvenLimitHours } from "./perpetual-opportunity-filters.ts";
import { VARIATIONAL_EXCHANGE_ID } from "./perpetual-variational.ts";
import {
  defaultCuratedFundingStabilityFilter, defaultStrictFundingStabilityFilter,
  hasCuratedFdvGuard, normalizeTargetNotional,
  type FundingStabilityFilter, type PerpetualTruthPreferences,
} from "./perpetual-truth.ts";

const groups: { title: string; help: string; rows: { id: ScannerRangeId; label: string; accessible: string }[] }[] = [
  { title: "成交额（美元）", help: "两腿各自过去 24 小时的成交金额。非 USD 数据按实时汇率中间价折算，仅用于筛选；表格保留原计价币。", rows: [
    { id: "longVolume", label: "多头", accessible: "多头成交额" }, { id: "shortVolume", label: "空头", accessible: "空头成交额" },
  ] },
  { title: "持仓量（美元）", help: "两腿各自未平仓合约的名义金额，按实时汇率中间价折算为 USD。缺失或过期数据不参与该项筛选。", rows: [
    { id: "longOpenInterest", label: "多头", accessible: "多头持仓量" }, { id: "shortOpenInterest", label: "空头", accessible: "空头持仓量" },
  ] },
  { title: "价差（%）", help: "开仓价差使用当前报价口径的毛价差；资金费率为空腿减多腿，统一折算为 8 小时；资金费年化按当前费差简单外推。均可输入负数。", rows: [
    { id: "spread", label: "开仓价格", accessible: "开仓价差" }, { id: "fundingSpread", label: "资金费率", accessible: "资金费差" }, { id: "annualized", label: "资金费年化", accessible: "资金费年化" },
  ] },
  { title: "已实现资金费（%）", help: "过去 24 小时、7 天、30 天的已结算净资金费，按两腿共同截止时间计算。正值收款、负值付款；历史不足或过期时不参与该项筛选。", rows: [
    { id: "history24h", label: "24小时", accessible: "24小时实际资金费" }, { id: "history7d", label: "7天", accessible: "7天实际资金费" }, { id: "history30d", label: "30天", accessible: "30天实际资金费" },
  ] },
];

export function ScannerRangeFilters({ inputs, compiled, truthPrefs, fundingMode = true, opportunity, venues, selected, onUpdateOpportunity, onChange, onUpdateTruth, onClear, onClose }: {
  inputs: ScannerRangeInputs;
  opportunity?: OpportunityFilters;
  venues: ReadonlyMap<string, PerpetualExchange>;
  selected: ReadonlySet<string> | null;
  onUpdateOpportunity: (patch: Partial<OpportunityFilters>) => void;
  compiled: CompiledScannerRanges;
  truthPrefs?: PerpetualTruthPreferences;
  fundingMode?: boolean;
  onChange: (id: ScannerRangeId, bound: "min" | "max", value: string) => void;
  onUpdateTruth?: (patch: Partial<PerpetualTruthPreferences>) => void;
  onClear: () => void;
  onClose: () => void;
}) {
  const parseOpt = (raw: string, min: number, max: number): number | null => {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) && n >= min && n <= max ? n : null;
  };
  const parseOptInt = (raw: string, min: number, max: number): number | null => {
    const n = parseOpt(raw, min, max);
    return n === null ? null : Math.floor(n);
  };
  const updateStability = (patch: Partial<FundingStabilityFilter>) => {
    if (!truthPrefs || !onUpdateTruth) return;
    onUpdateTruth({
      activePreset: null,
      fundingStability: { ...truthPrefs.fundingStability, ...patch },
    });
  };
  const fs = truthPrefs?.fundingStability;
  const invalidDays = opportunity && breakEvenLimitHours(opportunity) === undefined;
  return <section id="perpetual-filters" className="scanner-range-panel" aria-label="套利组合范围筛选" onKeyDown={event => {
    if (event.key === "Escape") onClose();
  }}>
    {opportunity && <div className="scanner-opportunity-filters">
      <div className="scanner-truth-grid">
        <label>回本时间
          <select value={opportunity.breakEvenDays} aria-label="回本时间"
            onChange={event => onUpdateOpportunity({ breakEvenDays: event.target.value as OpportunityFilters["breakEvenDays"] })}>
            <option value="all">不限</option>
            {["3", "7", "14"].map(days => <option key={days} value={days}>≤ {days} 天</option>)}
            <option value="custom">自定义</option>
          </select>
        </label>
        {opportunity.breakEvenDays === "custom" && <label>最多天数
          <input aria-label="自定义回本天数" inputMode="decimal" maxLength={12} placeholder="可填小数" value={opportunity.customDays}
            aria-invalid={invalidDays} aria-describedby={invalidDays ? "scanner-days-error" : undefined}
            onChange={event => onUpdateOpportunity({ customDays: event.target.value })}/>
          {invalidDays && <small id="scanner-days-error" className="scanner-range-error">请输入大于 0 的天数</small>}
        </label>}
        {(["longExchange", "shortExchange"] as const).map(key => {
          const label = key === "longExchange" ? "做多交易所" : "做空交易所";
          const id = opportunity[key];
          return <label key={key}>{label}
            <select value={id} aria-label={label} onChange={event => onUpdateOpportunity({ [key]: event.target.value })}>
              <option value="">不限</option>
              {id && !venues.has(id) && <option value={id} disabled>{id}（暂不可用）</option>}
              {[...venues.values()].map(venue => {
                const outside = selected !== null && !selected.has(venue.id) && venue.id !== VARIATIONAL_EXCHANGE_ID;
                return <option key={venue.id} value={venue.id} disabled={outside}>{venue.name}{outside ? "（未勾选）" : ""}</option>;
              })}
            </select>
          </label>;
        })}
      </div>
      <p>{fundingMode
        ? "按“深度 / 回本”列筛选。开平都分批一挂一吃，取成本较低的方向。可搭配“30天稳健”核对历史。"
        : "按“回本 / 收益”列筛选，假设当前费率不变、退出价差归零。已覆盖成本计 0 天。"}
        {fundingMode && venues.has(VARIATIONAL_EXCHANGE_ID) && "Variational 无双边挂单盘口，设置回本上限时不参与。"}</p>
    </div>}
    <div className="scanner-range-groups">{groups.map(group => <fieldset key={group.title}>
      <legend><span>{group.title}</span><details className="scanner-range-help" name="scanner-range-help">
        <summary aria-label={`${group.title}说明`}>?</summary><p>{group.help}</p>
      </details></legend>
      <div className="scanner-range-rows">{group.rows.map(row => <div key={row.id} className="scanner-range-row" data-range={row.id}>
        <span className="scanner-range-label" aria-hidden="true">{row.label}</span>
        {(["min", "max"] as const).map(bound => <input key={bound} name={`scanner-${row.id}-${bound}`} type="text" inputMode="text" autoComplete="off" spellCheck={false} maxLength={32}
          aria-label={`${row.accessible}${bound === "min" ? "最小值" : "最大值"}`} placeholder={bound === "min" ? "最小" : "最大"}
          aria-invalid={Boolean(compiled.errors[row.id])} aria-describedby={compiled.errors[row.id] ? `scanner-range-error-${row.id}` : undefined}
          value={inputs[row.id][bound]} onChange={event => onChange(row.id, bound, event.target.value)}/>)}
        {compiled.errors[row.id] ? <small id={`scanner-range-error-${row.id}`} className="scanner-range-error">{compiled.errors[row.id]}</small> : null}
      </div>)}</div>
    </fieldset>)}
    {truthPrefs && fs && onUpdateTruth ? <fieldset className="scanner-stability-fieldset">
      <legend><span>30天资金费稳健门槛</span><details className="scanner-range-help" name="scanner-range-help">
        <summary aria-label="30天资金费稳健门槛说明">?</summary><p>基于实际已结算资金费筛选长期稳定收款组合；可叠加年化波动 σ 上限。开启 Variational 7d 采样回退后，Variational 将透明按 7 天 15 分钟采样核验并标注。</p>
      </details></legend>
      <div className="scanner-stability-head">
        <label><input name="stability-enabled" type="checkbox" checked={fs.enabled} onChange={event => updateStability({ enabled: event.target.checked })}/>启用 30 天稳健筛选{fundingMode ? "" : "（仅在资金费套利模式生效）"}</label>
        <button type="button" className="scanner-stability-reset" onClick={() => onUpdateTruth({ activePreset: null, fundingStability: hasCuratedFdvGuard(truthPrefs) ? { ...defaultCuratedFundingStabilityFilter } : { ...defaultStrictFundingStabilityFilter } })}>恢复严格默认</button>
      </div>
      <div className="scanner-truth-grid">
        <label><span>30天正收益日 ≥ (%)</span><input name="stability-min-pos-30d" type="number" min={0} max={100} step={1} placeholder="不限" value={fs.minPositiveRatio30d ?? ""} onChange={event => updateStability({ minPositiveRatio30d: parseOpt(event.target.value, 0, 100) })}/></label>
        <label><span>7天正收益日 ≥ (%)</span><input name="stability-min-pos-7d" type="number" min={0} max={100} step={1} placeholder="不限" value={fs.minPositiveRatio7d ?? ""} onChange={event => updateStability({ minPositiveRatio7d: parseOpt(event.target.value, 0, 100) })}/></label>
        <label><span>30天最长连负 ≤ (天)</span><input name="stability-max-neg-30d" type="number" min={0} max={30} step={1} placeholder="不限" value={fs.maxLongestNegativeDays30d ?? ""} onChange={event => updateStability({ maxLongestNegativeDays30d: parseOptInt(event.target.value, 0, 30) })}/></label>
        <label><span>30天回撤上限 (%)</span><input name="stability-max-dd-30d" type="number" min={0} max={100} step={0.05} placeholder="不限" value={fs.maxDrawdown30dPercent ?? ""} onChange={event => updateStability({ maxDrawdown30dPercent: parseOpt(event.target.value, 0, 100) })}/></label>
        <label><span>年化波动 σ ≤ (%)</span><input name="stability-max-std-ann" type="number" min={0} max={500} step={0.5} placeholder="不限" value={fs.maxStdAnnPercent ?? ""} onChange={event => updateStability({ maxStdAnnPercent: parseOpt(event.target.value, 0, 500) })}/></label>
      </div>
      <div className="scanner-truth-checks">
        <label><input name="stability-req-pos-30d" type="checkbox" checked={fs.requirePositiveNet30d} onChange={event => updateStability({ requirePositiveNet30d: event.target.checked })}/>30天累计净费 &gt; 0</label>
        <label><input name="stability-req-pos-7d" type="checkbox" checked={fs.requirePositiveNet7d} onChange={event => updateStability({ requirePositiveNet7d: event.target.checked })}/>7天累计净费 &gt; 0</label>
        <label><input name="stability-req-pos-8h" type="checkbox" checked={fs.requirePositiveCurrent8h} onChange={event => updateStability({ requirePositiveCurrent8h: event.target.checked })}/>当前 8h 费差 &gt; 0</label>
        <label><input name="stability-allow-var-sampled" type="checkbox" checked={fs.allowVarSampled} onChange={event => updateStability({ allowVarSampled: event.target.checked })}/>Variational 按 7d 采样回退</label>
      </div>
    </fieldset> : null}
    {truthPrefs && onUpdateTruth ? <fieldset className="scanner-truth-fieldset">
      <legend><span>精选高 FDV 与双腿流动性</span><details className="scanner-range-help" name="scanner-range-help">
        <summary aria-label="精选高 FDV 与双腿流动性说明">?</summary><p>加密标的满足 Top-N 排名或有效估值 ≥ 门槛即通过（两者均填为 OR）；弱腿 24h 成交额无豁免；全部已接入永续场所均已提供单边持仓量，若存在无合约 OI 的场所，勾选按量核验后按 24h 成交额 ≥ max(量门槛, OI门槛) 放行并显式标注。</p>
      </details></legend>
      <div className="scanner-truth-grid">
        <label><span>最低 FDV / 市值 (M USD)</span><input name="curated-min-fdv-m" type="number" min={0} max={10000000} step={100} placeholder="不限" value={truthPrefs.minFdvUsd !== null ? Math.round(truthPrefs.minFdvUsd / 1_000_000) : ""} onChange={event => { const v = parseOpt(event.target.value, 0, 10_000_000); onUpdateTruth({ activePreset: null, minFdvUsd: v === null ? null : v * 1_000_000 }); }}/></label>
        <label><span>市值排名 ≤ (Top N)</span><input name="curated-max-rank" type="number" min={1} max={10000} step={10} placeholder="不限" value={truthPrefs.maxMarketCapRank ?? ""} onChange={event => onUpdateTruth({ activePreset: null, maxMarketCapRank: parseOptInt(event.target.value, 1, 10_000) })}/></label>
        <label><span>弱腿 24h 成交额 ≥ (M USD)</span><input name="curated-min-vol-m" type="number" min={0} max={1000000} step={1} placeholder="不限" value={truthPrefs.minWeakVolume24hUsd !== null ? Number((truthPrefs.minWeakVolume24hUsd / 1_000_000).toFixed(2)) : ""} onChange={event => { const v = parseOpt(event.target.value, 0, 1_000_000); onUpdateTruth({ activePreset: null, minWeakVolume24hUsd: v === null ? null : v * 1_000_000 }); }}/></label>
        <label><span>弱腿持仓量 OI ≥ (M USD)</span><input name="curated-min-oi-m" type="number" min={0} max={1000000} step={1} placeholder="不限" value={truthPrefs.minWeakOiUsd !== null ? Number((truthPrefs.minWeakOiUsd / 1_000_000).toFixed(2)) : ""} onChange={event => { const v = parseOpt(event.target.value, 0, 1_000_000); onUpdateTruth({ activePreset: null, minWeakOiUsd: v === null ? null : v * 1_000_000 }); }}/></label>
      </div>
      <div className="scanner-truth-checks">
        <label><input name="curated-allow-oi-fallback" type="checkbox" checked={truthPrefs.allowUnsupportedOiByVolume} onChange={event => onUpdateTruth({ activePreset: null, allowUnsupportedOiByVolume: event.target.checked })}/>无合约 OI 场所按 24h 成交额核验</label>
      </div>
    </fieldset> : null}
    {truthPrefs && onUpdateTruth ? <fieldset className="scanner-truth-fieldset">
      <legend><span>真实性与流动性防线</span><details className="scanner-range-help" name="scanner-range-help">
        <summary aria-label="真实性与流动性防线说明">?</summary><p>按目标单腿规模校验双腿 50 档开平深度，并过滤下架/只减仓、宽点差、盘口偏离标记价、一档过薄与短时闪现机会。</p>
      </details></legend>
      <div className="scanner-truth-grid">
        <label><span>目标规模 (USDT)</span><input name="truth-target-notional" type="number" min={100} max={10000000} step={1000} value={truthPrefs.targetNotional} onChange={event => { const n = event.target.valueAsNumber; if (Number.isFinite(n) && n >= 100) onUpdateTruth({ targetNotional: normalizeTargetNotional(n) }); }}/></label>
        <label><span>单腿点差上限 (%)</span><input name="truth-max-leg-spread" type="number" min={0} max={50} step={0.05} placeholder="不限" value={truthPrefs.maxLegSpreadPercent ?? ""} onChange={event => onUpdateTruth({ activePreset: null, maxLegSpreadPercent: parseOpt(event.target.value, 0, 50) })}/></label>
        <label><span>标记偏离上限 (%)</span><input name="truth-max-mark-dev" type="number" min={0} max={50} step={0.1} placeholder="不限" value={truthPrefs.maxMarkDeviationPercent ?? ""} onChange={event => onUpdateTruth({ activePreset: null, maxMarkDeviationPercent: parseOpt(event.target.value, 0, 50) })}/></label>
        <label><span>最小一档 (USD)</span><input name="truth-min-top-book" type="number" min={0} max={100000000} step={500} placeholder="不限" value={truthPrefs.minTopBookUsd ?? ""} onChange={event => onUpdateTruth({ activePreset: null, minTopBookUsd: parseOpt(event.target.value, 0, 100000000) })}/></label>
        <label><span>连续稳定下限 (秒)</span><input name="truth-min-persistence" type="number" min={0} max={180} step={5} placeholder="不限" value={truthPrefs.minPersistenceSec ?? ""} onChange={event => onUpdateTruth({ activePreset: null, minPersistenceSec: parseOpt(event.target.value, 0, 180) })}/></label>
      </div>
      <div className="scanner-truth-checks">
        <label><input type="checkbox" checked={truthPrefs.excludeDelisting} onChange={event => onUpdateTruth({ activePreset: null, excludeDelisting: event.target.checked })}/>排除下架 / 只减仓</label>
        <label><input type="checkbox" checked={truthPrefs.onlyDepthVerified} onChange={event => onUpdateTruth({ activePreset: null, onlyDepthVerified: event.target.checked })}/>仅看深度已通过</label>
      </div>
    </fieldset> : null}
    </div>
    <div className="scanner-range-footer"><div className="scanner-range-notes"><p>金额支持 K / M / B · 留空不限 · 筛选全部组合</p>
      {compiled.needsFx ? <small>金额按实时汇率折算 USD；缺失、过期或尚未采集的数据暂不匹配。</small> : null}
    </div><div className="scanner-range-actions"><button type="button" onClick={onClear}>全部清除</button><button type="button" className="scanner-range-close" onClick={onClose}>收起</button></div></div>
  </section>;
}
