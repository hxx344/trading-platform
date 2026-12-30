import {
  accountPosFor, closeOrderSide, intentSymbol, isLegacyExecution, isLegacyVenue, openOrderSide,
  ownedSymbolMap, parseSymbolInfo, resolveMakerLeg, resolvePair, resolveRoleSpecs,
} from '../../../src/crossex/pair.ts';
import { isMakerMode, isMarketOrder, LEGACY_VENUES, MAKER_MODES, MAKER_TTL_MS, type Job, type State } from '../../../src/crossex/types.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { formatDecimal } from './crossex-form.ts';

export const TASK_STATUS = { running: '执行中', paused: '已暂停', review: '待核对', completed: '已完成', stopped: '已停止' };

const ProgressDecimal = Decimal.clone({ precision: 64 });

// notice 是服务端最后一条通知，旧账本写作“场所”。只收起完整的杠杆回读成功消息。
export function verifiedLeverageNotice({ notice, pendingLeverage }: Pick<State, 'notice' | 'pendingLeverage'>) {
  if (pendingLeverage || !notice) return false;
  const match = /^(\S+) 杠杆已核实为 ([1-9]\d*(?:\.\d+)?) 倍，其他(?:场所|合约)未调整$/.exec(notice);
  return Boolean(match && (isLegacyVenue(match[1]) || parseSymbolInfo(match[1])));
}

// 数量只加千分位，不能把未完成的进度四舍五入成已完成。
export function taskQuantity(value: string) {
  return formatDecimal(value, new Decimal(value).dp());
}

export function taskPercent(done: string, target: string) {
  const pct = new ProgressDecimal(done).times(100).div(target);
  if (!pct.isFinite()) return { label: '—', value: undefined };
  if (pct.gt(0) && pct.lt('0.01')) return { label: '<0.01%', value: pct.toNumber() };
  const truncated = pct.toDecimalPlaces(2, Decimal.ROUND_DOWN);
  return { label: truncated.toFixed() + '%', value: truncated.toNumber() };
}

export function currentTaskAccount(state: State, now: number) {
  const { account } = state;
  return !state.accountError && account && Number.isSafeInteger(account.at) && now >= account.at && now < account.at + 6000 ? account : null;
}

// 意图先于交易所回报落盘。只有已回号的普通在途单可以折叠核查明细。
export function routineMaker(job: Job, state: State, unavailable: boolean, now: number) {
  const { plan, pending } = job;
  const account = currentTaskAccount(state, now);
  const ttl = isLegacyExecution(plan) ? MAKER_TTL_MS : Math.min(MAKER_TTL_MS, (plan.korea?.maxNakedSec ?? 45) * 1000);
  if (unavailable || !account || state.pendingLeverage || state.autoRecovering || job.genericRepair?.first ||
      !Number.isSafeInteger(job.validUntil) || now >= job.validUntil ||
      !Number.isSafeInteger(job.updatedAt) || now < job.updatedAt || now >= job.updatedAt + ttl ||
      job.status !== 'running' || job.stopRequested || job.pendingHedge || job.ioc ||
      state.pendingConflict || state.iocConflict || !state.pendingId || !pending || isMarketOrder(pending) ||
      !isMakerMode(plan.mode) || pending.tif !== MAKER_MODES[plan.mode].tif ||
      (!pending.symbol && !isLegacyVenue(pending.venue))) return false;
  const pair = resolvePair(plan);
  const { makerSpec } = resolveRoleSpecs(pair, resolveMakerLeg(plan));
  const expectedSide = plan.action === 'open' ? openOrderSide(makerSpec.side) : closeOrderSide(makerSpec.side);
  if (pending.venue !== makerSpec.venue || intentSymbol(pending) !== makerSpec.symbol || pending.side !== expectedSide) return false;
  if (state.pendingPositive || state.pendingFill !== '0' || (job.makerFilled ?? '0') !== '0') return false;
  if (LEGACY_VENUES.some(venue => account.positions[venue] == null ||
      !new Decimal(account.positions[venue]).eq(state.owned[venue]))) return false;
  const owned = ownedSymbolMap(state.owned, state.ownedBySymbol);
  const symbols = new Set([...Object.keys(owned), ...Object.keys(account.positionsBySymbol ?? {})]);
  for (const symbol of symbols) {
    if (!new Decimal(owned[symbol] ?? '0').eq(accountPosFor(account, symbol))) return false;
  }
  if (isLegacyExecution(plan)) {
    return new Decimal(state.owned.GATE).plus(state.owned[plan.short]).isZero() &&
      /^Gate (?:普通 Maker|RPI) (?:批内自动追价)?挂单，按已成交股数对冲$/.test(job.message);
  }
  return true;
}

// 通用挂单回号后，上一轮的等待文案可能还没刷新。只把确定过时的原文留在任务记录。
export function taskMessage(job: Job, routine: boolean) {
  if (routine && (isLegacyExecution(job.plan) || job.message === '等待首批检查' ||
      job.message === '盘口变化，已核清撤单，等待重挂')) return null;
  return job.message;
}
