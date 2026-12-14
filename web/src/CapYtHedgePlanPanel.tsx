// Cap YT「建议对冲」面板：按容错倍数约束给出 CAP 空单目标量、扛住暴涨所需保证金与压力表。只读测算，不下单。
import { useEffect, useMemo, useState } from 'react';
import type { CapYtSnapshotView } from '../../src/cap-yt/model.ts';
import { fmtCapQty, fmtCompactNum, fmtPriceUsd, fmtSignedUsd, fmtUsd } from './cap-yt-form.ts';
import {
  buildCapYtHedgePlan,
  CAP_YT_MAINTENANCE_MARGIN_RATE,
  CAP_YT_PUMP_MULTIPLE_DEFAULT,
  capYtHedgePlanInputFromSnapshot,
  parseHedgePlanDrafts,
} from './cap-yt-hedge-plan.ts';
import { TableEmpty } from './StateViews.tsx';

const DRAFT_STORAGE_KEY = 'tp-capyt-hedge-plan';

function loadDrafts(): { multiple: string; budget: string } {
  const fallback = { multiple: String(CAP_YT_PUMP_MULTIPLE_DEFAULT), budget: '' };
  try {
    const raw = window.localStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return fallback;
    const rec = JSON.parse(raw) as Record<string, unknown>;
    return {
      multiple: typeof rec.multiple === 'string' && rec.multiple.length <= 12 ? rec.multiple : fallback.multiple,
      budget: typeof rec.budget === 'string' && rec.budget.length <= 16 ? rec.budget : '',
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

export function CapYtHedgePlanPanel({ snapshot }: { snapshot: CapYtSnapshotView }) {
  const [drafts, setDrafts] = useState(loadDrafts);

  useEffect(() => {
    try {
      window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(drafts));
    } catch {
      // 隐私模式或存储已满时只是不记忆输入
    }
  }, [drafts]);

  const parsed = useMemo(() => parseHedgePlanDrafts(drafts.multiple, drafts.budget), [drafts]);
  const plan = useMemo(
    () => (parsed.ok ? buildCapYtHedgePlan(capYtHedgePlanInputFromSnapshot(snapshot), parsed.params) : null),
    [parsed, snapshot],
  );

  const adjustLabel = plan === null
    ? '—'
    : Math.abs(plan.adjustCap) < 1
      ? '已到位'
      : `${plan.adjustCap > 0 ? '加空' : '减空'} ${fmtCapQty(Math.abs(plan.adjustCap), 0)} CAP`;

  return <section className="panel capyt-panel" aria-label="建议对冲与暴涨容错">
    <div className="section-head">
      <h2>建议对冲（容错 CAP 暴涨 {plan ? fmtMultiple(plan.pumpMultiple) : '—'}）</h2>
      <span className="capyt-meta">已累计全额 + 未来奖励按容错上限 · 只读测算，不下单</span>
    </div>

    <div className="capyt-form-grid">
      <label className="capyt-field">
        <span>容错倍数（CAP 涨到现价的几倍仍不爆仓、不反亏）</span>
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
    </div>
    {!parsed.ok ? <p className="panel-note err">{parsed.error}</p> : null}

    {plan === null ? (
      parsed.ok ? <TableEmpty>等待全网规模、本组持仓预测与 $CAP 价格可用后计算建议对冲</TableEmpty> : null
    ) : <>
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
          <dt>已累计层（全额对冲）</dt>
          <dd>{fmtCapQty(plan.accruedCap, 0)} CAP</dd>
        </div>
        <div>
          <dt>未来层（容错上限 / 均衡参考 / 当前规模预期）</dt>
          <dd>{fmtCapQty(plan.pumpSafeFutureCap, 0)} / {fmtCapQty(plan.balancedFutureCap, 0)} / {fmtCapQty(plan.futureCapNow, 0)} CAP</dd>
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
        <div>
          <dt>未受预算限制的目标量</dt>
          <dd>{fmtCapQty(plan.targetHedgeCap, 0)} CAP</dd>
        </div>
      </dl>

      <div className="capyt-table-wrap">
        <table className="data">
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
        后三列为相对币价不变的净变动（奖励估值变动 + 空单盈亏），不含资金费。假设币价一步到位并维持到到期；上涨时全网 YT 随币价同比例流入、越过扩容门槛按扩容池，下跌时按 0.3 的弹性流出；奖励到期才到手，途中不能充作保证金。保证金按维持保证金率 {(CAP_YT_MAINTENANCE_MARGIN_RATE * 100).toFixed(0)}% 从现价起算（不计现有空单的开仓均价与浮盈亏），实际以交易所为准。
      </p>
    </>}
  </section>;
}
