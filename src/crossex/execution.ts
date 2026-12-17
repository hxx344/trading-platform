import { randomUUID } from 'node:crypto';
import { ContractError } from '../contracts.ts';
import { OrderEvidence, OrderRejected } from './client.ts';
import { D, isFlat, matched, requireCurrent, requireLeverageReady, requireOwned, requirePlan } from './guards.ts';
import { rememberEvidence, validateReport, watchEvidence, type privateReads } from './evidence.ts';
import { conflict, emptyEvidence, flat, venues, type Book, type Ledger } from './ledger.ts';
import type { MarketFeed } from './market.ts';
import { checkHedge, pricePlan } from './pricing.ts';
import { executeRpi, recoverRpi } from './rpi.ts';
import type { Account, CrossExClient, Intent, Job, Order, Venue } from './types.ts';

const samePositions = (a: Record<Venue, string>, b: Record<Venue, string>) =>
  venues.every(v => new D(a[v]).eq(b[v]));

export interface Runtime {
  book: Book;
  reads: ReturnType<typeof privateReads>;
  market: MarketFeed;
  client: (guard?: () => void) => CrossExClient;
  now: () => number;
  pause: (ms: number) => Promise<void>;
  cancelMaker: (intent: Intent, orderId: string) => Promise<void>;
  stopping: () => boolean;
  stopMaker?: () => void;
  /** 可选平台级 L205 发单前仲裁检查钩子（仅开仓批次触发，返回可选配额释放回调）。 */
  checkL205BeforeOpen?: (plan: Job['plan'], notionalUsd: number | null) => (() => void) | void;
}

export function transition(state: Ledger, status: Job['status'], message: string, now: number) {
  const job = state.job!;
  job.status = status;
  job.message = message;
  job.updatedAt = now;
  job.nextAt = status === 'running' ? now + job.plan.intervalSec * 1000 : null;
}
export function markRestart(book: Book, now: number) {
  if (book.state.inBatch || book.state.job?.status === 'running') {
    book.update(s => transition(s, s.inBatch ? 'review' : 'paused', '服务已重启，核对后手动继续', now));
  }
}

function recordTerminal(book: Book, order: Order, now: number) {
  book.update(s => {
    const job = s.job!;
    const filled = new D(order.filled);
    s.owned[order.venue] = new D(s.owned[order.venue]).plus(order.side === 'BUY' ? filled : filled.neg()).toFixed();
    job.pending = null;
    Object.assign(s, emptyEvidence());
    s.pendingAt = null;
    job.lastOrders = [order, ...job.lastOrders].slice(0, 20);
    job.updatedAt = now;
    if (order.venue !== 'GATE' && filled.gt(0)) {
      job.done = filled.plus(job.done).toFixed();
      job.batches++;
    }
  }, undefined, order);
}

// Both the normal flow and a restart use this same one-way settlement. Never resubmit on a missing answer.
async function resolvePending(runtime: Runtime, client: CrossExClient): Promise<Order> {
  const { book } = runtime;
  const watch = watchEvidence(book)!;
  for (let i = 0; i < 3; i++) {
    if (i) await runtime.pause(i * 250);
    const order = await client.lookup(watch.intent, watch.orderId, watch).catch(error => {
      if (error instanceof OrderEvidence && !error.unrelated) watch.record([{}]);
      throw error;
    });
    if (!order) continue;
    rememberEvidence(watch, [order]);
    if (order.terminal) {
      await runtime.reads.settle(watch.intent.text, () => {
        validateReport(book, order);
        recordTerminal(book, order, runtime.now());
      });
      return order;
    }
    validateReport(book, order);
  }
  throw conflict('委托结果未确认，请按原编号核对，未重发');
}

async function submit(runtime: Runtime, client: CrossExClient, intent: Intent) {
  const { book, now } = runtime;
  book.update(s => {
    s.inBatch = true;
    s.job!.pending = intent;
    s.job!.updatedAt = now();
    s.pendingAt = s.job!.updatedAt;
    Object.assign(s, emptyEvidence());
    s.job!.message = '核对 ' + intent.venue + ' 委托';
  });
  const watch = watchEvidence(book)!;
  let id: string | undefined;
  try { id = await client.place(intent, watch); }
  catch (error) {
    if (book.blocked || book.state.job?.pending?.text !== intent.text) throw error;
    if (error instanceof OrderRejected) {
      await runtime.reads.settle(intent.text, () => {
        if (book.state.orderEvidence || book.state.pendingId) throw conflict('委托拒绝与已见证据不符，保留原号');
        book.update(s => {
          s.job!.pending = null;
          s.pendingAt = null;
          if (intent.venue === 'GATE' && matched(s.owned, s.job!.plan.short)) s.inBatch = false;
        });
      });
      throw conflict(error.message);
    }
    if (error instanceof OrderEvidence) {
      if (!error.unrelated) watch.record([{}]);
      throw conflict('委托受理回执无法匹配，保留原号');
    }
    // A disconnected POST may already have filled. Its original text is durable.
  }
  if (book.blocked || book.state.job?.pending?.text !== intent.text) {
    throw conflict('受理号与已见委托不符，保留原号');
  }
  if (id && watch.orderId && watch.orderId !== id) {
    watch.record([{ conflict: true }]);
    throw conflict('受理号与已见委托不符，保留原号');
  }
  if (id) watch.record([{ orderId: id }]);
  return resolvePending(runtime, client);
}

