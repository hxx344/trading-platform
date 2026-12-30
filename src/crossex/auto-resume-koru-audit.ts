import { MAX_CLOSE_RESTORES } from './auto-resume-policy.ts';
import { completeOpenOrderList, makerBase, ReadFailure, readVeto, TerminalOpenOrdersError, tightenAccountAvailable } from './client.ts';
import { accountWithKoruVeto } from './evidence.ts';
import type { Runtime } from './execution.ts';
import { D } from './guards.ts';
import { conflict, venues, type Book, type Ledger } from './ledger.ts';
import { checkAssetFeed, closePositionId, limitIdleBalance, validIdentity } from './maker-state.ts';
import { closeRestoreGrant, pairKey, resolvePair } from './pair.ts';
import { makerBatch, type Account, type CrossExClient, type Plan } from './types.ts';

// Recovery runs in review/paused, outside the running batch's openReadCheck.
// Capture the exact account read and private stream before starting either GET.
export function hedgeAudit(runtime: Runtime, checkLock: () => void) {
  const { book, now, link } = runtime;
  const { job, bindingVersion, binding, owned, ownedBySymbol } = book.state;
  if (!job || !binding) throw conflict('自动补齐时任务或专户已变化');
  const { plan, id, lastOrders } = job;
  let revision = book.revision;
  const close = closeRestoreGrant(job, bindingVersion);
  // 在读账户前写下标志，结束时只承认自己的这一次落盘。读中断、鉴权失败、
  // 挂单列表异常等统一禁买六秒，不依赖私有连接或某个 GET 的错误类型。
  function trackCloseRead(start: boolean, account?: Account) {
    const s = book.state;
    if (!close || s.bindingVersion !== bindingVersion || s.binding?.uid !== binding!.uid || s.job?.id !== id ||
        closeRestoreGrant(s.job, bindingVersion)?.until !== close.until) return;
    const before = book.revision, at = now();
    book.update(draft => {
      const grant = draft.job!.autoResume!.restoreClose!;
      const add = (value: string) => {
        const limits = (grant.limits ?? []).filter(l => l.at > at || (at - l.at < 6000 && new D(l.value).lt(value)));
        grant.limits = [...limits, { value, at }];
      };
      if (start) {
        if (grant.reading) add('0');
        grant.reading = true;
      } else {
        delete grant.reading;
        add(account && account.uid === binding!.uid && !account.openBlocked && !makerBase(account)?.assetIssue
          ? account.available : '0');
      }
    });
    if (before === revision && book.revision === before + 1) revision = book.revision;
  }
  const readFeed = () => plan.action === 'close' ? link?.closeFeed : link?.assetFeed;
  const feed = readFeed(), version = feed?.version;
  function current(a: Account) {
    checkLock();
    if (!link || !feed || runtime.link !== link || readFeed() !== feed || !link.ws.alive ||
        link.job !== id || link.binding !== bindingVersion || link.ws.uid !== binding?.uid || a.uid !== binding?.uid ||
        book.state.bindingVersion !== bindingVersion || book.state.job?.id !== id) {
      throw conflict('自动补齐时任务、连接或专户身份已变化');
    }
    if (link.idleAssetIssue) throw conflict(link.idleAssetIssue.reason);
    if (link.version !== (link.verified?.version ?? 0) || feed.version !== version) throw conflict('自动补齐时专户推送已变化，请重新核实');
    const meta = makerBase(a);
    if (!meta?.auditMaker || !completeOpenOrderList(a.openOrders)) throw conflict('自动补齐时缺少完整的逐币审计或挂单列表');
    if (meta.assetIssue) throw conflict(meta.assetIssue.reason);
    return { meta, link, feed };
  }
  return {
    expected: { owned, ownedBySymbol, plan, ...(plan.action === 'close' && { closeAudit: 'restore' as const }) },
    trackCloseRead,
    // 读取期间的反证先交给同一授权。盘口失败、并发推送或持仓 GET 失败都不能丢失额度。
    remember(value: { available?: string; assetIssue?: { reason: string; retryable: boolean } }) {
      if (!link || runtime.link !== link || link.job !== id || link.binding !== bindingVersion ||
          book.state.job?.id !== id || book.state.bindingVersion !== bindingVersion) return;
      const at = now();
      // 保留仍在六秒内且未被更新的更低读数覆盖的样本，旧低额过期时不能丢掉次低额。
      const available = value.available;
      const samples = (link.repairLimits ?? []).filter(s => at - s.at < 6000 &&
        (available === undefined || new D(s.value).lt(available)));
      if (available !== undefined) samples.push({ value: available, at });
      link.repairLimits = samples;
      const lowest = samples[0];
      if (lowest) limitIdleBalance(link, lowest.value, lowest.at, at);
      if (value.assetIssue && !value.assetIssue.retryable) link.idleAssetIssue ??= { ...value.assetIssue, at };
    },
    verify(a: Account) {
      if (book.revision !== revision) throw conflict('自动补齐核仓期间账本已变化');
      const { meta, link } = current(a);
      for (const v of venues) {
        if (new D(a.positions[v]).isZero()) continue;
        const prior = link.verified?.positions[v];
        if (!validIdentity(a, v) || prior?.some((id, i) => id !== meta.positions[v]?.[i])) {
          throw conflict(v + ' 持仓编号或创建时间缺失或变化');
        }
        // 重启可能只剩部分成交后的撤余回执。取同场所正成交的最晚证据，旧批缓存不能替代它。
        const source = close && job!.autoResume?.koruBasis;
        const filledAt = Math.max(link.recent?.fillTimes?.[v] ?? 0, (v === 'GATE' ? source?.gateAt : source?.shortAt) ?? 0, ...lastOrders
          .filter(o => o.venue === v && new D(o.filled).gt(0)).map(o => {
            if (source?.gateAt && source.text === o.text && source.id === o.id && source.filled === o.filled) return source.gateAt;
            const credit = link.recent?.increments?.get(o.text);
            return credit?.id === o.id && new D(credit.filled).eq(o.filled) ? credit.at : o.at;
          }));
        if (filledAt && meta.positionUpdates[v]! < filledAt) throw conflict(v + ' 持仓更新时间早于已确认成交');
      }
      if (!new D(a.leverage.GATE).eq(plan.gateLeverage)) throw conflict('挂单腿实际杠杆已变化');
      // 读取完成后统一按一个时点裁决。第一条限制在等盘口期间过期时，次低额仍独立有效。
      const at = now();
      const grant = close && closeRestoreGrant(book.state.job!, bindingVersion);
      if (close && (!grant || grant.reading)) throw conflict('平仓回补额度尚未核清');
      // 落盘时间来自本机。回拨时保留低额，不能套用外部推送的未来时间过滤。
      for (const limit of grant?.limits ?? []) {
        if (at - limit.at < 6000) a = tightenAccountAvailable(a, limit.value);
      }
      for (const limit of [link.idleAvailable, ...link.repairLimits ?? []]) {
        if (limit && at >= limit.at - 1000 && at - limit.at < 6000) a = tightenAccountAvailable(a, limit.value);
      }
      const issue = checkAssetFeed(link, a, version, book, feed);
      if (issue) throw conflict(issue);
      return a;
    },
    beforeSend(a: Account) {
      const { feed } = current(a);
      // checkAssetFeed consumes covered pushes and applies retained limits once.
      if (feed.pending.size || feed.zeros.size || feed.gap) throw conflict('自动补齐临发前资产推送尚未核实');
    },
  };
}

