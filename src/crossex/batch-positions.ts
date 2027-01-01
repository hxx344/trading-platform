import { sameBatchScope, type GenericRepair } from './batch-rules.ts';
import { timedReport } from './evidence-facts.ts';
import type { Runtime } from './execution.ts';
import { D, requireOwned } from './guards.ts';
import { conflict, digest, type Book, type Ledger } from './ledger.ts';
import { isGenericFirstOfBatch, isGenericHedgeText } from './order-identity.ts';
import { intentSymbol, openOrderSide, ownedQtyFor, pairKey, resolveMakerLeg, resolvePair } from './pair.ts';
import { positionIdentityFor } from './portfolio-account.ts';
import type { Account, Job, LegSpec, Order, PairConfig } from './types.ts';

export const POSITION_REVIEW = '本批持仓身份已变化或缺失，已停止自动恢复，请人工核对原单与持仓';

function position(account: Account, { symbol }: LegSpec) {
  const row = positionIdentityFor(account, symbol);
  if (row === null) return null;
  if (!row || !/^[1-9]\d{0,39}$/.test(row[0]) || !/^[1-9]\d{12}$/.test(row[1]) ||
      Number(row[1]) > account.at + 1000) return '';
  return digest(JSON.stringify([symbol, row[0], row[1]]));
}

// 代次与全户观察同寿命，不能把上次进程的计数拿到重启后比较。每个账本只留当前一批。
type Observation = { epoch: number; stateEpoch: number; seen: boolean };
const epochs = new WeakMap<Book, { scope: string; a: Observation; b: Observation }>();

function observed(runtime: Runtime, symbol: string): Observation {
  return {
    epoch: runtime.positionEpoch?.(symbol) ?? 0, stateEpoch: runtime.positionStateEpoch?.(symbol) ?? 0,
    seen: runtime.positionSeen?.(symbol) ?? false,
  };
}

function revokePositions(book: Book, now: number, status: 'paused' | 'review') {
  book.update(s => {
    const j = s.job!;
    delete j.autoResume;
    j.status = status;
    j.nextAt = null;
    j.updatedAt = now;
    j.message = POSITION_REVIEW;
  });
}

// 在启动并发读账和取价前固定起点，不能把等待期间的换仓纳入本批授权。
// 第一次有仓读数可能是原持仓，只有读回空仓或已见变动才构成反证。
export function watchFirstPositions(runtime: Runtime, job: Job) {
  const { book } = runtime, binding = book.state.bindingVersion;
  const { legA, legB } = resolvePair(job.plan);
  const start = [legA, legB].map(leg => ({ leg, prior: observed(runtime, leg.symbol) }));
  return (account?: Account) => {
    if (book.state.bindingVersion !== binding || book.state.job?.id !== job.id) return true;
    const latest = runtime.latestAccount?.();
    const changed = start.some(({ leg, prior }) => {
      const current = observed(runtime, leg.symbol);
      if (current.epoch !== prior.epoch || current.stateEpoch !== prior.stateEpoch) return true;
      if (!account) return false;
      const actual = position(account, leg);
      if (actual === null && !prior.seen && current.seen) return true;
      return latest && latest.uid === account.uid && latest.at >= account.at && position(latest, leg) !== actual;
    });
    if (changed) revokePositions(book, runtime.now(), 'paused');
    return changed;
  };
}

export function batchPositions(account: Account, job: Job, batch: string, binding: string, runtime?: Runtime) {
  const pair = resolvePair(job.plan);
  const scope = digest(JSON.stringify([account.uid, binding, job.id, job.validUntil, batch, pairKey(pair),
    job.plan.action, resolveMakerLeg(job.plan)]));
  if (runtime?.positionEpoch || runtime?.positionStateEpoch) epochs.set(runtime.book, {
    scope, a: observed(runtime, pair.legA.symbol), b: observed(runtime, pair.legB.symbol),
  });
  return { scope, a: position(account, pair.legA), b: position(account, pair.legB) };
}

// 仅由已通过 validateReport 的正成交终态在清理原号证据前调用。撤余晚于成交，
// 不能把两者之间新建的仓位追认为本单。只有逐笔完整核清的 1ms 特例才用末笔时钟。
export function recordOpeningTime(s: Ledger, batch: GenericRepair, order: Order, pair: PairConfig) {
  const key = intentSymbol(order) === pair.legA.symbol ? 'a' : 'b';
  if (batch.positions?.[key] !== null ||
      !(isGenericFirstOfBatch(order.text, batch.batch) || isGenericHedgeText(order.text, batch.batch))) return;
  const skew = order.status === 'CANCELLED' && s.pendingUpdate === order.at + 1;
  let earliest = skew ? s.pendingUpdate : order.at;
  for (const [qty, report] of Object.entries(s.pendingPartialAmounts ?? {})) {
    if (qty !== '0' && timedReport(report) && report.firstAt < order.at) earliest = Math.min(earliest, report.firstAt);
  }
  for (const trade of Object.values(s.pendingTrades)) {
    if (trade.at && trade.filled && new D(trade.filled).gt(0)) earliest = Math.min(earliest, trade.at);
  }
  const times = batch.openingAt ??= {};
  times[key] = Math.min(earliest, times[key] ?? earliest);
}

// 迟到逐笔可以收紧已记时间，也能否决缺少 openingAt 的旧批次。它不能建立身份。
function createdAfterFill(s: Ledger, batch: GenericRepair, key: 'a' | 'b', leg: LegSpec, created: number) {
  const at = batch.openingAt?.[key];
  if (at !== undefined && (!Number.isSafeInteger(at) || created > at)) return true;
  const veto = s.hedgeVeto;
  if (!batch.first || veto?.batch !== batch.batch) return false;
  const first = intentSymbol(batch.first) === leg.symbol;
  return Object.entries(veto.trades ?? {}).some(([text, trades]) =>
    (first ? text === batch.first!.text : isGenericHedgeText(text, batch.batch)) &&
    Object.values(trades).some(t => t.at !== undefined && created > t.at && t.filled && new D(t.filled).gt(0)));
}

