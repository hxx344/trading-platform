import {
  accountPosFor, closeOrderSide, intentSymbol, isLegacyExecution, isLegacyVenue, openOrderSide,
  ownedSymbolMap, parseSymbolInfo, resolveMakerLeg, resolvePair, resolveRoleSpecs,
} from '../../../src/crossex/pair.ts';
import { isMakerMode, isMarketOrder, MAKER_MODES, type Job, type State } from '../../../src/crossex/types.ts';
import Decimal from '../../../src/vendor/decimal.mjs';

// notice 是服务端最后一条通知，旧账本写作“场所”。只收起完整的杠杆回读成功消息。
export function verifiedLeverageNotice({ notice, pendingLeverage }: Pick<State, 'notice' | 'pendingLeverage'>) {
  if (pendingLeverage || !notice) return false;
  const match = /^(\S+) 杠杆已核实为 ([1-9]\d*(?:\.\d+)?) 倍，其他(?:场所|合约)未调整$/.exec(notice);
  return Boolean(match && (isLegacyVenue(match[1]) || parseSymbolInfo(match[1])));
}

export function taskPercent(done: string, target: string) {
  const pct = new Decimal(done).times(100).div(target);
  if (!pct.isFinite()) return '—';
  if (pct.gt(0) && pct.lt('0.01')) return '<0.01%';
  return pct.toDecimalPlaces(2, Decimal.ROUND_DOWN).toFixed() + '%';
}

export function currentTaskAccount(state: State, now: number) {
  const { account } = state;
  return !state.accountError && account && Number.isSafeInteger(account.at) && now >= account.at && now < account.at + 6000 ? account : null;
}

// 意图先于交易所回报落盘。只有已回号的普通在途单可以折叠核查明细。
export function routineMaker(job: Job, state: State, unavailable: boolean, now: number) {
  const { plan, pending } = job;
  const account = currentTaskAccount(state, now);
  if (unavailable || !account || state.pendingLeverage ||
      job.status !== 'running' || job.stopRequested || job.pendingHedge || job.ioc ||
      state.pendingConflict || state.iocConflict || !state.pendingId || !pending || isMarketOrder(pending) ||
      !isMakerMode(plan.mode) || pending.tif !== MAKER_MODES[plan.mode].tif ||
      (!pending.symbol && !isLegacyVenue(pending.venue))) return false;
  const pair = resolvePair(plan);
  const { makerSpec } = resolveRoleSpecs(pair, resolveMakerLeg(plan));
  const expectedSide = plan.action === 'open' ? openOrderSide(makerSpec.side) : closeOrderSide(makerSpec.side);
  if (pending.venue !== makerSpec.venue || intentSymbol(pending) !== makerSpec.symbol || pending.side !== expectedSide) return false;
  if (state.pendingPositive || state.pendingFill !== '0' || (job.makerFilled ?? '0') !== '0') return false;
  const owned = ownedSymbolMap(state.owned, state.ownedBySymbol);
  if ([pair.legA, pair.legB].some(leg => !new Decimal(owned[leg.symbol] ?? '0').eq(accountPosFor(account, leg.symbol)))) return false;
  if (isLegacyExecution(plan)) {
    return new Decimal(state.owned.GATE).plus(state.owned[plan.short]).isZero() &&
      /^Gate (?:普通 Maker|RPI) (?:批内自动追价)?挂单，按已成交股数对冲$/.test(job.message);
  }
  return true;
}