// 只减本身不执行开仓审计，但本轮即使未能取价或被拒，也不能丢掉读到的低额。
export async function readKoruAccount(
  api: CrossExClient, book: Book, plan: Plan,
  { audit, auditOpen, trackClose }: { audit?: ReturnType<typeof hedgeAudit>; auditOpen: boolean; trackClose: boolean },
) {
  let observed: Account | undefined;
  if (trackClose) audit!.trackCloseRead(true);
  try {
    const a = await accountWithKoruVeto(book, api, auditOpen ? audit!.expected : trackClose ? {
      plan, owned: book.state.owned, ownedBySymbol: book.state.ownedBySymbol, closeAudit: 'reduce',
    } : undefined, { requireComplete: true });
    if (audit && a.uid === book.state.binding?.uid) audit.remember({ available: a.available, assetIssue: makerBase(a)?.assetIssue });
    observed = a;
    return a;
  } catch (error) {
    const partial = error instanceof ReadFailure && readVeto(error);
    if (partial) audit?.remember(partial);
    if (error instanceof TerminalOpenOrdersError && error.riskSnapshot &&
        error.uid === book.state.binding?.uid && error.riskSnapshot.uid === error.uid) {
      const snapshot = error.riskSnapshot;
      audit?.remember({ available: snapshot.available, assetIssue: makerBase(snapshot)?.assetIssue });
    }
    throw error;
  } finally {
    if (trackClose) audit!.trackCloseRead(false, observed);
  }
}

