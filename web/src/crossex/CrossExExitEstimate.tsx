import type Decimal from '../../../src/vendor/decimal.mjs';
import type { PortfolioRow, State } from '../../../src/crossex/types.ts';
import { clock } from '../labels.ts';
import { formatDecimal, marginLegLabels } from './crossex-form.ts';
import { rateLabel } from './entry-costs.ts';
import { exitEstimate } from './exit-estimate.ts';
import type { MakerBooks } from './maker-advice.ts';
import type { CrossExVM } from './use-crossex.ts';
import './exit-estimate.css';

const money = (v: Decimal, signed = true) => formatDecimal(v.toFixed(), 4, { signed });
const color = (v: Decimal) => v.isZero() ? '' : v.gt(0) ? 'cx-up' : 'cx-down';
const spreadBps = (v: Decimal | null) => v ? formatDecimal(v.toFixed(), 2, { signed: true }) + ' bp' : '—';

export function CrossExExitEstimate({ row, vm, state, books }: {
  row: PortfolioRow; vm: CrossExVM; state: State; books: MakerBooks | null;
}) {
  if (row.ownedA === '0' && row.ownedB === '0') return null;
  const view = vm.unavailable || vm.mainBlocked || vm.switchingShort || vm.activeKey !== row.key
    ? '等待本组快照刷新' : vm.portfolioConflict ? '实仓归属待核，暂不能估算本组收益'
    : exitEstimate(state, row, vm.draft.feeBps, vm.now, books);
  const labels = marginLegLabels(row.pair);
  const title = '现在平仓预计净收益';
  if (typeof view === 'string' || view.type === 'partial') {
    return <div className="cx-exit-estimate" role="group" aria-label="整仓平仓估算">
      <div className="cx-exit-line"><span>{title}</span><b>待核</b></div>
      {typeof view === 'string' ? <small>{view}</small> : <>
        <small className="cx-warn">盘口深度不足 · 已覆盖量 / 持仓量</small>
        {view.coverage.map(({ covered, qty, average, rate, feeUsd }, i) => <div key={i} className="cx-exit-maker">
          <div className="cx-exit-line"><span>{labels[i]}</span><b>{covered.toFixed()} / {qty.toFixed()}</b></div>
          <small>预计成交均价 {formatDecimal(average.toFixed(), 12)} {rate.coin} · 覆盖量预计费用 {feeUsd
            ? formatDecimal(feeUsd.toFixed(), 8) + ' USD' : '待核'}</small>
          {feeUsd && <small>{rateLabel(rate)}</small>}
        </div>)}
        <small>两腿分别按可见深度估算，覆盖量相互独立，不能据此确认可配平。本轮收益不作分摊。</small>
      </>}
    </div>;
  }
  const { active, base, makers, spread } = view;
  const assumed = active.rates.some(r => r.source === '假设');
  return <div className="cx-exit-estimate" role="group" aria-label="整仓平仓估算">
    <div className="cx-exit-line">
      <span>{title}</span><strong className={color(active.net)}>{money(active.net)} USD</strong>
    </div>
    <div className="cx-exit-line">
      <small>双腿主动{assumed && ' · 含费率假设'}</small>
      {spread && <small>保本平仓价差 <b>{spreadBps(spread.breakEven)}</b></small>}
    </div>
    <details>
      <summary>整仓明细{makers.length > 0 && '与 Maker 情景'}</summary>
      <div className="cx-exit-line"><span>本轮净额</span><b>{money(base)} USD</b></div>
      <div className="cx-exit-line"><span>盘口影响 · 相对账户标记价</span><b>{money(active.impact)} USD</b></div>
      <div className="cx-exit-line"><span>双腿退出费</span><b>{money(active.totalFee, false)} USD</b></div>
      {active.rates.map((rate, i) => <small key={i}>
        {labels[i]}　{money(active.fees[i], false)} USD · {rateLabel(rate)}
      </small>)}
      <small>预计净收益 = 本轮净额 + 盘口影响 − 退出费。负费为返佣。按普通盘逐档估算，未计未来资金费。盘口 A / B　{clock(view.atA)} / {clock(view.atB)}</small>
      {spread && <small>当前平仓价差 {spreadBps(spread.current)}。按折算后的多腿卖出均价 ÷ 空腿买回均价 − 1 计算，保本点固定空腿买回均价，计入双腿退出费。</small>}
      {makers.map(m => <div className="cx-exit-maker" key={m.index}>
        <div className="cx-exit-line">
          <span>挂 {labels[m.index]}</span><b className={color(m.net)}>{money(m.net)} USD</b>
        </div>
        <small>{rateLabel(m.rates[m.index])} · 盘口影响 {money(m.impact)} · 退出费 {money(m.totalFee, false)} USD</small>
      </div>)}
      {makers.length > 0 && <small>假设多腿挂卖一或空腿挂买一全部成交，对腿按当前深度主动成交。挂单可能不成交。</small>}
      <small>仅供估值。实际委托受批量、限价和滑点约束，条件退出仍按授权参数判断。</small>
    </details>
  </div>;
}
