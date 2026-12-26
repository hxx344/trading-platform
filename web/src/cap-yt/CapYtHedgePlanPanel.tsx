// Cap YT「建议对冲」面板：支持「临到期渐进（日期节奏表）」与「暴涨容错」两种模式，
// 顶部结论条 + 单行参数工具栏 + 原地子表切换（日期节奏表 / 时间×价格表 ↔ 币价压力表）。只读测算，不下单。
import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import type { CapYtSnapshotView } from '../../../src/cap-yt/model.ts';
import { fmtCapQty, fmtCompactNum, fmtCompactUsd, fmtPct, fmtPriceUsd, fmtSignedUsd, fmtUsd } from './cap-yt-form.ts';
import {
  buildCapYtExpirySchedule,
  buildCapYtHedgeGrid,
  CAP_YT_CUSTOM_YT_M_MAX,
  CAP_YT_CUSTOM_YT_M_MIN,
  CAP_YT_DILUTION_SCENARIOS,
  CAP_YT_EXPIRY_TOLERANCE_FLOOR,
  CAP_YT_MAINTENANCE_MARGIN_RATE,
  CAP_YT_PUMP_MULTIPLE_DEFAULT,
  CAP_YT_TOLERANCE_FLOOR,
  CAP_YT_TOLERANCE_REF_DAYS,
  capYtPresetTargetYt,
  formatCapYtDilutionTag,
  formatCapYtScaleM,
  normalizeDilutionScenario,
  type CapYtDilutionScenarioId,
  type CapYtEffectiveTolerance,
  type CapYtExpiryGamma,
  type CapYtHedgeMode,
  type CapYtHedgePlan,
  type CapYtToleranceAnchor,
  type parseHedgePlanDrafts,
  type StoredHedgePlanDrafts,
} from './cap-yt-hedge-plan.ts';
import { TableEmpty } from '../StateViews.tsx';

const MODE_OPTIONS: readonly { id: CapYtHedgeMode; label: string }[] = [
  { id: 'expiry', label: '临到期渐进' },
  { id: 'pump', label: '暴涨容错' },
];

const GAMMA_OPTIONS: readonly { id: CapYtExpiryGamma; label: string }[] = [
  { id: 1, label: '均衡 (γ=1)' },
  { id: 0.5, label: '偏早锁利 (γ=0.5)' },
  { id: 0, label: '满空已累计 (γ=0)' },
];

const ANCHOR_OPTIONS: readonly { id: CapYtToleranceAnchor; label: string }[] = [
  { id: 'relative', label: '相对现价' },
  { id: 'absolute', label: '绝对价格上限' },
];

type SubTableView = 'primary' | 'stress';

export interface CapYtHedgePlanProps {
  previous: boolean;
  drafts: StoredHedgePlanDrafts;
  setDrafts: Dispatch<SetStateAction<StoredHedgePlanDrafts>>;
  capPrice: number | null;
  currentYtTotal: number | null;
  waiting: string | null;
  dilutionError: string | null;
  daysLeft: number;
  maturityAt: number;
  parsed: ReturnType<typeof parseHedgePlanDrafts>;
  activeMode: CapYtHedgeMode;
  tolerance: CapYtEffectiveTolerance | null;
  plan: CapYtHedgePlan | null;
  positionsStatus: CapYtSnapshotView['assetStatus']['positionsStatus'];
}

function signClass(v: number): string {
  if (!Number.isFinite(v) || Math.abs(v) < 0.005) return '';
  return v > 0 ? 'capyt-pos' : 'capyt-neg';
}

function fmtMultiple(m: number): string {
  return `${Number(m.toFixed(2))}×`;
}

function fmtRatioPct(r: number | null, digits = 1): string {
  return r === null ? '—' : fmtPct(r * 100, digits);
}

