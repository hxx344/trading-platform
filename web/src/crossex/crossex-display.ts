import {
  accountPosFor, closeOrderSide, intentSymbol, isLegacyExecution, isLegacyVenue, openOrderSide,
  isTradingSymbol, ownedSymbolMap, pairKey, parseSymbolInfo, residualInfoForPair, resolveMakerLeg, resolvePair, resolveRoleSpecs, samePair,
} from '../../../src/crossex/pair.ts';
import {
  isMakerMode, isMarketOrder, LEGACY_VENUES, MAKER_MODES, MAKER_TTL_MS,
  type Intent, type Job, type Order, type PairConfig, type State, type Trade,
} from '../../../src/crossex/types.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { formatDecimal } from './crossex-format.ts';

export const TASK_STATUS = { running: '执行中', paused: '已暂停', review: '待核对', completed: '已完成', stopped: '已停止' };

const ProgressDecimal = Decimal.clone({ precision: 64 });

// pair-leverage-command 只在两个目标均已回读时按 A、B 顺序生成此句。带后缀的风险提示不得折叠。
export function pairLeverageReceipt(notice: string | null, pair?: PairConfig) {
  if (!notice) return false;
  const match = /^两腿杠杆已核实，(\S+) [1-9]\d{0,2}×，(\S+) [1-9]\d{0,2}×$/.exec(notice);
  if (!match || match[1] === match[2]) return false;
  const a = parseSymbolInfo(match[1]), b = parseSymbolInfo(match[2]);
  return !!a && !!b && isTradingSymbol(a.venue, a.symbol) && isTradingSymbol(b.venue, b.symbol) &&
    (!pair || (a.symbol === pair.legA.symbol && b.symbol === pair.legB.symbol));
}