// 只能退回已结清的 Gate 卖出量。Binance 的实际买回量才是平仓进度。
// 授权和已发次数可跨重启，触发本轮回补的明确拒单只能来自当前调用栈。
export function requireCloseRestore(s: Ledger, qty: string) {
  const job = s.job!, { plan, done } = job, grant = closeRestoreGrant(job, s.bindingVersion);
  const source = job.autoResume?.koruBasis;
  if (!grant || !s.binding || !s.activePair || pairKey(s.activePair) !== pairKey(resolvePair(plan)) ||
      s.dividendPosition || s.leverage || s.rebalance?.pending || job.hedgeCheck || job.pending || job.ioc ||
      s.pendingReads || s.iocEvidence?.pendingReads || job.pendingHedge?.manual ||
      !source?.id || !source.gateAt || !source.gate || !source.short || !source.filled ||
      makerBatch(source.text, 'POC')?.prefix !== 'koru' || new D(source.filled).lt(qty) ||
      !new D(source.before).minus(source.filled).eq(s.owned.GATE) ||
      !new D(source.before).plus(source.done).eq(grant.base) ||
      !new D(source.filled).minus(new D(done).minus(source.done)).eq(qty) ||
      !new D(grant.base).minus(done).eq(new D(s.owned.BINANCE).neg()) ||
      !new D(s.owned.GATE).plus(qty).eq(new D(s.owned.BINANCE).neg()) ||
      !new D(qty).gt(0) || new D(qty).gt(plan.slice) || new D(qty).gt(new D(plan.qty).minus(done))) {
    throw conflict('平仓回补授权、原单或持仓进度不符');
  }
  if (!Number.isSafeInteger(grant.sent) || grant.sent < 0 || (grant.done === done && grant.sent >= MAX_CLOSE_RESTORES)) {
    throw conflict('同一平仓进度已达回补上限，继续只减仓');
  }
  return grant;
}

// 只减拒单前后须仍是同一笔持仓，仓量相等不能代替持仓身份。
export function verifyRestorePositions(s: Ledger, restore: { qty: string; prior: Account }, account: Account) {
  requireCloseRestore(s, restore.qty);
  const source = s.job!.autoResume!.koruBasis!;
  for (const v of ['GATE', 'BINANCE'] as const) {
    if (new D(s.owned[v]).isZero()) continue;
    const id = v === 'GATE' ? source.gate : source.short;
    if (closePositionId(restore.prior, v) !== id || closePositionId(account, v) !== id) {
      throw conflict(v + ' 持仓编号或创建时间缺失或变化');
    }
  }
}
