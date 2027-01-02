import {
  accountPosFor, closeOrderSide, formatLegShort, intentSymbol, isLegacyExecution, isLegacyVenue, openOrderSide,
  isTradingSymbol, ownedSymbolMap, pairKey, parseSymbolInfo, residualInfoForPair, resolveMakerLeg, resolvePair, resolveRoleSpecs, samePair,
} from '../../../src/crossex/pair.ts';
import {
  iocBatch, isMakerMode, isMarketOrder, LEGACY_VENUES, makerBatch, MAKER_MODES, MAKER_TTL_MS,
  type Intent, type Job, type Order, type PairConfig, type State, type Trade,
} from '../../../src/crossex/types.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { formatDecimal } from './crossex-format.ts';

export const TASK_STATUS = { running: '执行中', paused: '已暂停', review: '待核对', completed: '已完成', stopped: '已停止' };

// 账本保存上次核仓结果。只匹配完整回执，带“（存在残腿）”等后缀的通知仍须告警。
export function reconciledNotice(notice: string | null) {
  return notice === '实仓与账本一致' || notice === '上次核对时实仓与账本一致';
}

export function canVerifyBatchStop(state: Pick<State, 'reviewBatch' | 'reviewBlock'>) {
  return !state.reviewBlock && (state.reviewBatch === 'pepe' || state.reviewBatch === 'precision' || state.reviewBatch === 'pending-close');
}

const reviewBlocks: Record<NonNullable<State['reviewBlock']>, string> = {
  identity: '原仓身份待核。请对照两腿持仓编号、创建和更新时间，同量换仓也须人工复核。',
  amount: '成交金额或均价待核。请导出原单累计额和完整逐笔，按各腿合约单位核算。',
  progress: '分段成交待核。请按原号核对各段累计量、均价、金额及同毫秒内的逐笔记录。',
  conflict: '本批已有明确反证。请导出两腿原单与逐笔明细，保留成交编号和时间，交人工复核。',
  residual: '本组账本存在残腿。请先核对各腿实仓和部分成交，交人工处理差额。',
  orders: '原单证据不全。请核对两腿原号、终态和所有成交明细，补齐记录后重新核对。',
  scope: '任务或账户条件尚未核清。请刷新并检查本批授权、在途委托和其他组合。',
};

export function reviewBatchHint(state: Pick<State, 'reviewBatch' | 'reviewBlock'>) {
  if (canVerifyBatchStop(state)) {
    if (state.reviewBatch === 'pending-close') {
      return '首腿已入账，只减对冲仍待核。请先核对原单、逐笔成交和两腿实仓。复核通过后仅补记原对冲，保留仓位并停止任务，不会重新下单。';
    }
    const reason = state.reviewBatch === 'pepe' ? '本批两腿已记为满成，对冲均价可能被截短。'
      : '本批原单有争议，旧记录可能缺少冲突来源。';
    return reason + '请核对两腿原单、逐笔成交和实仓后选择「核实归属并停止」。通过后保留仓位，不再续批。';
  }
  const detail = state.reviewBlock && Object.hasOwn(reviewBlocks, state.reviewBlock) ? reviewBlocks[state.reviewBlock]
    : '请先核对两腿原单、逐笔成交和实仓。';
  return detail + '未核清前无法停止并保留归属。仍有仓位时请勿确认外部平仓。';
}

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

// client.amount 对交易所数量做过正数校验和 toFixed()，无指数、分组符、前导零或小数尾零。
function positiveFill(value: string) {
  return typeof value === 'string' && value !== '0' && /^(?:0|[1-9]\d{0,29})(?:\.\d{0,35}[1-9])?$/.test(value);
}