// notice 是服务端最后一条通知，旧账本写作“场所”。只收起完整的杠杆回读成功消息。
export function verifiedLeverageNotice({ notice, pendingLeverage, activePair }: Pick<State, 'notice' | 'pendingLeverage' | 'activePair'>) {
  if (pendingLeverage || !notice) return false;
  if (pairLeverageReceipt(notice, activePair)) return true;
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

const ACCOUNT_TTL = 6000;
const ACCOUNT_CHANGING = '任务或账户正在变化，等待最新现场';

export function currentTaskAccount(state: State, now: number) {
  const { account } = state;
  return !state.accountError && account && Number.isSafeInteger(account.at) && now >= account.at && now < account.at + ACCOUNT_TTL ? account : null;
}

type AccountWindow = { scope: string; until: number; changing: boolean };

// 只记录本地展示截止时间，不保留账户。连续竞争与切换历史页签都不能续期。
export function accountWindow(previous: AccountWindow | null, state: State, key: string, receivedAt: number): AccountWindow {
  const scope = JSON.stringify([state.sessionScope, state.bindingVersion, key]);
  const changing = !state.account && state.accountError === ACCOUNT_CHANGING &&
    (!state.historyError || state.historyError === ACCOUNT_CHANGING);
  const account = currentTaskAccount(state, state.now);
  const until = changing
    ? (previous?.scope === scope ? previous.until : receivedAt + ACCOUNT_TTL)
    : (account ? receivedAt + ACCOUNT_TTL - (state.now - account.at) : receivedAt);
  return { scope, until, changing };
}

function sameMaker(a: Intent, b: Intent) {
  try {
    return a.text === b.text && a.venue === b.venue && intentSymbol(a) === intentSymbol(b) &&
      a.side === b.side && a.tif === b.tif && !isMarketOrder(b) && a.reduceOnly === b.reduceOnly &&
      new Decimal(a.qty).gt(0) && new Decimal(a.qty).eq(b.qty) && new Decimal(a.price).gt(0) && new Decimal(a.price).eq(b.price);
  } catch { return false; }
}

function conflictingOrder(state: State, pending: Intent) {
  const related = (row: Trade | Order, id?: string) => row.text === pending.text ||
    (id === state.pendingId && row.venue === pending.venue && (!row.symbol || row.symbol === intentSymbol(pending)));
  const inconsistent = (order: Order) => order.id !== state.pendingId || !sameMaker(pending, order) ||
    order.terminal || order.filled !== '0' || (order.status !== 'OPEN' && order.status !== 'NEW');
  // 缺行不表示已撤。近期记录是整户视图，同号的其他合约不能证明本单成交。
  return state.account?.openOrders?.some(inconsistent) ||
    state.trades?.some(trade => related(trade, trade.orderId)) ||
    state.orders?.some(order => related(order, order.id) && inconsistent(order));
}

// 整户行与当前任务可能取自不同版本。只有同组同原号才能使用当前视图的回号和零成交下限。
function matchesMakerRow(state: State, job: Job, pair: PairConfig, pending: Intent) {
  const key = pairKey(pair);
  const row = state.portfolio?.pairs.find(r => r.key === key);
  const peer = row?.job;
  if (!state.activePair || !samePair(pair, state.activePair) || (state.ownedPair && !samePair(pair, state.ownedPair)) ||
      !Number.isSafeInteger(state.revision) || state.revision < 0 || !state.account?.uid ||
      state.pendingPositive !== false || state.pendingConflict !== false || pending.reduceOnly !== (job.plan.action === 'close') ||
      !row || !samePair(pair, row.pair) || row.revision !== state.revision || !row.pending || row.residual || row.pendingLeverage ||
      !peer?.pending || !peer.id || peer.id !== job.id || peer.status !== 'running' || peer.stopRequested || peer.ioc ||
      peer.pendingHedge || peer.hedgeCheck || peer.updatedAt !== job.updatedAt || peer.validUntil !== job.validUntil ||
      peer.message !== job.message || peer.makerFilled !== job.makerFilled || peer.genericRepair?.first || peer.autoResume?.checkingConflict ||
      !samePair(pair, resolvePair(peer.plan)) || peer.plan.mode !== job.plan.mode || peer.plan.action !== job.plan.action ||
      resolveMakerLeg(peer.plan) !== resolveMakerLeg(job.plan) || !sameMaker(pending, peer.pending)) return false;
  const owned = ownedSymbolMap(state.owned, state.ownedBySymbol);
  if ((pair.ratioMode === 'qty' && residualInfoForPair(owned, pair).kind !== 'matched') ||
      !new Decimal(row.ownedA).eq(owned[pair.legA.symbol] ?? '0') ||
      !new Decimal(row.ownedB).eq(owned[pair.legB.symbol] ?? '0')) return false;
  if (!isLegacyExecution(job.plan) && job.message && taskMessage(job, true)) return false;
  return [row.notice, state.notice].every(notice =>
    !notice || verifiedLeverageNotice({ notice, activePair: pair, pendingLeverage: state.pendingLeverage }));
}

// 意图先于交易所回报落盘。只有已回号的普通在途单可以折叠核查明细。
export function routineMaker(job: Job, state: State, unavailable: boolean, now: number) {
  const { plan, pending } = job;
  const account = currentTaskAccount(state, now);
  const ttl = isLegacyExecution(plan) ? MAKER_TTL_MS : Math.min(MAKER_TTL_MS, (plan.korea?.maxNakedSec ?? 45) * 1000);
  if (unavailable || !account || state.pendingLeverage || state.autoRecovering || job.genericRepair?.first ||
      job.hedgeCheck || job.autoResume?.checkingConflict || job.genericRepair?.pendingReduction ||
      (job.genericRepair?.hedged ?? '0') !== '0' || (job.genericRepair?.reduced ?? '0') !== '0' ||
      state.rebalance?.pending || (state.adl?.incident && state.adl.incident.status !== 'done') ||
      state.historyError || state.iocPositive || state.iocId || (state.iocFill ?? '0') !== '0' ||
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
  if (!pending.text || state.pendingPositive || state.pendingFill !== '0' || (job.makerFilled ?? '0') !== '0') return false;
  if (state.portfolio && !matchesMakerRow(state, job, pair, pending)) return false;
  if (conflictingOrder(state, pending)) return false;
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