export async function verifyReconcile(runtime: Runtime): Promise<(s: Ledger) => void> {
  const { book, now } = runtime;
  const client = runtime.client();
  if (book.state.job?.plan.mode === 'rpi') await recoverRpi(runtime);
  else if (book.state.job?.pending) await resolvePending(runtime, client);
  // Read after lookup, never settle a pending order from a position delta alone.
  const account = await client.account();
  requireCurrent(account, now());
  if (account.uid !== book.state.binding?.uid) throw conflict('账户身份不符');
  requireOwned(book.state, account, now());
  if (!matched(book.state.owned, book.state.job!.plan.short)) throw conflict('存在残腿，请在 CrossEx 核实并人工处理至空仓后再交接');
  return (s: Ledger) => {
    s.inBatch = false;
    if (s.job!.status === 'review') {
      const complete = new D(s.job!.done).eq(s.job!.plan.qty);
      transition(s, complete ? 'completed' : s.job!.stopRequested ? 'stopped' : 'paused', '两腿与委托已核实，未追加委托', now());
    }
  };
}

export async function reconcile(runtime: Runtime) {
  runtime.book.update(await verifyReconcile(runtime));
}

const SETTLEMENT_DELAY = 120_000;

export function absentAfter(state: Ledger) {
  const at = state.pendingAt;
  return state.job?.status === 'review' && state.job.plan.mode !== 'rpi' && state.inBatch && state.job.pending &&
    !state.pendingId && state.pendingFill === '0' && state.orderEvidence === false &&
    at !== null && Number.isSafeInteger(at) ? at + SETTLEMENT_DELAY : null;
}

// The explicit archive path is unavailable if ANY previous lookup saw a live order,
// an exchange ID or fill. Missing public history, network failures and position deltas
// cannot prove a negative. The original job can never be resumed after archival.
export async function verifyMissing({ book, now, client, pause }: Runtime, text: unknown) {
  const { binding, job, pendingAt } = book.state;
  const after = absentAfter(book.state);
  if (!binding || !job?.pending || job.pending.text !== text || !pendingAt || after === null || now() < after) {
    throw conflict('未决原号不符、仍在等待期或已有受理证据，不能归档');
  }
  const intent = job.pending;
  const watch = watchEvidence(book)!;
  const verify = async () => {
    const api = client();
    if (now() < after || now() - pendingAt > 86_400_000) throw conflict('已超出委托查无核实窗口');
    try { await api.proveMissing(intent, pendingAt, watch); }
    catch (error) {
      if (error instanceof OrderEvidence && !error.unrelated) watch.record([{}]);
      throw conflict('无法完整证明原委托未创建，请保留原号并继续核对');
    }
    const account = await api.account(watch);
    if (account.uid === binding.uid) rememberEvidence(watch, account.openOrders);
    requireCurrent(account, now());
    if (account.uid !== binding.uid || !isFlat(account.positions) || account.at < after) {
      throw conflict('须同一专用账户三份合约全部空仓');
    }
    return account.at;
  };
  const first = await verify();
  await pause(3000);
  const second = await verify();
  if (second - first < 3000 || absentAfter(book.state) !== after || now() - pendingAt > 86_400_000) {
    throw conflict('查无证据不完整或已变化');
  }
  const message = '已人工核实并归档未创建委托 ' + intent.text + '，未补发。两次空仓读取 ' + first + ' / ' + second;
  return {
    message,
    change(s: Ledger) {
      const at = now();
      if (!(second <= at && at - second < 6000)) throw conflict('归档前第二次空仓读数已过期，请重新核对');
      if (s.job?.id !== job.id || s.job.pending?.text !== intent.text || s.binding?.uid !== binding.uid ||
        absentAfter(s) !== after || at < after || at - pendingAt > 86_400_000) {
        throw conflict('归档前出现新证据，须再次核实原号');
      }
      s.job!.pending = null;
      s.pendingAt = null;
      s.inBatch = false;
      transition(s, 'stopped', message + (!isFlat(s.owned) ? '。本地仍有已知成交，请单独确认外部全平。' : ''), now());
    },
  };
}

