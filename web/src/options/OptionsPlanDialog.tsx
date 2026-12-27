import { useEffect, useRef, useState } from 'react';
import {
  formatPlanFloor,
  hedgePlanLines,
  money,
  PCT_ALLOWANCE_PRESETS,
  planFigures,
  planPctAvailable,
  quantityText,
  resolvePlanAllowance,
  signedMoney,
  strategyName,
  takerAvailable,
  takerNetDiffText,
  utcTime,
  type AllowanceUnit,
} from './options-form.ts';
import { isCustomMode, type Plan } from './options-types.ts';
import { startCoarseClock } from '../use-live-resource.ts';
import { formatUs, number } from './OptionsShared.tsx';

/** pending: the last start's answer was lost; re-sending the same request id only asks the service, so expiry does not lock it. */
export function PlanDialog({ plan, error, sending, pending, fallback, trackedGroupCount = 0, onClose, onSubmit }: { plan: Plan | null; error: string | null; sending: boolean; pending: boolean; fallback: boolean; trackedGroupCount?: number; onClose: () => void; onSubmit: (allowance: string, unit: AllowanceUnit, taker: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [allowance, setAllowance] = useState('0');
  const [unit, setUnit] = useState<AllowanceUnit>('usd');
  // Bind taker and confirmation to the exact planId so switching plans never carries stale execution state for a frame.
  const [takerPlanId, setTakerPlanId] = useState<string | null>(null);
  const [confirmedPlanId, setConfirmedPlanId] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  // Counted from when the plan arrived over the server's own lifetime (expiresAt − createdAt, both server clock), so a
  // browser clock that is off does not expire a fresh plan; the server still refuses a late start.
  const [deadline, setDeadline] = useState(0);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (plan && !element.open) element.showModal();
    if (!plan && element.open) element.close();
  }, [plan]);
  useEffect(() => {
    if (!plan) { setAllowance('0'); setUnit('usd'); setTakerPlanId(null); setConfirmedPlanId(null); return; }
    setAllowance('0');
    setUnit('usd');
    setTakerPlanId(null);
    setConfirmedPlanId(null);
    setDeadline(Date.now() + Math.max(0, plan.expiresAt - plan.createdAt));
    setNow(Date.now());
    return startCoarseClock(1_000, setNow);
  }, [plan]);
  const closing = plan?.operation === 'close';
  const left = plan ? Math.max(0, Math.ceil((deadline - now) / 1000)) : 0;
  const expired = left <= 0 && !pending;
  const confirmed = plan !== null && !expired && confirmedPlanId === plan.planId;
  useEffect(() => { if (plan && expired && confirmedPlanId === plan.planId) setConfirmedPlanId(null); }, [plan, expired, confirmedPlanId]);
  const takerOn = plan !== null && takerAvailable(plan) && takerPlanId === plan.planId;
  const figures = plan ? planFigures(plan, takerOn) : null;
  const pctOk = plan !== null && planPctAvailable(plan, takerOn);
  const effectiveUnit: AllowanceUnit = unit === 'pct' && pctOk ? 'pct' : 'usd';
  const resolved = plan ? resolvePlanAllowance(plan, allowance, effectiveUnit, takerOn) : null;
  const floor = resolved?.ok ? formatPlanFloor(resolved, takerOn) : null;
  const locked = pending || sending;
  const changeAllowance = (next: string) => {
    if (locked || next === allowance) return;
    setAllowance(next);
    setConfirmedPlanId(null);
  };
  const chooseUnit = (next: AllowanceUnit) => {
    if (!plan || locked || next === effectiveUnit) return;
    if (next === 'pct' && !pctOk) return;
    setUnit(next);
    setAllowance('0');
    setConfirmedPlanId(null);
  };
  // Switching the execution changes the prices and resets allowance to 0 USD: the confirmation must be ticked again.
  const chooseTaker = (on: boolean) => {
    if (!plan || locked) return;
    setTakerPlanId(on ? plan.planId : null);
    setUnit('usd');
    setAllowance('0');
    setConfirmedPlanId(null);
  };
  const trimmedAllowance = allowance.trim();
  const riskBasisSuffix = takerOn ? (figures?.riskFallbackPassive ? '（按被动价）' : '（对手价）') : '';
  const showMaxLossRow = !closing && figures !== null && (figures.unboundedLoss || figures.maxLossUsd !== null || (plan !== null && isCustomMode(plan.mode)));
  const takerCaveat = (() => {
    if (!plan || !takerOn || !figures) return '';
    const far = plan.taker!;
    const diffText = takerNetDiffText(plan.estimatedNetUsd, far.estimatedNetUsd);
    if (!closing) {
      const riskScope = figures.riskFallbackPassive
        ? '保证金与最大亏损仍是被动价口径的估算（对手价下净收入更少，实际亏损上限相应更大，服务端按对手价核对上限）'
        : '以上价格、金额、保证金与最大亏损均按当前卖一 / 买一估算（最终提交时服务端仍按实时对手价核对上限）';
      return `已选对手价立即成交：${figures.riskFallbackPassive ? '以上价格与金额按当前卖一 / 买一估算，' : ''}${riskScope}，比被动挂单${diffText}；发单时盘口变差、突破上面的成交底线就不下单（此时买入腿可能已经成交）。${far.thin.length ? `第一档数量不足计划数量：${far.thin.join('、')}；提交时仍不足会被拒绝、不下单。` : ''}某腿只成交一部分时任务以部分成交结束，需自行处理。`;
    }
    return `已选对手价立即成交：以上价格与金额按当前卖一 / 买一估算，比被动挂单${diffText}；所有平仓委托均带只减仓（reduceOnly），发单时盘口变差、突破上面的成交底线就不下单（此时买入腿可能已经成交）。${far.thin.length ? `第一档数量不足平仓数量：${far.thin.join('、')}；提交时仍不足会被拒绝、不下单。` : ''}某腿只成交一部分时任务以部分成交结束，剩余持仓保留在跟踪组中，需自行处理或改用被动挂单。`;
  })();
  return <dialog ref={dialog} className="trade-dialog" aria-labelledby="planTitle" onCancel={event => { event.preventDefault(); onClose(); }}>
    {plan ? <>
      <div className="dialog-head"><div><div className="kicker">确认固定交易方案</div><h2 id="planTitle">{closing ? '核对平仓方案' : '核对开仓方案'}</h2></div><button className="link-button" type="button" onClick={onClose}>关闭</button></div>
      <p className="plan-environment">主网实盘 · {closing ? (plan.closeGroupId ? `平仓组合 #${plan.closeGroupId}（${strategyName(plan.mode)}）· 实际剩余数量` : '跟踪持仓的实际剩余数量') : strategyName(plan.mode)}{plan.proposalId ? ` · 提案 #${plan.proposalId}` : ''}{plan.crossExpiry ? ' · 跨到期日' : ''}{!closing && isCustomMode(plan.mode) && trackedGroupCount > 0 ? ` · 新增并发持仓（当前已有 ${trackedGroupCount} 组）` : ''}</p>
      <p className="plan-expiry" role="timer" aria-live="off">快照 {utcTime(plan.createdAt)} UTC · {left > 0 ? `方案 ${left} 秒后过期，过期后须重新核对` : pending ? '方案已过期；上次提交结果未知，仍可点确认用同一请求编号核对' : '方案已过期，请关闭后重新核对'}</p>
      <div className="plan-legs">{plan.legs.map(leg => <div className="plan-leg" key={leg.symbol}><strong>{leg.symbol}</strong><span className={`order-side ${leg.side === 'Buy' ? 'buy' : 'sell'}`}>{leg.side === 'Buy' ? '买入' : '卖出'}</span><span>数量 {quantityText(leg.qty)} BTC</span><small>到期 {utcTime(leg.expiry)} UTC · 行权价 {formatUs(leg.strike, 0)} · {leg.optionType}</small><small>{takerOn ? '对手价' : '参考价'} {number(figures!.price(leg.symbol, leg.referencePrice))} USD</small></div>)}{plan.hedge ? (() => { const lines = hedgePlanLines(plan.hedge); return <div className="plan-leg plan-hedge"><strong>{plan.hedge.symbol} 永续</strong><span className={`order-side${Number(plan.hedge.orderQty) > 0 ? plan.hedge.side === 'Buy' ? ' buy' : ' sell' : ''}`}>{lines.order}</span><small>{lines.detail}</small>{lines.note ? <small className="loss">{lines.note}</small> : null}</div>; })() : null}</div>
      <div className="plan-amounts"><div><span>预估成交净额（未扣费）</span><strong>{signedMoney(figures!.grossUsd)}</strong></div><div><span>预估手续费</span><strong>{money(figures!.feeUsd)}</strong></div><div><span>预估成交净额（含费）</span><strong>{signedMoney(figures!.netUsd)}</strong></div>{!closing ? <div><span>预估保证金{riskBasisSuffix}</span><strong>{money(figures!.marginUsd)}</strong></div> : null}{showMaxLossRow ? <div><span>{isCustomMode(plan.mode) ? '保守最大亏损' : '最大亏损'}{riskBasisSuffix}</span><strong className="loss">{figures!.unboundedLoss ? '无上限' : money(figures!.maxLossUsd)}</strong></div> : null}</div>
      {takerAvailable(plan) ? <label className="confirm plan-taker"><input id="planTaker" type="checkbox" checked={takerOn} disabled={locked} onChange={event => chooseTaker(event.target.checked)} /><span>对手价立即成交：每腿只发一张 IOC 限价单（买入按卖一、卖出按买一），不挂单等待；没成交的部分自动撤销、不补单。</span></label> : null}
      {!closing && takerOn && figures!.riskRefusal ? <div id="planTakerRefusal" className="plan-taker-refusal" role="alert"><strong>当前对手价已超出风险上限（提交将被服务端拒绝）</strong><p>按当前对手价：{figures!.riskRefusal}。请改用被动挂单、减小数量或调整风险上限后再试。</p></div> : null}
      <div className="plan-allowance">
        <div className="plan-allowance-head">
          <label id="planAllowanceLabel" htmlFor="planAllowance">允许让步（比当前预估最多变差多少）</label>
          <div className="plan-unit-toggle" role="group" aria-label="让步单位">
            <button type="button" className="plan-unit-btn" aria-pressed={effectiveUnit === 'usd'} disabled={locked} onClick={() => chooseUnit('usd')}>USD</button>
            <button type="button" className="plan-unit-btn" aria-pressed={effectiveUnit === 'pct'} disabled={locked || !pctOk} title={!pctOk ? '预估净额为 0，请改用 USD 输入允许让步' : undefined} onClick={() => chooseUnit('pct')}>%</button>
          </div>
        </div>
        <div className="plan-allowance-input-wrap">
          <input id="planAllowance" type="text" inputMode="decimal" autoComplete="off" placeholder="0" value={allowance} readOnly={pending} disabled={sending} onChange={event => changeAllowance(event.target.value)} aria-labelledby="planAllowanceLabel" aria-describedby="planFloor planRisk planError" aria-invalid={resolved ? !resolved.ok : undefined} />
          <span className="plan-allowance-suffix" aria-hidden="true">{effectiveUnit === 'pct' ? '%' : 'USD'}</span>
        </div>
        {effectiveUnit === 'pct' && pctOk ? <div className="plan-allowance-presets" role="group" aria-label="常用让步比例">
          {PCT_ALLOWANCE_PRESETS.map(preset => <button key={preset} type="button" className="plan-preset-btn" aria-pressed={trimmedAllowance === preset || (preset === '0' && trimmedAllowance === '')} disabled={locked} onClick={() => changeAllowance(preset)}>{preset}%</button>)}
        </div> : null}
        {!pctOk ? <p className="plan-allowance-note">预估净额为 0，仅支持按 USD 填写允许让步。</p> : null}
        <div id="planFloor" className="plan-floor" data-invalid={resolved && !resolved.ok ? 'true' : undefined} aria-live="polite">
          {resolved?.ok && floor ? <>
            <div className="plan-floor-main"><span className="plan-floor-label">成交底线</span><strong className={`plan-floor-value ${floor.tone}`}>{floor.headline}</strong></div>
            <small className="plan-floor-detail">{floor.detail}</small>
          </> : resolved && !resolved.ok ? <strong className="plan-floor-value loss">{resolved.error}</strong> : null}
        </div>
      </div>
      <p id="planRisk" className="execution-caveat">{figures!.unboundedLoss && !closing ? '无保护腿，亏损无上限。' : plan.riskType === 'naked_short' && !closing ? '含未对冲卖出腿，按保证金上限控制风险。' : ''}{plan.crossExpiry && !closing ? (plan.riskType === 'calendar_covered' ? '跨到期日组合：保守最大亏损按近月到期同步结清远月口径估算；近月交割退役后若继续持有远月，仍存在二次波动路径风险；整组不纳入单一到期日综合曲线。' : '跨到期日组合：近月腿先到期退役后，远月腿继续跟踪且可手动平仓，整组不纳入单一到期日综合曲线。') : ''}{takerCaveat}各腿分别执行（先买后卖）；成交底线不等于部分成交时已实现的净额。停止仅撤未成交委托，已成交部分保留。{!closing && fallback && !takerOn ? 'IOC 兜底已打开：超时未成交的腿会按对手价补发一次 IOC，价格仍受上面的成交底线限制。' : ''}{plan.hedge ? '以上期权保证金与最大亏损估算不含同时下的 BTC 永续。BTC 永续在期权腿结束后下一张对手价 IOC 限价单：数量按期权实际成交量比例及届时的持仓重新计算，不受净价限制和保证金上限约束；没成交的部分不重发，平仓时永续不会自动平。' : ''}</p>
      <p id="planError" className="loss" role="status">{error ?? ''}</p>
      <label className="confirm"><input type="checkbox" checked={confirmed} disabled={expired} onChange={event => setConfirmedPlanId(event.target.checked && plan ? plan.planId : null)} /><span>{closing ? '我确认按以上合约、方向、实际剩余数量与成交底线平仓。' : `我确认以上固定合约、方向、数量与成交底线${figures!.unboundedLoss ? '，并了解无保护腿、亏损无上限' : plan.riskType === 'naked_short' ? '，并了解含未对冲卖出腿的组合风险' : plan.riskType === 'calendar_covered' ? '，并了解跨到期日路径风险' : '及组合风险'}${plan.hedge ? '，以及同时下的 BTC 永续单' : ''}。`}</span></label>
      {(() => {
        const submitBlocker = sending
          ? '正在提交交易方案'
          : expired
            ? '方案已过期，请关闭后重新核对'
            : !pending && !resolved?.ok
              ? (resolved?.error ?? '允许让步参数无效')
              : !confirmed
                ? '请先勾选确认固定交易方案'
                : null;
        return <button className="button primary" type="button" disabled={submitBlocker !== null} title={submitBlocker ?? undefined} data-busy={sending ? '' : undefined} onClick={() => onSubmit(allowance, effectiveUnit, takerOn)}>{sending ? '提交中…' : `确认并${closing ? '平仓' : '开仓'}`}</button>;
      })()}
    </> : null}
  </dialog>;
}