// 只允许原发送栈用刚结清的开仓单，为期初全户空仓的合约建立一次身份。
// 重启查到原号可以结算数量，但无法证明那之后没有发生同量换仓。
function openedHere(order: Order, leg: LegSpec, batch: GenericRepair, held: string) {
  return order.terminal && !order.reduceOnly && order.side === openOrderSide(leg.side) &&
    order.venue === leg.venue && intentSymbol(order) === leg.symbol && new D(order.filled).gt(0) &&
    new D(held).abs().eq(order.filled) &&
    (isGenericFirstOfBatch(order.text, batch.batch) || isGenericHedgeText(order.text, batch.batch));
}

export function verifyBatchPositions(
  runtime: Runtime, account: Account, phase: 'initial' | 'repair' | 'lag' | 'review', settled?: Order,
) {
  const { book } = runtime, now = runtime.now();
  const s = book.state, job = s.job, batch = job?.genericRepair;
  // 暂停、停止只撤销后续自动恢复。已经成交的首腿仍须核实原仓后才可即时减险。
  if (!job || !batch?.first || (phase === 'repair' && !job.autoResume?.generic)) return;
  if (settled && (job.lastOrders[0]?.text !== settled.text || job.lastOrders[0].id !== settled.id)) {
    throw conflict('核仓时原单或任务已变化，请重新核对');
  }
  const saved = batch.positions;
  const current = batchPositions(account, job, batch.batch, s.bindingVersion);
  const pair = resolvePair(job.plan);
  const stop = (): never => {
    // 人工停止不建立仓位身份，也不能用核验失败覆盖原争议和用户已确认的版本。
    if (phase !== 'review') revokePositions(book, now, 'review');
    throw conflict(POSITION_REVIEW);
  };
  if (phase === 'review' && (!saved?.a || !saved.b)) return stop();
  if (!saved || saved.scope !== current.scope || !sameBatchScope(s, job, batch) || batch.pair !== pairKey(pair) ||
      (job.autoResume && job.autoResume.until !== batch.until)) return stop();
  const previous = epochs.get(book);
  const unseen = { epoch: 0, stateEpoch: 0, seen: false };
  const start = previous?.scope === saved.scope ? { ...previous } : { scope: saved.scope, a: unseen, b: unseen };
  const latest = runtime.latestAccount?.();
  const next = { ...saved };
  for (const key of ['a', 'b'] as const) {
    const leg = key === 'a' ? pair.legA : pair.legB;
    const held = ownedQtyFor(s, leg.symbol);
    const before = saved[key], actual = current[key];
    if (phase === 'repair' && before !== null && !before) return stop();
    // 先返回的异号即使采样更早或同毫秒，也不能被迟到的旧账户覆盖。全户快照只可否决。
    const seen = observed(runtime, leg.symbol), prior = start[key];
    const opening = before === null && job.plan.action === 'open' && !new D(held).isZero() &&
      (phase === 'lag' || (actual !== null && settled && openedHere(settled, leg, batch, held)));
    const closed = before !== null && actual === null && new D(held).isZero() &&
      (job.plan.action === 'close' || new D(batch.reduced).gt(0));
    // 只接受本批已核实的开仓或只减清零。原号相同也不能掩盖仓位在空与非空之间往返。
    if (seen.stateEpoch !== prior.stateEpoch &&
        (!(opening || closed) || seen.stateEpoch !== prior.stateEpoch + 1)) return stop();
    // 仅豁免从全户空仓进入本段时的换号。首报沿用上段号码，也已经固定本段身份。
    if (opening && phase !== 'lag' && runtime.positionSegment) {
      const first = runtime.positionSegment(leg.symbol);
      if (!first?.complete || seen.stateEpoch !== prior.stateEpoch + 1 || first.epoch !== seen.epoch) return stop();
    } else if (seen.epoch !== prior.epoch) return stop();
    if (before === null && !opening && !prior.seen && seen.seen) return stop();
    if (phase !== 'lag' && latest && latest.uid === account.uid && latest.at >= account.at &&
        position(latest, leg) !== actual) return stop();
    const created = Number(positionIdentityFor(account, leg.symbol)?.[1]);
    // 编号缺失时仍保留已知的创建时间反证。
    if (actual !== null && job.plan.action === 'open' && createdAfterFill(s, batch, key, leg, created)) return stop();
    // 只减可以把本组合约清零。仍有同向共享份额时 actual 非空，照常比对全户身份。
    if (closed || (actual === null && before === null && new D(held).isZero())) continue;
    // 仍是成交前数量的快照只能否决已知仓位，不能用来建立新仓身份。
    if (phase === 'lag') {
      if (before && before !== actual) return stop();
      continue;
    }
    if (opening && actual !== null) {
      if (!actual || account.peerPositionsBySymbol?.[leg.symbol] ||
          !Number.isSafeInteger(batch.openingAt?.[key]) || created >= batch.until) return stop();
      next[key] = actual;
      start[key] = seen;
      continue;
    }
    // 首轮成交的即时对冲沿用原风控。来源不提供身份时不能授予后续自动补差或回退。
    if (before === '' && phase === 'initial') continue;
    if (!before || before !== actual) return stop();
  }
  if (saved.a !== next.a || saved.b !== next.b) {
    requireOwned(s, account, now);
    epochs.set(book, start);
    return next;
  }
}
