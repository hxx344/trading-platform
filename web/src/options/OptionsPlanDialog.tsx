import { useEffect, useRef, useState } from 'react';
import { formatPlanLimit, hedgePlanLines, money, planFigures, planLimit, quantityText, signedMoney, strategyName, takerAvailable, utcTime } from '../options-form.ts';
import { isCustomMode, type Plan } from '../options-types.ts';
import { startCoarseClock } from '../use-live-resource.ts';
import { formatUs, number } from './OptionsShared.tsx';

/** pending: the last start's answer was lost; re-sending the same request id only asks the service, so expiry does not lock it. */
export function PlanDialog({ plan, error, sending, pending, fallback, trackedGroupCount = 0, onClose, onSubmit }: { plan: Plan | null; error: string | null; sending: boolean; pending: boolean; fallback: boolean; trackedGroupCount?: number; onClose: () => void; onSubmit: (limit: string, taker: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [limit, setLimit] = useState('');
  const [taker, setTaker] = useState(false);
  // Bind confirmation to the exact planId so switching plans is unconfirmed on the very same render frame.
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
    if (!plan) { setConfirmedPlanId(null); return; }
    setLimit(formatPlanLimit(planLimit(plan), plan.operation));
    setTaker(false);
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
  const takerOn = plan !== null && takerAvailable(plan) && taker;
  const figures = plan ? planFigures(plan, takerOn) : null;
  // Switching the execution changes the prices and the default limit: the confirmation must be ticked again.
  const chooseTaker = (on: boolean) => { if (!plan) return; setTaker(on); setLimit(formatPlanLimit(planLimit(plan, on), plan.operation)); setConfirmedPlanId(null); };
  return <dialog ref={dialog} className="trade-dialog" aria-labelledby="planTitle" onCancel={event => { event.preventDefault(); onClose(); }}>
    {plan ? <>
      <div className="dialog-head"><div><div className="kicker">确认固定交易方案</div><h2 id="planTitle">{closing ? '核对平仓方案' : '核对开仓方案'}</h2></div><button className="link-button" type="button" onClick={onClose}>关闭</button></div>
      <p className="plan-environment">主网实盘 · {closing ? (plan.closeGroupId ? `平仓组合 #${plan.closeGroupId}（${strategyName(plan.mode)}）· 实际剩余数量` : '跟踪持仓的实际剩余数量') : strategyName(plan.mode)}{plan.proposalId ? ` · 提案 #${plan.proposalId}` : ''}{plan.crossExpiry ? ' · 跨到期日' : ''}{!closing && isCustomMode(plan.mode) && trackedGroupCount > 0 ? ` · 新增并发持仓（当前已有 ${trackedGroupCount} 组）` : ''}</p>
      <p className="plan-expiry" role="timer" aria-live="off">{left > 0 ? `方案 ${left} 秒后过期，过期后须重新核对` : pending ? '方案已过期；上次提交结果未知，仍可点确认用同一请求编号核对' : '方案已过期，请关闭后重新核对'}</p>
      <div className="plan-legs">{plan.legs.map(leg => <div className="plan-leg" key={leg.symbol}><strong>{leg.symbol}</strong><span className={`order-side ${leg.side === 'Buy' ? 'buy' : 'sell'}`}>{leg.side === 'Buy' ? '买入' : '卖出'}</span><span>数量 {quantityText(leg.qty)} BTC</span><small>到期 {utcTime(leg.expiry)} UTC · 行权价 {formatUs(leg.strike, 0)} · {leg.optionType}</small><small>{takerOn ? '对手价' : '参考价'} {number(figures!.price(leg.symbol, leg.referencePrice))} USD</small></div>)}{plan.hedge ? (() => { const lines = hedgePlanLines(plan.hedge); return <div className="plan-leg plan-hedge"><strong>{plan.hedge.symbol} 永续</strong><span className={`order-side${Number(plan.hedge.orderQty) > 0 ? plan.hedge.side === 'Buy' ? ' buy' : ' sell' : ''}`}>{lines.order}</span><small>{lines.detail}</small>{lines.note ? <small className="loss">{lines.note}</small> : null}</div>; })() : null}</div>
      <div className="plan-amounts"><div><span>预估成交净额（未扣费）</span><strong>{signedMoney(figures!.grossUsd)}</strong></div><div><span>预估手续费</span><strong>{money(figures!.feeUsd)}</strong></div><div><span>预估成交净额（含费）</span><strong>{signedMoney(figures!.netUsd)}</strong></div><div><span>预估保证金{takerOn ? '（按被动价）' : ''}</span><strong>{money(plan.estimatedMarginUsd)}</strong></div>{!closing && isCustomMode(plan.mode) ? <div><span>保守最大亏损{takerOn ? '（按被动价）' : ''}</span><strong className="loss">{plan.unboundedLoss ? '无上限' : money(plan.maxLossUsd ?? null)}</strong></div> : null}</div>
      {takerAvailable(plan) ? <label className="confirm plan-taker"><input id="planTaker" type="checkbox" checked={takerOn} disabled={pending || sending} onChange={event => chooseTaker(event.target.checked)} /><span>对手价立即成交：每腿只发一张 IOC 限价单（买入按卖一、卖出按买一），不挂单等待；没成交的部分自动撤销、不补单。</span></label> : null}
      <label id="planNetLabel" htmlFor="planNetLimit">{closing ? '最多接受的平仓净支出（含预估手续费）· USD' : '最低接受的开仓净收入（扣预估手续费，负数表示最多净支出）· USD'}</label>
      <input id="planNetLimit" type="text" autoComplete="off" value={limit} readOnly={pending} onChange={event => setLimit(event.target.value)} aria-describedby="planRisk planError" />
      <p id="planRisk" className="execution-caveat">{plan.unboundedLoss && !closing ? '无保护腿，亏损无上限。' : plan.riskType === 'naked_short' && !closing ? '含未对冲卖出腿，按保证金上限控制风险。' : ''}{plan.crossExpiry && !closing ? (plan.riskType === 'calendar_covered' ? '跨到期日组合：保守最大亏损按近月到期同步结清远月口径估算；近月交割退役后若继续持有远月，仍存在二次波动路径风险；整组不纳入单一到期日综合曲线。' : '跨到期日组合：近月腿先到期退役后，远月腿继续跟踪且可手动平仓，整组不纳入单一到期日综合曲线。') : ''}{takerOn ? `已选对手价立即成交：以上价格与金额按当前卖一 / 买一估算，比被动挂单${plan.taker!.estimatedNetUsd < plan.estimatedNetUsd ? `少 ${money(plan.estimatedNetUsd - plan.taker!.estimatedNetUsd)}` : '没有更差'}，保证金与最大亏损仍是被动价口径的估算（对手价下净收入更少，实际亏损上限相应更大，服务端按对手价核对上限）；发单时盘口变差、超出下面的限制就不下单（此时买入腿可能已经成交）。${plan.taker!.thin.length ? `第一档数量不足计划数量：${plan.taker!.thin.join('、')}；提交时仍不足会被拒绝、不下单。` : ''}某腿只成交一部分时任务以部分成交结束，需自行处理。` : ''}各腿分别执行（先买后卖）；净价限制不等于部分成交时已实现的净额。停止仅撤未成交委托，已成交部分保留。{closing ? '净支出为负数表示平仓应取得净收入。' : figures!.netUsd < 0 ? '当前为净支出组合：最低净收入填负数（如 -1500 表示最多净支出 1500 USD）。' : ''}{!closing && fallback && !takerOn ? 'IOC 兜底已打开：超时未成交的腿会按对手价补发一次 IOC，价格仍受上面的最低净收入限制。' : ''}{plan.hedge ? 'BTC 永续在期权腿结束后下一张对手价 IOC 限价单：数量按期权实际成交量比例及届时的持仓重新计算，不受净价限制和保证金上限约束；没成交的部分不重发，平仓时永续不会自动平。' : ''}</p>
      <p id="planError" className="loss" role="status">{error ?? ''}</p>
      <label className="confirm"><input type="checkbox" checked={confirmed} disabled={expired} onChange={event => setConfirmedPlanId(event.target.checked && plan ? plan.planId : null)} /><span>{closing ? '我确认按以上合约、方向和实际剩余数量平仓。' : `我确认以上固定合约、方向、数量与净价限制${plan.unboundedLoss ? '，并了解无保护腿、亏损无上限' : plan.riskType === 'naked_short' ? '，并了解含未对冲卖出腿的组合风险' : plan.riskType === 'calendar_covered' ? '，并了解跨到期日路径风险' : '及组合风险'}${plan.hedge ? '，以及同时下的 BTC 永续单' : ''}。`}</span></label>
      <button className="button primary" type="button" disabled={!confirmed || sending || expired} data-busy={sending ? '' : undefined} onClick={() => onSubmit(limit, takerOn)}>{sending ? '提交中…' : `确认并${closing ? '平仓' : '开仓'}`}</button>
    </> : null}
  </dialog>;
}