export function CapYtHedgePlanPanel({
  previous,
  drafts,
  setDrafts,
  capPrice,
  currentYtTotal,
  waiting,
  dilutionError,
  daysLeft,
  maturityAt,
  parsed,
  activeMode,
  tolerance,
  plan,
  positionsStatus,
}: CapYtHedgePlanProps) {
  const [subTable, setSubTable] = useState<SubTableView>('primary');

  // 切换对冲模型时回到该模型默认主表，避免误看另一模型下的压力表
  useEffect(() => {
    setSubTable('primary');
  }, [activeMode]);

  const expirySchedule = useMemo(
    () => (parsed.ok && parsed.params.mode === 'expiry' && plan && capPrice !== null
      ? buildCapYtExpirySchedule(
        { accruedCap: plan.accruedCap, futureCapNow: plan.futureCapNow, daysLeft, maturityAt, capPriceUsd: capPrice },
        parsed.params,
      )
      : null),
    [parsed, plan, daysLeft, maturityAt, capPrice],
  );
  const grid = useMemo(
    () => (parsed.ok && parsed.params.mode === 'pump' && plan && capPrice !== null
      ? buildCapYtHedgeGrid({ accruedCap: plan.accruedCap, futureCapNow: plan.futureCapNow, daysLeft, capPriceUsd: capPrice }, parsed.params)
      : null),
    [parsed, plan, daysLeft, capPrice],
  );

  const selectAnchor = (anchor: CapYtToleranceAnchor) => setDrafts(prev => ({
    ...prev,
    anchor,
    // 首次切到绝对上限时用现价作锚，之后锚定价不再跟随现价，由用户自己改。
    anchorPrice: anchor === 'absolute' && !prev.anchorPrice.trim() && capPrice !== null && capPrice > 0 ? String(Number(capPrice.toFixed(5))) : prev.anchorPrice,
  }));

  const selectDilution = (dilution: CapYtDilutionScenarioId) => setDrafts(prev => {
    if (dilution !== 'custom' || prev.customYtM.trim()) {
      return { ...prev, dilution };
    }
    // 首次切到自定义目标 YT 时预填上一个预设或当前全网规模（百万 YT，向上取 0.01M 避免舍入低于本组持仓）。
    const seedYt = capYtPresetTargetYt(prev.dilution) ?? currentYtTotal;
    const seedM = seedYt !== null && Number.isFinite(seedYt) ? Math.ceil(seedYt / 10_000) / 100 : null;
    const prefill = seedM !== null && seedM >= CAP_YT_CUSTOM_YT_M_MIN && seedM <= CAP_YT_CUSTOM_YT_M_MAX ? String(seedM) : '';
    return { ...prev, dilution, customYtM: prefill };
  });

  const dilutionScaleText = plan ? formatCapYtScaleM(plan.effectiveYtTotal) : null;
  const currentScaleText = plan ? formatCapYtScaleM(plan.currentYtTotal) : null;
  const poolScaleText = plan ? formatCapYtScaleM(plan.effectivePoolCap) : null;
  const dilutionTag = plan && plan.isDilutedBaseline
    ? formatCapYtDilutionTag(plan.effectiveYtTotal, plan.expanded)
    : null;
  const dilutionHint = plan === null || !plan.isDilutedBaseline
    ? ''
    : plan.effectiveYtTotal < plan.currentYtTotal * (1 - 1e-4)
      ? '（低于实时规模，按流出情景测算）'
      : plan.effectiveYtTotal > plan.currentYtTotal * (1 + 1e-4)
        ? '（已计入稀释）'
        : '（与实时规模接近，已锁定固定口径）';

  const adjustLabel = plan === null
    ? '—'
    : Math.abs(plan.adjustCap) < 1
      ? '已到位'
      : `${plan.adjustCap > 0 ? '加空' : '减空'} ${fmtCapQty(Math.abs(plan.adjustCap), 0)} CAP`;
  const adjustTone = plan === null
    ? ''
    : Math.abs(plan.adjustCap) < 1
      ? 'capyt-pos'
      : plan.adjustCap > 0
        ? 'capyt-warn-text'
        : 'capyt-accent-text';
  const hasBudget = parsed.ok && parsed.params.marginBudgetUsd !== null;
  const isExpiry = activeMode === 'expiry';

  const stressTable = plan ? <>
    <div className="capyt-table-wrap">
      <table className="data" aria-label="币价压力表">
        <thead>
          <tr>
            <th>CAP 价格情景</th>
            <th className="num">Total TVL（USD）</th>
            <th className="num">全网 YT</th>
            <th className="num">未来奖励</th>
            <th className="num">奖励估值</th>
            <th className="num">不对冲</th>
            <th className="num">当前空单</th>
            <th className="num">建议空单</th>
          </tr>
        </thead>
        <tbody>
          {plan.stress.map(row => (
            <tr key={row.multiple} className={row.isTolerance ? 'capyt-row-highlight' : undefined}>
              <td>
                <strong>{fmtMultiple(row.multiple)}</strong> {fmtPriceUsd(row.capPriceUsd, 4)}
                {row.expanded ? <span className="capyt-tag info">扩容池</span> : null}
              </td>
              <td className="num">{fmtCompactNum(row.tvlUsd, 2)}</td>
              <td className="num">{fmtCompactNum(row.ytTotal, 1)}</td>
              <td className="num">{fmtCapQty(row.futureCap, 0)}</td>
              <td className="num">{fmtUsd(row.rewardValueUsd, 0)}</td>
              <td className={`num ${signClass(row.unhedgedNetUsd)}`}>{fmtSignedUsd(row.unhedgedNetUsd, 0)}</td>
              <td className={`num ${signClass(row.currentNetUsd)}`}>{fmtSignedUsd(row.currentNetUsd, 0)}</td>
              <td className={`num ${signClass(row.recommendedNetUsd)}`}>{fmtSignedUsd(row.recommendedNetUsd, 0)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
    <p className="capyt-footnote">
      压力表后三列为相对币价不变的净变动（奖励估值变动 + 空单盈亏），不含资金费。假设币价一步到位并维持到到期；{plan.isDilutedBaseline && dilutionScaleText && poolScaleText ? `在假设全网规模 ${dilutionScaleText} YT（${poolScaleText} 池）基础上，` : ''}价格压力情景假设 Total TVL 和合格 YT 各自随币价同比上涨，下跌弹性为 0.3。只有 TVL 达 $65M 才扩容。奖励到期才到手，途中不能充作保证金。保证金按维持保证金率 {(CAP_YT_MAINTENANCE_MARGIN_RATE * 100).toFixed(0)}% 从现价起算（不计现有空单的开仓均价与浮盈亏），实际以交易所为准。
    </p>
  </> : null;

  return <section className="panel capyt-panel" aria-label="建议对冲与暴涨容错">
    <div className="section-head">
      <h2>
        {previous && <span className="capyt-tag warn">上次快照</span>}
        {isExpiry
          ? `建议对冲（临到期渐进 γ=${drafts.gamma}，当前按 ${plan ? fmtMultiple(plan.pumpMultiple) : '—'}）`
          : `建议对冲（${CAP_YT_TOLERANCE_REF_DAYS} 天容错 ${parsed.ok ? fmtMultiple(parsed.params.baseMultiple) : '—'}，当前按 ${plan ? fmtMultiple(plan.pumpMultiple) : '—'}）`}
      </h2>
      <span className="capyt-meta">
        {isExpiry ? '只空已累计（按个人进度 s^γ 渐进至到期 100%） · 只读测算，不下单' : '已累计全额 + 未来奖励按容错上限 · 只读测算，不下单'}
      </span>
    </div>

    <div className="capyt-param-bar" role="region" aria-label="对冲参数设置">
      <div className="capyt-field capyt-param-seg">
        <span>对冲模型</span>
        <div className="capyt-seg" role="group" aria-label="对冲模型">
          {MODE_OPTIONS.map(opt => (
            <button
              key={opt.id}
              type="button"
              className={`capyt-seg-btn${drafts.mode === opt.id ? ' active' : ''}`}
              aria-pressed={drafts.mode === opt.id}
              onClick={() => setDrafts(prev => ({ ...prev, mode: opt.id }))}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>
      {isExpiry ? (
        <div className="capyt-field capyt-param-seg">
          <span>渐进曲线 (s^γ)</span>
          <div className="capyt-seg" role="group" aria-label="渐进曲线">
            {GAMMA_OPTIONS.map(opt => (
              <button
                key={opt.id}
                type="button"
                className={`capyt-seg-btn${drafts.gamma === opt.id ? ' active' : ''}`}
                aria-pressed={drafts.gamma === opt.id}
                onClick={() => setDrafts(prev => ({ ...prev, gamma: opt.id }))}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      <label className="capyt-field capyt-param-select">
        <span>全网 YT 稀释情景</span>
        <select
          value={drafts.dilution}
          onChange={e => selectDilution(normalizeDilutionScenario(e.target.value))}
        >
          <option value="current">
            {currentYtTotal !== null ? `当前规模 (${formatCapYtScaleM(currentYtTotal)})` : '当前规模'}
          </option>
          {CAP_YT_DILUTION_SCENARIOS.map(item => (
            <option key={item.id} value={item.id}>
              {formatCapYtScaleM(item.yt)} YT · {item.label.split(' · ')[0]}
            </option>
          ))}
          <option value="custom">自定义目标 YT</option>
        </select>
      </label>
      {drafts.dilution === 'custom' ? (
        <label className="capyt-field capyt-param-num">
          <span>目标全网 YT (M)</span>
          <input
            type="text"
            inputMode="decimal"
            value={drafts.customYtM}
            placeholder="如 50"
            onChange={e => setDrafts(prev => ({ ...prev, customYtM: e.target.value }))}
          />
        </label>
      ) : null}
      <label className="capyt-field capyt-param-num">
        <span>容错倍数（{CAP_YT_TOLERANCE_REF_DAYS} 天）</span>
        <input
          type="text"
          inputMode="decimal"
          value={drafts.multiple}
          placeholder={String(CAP_YT_PUMP_MULTIPLE_DEFAULT)}
          onChange={e => setDrafts(prev => ({ ...prev, multiple: e.target.value }))}
        />
      </label>
      <label className="capyt-field capyt-param-num">
        <span>空单保证金预算 USD</span>
        <input
          type="text"
          inputMode="decimal"
          value={drafts.budget}
          placeholder="留空不限"
          onChange={e => setDrafts(prev => ({ ...prev, budget: e.target.value }))}
        />
      </label>
      <div className="capyt-field capyt-param-seg">
        <span>容错锚</span>
        <div className="capyt-seg" role="group" aria-label="容错锚">
          {ANCHOR_OPTIONS.map(opt => (
            <button
              key={opt.id}
              type="button"
              className={`capyt-seg-btn${drafts.anchor === opt.id ? ' active' : ''}`}
              aria-pressed={drafts.anchor === opt.id}
              onClick={() => selectAnchor(opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>
      {drafts.anchor === 'absolute' ? (
        <label className="capyt-field capyt-param-num">
          <span>锚定价 USD</span>
          <input
            type="text"
            inputMode="decimal"
            value={drafts.anchorPrice}
            placeholder={capPrice !== null ? String(Number(capPrice.toFixed(5))) : '如 0.127'}
            onChange={e => setDrafts(prev => ({ ...prev, anchorPrice: e.target.value }))}
          />
        </label>
      ) : null}
    </div>

    {!parsed.ok ? <p className="capyt-note err">{parsed.error}</p> : null}
    {parsed.ok && dilutionError ? <p className="capyt-note err">{dilutionError}</p> : null}
    {plan && tolerance?.ceilingExceeded ? (
      <p className="capyt-note err">现价已到或超过价格上限 {fmtPriceUsd(tolerance.ceilingPriceUsd, 4)}，容错倍数退回下限；请上调锚定价或改用相对现价。</p>
    ) : null}

    {plan === null || tolerance === null ? (
      (parsed.ok && !dilutionError) || waiting ? <TableEmpty>{waiting ?? '等待完整的奖励和价格数据'}</TableEmpty> : null
    ) : <>
      {positionsStatus === 'unconfigured' ? <p className="capyt-note">尚未配置自动持仓来源，当前空单仅计手动登记。</p> : null}
      {plan.isDilutedBaseline && dilutionScaleText && currentScaleText && poolScaleText ? (
        <div className="capyt-dilution-bar" role="status">
          <span>
            当前按假设全网 <strong>{dilutionScaleText} YT</strong>（{poolScaleText} 池）测算，实时全网 {currentScaleText} YT{dilutionHint}。
            {parsed.ok && parsed.params.targetTvlUsd !== null ? '假设 Total TVL 立即达 $65M。' : '单改 YT 不改变 Total TVL。'}
          </span>
          <button
            type="button"
            className="button secondary xs"
            onClick={() => setDrafts(prev => ({ ...prev, dilution: 'current' }))}
          >
            恢复当前规模
          </button>
        </div>
      ) : null}
      {isExpiry && daysLeft <= 0 ? (
        <p className="capyt-note">活动已到期，未来奖励归零；目标空单按 100% 已累计 CAP 计算，待领币后交割平空。</p>
      ) : isExpiry && plan.accruedCap === 0 && plan.futureCapNow > 0 ? (
        <p className="capyt-note">当前尚未产生已累计 CAP（刚买入需待整点快照计入），临到期渐进模式不提前空未来奖励，今日建议空单为 0。</p>
      ) : null}

      <div className="capyt-verdict" role="region" aria-label="对冲建议结论">
        <div className="capyt-verdict-col capyt-verdict-hero">
          <div className="capyt-verdict-label">
            <span>建议空单</span>
            {dilutionTag ? <span className="capyt-tag warn">假设 {dilutionTag}</span> : null}
            {plan.marginBinding ? <span className="capyt-tag warn">（受保证金预算限制）</span> : null}
          </div>
          <strong className="capyt-verdict-val num">{fmtCapQty(plan.recommendedHedgeCap, 0)} CAP</strong>
          <div className="capyt-verdict-row">
            <span>当前空单 → 调整</span>
            <strong className={`num ${adjustTone}`}>
              {fmtCapQty(plan.currentHedgeCap, 0)} CAP → {previous ? '待核对' : adjustLabel}
            </strong>
          </div>
        </div>

        <div className="capyt-verdict-col">
          <div className="capyt-verdict-row">
            <span>当前生效容错（剩余 {daysLeft.toFixed(1)} 天）</span>
            <strong className="num">
              {fmtMultiple(plan.pumpMultiple)}
              {tolerance.ceilingPriceUsd !== null
                ? ` · 价格上限 ${fmtPriceUsd(tolerance.ceilingPriceUsd, 4)}（时间 ${fmtMultiple(tolerance.timeMultiple)}）`
                : ` · 扛到 ${fmtPriceUsd(plan.pumpMultiple * (capPrice ?? 0), 4)}`}
            </strong>
          </div>
          <div className="capyt-verdict-row">
            <span>建议空单所需保证金</span>
            <strong className="num">
              {fmtUsd(plan.requiredMarginRecommendedUsd, 0)}
              <small>
                每 CAP {fmtPriceUsd(plan.marginPerCapUsd, 4)}
                {isExpiry && plan.requiredMarginToRewardRatio !== null ? ` · 总奖 ${plan.requiredMarginToRewardRatio.toFixed(2)}×` : ''}
              </small>
            </strong>
          </div>
          <div className="capyt-verdict-row">
            <span>当前空单所需保证金</span>
            <strong className="num">
              {fmtUsd(plan.requiredMarginCurrentUsd, 0)}
              {plan.currentLiquidationMultiple !== null ? <small>预算约在 {fmtMultiple(plan.currentLiquidationMultiple)} 触及维持保证金</small> : null}
            </strong>
          </div>
          {!isExpiry ? (
            <div className="capyt-verdict-row">
              <span>途中最大回撤（相对币价不变）</span>
              <strong className={`num ${signClass(plan.worstPumpNetUsd)}`}>
                {plan.worstPumpNetUsd < -0.005 ? `${fmtSignedUsd(plan.worstPumpNetUsd, 0)}（约 ${fmtMultiple(plan.worstPumpMultiple)} 处）` : '无'}
              </strong>
            </div>
          ) : null}
        </div>

        <div className="capyt-verdict-col">
          {isExpiry ? <>
            <div className="capyt-verdict-row">
              <span>个人累计进度 s（已累计 / 预期总计）</span>
              <strong className="num">
                {fmtPct(plan.accrualProgress * 100, 1)}
                <small>
                  {fmtCapQty(plan.accruedCap, 0)} / {fmtCapQty(plan.totalExpectedCap, 0)} CAP
                  {plan.isDilutedBaseline && dilutionScaleText && poolScaleText ? ` · 假设 ${dilutionScaleText} / ${poolScaleText} 池` : ''}
                </small>
              </strong>
            </div>
            <div className="capyt-verdict-row">
              <span>目标对冲比例（γ={plan.gamma}，绝不空未来）</span>
              <strong className="num">
                对已累计 {fmtPct(plan.accruedTargetRatio * 100, 1)} · 占总量 {fmtRatioPct(plan.totalTargetRatio, 1)}
                <small>目标 {fmtCapQty(plan.targetHedgeCap, 0)} CAP</small>
              </strong>
            </div>
            <div className="capyt-verdict-row">
              <span>建议空单实际覆盖率</span>
              <strong className="num">
                占已累计 {fmtRatioPct(plan.recommendedAccruedRatio, 1)} · 占预期总计 {fmtRatioPct(plan.recommendedTotalRatio, 1)}
              </strong>
            </div>
          </> : <>
            <div className="capyt-verdict-row">
              <span>已累计层（全额对冲）</span>
              <strong className="num">{fmtCapQty(plan.accruedCap, 0)} CAP</strong>
            </div>
            <div className="capyt-verdict-row">
              <span>未来层（容错上限 / 均衡 / 预期）</span>
              <strong className="num">
                {fmtCapQty(plan.pumpSafeFutureCap, 0)} / {fmtCapQty(plan.balancedFutureCap, 0)} / {fmtCapQty(plan.futureCapNow, 0)} CAP
                {plan.isDilutedBaseline && dilutionScaleText && poolScaleText ? <small>假设全网 {dilutionScaleText} YT（{poolScaleText} 池）</small> : null}
              </strong>
            </div>
            <div className="capyt-verdict-row">
              <span>未受预算限制的目标量</span>
              <strong className="num">{fmtCapQty(plan.targetHedgeCap, 0)} CAP</strong>
            </div>
          </>}
        </div>
      </div>

      <div className="capyt-subtable-head">
        <div className="capyt-seg" role="tablist" aria-label="对冲测算视图切换">
          <button
            id="capyt-hedge-tab-primary"
            type="button"
            role="tab"
            aria-selected={subTable === 'primary'}
            aria-controls="capyt-hedge-tabpanel"
            className={`capyt-seg-btn${subTable === 'primary' ? ' active' : ''}`}
            onClick={() => setSubTable('primary')}
          >
            {isExpiry ? '日期对冲节奏表' : '时间 × 价格双维度表'}
          </button>
          <button
            id="capyt-hedge-tab-stress"
            type="button"
            role="tab"
            aria-selected={subTable === 'stress'}
            aria-controls="capyt-hedge-tabpanel"
            className={`capyt-seg-btn${subTable === 'stress' ? ' active' : ''}`}
            onClick={() => setSubTable('stress')}
          >
            币价压力表（0.25× – {fmtMultiple(plan.pumpMultiple)}）
          </button>
        </div>
        <span className="capyt-meta">
          {subTable === 'stress'
            ? (isExpiry ? '只空已累计 · 上涨全程零稀释反亏' : '按币价弹性测算各档净变动')
            : (isExpiry ? '按个人进度 s^γ 推演关键日期空单与保证金' : hasBudget ? '格内为预算可覆盖的已累计对冲比例' : '格内为已累计全额对冲所需保证金')}
        </span>
      </div>

      <div
        id="capyt-hedge-tabpanel"
        role="tabpanel"
        aria-labelledby={subTable === 'primary' ? 'capyt-hedge-tab-primary' : 'capyt-hedge-tab-stress'}
      >
      {subTable === 'primary' && isExpiry && expirySchedule ? <>
        <div className="capyt-table-wrap">
          <table className="data" aria-label="日期对冲节奏表">
            <thead>
              <tr>
                <th>日期 (UTC)</th>
                <th className="num">预计已累计</th>
                <th className="num">个人进度 s</th>
                <th className="num">对已累计比 (s^γ)</th>
                <th className="num">占总量比</th>
                <th className="num">建议空单</th>
                <th className="num">扛暴涨倍数</th>
                <th className="num">所需保证金</th>
              </tr>
            </thead>
            <tbody>
              {expirySchedule.rows.map(row => (
                <tr key={row.id} className={row.isNow ? 'capyt-row-highlight' : undefined}>
                  <td>
                    <strong>{row.dateUtc}</strong>
                    {row.isNow && row.isMaturity
                      ? <span className="capyt-tag info">现在 · 到期</span>
                      : row.isNow
                        ? <span className="capyt-tag info">现在 · 剩 {row.daysLeft.toFixed(1)} 天</span>
                        : row.isMaturity
                          ? <span className="capyt-tag">到期</span>
                          : <span className="capyt-tag">剩 {row.daysLeft} 天</span>}
                  </td>
                  <td className="num">{fmtCompactNum(row.accruedCap, 2)} CAP</td>
                  <td className="num">{fmtPct(row.progress * 100, 0)}</td>
                  <td className="num">{fmtPct(row.accruedTargetRatio * 100, 0)}</td>
                  <td className="num">
                    {fmtRatioPct(row.recommendedTotalRatio, 0)}
                    {row.marginBinding && row.totalTargetRatio !== null ? (
                      <span className="capyt-cell-sub">目标 {fmtRatioPct(row.totalTargetRatio, 0)}</span>
                    ) : null}
                  </td>
                  <td className="num">
                    {fmtCapQty(row.recommendedHedgeCap, 0)}
                    {row.marginBinding ? <span className="capyt-tag warn">受限</span> : null}
                    {row.marginBinding ? <span className="capyt-cell-sub">目标 {fmtCapQty(row.targetHedgeCap, 0)}</span> : null}
                  </td>
                  <td className="num">
                    {fmtMultiple(row.toleranceMultiple)}
                    {row.ceilingExceeded ? <span className="capyt-tag err">超上限</span> : null}
                  </td>
                  <td className="num">
                    {fmtCompactUsd(row.requiredMarginUsd)}
                    {row.marginBinding ? (
                      <span className="capyt-cell-sub">
                        目标需 {fmtCompactUsd(row.targetRequiredMarginUsd)}
                        {row.targetMarginToRewardRatio !== null ? ` (${row.targetMarginToRewardRatio.toFixed(2)}×)` : ''}
                      </span>
                    ) : row.requiredMarginToRewardRatio !== null ? (
                      <span className="capyt-cell-sub">总奖 {row.requiredMarginToRewardRatio.toFixed(2)}×</span>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="capyt-footnote">
          日期对冲节奏表：按当前个人进度 s = 已累计 / 预期总奖励 自动适配任意建仓日与分批加仓，只空已累计（目标 = s^γ × 已累计），绝不超空未发放的未来奖励。未来各日已累计按{plan.isDilutedBaseline && dilutionScaleText && poolScaleText ? `假设全网规模 ${dilutionScaleText} YT（${poolScaleText} 池）` : '当前全网规模'}与现价线性外推；容错倍数随剩余天数按 k^√(τ / {CAP_YT_TOLERANCE_REF_DAYS}) 收缩，尾盘底线放宽至 {CAP_YT_EXPIRY_TOLERANCE_FLOOR}×（保留防短线轧空缓冲）；所需保证金下方的「总奖 X×」为相对预期总奖励当前 USD 市值的倍数。
        </p>
      </> : null}

      {subTable === 'primary' && !isExpiry && grid ? <>
        <div className="capyt-table-wrap">
          <table className="data" aria-label="时间与价格双维度对冲表">
            <thead>
              <tr>
                <th>剩余天数 / 已累计</th>
                {grid.priceMultiples.map(m => <th key={m} className="num">价格 {fmtMultiple(m)}</th>)}
              </tr>
            </thead>
            <tbody>
              {grid.rows.map(row => (
                <tr key={row.daysLeft} className={row.isNow ? 'capyt-row-highlight' : undefined}>
                  <td>
                    <strong>{row.isNow ? '现在' : `剩 ${row.daysLeft} 天`}</strong> {fmtCompactNum(row.accruedCap, 2)} CAP
                  </td>
                  {row.cells.map(cell => (
                    <td key={cell.priceMultiple} className="num">
                      {cell.hedgeRatioPct !== null ? `${cell.hedgeRatioPct.toFixed(0)}%` : fmtCompactUsd(cell.requiredMarginUsd)}
                      <span className="capyt-tag">{cell.ceilingExceeded ? '超上限' : `扛 ${fmtMultiple(cell.toleranceMultiple)}`}</span>
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="capyt-footnote">
          时间 × 价格表：{hasBudget ? '格内为保证金预算能覆盖的已累计奖励对冲比例' : '格内为把该时点已累计奖励全额对冲所需的保证金（填了保证金预算后改显示可对冲比例）'}，标签是该格需要扛的倍数。时间维度：容错倍数按 k^√(剩余天数 / {CAP_YT_TOLERANCE_REF_DAYS}) 收缩，不低于 {CAP_YT_TOLERANCE_FLOOR} 倍。价格维度：相对现价时倍数不随币价变；绝对价格上限时倍数 = 上限 / 现价，币价越高每枚空单要备的保证金越少。已累计按{plan.isDilutedBaseline && dilutionScaleText && poolScaleText ? `假设全网规模 ${dilutionScaleText} YT（${poolScaleText} 池）` : '当前规模'}的日增速外推，价格列相对现价。
        </p>
      </> : null}

      {subTable === 'stress' ? stressTable : null}
      </div>
    </>}
  </section>;
}
