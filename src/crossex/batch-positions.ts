import { batchBelongsTo, type GenericRepair } from './batch-rules.ts';
import { D, requireOwned } from './guards.ts';
import { conflict, digest, type Book } from './ledger.ts';
import { isGenericFirstOfBatch, isGenericHedgeText } from './order-identity.ts';
import { intentSymbol, openOrderSide, ownedQtyFor, pairKey, resolveMakerLeg, resolvePair } from './pair.ts';
import { positionIdentityFor } from './portfolio-account.ts';
import type { Account, Job, LegSpec, Order } from './types.ts';

export const POSITION_REVIEW = '本批持仓身份已变化或缺失，已停止自动恢复，请人工核对原单与持仓';

function position(account: Account, { symbol }: LegSpec) {
  const row = positionIdentityFor(account, symbol);
  if (row === null) return null;
  if (!row || !/^[1-9]\d{0,39}$/.test(row[0]) || !/^[1-9]\d{12}$/.test(row[1]) ||
      Number(row[1]) > account.at + 1000) return '';
  return digest(JSON.stringify([symbol, row[0], row[1]]));
}

export function batchPositions(account: Account, job: Job, batch: string, binding: string) {
  const pair = resolvePair(job.plan);
  const scope = digest(JSON.stringify([account.uid, binding, job.id, job.validUntil, batch, pairKey(pair),
    job.plan.action, resolveMakerLeg(job.plan)]));
  return { scope, a: position(account, pair.legA), b: position(account, pair.legB) };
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
  book: Book, account: Account, now: number, phase: 'initial' | 'repair' | 'lag', settled?: Order,
) {
  const s = book.state, job = s.job, batch = job?.genericRepair;
  if (!job?.autoResume?.generic || !batch?.first) return;
  if (settled && (job.lastOrders[0]?.text !== settled.text || job.lastOrders[0].id !== settled.id)) {
    throw conflict('核仓时原单或任务已变化，请重新核对');
  }
  const saved = batch.positions;
  const current = batchPositions(account, job, batch.batch, s.bindingVersion);
  const pair = resolvePair(job.plan);
  const stop = (): never => {
    book.update(d => {
      const j = d.job!;
      delete j.autoResume;
      j.status = 'review';
      j.nextAt = null;
      j.updatedAt = now;
      j.message = POSITION_REVIEW;
    });
    throw conflict(POSITION_REVIEW);
  };
  if (!saved || saved.scope !== current.scope || !batchBelongsTo(s, job, batch) || batch.pair !== pairKey(pair)) return stop();
  const next = { ...saved };
  for (const key of ['a', 'b'] as const) {
    const leg = key === 'a' ? pair.legA : pair.legB;
    const held = ownedQtyFor(s, leg.symbol);
    const before = saved[key], actual = current[key];
    if (phase === 'repair' && before !== null && !before) return stop();
    // 只减可以把本组合约清零。仍有同向共享份额时 actual 非空，照常比对全户身份。
    if (actual === null && new D(held).isZero() &&
        (before === null || job.plan.action === 'close' || new D(batch.reduced).gt(0))) continue;
    // 仍是成交前数量的快照只能否决已知仓位，不能用来建立新仓身份。
    if (phase === 'lag') {
      if (before && before !== actual) return stop();
      continue;
    }
    if (before === null && actual !== null && settled && openedHere(settled, leg, batch, held)) {
      const created = Number(positionIdentityFor(account, leg.symbol)?.[1]);
      if ((!actual && phase === 'repair') || account.peerPositionsBySymbol?.[leg.symbol] ||
          !Number.isSafeInteger(settled.at) || created > settled.at || created >= batch.until) return stop();
      next[key] = actual;
      continue;
    }
    // 首轮成交的即时对冲沿用原风控。来源不提供身份时不能授予后续自动补差或回退。
    if (before === '' && phase === 'initial') continue;
    if (!before || before !== actual) return stop();
  }
  if (saved.a !== next.a || saved.b !== next.b) {
    requireOwned(s, account, now);
    return next;
  }
}
