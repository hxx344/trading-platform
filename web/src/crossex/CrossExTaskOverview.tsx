import {
  accountPosFor, baseCoinOf, intentSymbol, isLegacyExecution, isLegacyKoruPair, isLegacyVenue,
  ownedSymbolMap, pairKey, quoteCoinOf, resolveMakerLeg, resolvePair, resolveRoleSpecs, usesAnyMarketHedge,
} from '../../../src/crossex/pair.ts';
import {
  isJobFok, isMakerMode, isMarketOrder, MAKER_MODES, type Intent, type Job, type State,
} from '../../../src/crossex/types.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { formatDecimal, sizeLabel, VENUE } from './crossex-form.ts';
import { currentTaskAccount, taskPercent, taskQuantity } from './crossex-display.ts';
import { openingMarginFor } from './OpeningMargin.tsx';
import { VenueMark } from './VenueMark.tsx';
import type { CrossExVM } from './use-crossex.ts';

function orderFor(order: Intent | null | undefined, symbol: string) {
  return order && (order.symbol || isLegacyVenue(order.venue)) && intentSymbol(order) === symbol ? order : null;
}

function legAction(order: Intent | null, job: Job, planned: string, hedgeLeg: boolean) {
  if (!order) return job.pendingHedge && hedgeLeg ? 'FOK 补对冲' : planned;
  if (isMarketOrder(order)) return '市价对冲';
  if (order.tif === 'FOK' || isJobFok(job.plan.mode, order)) return '限价 FOK';
  if (order.tif === 'IOC') return 'IOC 对冲';
  if (order.tif === 'POC') return MAKER_MODES.maker.label;
  if (order.tif === 'RPI') return MAKER_MODES.rpi.label;
  return '委托类型待核';
}

function position(value: string | undefined) {
  if (value == null) return '—';
  const n = new Decimal(value);
  return <strong className={n.isZero() ? undefined : n.gt(0) ? 'cx-up' : 'cx-down'}>{formatDecimal(value, n.dp(), { signed: true })}</strong>;
}