export async function verifyLeverage({ book, now, client, pause }: Runtime, input: Record<string, unknown>) {
  const { leverage, binding, owned } = book.state;
  if (!leverage || !binding || input.pendingRequestId !== leverage.requestId || input.uid !== binding.uid ||
    !Number.isSafeInteger(leverage.requestedAt) || now() - leverage.requestedAt < SETTLEMENT_DELAY) {
    throw conflict('杠杆原号或账户不符，或尚未过 120 秒核实等待期');
  }
  const revision = book.revision;
  if (input.revision !== revision && !(input.revision === undefined && isFlat(owned))) {
    throw conflict('账户、任务或持仓已变化，请重新确认杠杆');
  }
  const { venue, requestedAt, requestId } = leverage;
  const observed = input.observed;
  if (typeof observed !== 'string' || !/^[1-9]\d{0,2}$/.test(observed)) throw conflict('请先核对实际杠杆');
  const verify = async () => {
    const account = await client().account();
    requireLeverageReady(book.state, account, now());
    if (book.revision !== revision || book.state.leverage?.requestId !== requestId || input.positionVersion !== account.positionVersion ||
        account.at < requestedAt + SETTLEMENT_DELAY || !new D(account.leverage[venue]).eq(observed)) {
      throw conflict('实际杠杆已变化，请重新核对');
    }
    return account.at;
  };
  const first = await verify();
  await pause(3000);
  const second = await verify();
  if (second - first < 3000) throw conflict('两次杠杆回读间隔不足');
  return '杠杆请求 ' + requestId + ' 已人工核实，' + venue + ' 当前 ' + observed + ' 倍，未重发。两次回读 ' + first + ' / ' + second;
}

// Delayed position snapshots can be empty immediately after a fill. A regular reconciliation
// never erases ownership. Only an explicit handoff with two independent, flat reads may do so.
export async function verifyHandoff({ book, now, client, pause }: Runtime) {
  const { job, owned, binding } = book.state;
  if (!job || job.pending || job.ioc || job.status === 'running' || isFlat(owned)) throw conflict('请先停止计划并查清全部在途委托');
  const api = client();
  const flatRead = async () => {
    const snapshot = await api.account();
    requireCurrent(snapshot, now());
    if (snapshot.uid !== binding?.uid || !isFlat(snapshot.positions)) throw conflict('尚未核实三个合约全部平仓');
    return snapshot.at;
  };
  if (now() - job.updatedAt < 10_000) throw conflict('成交或任务刚有变化，请等待至少 10 秒再交接');
  const first = await flatRead();
  await pause(3000);
  const second = await flatRead();
  if (second - first < 3000) throw conflict('两次空仓现场间隔不足');
  return (s: Ledger) => {
    s.inBatch = false;
    s.owned = flat();
    transition(s, 'stopped', '已人工确认外部全平，空仓复核时间 ' + first + ' / ' + second, now());
  };
}

async function waitOwned(
  runtime: Runtime,
  before: Record<Venue, string>,
  initialAccount: Account,
  delays: readonly number[],
  deadline: number,
  refreshFresh?: () => Promise<void>,
): Promise<Account> {
  const { book, client, now, pause } = runtime;
  let account = initialAccount;
  let waited = false;
  for (const delay of delays) {
    const current = now();
    const binding = book.state.binding;
    if (!binding || account.uid !== binding.uid || account.openOrders.length > 0
      || current - account.at < 0 || current - account.at >= 6000
      || !samePositions(account.positions, before)
      || samePositions(account.positions, book.state.owned)) {
      break;
    }
    if (current + delay > deadline) break;
    await pause(delay);
    waited = true;
    account = await client().account();
  }
  if (waited && samePositions(account.positions, book.state.owned)) await refreshFresh?.();
  return account;
}

