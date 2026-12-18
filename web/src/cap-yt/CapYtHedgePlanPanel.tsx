// Cap YT「建议对冲」面板：按时间与价格两个维度的容错规则给出 CAP 空单目标量、所需保证金、压力表与时间 × 价格对冲比例表。只读测算，不下单。
import { useEffect, useMemo, useState } from 'react';
import type { CapYtSnapshotView } from '../../../src/cap-yt/model.ts';
import { fmtCapQty, fmtCompactNum, fmtCompactUsd, fmtPriceUsd, fmtSignedUsd, fmtUsd } from './cap-yt-form.ts';
import {
  buildCapYtHedgeGrid,
  buildCapYtHedgePlan,
  CAP_YT_MAINTENANCE_MARGIN_RATE,
  CAP_YT_PUMP_MULTIPLE_DEFAULT,
  CAP_YT_TOLERANCE_FLOOR,
  CAP_YT_TOLERANCE_REF_DAYS,
  capYtEffectiveTolerance,
  capYtHedgePlanInputFromSnapshot,
  parseHedgePlanDrafts,
  type CapYtHedgePlanDrafts,
  type CapYtToleranceAnchor,
} from './cap-yt-hedge-plan.ts';
import { TableEmpty } from '../StateViews.tsx';

const DRAFT_STORAGE_KEY = 'tp-capyt-hedge-plan';

const ANCHOR_OPTIONS: readonly { id: CapYtToleranceAnchor; label: string }[] = [
  { id: 'relative', label: '相对现价' },
  { id: 'absolute', label: '绝对价格上限' },
];

function loadDrafts(): CapYtHedgePlanDrafts {
  const fallback: CapYtHedgePlanDrafts = { multiple: String(CAP_YT_PUMP_MULTIPLE_DEFAULT), budget: '', anchor: 'relative', anchorPrice: '' };
  try {
    const raw = window.localStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return fallback;
    const rec = JSON.parse(raw) as Record<string, unknown>;
    const str = (v: unknown, max: number, dflt: string) => (typeof v === 'string' && v.length <= max ? v : dflt);
    return {
      multiple: str(rec.multiple, 12, fallback.multiple),
      budget: str(rec.budget, 16, ''),
      anchor: rec.anchor === 'absolute' ? 'absolute' : 'relative',
      anchorPrice: str(rec.anchorPrice, 16, ''),
    };
  } catch {
    return fallback;
  }
}

function signClass(v: number): string {
  if (!Number.isFinite(v) || Math.abs(v) < 0.005) return '';
  return v > 0 ? 'capyt-pos' : 'capyt-neg';
}

function fmtMultiple(m: number): string {
  return `${Number(m.toFixed(2))}×`;
}