export function CrossExTaskOverview({ job, state, vm, routine }: {
  job: Job; state: State; vm: CrossExVM; routine: boolean;
}) {
  const { plan, pending, ioc } = job;
  const pair = resolvePair(plan);
  const legacy = isLegacyExecution(plan);
  const maker = isMakerMode(plan.mode) ? MAKER_MODES[plan.mode].label : null;
  const { makerSpec } = resolveRoleSpecs(pair, resolveMakerLeg(plan));
  const base = baseCoinOf(pair.legA.symbol) ?? pair.legA.symbol;
  const unit = sizeLabel(base);
  const opening = plan.action === 'open';
  const margin = openingMarginFor(plan, state, vm);
  const owned = ownedSymbolMap(state.owned, state.ownedBySymbol);
  const other = plan.short === 'OKX' ? 'BINANCE' : 'OKX';
  const net = legacy ? new Decimal(state.owned.GATE).plus(state.owned[plan.short]) : null;
  const stale = vm.unavailable || !currentTaskAccount(state, vm.now);
  const whole = vm.portfolioConflict?.pairKey === pairKey(pair) ? vm.portfolioConflict : null;
  const pendingExposure = pending || ioc || job.status === 'review' || stale;
  const percent = taskPercent(job.done, plan.qty);
  return <div className="cx-overview" role="group" aria-label={opening ? '预计占用保证金' : '平仓进度'}>
    <div className="cx-task-stats">
      <div className="cx-task-done">
        <div className="cx-task-quantity">
          <span>{legacy ? '已配对' : '主腿已成交'}</span>{' '}
          <strong>{taskQuantity(job.done)}</strong>{' / '}{taskQuantity(plan.qty)} {unit}
          {opening && job.startOwned && !new Decimal(job.startOwned).isZero() ? '（起仓 ' + taskQuantity(job.startOwned) + ' ' + unit + '）' : ''}
        </div>
        <span className="cx-percent">{percent.label}</span>
        <progress aria-label={legacy ? '双腿成交进度' : '主腿成交进度'} aria-valuetext={percent.label} value={percent.value} max={100} />
      </div>
      {net ? <div className="cx-task-stat">
        <span>已入账净敞口</span>
        <div><strong className={net.isZero() ? undefined : 'cx-warn'}>{formatDecimal(net.toFixed(), 8, { signed: true })}</strong> 股
          {pendingExposure && !routine && <small>实际敞口待核</small>}
        </div>
      </div> : <div className="cx-task-stat">
        <span>目标{pair.ratioMode === 'notional' ? '名义' : '数量'}配比</span>
        <div><strong>1:{pair.ratio}</strong>{pendingExposure && !routine && <small>实际敞口待核</small>}</div>
      </div>}
      {opening && <div className="cx-task-stat" title="按整笔开仓计划估算，不含已有持仓，不扣除已配对部分">
        <span>整笔预计新增保证金</span>
        <div><b>{margin ? <>{formatDecimal(margin.total, 2)} <small>{margin.unit}</small></> : '—'}</b></div>
      </div>}
    </div>
    <div className="cx-legs">
      {[pair.legA, pair.legB].map((leg, index) => {
        const isMaker = maker && makerSpec.symbol === leg.symbol;
        const planned = !maker ? 'FOK' : isMaker ? maker : usesAnyMarketHedge(plan) ? '市价对冲' : 'IOC 对冲';
        const long = leg.side === 'LONG';
        const legBase = baseCoinOf(leg.symbol) ?? leg.symbol;
        const legUnit = sizeLabel(legBase);
        const priceUnit = quoteCoinOf(leg.symbol) ?? '';
        const order = orderFor(pending, leg.symbol) ?? orderFor(ioc, leg.symbol);
        const actual = state.account && accountPosFor(state.account, leg.symbol);
        const booked = owned[leg.symbol] ?? '0';
        const mismatch = actual != null && !new Decimal(actual).eq(booked);
        const samePosition = actual != null && !mismatch && (routine || (!pendingExposure && !state.autoRecovering));
        const contract = isLegacyKoruPair(pair) ? '' : legBase + '/' + priceUnit;
        return <section key={leg.symbol} className="cx-leg" aria-label={leg.symbol}>
          <div className="cx-leg-heading">
            <VenueMark venue={leg.venue} /><h3>{VENUE[leg.venue]} {contract}</h3>
            <span className={long ? 'cx-up' : 'cx-down'}>{long ? '做多' : '做空'}</span>
            <span className="cx-leg-action">{legAction(order, job, planned, index === 1)}</span>
          </div>
          {order ? <div className="cx-leg-order">
            <span className={routine ? 'cx-resting' : 'cx-warn'}>{routine ? '挂单在途' : '委托待核'}</span>
            <span>{order.side === 'BUY' ? '买入' : '卖出'} {taskQuantity(order.qty)} {legUnit}</span>
            <span>{isMarketOrder(order) ? '市价（无保护限价）' : '@ ' + order.price + ' ' + priceUnit}</span>
          </div> : routine ? <div className="cx-leg-order">
            等待挂单成交
          </div> : null}
          <dl className="cx-leg-values">
            <div><dt>{samePosition ? '本模块 = 实仓' : '本模块'}</dt><dd>{position(booked)} {legUnit}</dd></div>
            {whole ? <div><dt>全户实仓</dt><dd>{position(index ? whole.qtyB : whole.qtyA)} {legUnit}
              <small className="cx-warn">未分仓</small></dd></div>
            : !samePosition && <div><dt>{stale && actual != null ? '上次实仓' : '实仓'}</dt><dd>{position(actual ?? undefined)} {legUnit}
              {mismatch && <small className="cx-warn">与本模块不一致</small>}</dd></div>}
            {opening && <div><dt>预计保证金</dt><dd><b>{formatDecimal(index === 0 ? margin?.legA : margin?.legB, 2)}</b> {margin?.unit}</dd></div>}
          </dl>
        </section>;
      })}
    </div>
    {isLegacyKoruPair(pair) && (!new Decimal(state.owned[other]).isZero() || !state.account ||
      state.account.positions[other] == null || !new Decimal(state.account.positions[other]).isZero()) && <div className="cx-warn">
      {VENUE[other]} KORU 本模块 {state.owned[other]} / {stale ? '上次实仓' : '实仓'} {state.account?.positions[other] ?? '—'} 股，未计入当前两腿。
    </div>}
  </div>;
}