// 受理 200 也可能是待核结果。只允许本操作的完整成功回执关闭，未知业务文案保留警示。
export function canDismissReceipt(operation: string, text: string, activePair: PairConfig,
  verified?: import('../../../src/crossex/types.ts').Receipt['verifiedRebalance'], requestId?: string) {
  switch (operation) {
    case 'balance': {
      const match = /^双腿已一键平衡并核实持仓（(?:只减平仓|补齐缺失腿) (\S+?)(?: 股)?）$/.exec(text);
      return !!match && positiveFill(match[1]);
    }
    case 'leverage':
      return text === '已核实两腿均为上限杠杆，无需调整' || text === '已核实当前杠杆，无需调整' ||
        verifiedLeverageNotice({ notice: text, activePair, pendingLeverage: null });
    case 'portfolio':
      return ['已保存配对', '已移除空闲配对', '已更新全户配额', '已暂停全部开仓计划',
        '已核实本组外部平仓，保留其他组归属', '已核实全户空仓并完成交接'].includes(text);
    case 'setup':
      return text === '已核实账户并受理连接变更，请以最新账户读数为准' || text === '已停用专用连接';
    case 'start':
      return text === '已受理，将在每批发送前重新核对';
    case 'control':
      return ['已核对持仓与委托', '已记录人工交接并停止原计划', '已恢复，将重新检查两腿', '当前无待核调仓委托',
        '已核实持仓并停止待核任务，保留已核准归属持仓，可继续调仓、平仓或外部全平交接'].includes(text);
    case 'rebalance-config':
      return ['已关闭自动调仓', '已开启当前持仓的 ADL 自动只减', '已停用 ADL 自动只减，仍监测成交'].includes(text) ||
        /^已开启自动调仓（(?:美股收盘前窗口|每 [1-9]\d* 分钟)，超档保护：(?:减锚腿对齐|安全封顶)）$/.test(text);
    case 'rebalance': {
      if (!requestId || verified?.requestId !== requestId || verified.pairKey !== pairKey(activePair)) return false;
      const ids = verified.orderIds;
      return Array.isArray(ids) && ids.length > 0 && ids.every(id => typeof id === 'string' && !!id.trim()) &&
        new Set(ids).size === ids.length;
    }
    default: return false;
  }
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
const MANUAL_RESUME = '已恢复，将重新检查两腿';

// 本地单调时间用于计时。若系统休眠时它暂停，取本地墙钟多走的时间，回拨也不能延长已观察到的时效。
export function createReadClock(monotonic = () => performance.now(), wall = () => Date.now()) {
  let lastWall = wall(), origin = lastWall - monotonic(), ahead = 0;
  return () => {
    const tick = monotonic(), local = wall();
    // 回拨后重定墙钟起点，否则紧接着休眠时会漏掉经过时间。
    if (local < lastWall) origin = local - tick - ahead;
    lastWall = local;
    ahead = Math.max(ahead, local - origin - tick);
    return Math.floor(tick + ahead);
  };
}

// 同地址订阅和重新挂载共用同一时间轴，接收时刻随快照保存。
export const crossReadClock = createReadClock();

export function currentTaskAccount(state: State, now: number) {
  const { account } = state;
  return !state.accountError && account && Number.isSafeInteger(account.at) && now >= account.at && now < account.at + ACCOUNT_TTL ? account : null;
}

// 只读参考与可执行账户分开。同一合约在另一组合也可能有份额，禁止按单腿或币名复用。
export function currentPortfolioConflict(state: State, key: string, now: number) {
  const view = state.portfolioConflict;
  return state.configured && state.bindingVersion && !state.account && state.accountError &&
    view?.pairKey === key && state.activePair && pairKey(state.activePair) === key &&
    Number.isSafeInteger(view.at) && view.at <= state.now && view.at <= now && now < view.at + ACCOUNT_TTL ? view : null;
}

type AccountWindow = { scope: string; until: number; changing: boolean };

// 只记录本地展示截止时间，不保留账户。连续竞争与切换历史页签都不能续期。
export function accountWindow(previous: AccountWindow | null, state: State, key: string, startedAt: number): AccountWindow {
  const scope = JSON.stringify([state.sessionScope, state.bindingVersion, key]);
  const changing = !state.account && state.accountError === ACCOUNT_CHANGING &&
    (!state.historyError || state.historyError === ACCOUNT_CHANGING);
  const reading = currentTaskAccount(state, state.now) ?? currentPortfolioConflict(state, key, state.now);
  const until = changing
    ? (previous?.scope === scope ? previous.until : startedAt + ACCOUNT_TTL)
    : (reading ? startedAt + ACCOUNT_TTL - (state.now - reading.at) : startedAt);
  return { scope, until, changing };
}

export function sameMaker(a: Intent, b: Intent) {
  try {
    return a.text === b.text && a.venue === b.venue && intentSymbol(a) === intentSymbol(b) &&
      a.side === b.side && a.tif === b.tif && !isMarketOrder(b) && a.reduceOnly === b.reduceOnly &&
      new Decimal(a.qty).gt(0) && new Decimal(a.qty).eq(b.qty) && new Decimal(a.price).gt(0) && new Decimal(a.price).eq(b.price);
  } catch { return false; }
}

function conflictingOrder(state: State, pending: Intent) {
  const related = (row: Trade | Order, id?: string) => {
    if (row.text === pending.text) return true;
    if (id !== state.pendingId) return false;
    if (!row.venue) return true;
    if (row.venue !== pending.venue) return false;
    // parseTrade / parseOrder 仅对旧 KORU 省略合约。客户号不明或其他场所缺合约时仍保留反证。
    if (row.symbol === undefined && isLegacyVenue(row.venue) && row.text && /^[A-Za-z0-9_-]{1,128}$/.test(row.text)) {
      return intentSymbol(row) === intentSymbol(pending);
    }
    return !row.symbol || parseSymbolInfo(row.symbol)?.venue !== row.venue || row.symbol === intentSymbol(pending);
  };
  const inconsistent = (order: Order) => order.id !== state.pendingId || !sameMaker(pending, order) ||
    order.terminal || order.filled !== '0' || order.average != null || order.rejection || order.rejectionCode ||
    (order.status !== 'OPEN' && order.status !== 'NEW');
  // 缺行不表示已撤。近期记录是整户视图，同号的其他合约不能证明本单成交。
  return state.account?.openOrders?.some(inconsistent) ||
    state.trades?.some(trade => related(trade, trade.orderId)) ||
    state.orders?.some(order => related(order, order.id) && inconsistent(order)) ||
    state.job?.lastOrders?.some(order => related(order, order.id));
}

// 通用首腿落盘时不改上一批 message。用最新终态原单还原原句，不能从“等待下一批”后缀推断成交或撤单。
function priorBatchProgress(job: Job) {
  const { pending, message, plan } = job;
  if (!pending?.text || !message?.endsWith('，等待下一批')) return false;
  const next = makerBatch(pending.text, pending.tif);
  const last = job.lastOrders?.[0];
  if (next?.prefix !== 'cx' || !last || (job.genericRepair && job.genericRepair.batch !== next.id)) return false;
  const { makerSpec, hedgeSpec } = resolveRoleSpecs(resolvePair(plan), resolveMakerLeg(plan));
  const firstLabel = formatLegShort(makerSpec);
  const cancelled = message === firstLabel + ' 未成交（CANCELLED），等待下一批';
  const first = cancelled ? last : job.lastOrders[1];
  const prior = first?.text && makerBatch(first.text, first.tif);
  if (!prior || prior.prefix !== 'cx' || prior.mode !== next.mode || prior.id === next.id ||
      !first.id || !first.terminal || first.rejection || first.rejectionCode || first.reduceOnly !== pending.reduceOnly ||
      first.venue !== makerSpec.venue || first.side !== pending.side || isMarketOrder(first) ||
      (!first.symbol && !isLegacyVenue(first.venue)) || intentSymbol(first) !== makerSpec.symbol) return false;
  if (cancelled) return first.status === 'CANCELLED' && first.makerZero === 'cancel' && first.filled === '0' && first.average === null;
  const hedgeSide = plan.action === 'open' ? openOrderSide(hedgeSpec.side) : closeOrderSide(hedgeSpec.side);
  return job.batches > 0 && positiveFill(first.filled) && positiveFill(first.qty) &&
    (first.status === 'FILLED' ? first.filled === first.qty :
      first.status === 'CANCELLED' && new Decimal(first.filled).lte(first.qty)) &&
    !!last.id && last.terminal && !last.rejection && !last.rejectionCode && last.status === 'FILLED' &&
    last.tif === 'IOC' && last.text?.startsWith('cx-i-') && iocBatch(last.text) === prior.id &&
    last.venue === hedgeSpec.venue && last.side === hedgeSide && last.reduceOnly === pending.reduceOnly &&
    (!!last.symbol || isLegacyVenue(last.venue)) && intentSymbol(last) === hedgeSpec.symbol &&
    positiveFill(last.filled) && last.filled === last.qty &&
    message === `本批已完成（${firstLabel} ${first.filled} / ${formatLegShort(hedgeSpec)} ${last.filled}），等待下一批`;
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
  if (!isLegacyExecution(job.plan) && job.message && (taskMessage(job, true) || taskMessage(peer, true))) return false;
  if (job.message === MANUAL_RESUME) {
    // 通用首腿提交不改恢复文案。必须有本批活动委托，不能把未见成交或仅有意图当作正常挂单。
    const batch = makerBatch(pending.text, pending.tif);
    const [open] = state.account.openOrders ?? [];
    if (!state.configured || !state.bindingVersion || (state.conflictUid && state.conflictUid !== state.account.uid) ||
        !state.historyLoaded || !Array.isArray(state.orders) || !Array.isArray(state.trades) || batch?.prefix !== 'cx' ||
        !open || state.account.openOrders.length !== 1 || open.terminal !== false || open.average !== null ||
        open.executedAmount !== undefined || !Number.isSafeInteger(open.at) || open.at < job.updatedAt - 1000 || open.at > state.now + 1000 ||
        [job, peer].some(({ genericRepair: r }) => r && (r.batch !== batch.id || r.binding !== state.bindingVersion ||
          r.pair !== key || r.until !== job.validUntil || r.pendingReduction || r.hedged !== '0' || r.reduced !== '0'))) return false;
  }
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
  if (job.message === MANUAL_RESUME && !state.portfolio) return false;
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
  if (routine && (isLegacyExecution(job.plan) || job.message === MANUAL_RESUME || job.message === '等待首批检查' ||
      job.message === '盘口变化，已核清撤单，等待重挂' || priorBatchProgress(job))) return null;
  return job.message;
}