export function CapYtHedgePlanPanel({ snapshot, now, ready }: { snapshot: CapYtSnapshotView; now: number; ready: boolean }) {
  const [drafts, setDrafts] = useState(loadDrafts);

  useEffect(() => {
    try {
      window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(drafts));
    } catch {
      // 隐私模式或存储已满时只是不记忆输入
    }
  }, [drafts]);

  const input = useMemo(() => capYtHedgePlanInputFromSnapshot(snapshot, now), [snapshot, now]);
  const capPrice = ready ? input.capPriceUsd : null;
  const waiting = !ready ? '等待重新获取监控数据'
    : !snapshot.assetStatus.imported || !snapshot.wallets.length ? '等待导入资产并配置 EVM 钱包'
    : input.ytTotal === null ? '等待全网规模与本组持仓预测'
    : capPrice === null ? '等待有效的 CAP 价格'
    : snapshot.storage.degraded ? '等待本地手动对冲记录恢复'
    : input.hedgedCap === null ? '等待自动持仓更新，手动记录保留'
    : null;
  const daysLeft = snapshot.campaign.daysLeft;
  const parsed = useMemo(() => parseHedgePlanDrafts(drafts), [drafts]);
  const tolerance = useMemo(
    () => (parsed.ok && capPrice !== null && capPrice > 0 ? capYtEffectiveTolerance(parsed.params, daysLeft, capPrice) : null),
    [parsed, daysLeft, capPrice],
  );
  const plan = useMemo(
    () => (parsed.ok && tolerance && !waiting
      ? buildCapYtHedgePlan(input, { pumpMultiple: tolerance.multiple, marginBudgetUsd: parsed.params.marginBudgetUsd })
      : null),
    [parsed, tolerance, waiting, input],
  );
  const grid = useMemo(
    () => (parsed.ok && plan && capPrice !== null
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

  const adjustLabel = plan === null
    ? '—'
    : Math.abs(plan.adjustCap) < 1
      ? '已到位'
      : `${plan.adjustCap > 0 ? '加空' : '减空'} ${fmtCapQty(Math.abs(plan.adjustCap), 0)} CAP`;
  const hasBudget = parsed.ok && parsed.params.marginBudgetUsd !== null;

  return <section className="panel capyt-panel" aria-label="建议对冲与暴涨容错">
    <div className="section-head">
      <h2>建议对冲（{CAP_YT_TOLERANCE_REF_DAYS} 天容错 {parsed.ok ? fmtMultiple(parsed.params.baseMultiple) : '—'}，当前按 {plan ? fmtMultiple(plan.pumpMultiple) : '—'}）</h2>
      <span className="capyt-meta">已累计全额 + 未来奖励按容错上限 · 只读测算，不下单</span>
    </div>

    <div className="capyt-form-grid">
      <label className="capyt-field">
        <span>容错倍数（{CAP_YT_TOLERANCE_REF_DAYS} 天内 CAP 涨到几倍仍不爆仓、不反亏）</span>
        <input
          type="text"
          inputMode="decimal"
          value={drafts.multiple}
          placeholder={String(CAP_YT_PUMP_MULTIPLE_DEFAULT)}
          onChange={e => setDrafts(prev => ({ ...prev, multiple: e.target.value }))}
        />
      </label>
      <label className="capyt-field">
        <span>空单保证金预算 USD（选填，留空不限）</span>
        <input
          type="text"
          inputMode="decimal"
          value={drafts.budget}
          placeholder="如 50000"
          onChange={e => setDrafts(prev => ({ ...prev, budget: e.target.value }))}
        />
      </label>
      <div className="capyt-field">
        <span>容错锚（价格维度）</span>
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
        <label className="capyt-field">
          <span>锚定价 USD（价格上限 = 锚定价 × 随时间收缩的倍数）</span>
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
    {!parsed.ok ? <p className="panel-note err">{parsed.error}</p> : null}
    {plan && tolerance?.ceilingExceeded ? (
      <p className="panel-note err">现价已到或超过价格上限 {fmtPriceUsd(tolerance.ceilingPriceUsd, 4)}，容错倍数退回下限；请上调锚定价或改用相对现价。</p>
    ) : null}

    {plan === null || tolerance === null ? (
      parsed.ok || waiting ? <TableEmpty>{waiting ?? '等待完整的奖励和价格数据'}</TableEmpty> : null
    ) : <>
      {snapshot.assetStatus.positionsStatus === 'unconfigured' ? <p className="panel-note">尚未配置自动持仓来源，当前空单仅计手动登记。</p> : null}
      <dl className="capyt-kv-grid">
        <div>
          <dt>建议空单</dt>
          <dd>{fmtCapQty(plan.recommendedHedgeCap, 0)} CAP{plan.marginBinding ? '（受保证金预算限制）' : ''}</dd>
        </div>
        <div>
          <dt>当前空单 → 调整</dt>
          <dd>{fmtCapQty(plan.currentHedgeCap, 0)} CAP → {adjustLabel}</dd>
        </div>
        <div>
          <dt>当前生效容错（剩余 {daysLeft.toFixed(1)} 天）</dt>
          <dd>
            {fmtMultiple(plan.pumpMultiple)}
            {tolerance.ceilingPriceUsd !== null
              ? ` · 价格上限 ${fmtPriceUsd(tolerance.ceilingPriceUsd, 4)}（时间倍数 ${fmtMultiple(tolerance.timeMultiple)}）`
              : ` · 扛到 ${fmtPriceUsd(plan.pumpMultiple * (capPrice ?? 0), 4)}`}
          </dd>
        </div>
        <div>
          <dt>已累计层（全额对冲）</dt>
          <dd>{fmtCapQty(plan.accruedCap, 0)} CAP</dd>
        </div>
        <div>
          <dt>未来层（容错上限 / 均衡参考 / 当前规模预期）</dt>
          <dd>{fmtCapQty(plan.pumpSafeFutureCap, 0)} / {fmtCapQty(plan.balancedFutureCap, 0)} / {fmtCapQty(plan.futureCapNow, 0)} CAP</dd>
        </div>
        <div>
          <dt>未受预算限制的目标量</dt>
          <dd>{fmtCapQty(plan.targetHedgeCap, 0)} CAP</dd>
        </div>
        <div>
          <dt>建议空单扛到 {fmtMultiple(plan.pumpMultiple)} 所需保证金</dt>
          <dd>{fmtUsd(plan.requiredMarginRecommendedUsd, 0)}（每 CAP {fmtPriceUsd(plan.marginPerCapUsd, 4)}）</dd>
        </div>
        <div>
          <dt>当前空单扛到 {fmtMultiple(plan.pumpMultiple)} 所需保证金</dt>
          <dd>
            {fmtUsd(plan.requiredMarginCurrentUsd, 0)}
            {plan.currentLiquidationMultiple !== null ? ` · 按预算约在 ${fmtMultiple(plan.currentLiquidationMultiple)} 触及维持保证金` : ''}
          </dd>
        </div>
        <div>
          <dt>建议空单途中最大回撤（相对币价不变）</dt>
          <dd className={signClass(plan.worstPumpNetUsd)}>
            {plan.worstPumpNetUsd < -0.005 ? `${fmtSignedUsd(plan.worstPumpNetUsd, 0)}（约 ${fmtMultiple(plan.worstPumpMultiple)} 处）` : '无'}
          </dd>
        </div>
      </dl>

      {grid ? <>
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
        <p className="panel-note">
          时间 × 价格表：{hasBudget ? '格内为保证金预算能覆盖的已累计奖励对冲比例' : '格内为把该时点已累计奖励全额对冲所需的保证金（填了保证金预算后改显示可对冲比例）'}，标签是该格需要扛的倍数。时间维度：容错倍数按 k^√(剩余天数 / {CAP_YT_TOLERANCE_REF_DAYS}) 收缩，不低于 {CAP_YT_TOLERANCE_FLOOR} 倍。价格维度：相对现价时倍数不随币价变；绝对价格上限时倍数 = 上限 / 现价，币价越高每枚空单要备的保证金越少。已累计按当前规模的日增速外推，价格列相对现价。
        </p>
      </> : null}

      <div className="capyt-table-wrap">
        <table className="data" aria-label="币价压力表">
          <thead>
            <tr>
              <th>CAP 价格情景</th>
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
      <p className="panel-note">
        压力表后三列为相对币价不变的净变动（奖励估值变动 + 空单盈亏），不含资金费。假设币价一步到位并维持到到期；上涨时全网 YT 随币价同比例流入、越过扩容门槛按扩容池，下跌时按 0.3 的弹性流出；奖励到期才到手，途中不能充作保证金。保证金按维持保证金率 {(CAP_YT_MAINTENANCE_MARGIN_RATE * 100).toFixed(0)}% 从现价起算（不计现有空单的开仓均价与浮盈亏），实际以交易所为准。
      </p>
    </>}
  </section>;
}