export async function executeBatch(runtime: Runtime) {
  const { book, market, client, now } = runtime;
  const job = book.state.job!;
  const { plan } = job, closing = plan.action === 'close';
  const sameJob = () => book.state.job?.id === job.id && book.state.job.status === 'running';
  const requireWindow = () => {
    if (!Number.isSafeInteger(job.validUntil) || now() >= job.validUntil || now() < job.validUntil - 86_400_000) {
      throw conflict('本次确认已满 24 小时或时钟异常，已暂停。继续执行须重新确认');
    }
  };
  let releaseL205Quota: (() => void) | undefined;
  try {
    requireWindow();
    if (book.state.inBatch || job.pending) throw conflict('上批尚未结清');
    const [snapshot, account] = await Promise.all([market.read(plan.short, true), client().account()]);
    if (!sameJob()) return;
    requireWindow();
    const base = job.startOwned ?? '0';
    requirePlan(book.state, account, plan, now(), job.done, base);
    const price = pricePlan(snapshot, plan, now(), account, job.done, base);
    if (price.waitForSpread) {
      book.update(s => transition(s, 'running', '等待最低价差，下次按间隔复查', now()));
      return;
    }
    if (price.errors.length || !price.gateLimit || !price.shortLimit) throw conflict(price.errors[0] ?? '本批未取得保护价');
    if (!closing && runtime.checkL205BeforeOpen) {
      const est = Number(new D(price.next).times(price.gateLimit).toFixed(2));
      const releaseFn = runtime.checkL205BeforeOpen(plan, Number.isFinite(est) && est > 0 ? est : null);
      if (typeof releaseFn === 'function') releaseL205Quota = releaseFn;
    }
    if (plan.mode === 'rpi') {
      const outcome = await executeRpi(runtime, price, () => {
        requireWindow();
        requirePlan(book.state, account, plan, now(), job.done, base);
        if (!sameJob() || now() >= price.expiresAt) throw conflict('RPI 发送条件失效');
      });
      book.update(s => {
        const current = s.job!;
        s.inBatch = false;
        if (new D(current.done).eq(plan.qty)) transition(s, 'completed', '计划已完成，RPI、IOC 与双腿持仓已核对', now());
        else if (current.status !== 'running') transition(s, current.status, '余单与两腿已核实，不再追加委托', now());
        else transition(s, outcome.pause ? 'paused' : 'running', outcome.message, now());
      });
      return;
    }
    const started = now(), qty = price.next;
    const text = () => 'koru-' + randomUUID();
    const beforeGate = { ...book.state.owned };
    const gate = await submit(runtime, client(() => {
      requireWindow();
      requirePlan(book.state, account, plan, now(), job.done, base);
      if (!sameJob() || now() >= price.expiresAt) throw conflict('首腿发送条件失效');
    }), { venue: 'GATE', side: closing ? 'SELL' : 'BUY', qty, price: price.gateLimit, reduceOnly: closing, text: text() });
    if (new D(gate.filled).isZero()) {
      book.update(s => {
        s.inBatch = false;
        if (s.job!.status === 'running') transition(s, 'paused', 'Gate 限价全成或撤单未成交，已暂停', now());
      });
      return;
    }
    if (!new D(gate.filled).eq(qty)) throw conflict('Gate 全成或撤单异常部分成交，请核对残腿');

    // No new batches after pause/stop. Finish only the exact hedge of this confirmed Gate fill.
    const readShort = () => market.readQuote
      ? market.readQuote(plan.short, { fresh: true, capacity: !closing, funding: false })
      : market.read(plan.short, true);
    const freshAt = now();
    let [fresh, updated] = await Promise.all([readShort(), client().account()]);
    updated = await waitOwned(
      runtime, beforeGate, updated, [250, 500, 750, 1000], started + 8500,
      async () => { if (now() - freshAt > 2000) fresh = await readShort(); },
    );
    const guardHedge = () => {
      requireOwned(book.state, updated, now());
      if (now() - started >= 10_000 || now() < started) throw conflict('首腿成交后已超过即时对冲窗口');
      const errors = checkHedge(fresh, plan, now(), qty, price.shortLimit!, updated);
      if (errors.length) throw conflict(errors[0]);
      if (!closing) {
        if (updated.openBlocked || !new D(updated.leverage[plan.short]).eq(plan.shortLeverage)) throw conflict('空腿账户风险或杠杆已变化');
      }
    };
    guardHedge();
    const beforeHedge = { ...book.state.owned };
    const hedge = await submit(runtime, client(guardHedge),
      { venue: plan.short, side: closing ? 'BUY' : 'SELL', qty, price: price.shortLimit, reduceOnly: closing, text: text() });
    if (!new D(hedge.filled).eq(qty)) throw conflict('对冲腿未足额成交，请核对残腿');
    const postHedge = await waitOwned(
      runtime, beforeHedge, await client().account(), [250, 500, 750], now() + 3000,
    );
    requireOwned(book.state, postHedge, now());
    book.update(s => {
      s.inBatch = false;
      if (new D(s.job!.done).eq(plan.qty)) transition(s, 'completed', '计划已完成，两腿成交与持仓已核对', now());
      else if (s.job!.status === 'running') transition(s, 'running', '本批已核对，等待下一批', now());
      else transition(s, s.job!.status, '在途批次已核对，不再追加委托', now());
    });
  } catch (error) {
    const reason = error instanceof ContractError ? error.message : '账户、盘口或委托暂时无法核实';
    if (book.state.inBatch) book.update(s => transition(s, 'review', reason + '。请核对实际持仓和未决委托', now()));
    else if (sameJob()) book.update(s => transition(s, 'paused', reason, now()));
  } finally {
    if (releaseL205Quota && !book.state.inBatch) {
      try { releaseL205Quota(); } catch { /* best effort */ }
    }
  }
}
