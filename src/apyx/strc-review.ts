import { createHash } from 'node:crypto';
import { meetsCancelEvidence, mergeCancelEvidence, OrderOwnerConflict, parseOrderReport, type OrderReport, type OrderRequest } from '../connector.ts';
import { ContractError, parseAccountSnapshot, type AccountSnapshot } from '../contracts.ts';
import { add, cmp, isZero, sub, units } from '../decimal.ts';
import { APYX_HEDGE_SYMBOL } from './contracts.ts';
import { hedgeAccountKey, type ApyxHedgeRecord } from './exec-types.ts';
import type { ExecEngineHost } from './exec/context.ts';
import type { FlashLoopEngineHost } from './flash-loop/context.ts';
import { saleUnwindTarget } from './flash-loop/receipt-events.ts';
import { currentStrcSnapshot, strcGtxCancelEvidence, type ApyxL205EngineId } from './l205-coordinator.ts';
import { frozenStrcEvidence, strcEvidenceKey, strcFrozenReason, StrcOrderFrozen } from './strc-order-evidence.ts';

type Host = ExecEngineHost | FlashLoopEngineHost;
type Store = Host['store'];
export interface StrcReviewInput {
  requestId: string;
  clientOrderId: string;
  positionId: string;
  expectedEvidence: string;
  handoff?: true;
}
export interface StrcReviewResult {
  clientOrderId: string;
  positionId: string;
  settled: boolean;
  message: string;
  handoff?: true;
}
export interface FrozenStrcView extends Omit<StrcReviewInput, 'requestId' | 'handoff'> {
  role: 'hedge' | 'unwind';
  qty: string;
  filledQty: string;
  floor: string | null;
  remoteId: string | null;
  issue: string | null;
  handedOffAt?: number;
}

const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const proofKey = (client: string) => 'strc_review_read:' + client;
const guardKey = (client: string) => 'strc_review_guard:' + client;
const handoffKey = (expectedEvidence: string) => 'strc_review_handoff:' + expectedEvidence;
const fail = (message: string): never => { throw new StrcOrderFrozen(message); };
interface ReadProof {
  original: string;
  floor: ReturnType<typeof mergeCancelEvidence>;
  terminal?: OrderReport;
  conflict?: boolean;
}

interface ReviewGuard {
  phase: 'reading' | 'retained';
  requestId: string;
  priorHash: string;
  proof: ReadProof;
}

function evidence(store: Store, order: ApyxHedgeRecord) {
  const source = frozenStrcEvidence(store, order);
  const original = digest([order, source]);
  const raw = store.getMeta(proofKey(order.clientOrderId));
  const guard = store.getMeta(guardKey(order.clientOrderId));
  let proof: ReadProof;
  if (guard !== null) {
    const record = JSON.parse(guard) as ReviewGuard;
    if (record.phase !== 'retained' || record.priorHash !== digest(raw)) {
      return fail('上次原号复核中断或留证不完整，不能按旧下限结清，请核对交易所原始委托、逐笔及本地审计');
    }
    proof = record.proof;
  } else {
    proof = raw !== null ? JSON.parse(raw) : { original, floor: source.floor };
  }
  if (proof.original !== original || !Number.isSafeInteger(proof.floor.updatedAt) || proof.floor.updatedAt < source.floor.updatedAt
    || cmp(proof.floor.filledQuantity, source.floor.filledQuantity) < 0 || cmp(proof.floor.filledQuantity, order.qty) > 0) {
    fail('原委托或成交证据已变化，请核对两份记录');
  }
  return { source, proof };
}

function targetHash(store: Store, order: ApyxHedgeRecord) {
  const pos = store.getPosition(order.positionId);
  const guard = store.getMeta(guardKey(order.clientOrderId));
  return digest([order, store.getMeta(strcEvidenceKey(order.clientOrderId)), store.getMeta(proofKey(order.clientOrderId)),
    pos && [pos.status, pos.binanceAccountKey, pos.vaultAddress,
      'hedgeQty' in pos ? [pos.createdAt, pos.hedgeQty, pos.unwoundHedgeQty] : [pos.openedAt, pos.hedgedStrcQty, pos.unwoundStrcQty]],
    ...(guard === null ? [] : [guard])]);
}

export function frozenStrcOrders(store: Store): FrozenStrcView[] {
  return store.listUnsettledHedges().flatMap<FrozenStrcView>(order => {
    if (order.mode !== 'live' || !strcFrozenReason(store, order)) return [];
    const { clientOrderId, positionId, role, qty, filledQty } = order;
    const expectedEvidence = targetHash(store, order);
    const base: Omit<FrozenStrcView, 'remoteId' | 'floor' | 'issue'> = { clientOrderId, positionId, role, qty, filledQty, expectedEvidence };
    try {
      const saved = store.getMeta(handoffKey(expectedEvidence));
      if (saved !== null) {
        const audit = JSON.parse(saved);
        if (audit.expectedEvidence === expectedEvidence && audit.order?.clientOrderId === clientOrderId
          && audit.order?.positionId === positionId && Number.isSafeInteger(audit.at)) base.handedOffAt = audit.at;
      }
      const { source, proof } = evidence(store, order);
      return [{ ...base, remoteId: source.remoteId, floor: proof.floor.filledQuantity,
        issue: proof.conflict ? '已记录归属或终态冲突，须核对原始成交与委托记录' : null }];
    } catch (error) {
      return [{ ...base, remoteId: order.remoteId, floor: null,
        issue: error instanceof StrcOrderFrozen ? error.message : '冻结证据不完整，请核对原始委托记录' }];
    }
  });
}

function checkedPosition(store: Store, order: ApyxHedgeRecord, key: string) {
  const pos = store.getPosition(order.positionId);
  const unwind = order.role === 'unwind';
  if (!pos || pos.mode !== 'live' || (pos.status === 'closed' && (!('hedgedStrcQty' in pos)
    || !pos.attentionReason?.startsWith('人工核实归档'))) || pos.binanceAccountKey !== key || order.binanceAccountKey !== key
    || order.symbol !== APYX_HEDGE_SYMBOL || order.positionSide !== 'short' || order.reduceOnly !== unwind
    || order.side !== (unwind ? 'buy' : 'sell') || cmp(order.qty, '0') <= 0 || cmp(order.filledQty, '0') < 0
    || cmp(order.filledQty, order.qty) > 0 || !['hedge', 'unwind'].includes(order.role)
    || !['LIMIT_GTX', 'LIMIT_IOC', 'MARKET'].includes(order.orderType)
    || (order.orderType !== 'MARKET' && (!order.limitPrice || cmp(order.limitPrice, '0') <= 0))) {
    return fail('原账户、仓位、方向、只减标记或委托量与发送记录不符');
  }
  let opened = '0', closed = '0';
  for (const h of store.listHedgesByPosition(pos.id)) {
    if (h.mode !== 'live' || (h.binanceAccountKey !== key && (h.status === 'unknown' || h.status === 'inflight'))) {
      fail('同仓在途单的模式或原账户不一致');
    }
    if (isZero(h.filledQty)) continue;
    if (h.binanceAccountKey !== key || h.mode !== 'live' || !h.avgPrice || cmp(h.avgPrice, '0') <= 0) {
      fail('同仓已记成交缺少原账户或成交均价');
    }
    if (h.role === 'hedge') opened = add(opened, h.filledQty);
    else closed = add(closed, h.filledQty);
  }
  if (cmp(opened, 'hedgeQty' in pos ? pos.hedgeQty : pos.hedgedStrcQty) !== 0
    || cmp(closed, 'unwoundHedgeQty' in pos ? pos.unwoundHedgeQty : pos.unwoundStrcQty) !== 0 || cmp(opened, closed) < 0) {
    fail('该仓逐单累计与持仓账不符，不能按共享净仓分配成交');
  }
  return pos;
}

function requestOf(h: ApyxHedgeRecord): OrderRequest {
  return { clientOrderId: h.clientOrderId, symbol: h.symbol, side: h.side, positionSide: h.positionSide,
    quantity: h.qty, type: h.orderType === 'MARKET' ? 'market' : 'limit', limitPrice: h.limitPrice,
    timeInForce: h.orderType === 'LIMIT_GTX' ? 'gtx' : 'ioc', reduceOnly: h.reduceOnly };
}

function terminalOf(order: ApyxHedgeRecord, proof: ReadProof, report: OrderReport) {
  if (proof.conflict) fail('已记录原号或终态冲突，须核对交易所原始记录');
  if (!meetsCancelEvidence(proof.floor, report) || cmp(report.filledQuantity, order.filledQty) < 0) {
    fail('原单时标或累计成交低于已见下限，保留冻结');
  }
  if (!report.terminal) fail('原单还没有终态，请到原账户核对活动委托和撤余结果');
  const added = units(report.filledQuantity) - units(order.filledQty);
  const value = units(report.filledQuantity) * units(report.averagePrice ?? '0') - units(order.filledQty) * units(order.avgPrice ?? '0');
  if ((report.status === 'filled') !== (cmp(report.filledQuantity, order.qty) === 0)
    || (report.status === 'rejected' && !isZero(report.filledQuantity))
    || (report.averagePrice && order.avgPrice && cmp(report.filledQuantity, order.filledQty) === 0 && cmp(report.averagePrice, order.avgPrice) !== 0)
    || (added > 0n && value <= 0n)
    || (order.limitPrice && (order.side === 'buy' ? value > added * units(order.limitPrice) : value < added * units(order.limitPrice)))) {
    fail('终态、累计量、均价或原限价冲突，保留冻结');
  }
  return report;
}

/** 旧库可能有多笔冻结。先分别双读，最后一笔可用先前已核实的增量校验两账总量，只结自己的原单。 */
export function reviewedPendingDelta(store: Store, key: string, client: string, remote: string, self: boolean): string {
  const table = 'getCommandAnySubject' in store ? 'apyx_hedges' : 'fl_hedges';
  if (store.db.prepare(`SELECT 1 FROM ${table} WHERE mode='live' AND (binance_account_key = ? OR binance_account_key IS NULL)
    AND (client_order_id = ? OR remote_id = ?) AND client_order_id <> ? LIMIT 1`).get(key, client, remote, self ? client : '')) {
    fail('交易所编号或客户号在两份账本中重复，须核对原单归属');
  }
  let delta = '0';
  for (const h of store.listUnsettledHedges()) {
    if (h.mode !== 'live' || h.binanceAccountKey !== key) continue;
    if (!store.getMeta(proofKey(h.clientOrderId)) && store.getMeta(guardKey(h.clientOrderId)) === null) {
      return fail('同账户另有未核清 STRC 原单，请先复核 ' + h.clientOrderId + ' 再返回本单');
    }
    const { source, proof } = evidence(store, h);
    if (!proof.terminal) return fail('同账户另有未核清 STRC 原单，请先复核 ' + h.clientOrderId + ' 再返回本单');
    const pos = checkedPosition(store, h, key);
    if (pos.status === 'closed' || source.remoteId === remote) fail('同账户其他未决单的仓位或交易所编号有冲突');
    const terminal = terminalOf(h, proof, parseOrderReport(proof.terminal, requestOf(h), source.remoteId));
    const change = sub(terminal.filledQuantity, h.filledQty);
    delta = h.role === 'hedge' ? add(delta, change) : sub(delta, change);
  }
  return delta;
}

function holdPosition(store: Store, id: string, reason: string, at: number) {
  if ('getCommandAnySubject' in store) {
    const pos = store.getPosition(id)!;
    if (pos.status === 'closed') {
      if (cmp(pos.hedgedStrcQty, pos.unwoundStrcQty) !== 0) fail('已归档仓仍有净空差额，须核对外部成交记录');
      return;
    }
    store.updatePosition({ ...pos, status: 'attention', attentionReason: reason, updatedAt: at });
  } else {
    const pos = store.getPosition(id)!;
    store.updatePosition({ ...pos, status: 'attention', attentionReason: reason, updatedAt: at });
    if (store.getMeta('late_open_sale:' + id)) {
      store.setMeta('manual_sale_unwind:' + saleUnwindTarget(pos), JSON.stringify({ reason, at, unwound: pos.unwoundHedgeQty }));
    }
  }
}

export function reviewFrozenStrc(eng: Host, engineId: ApyxL205EngineId, input: StrcReviewInput, subject: string): Promise<StrcReviewResult> {
  const { requestId, clientOrderId: client, positionId, expectedEvidence } = input;
  const operation = engineId === 'cow' ? 'review-strc' : 'fl-review-strc';
  const handoff = input.handoff === true;
  const payloadHash = digest([operation, client, positionId, expectedEvidence, ...(handoff ? ['handoff'] : [])]);
  const { store, binance, binanceBinding: binding, l205Coordinator: coordinator, now } = eng;
  return eng.enqueueLifecycle(async () => {
    const existing = () => 'getCommandAnySubject' in store ? store.getCommandAnySubject(requestId) : store.getCommand(requestId, subject);
    const saved = existing();
    if (saved) {
      if (saved.subject !== subject || saved.operation !== operation || saved.payloadHash !== payloadHash) {
        throw new ContractError(409, 'request_reused', '原编号已用于其他请求');
      }
      return JSON.parse(saved.responseJson) as StrcReviewResult;
    }
    const finish = (settled: boolean, message: string): StrcReviewResult => {
      const result = { clientOrderId: client, positionId, settled, message, ...(handoff ? { handoff: true as const } : {}) };
      if (existing()) throw new ContractError(409, 'request_reused', '原编号已用于其他请求');
      store.saveCommand({ requestId, subject, operation, payloadHash, state: 'accepted', rejectionCode: null,
        referenceKind: handoff ? 'apyx-strc-handoff' : 'apyx-strc-review', referenceId: client, acceptedAt: now(), responseJson: JSON.stringify(result) });
      return result;
    };
    const key = hedgeAccountKey(binding);
    if (!key || !binding || !binance || !coordinator) return finish(false, '请恢复原 Binance 账户并确认两份执行账本在线');
    return coordinator.enqueueHedge(key, engineId, async () => {
      const epoch = eng.controlEpoch, walletEpoch = eng.walletEpoch;
      const signal = AbortSignal.timeout(15_000);
      let expected = expectedEvidence;
      const current = () => {
        if (eng.closed || eng.draining || signal.aborted || eng.controlEpoch !== epoch || eng.walletEpoch !== walletEpoch
          || eng.pendingAutoResume || eng.bootRecoveryPromise || !['stopped', 'halted'].includes(eng.status)) {
          fail('请先停止当前引擎并取消自动恢复，等启动核对结束后重试');
        }
        const order = store.getHedge(client);
        if (!order || order.positionId !== positionId || targetHash(store, order) !== expected
          || key !== hedgeAccountKey(eng.binanceBinding) || order.binanceAccountKey !== key) {
          return fail('原账户、原仓或冻结证据已变化，请刷新核对');
        }
        return order;
      };
      const account = async () => {
        const start = now();
        const snapshot = parseAccountSnapshot(await binance.account(binding, [APYX_HEDGE_SYMBOL], { signal }), 'binance');
        if (snapshot.accountId !== binding.accountId || !snapshot.positionModes[APYX_HEDGE_SYMBOL]
          || !currentStrcSnapshot(snapshot.receivedAt, now(), 5000, start)) fail('原 Binance 账户、持仓模式或快照时效无法核实');
        return snapshot;
      };
      try {
        // 仅登记交接。读取中断或归属冲突时不能走普通留证，也不能调整任何委托、仓位或两库的占用。
        if (handoff) return store.tx(() => {
          const order = current(), pos = store.getPosition(positionId);
          if (order.clientOrderId !== client || order.mode !== 'live' || order.symbol !== APYX_HEDGE_SYMBOL
            || !['unknown', 'inflight'].includes(order.status) || !pos || pos.id !== positionId || pos.mode !== 'live'
            || pos.binanceAccountKey !== key || !strcFrozenReason(store, order)) {
            return fail('未找到同一原账户、原仓位的冻结 STRC 委托，不能登记接管');
          }
          const auditKey = handoffKey(expectedEvidence);
          if (store.getMeta(auditKey) !== null) return finish(false, '本次证据已登记人工接管，原单仍冻结');
          const audit = JSON.stringify({ requestId, subject, engineId, expectedEvidence, at: now(), order,
            evidence: store.getMeta(strcEvidenceKey(client)), proof: store.getMeta(proofKey(client)), guard: store.getMeta(guardKey(client)) });
          store.setMeta(auditKey, audit);
          if (store.getMeta(auditKey) !== audit) return fail('人工接管记录未完整写入，原单仍冻结');
          return finish(false, '已登记人工接管，原单仍冻结。请按原号核对交易所委托、逐笔成交与两份账本。');
        });
        const order = current();
        const { source, proof } = evidence(store, order);
        const before = checkedPosition(store, order, key);
        if (proof.conflict) return fail('已有原号或终态冲突，须核对原始交易记录');
        const request = requestOf(order);
        // 每次发起查询前先持久化标记。中途退出或连备用写入都失败时，旧证据不能再供任何引擎核销。
        const writeGuard = (phase: ReviewGuard['phase']) => {
          const record: ReviewGuard = { phase, requestId, priorHash: digest(store.getMeta(proofKey(client))), proof };
          const encoded = JSON.stringify(record);
          store.setMeta(guardKey(client), encoded);
          if (store.getMeta(guardKey(client)) !== encoded) fail('复核标记未完整写入，保留冻结');
        };
        // 与最终记账事务分离。停机期间也须尽力留住本轮已见下限和异主反证。
        const keep = () => {
          const save = (backup = false) => store.tx(() => {
            const currentOrder = store.getHedge(client);
            if (!currentOrder || targetHash(store, currentOrder) !== expected) return fail('复核期间原单记录发生变化，请刷新核对');
            if (backup) writeGuard('retained');
            else {
              const encoded = JSON.stringify(proof);
              store.setMeta(proofKey(client), encoded);
              if (store.getMeta(proofKey(client)) !== encoded) throw new Error('STRC 复核证据未完整写入');
              store.setMeta(guardKey(client), null);
              if (store.getMeta(guardKey(client)) !== null) throw new Error('STRC 读取标记尚未结清');
            }
            return targetHash(store, currentOrder);
          });
          try { expected = save(); }
          catch (error) {
            if (error instanceof StrcOrderFrozen) throw error;
            try { save(); }
            catch {
              try { save(true); }
              catch { return fail('原号复核留证失败，须核对交易所原始委托、逐笔及本地审计'); }
            }
            return fail(proof.conflict ? '复核证据写入异常，已另行留存归属或终态冲突'
              : '本轮证据写入异常，已另行保存下限，请检查账本后复核');
          }
        };
        const initial = await account();
        async function read(): Promise<OrderReport> {
          expected = store.tx(() => {
            const unchanged = current();
            writeGuard('reading');
            return targetHash(store, unchanged);
          });
          let report: OrderReport;
          try {
            const raw = await binance!.query(binding!, request, { signal, remoteId: source.remoteId, expectedAssetClass: 'equity',
              positionMode: initial.positionModes[APYX_HEDGE_SYMBOL] });
            if (!raw) return fail('未查到原交易所编号的委托明细，请先核对原账户历史');
            report = parseOrderReport(raw, request, source.remoteId);
          } catch (error) {
            if (error instanceof OrderOwnerConflict || error instanceof ContractError && error.code === 'report_identity') proof.conflict = true;
            keep();
            if (proof.conflict) return fail('交易所返回另一笔委托，归属冲突已留存');
            throw error;
          }
          proof.floor = mergeCancelEvidence(proof.floor, report);
          if (proof.terminal && report.terminal && report.updatedAt >= proof.terminal.updatedAt
            && (report.status !== proof.terminal.status || report.filledQuantity !== proof.terminal.filledQuantity
              || report.averagePrice !== proof.terminal.averagePrice)) proof.conflict = true;
          keep();
          return terminalOf(order, proof, report);
        }
        const first = await read();
        await eng.sleep(500, signal);
        const report = await read();
        if (digest(first) !== digest(report)) return fail('两轮原号终态、累计、均价或时标不同，请核对后重试');
        const final: AccountSnapshot = await account();
        current();
        if (digest(before) !== digest(checkedPosition(store, order, key))
          || initial.positionModes[APYX_HEDGE_SYMBOL] !== final.positionModes[APYX_HEDGE_SYMBOL]) fail('复核期间仓位或持仓模式变化，请重试');
        if (final.openOrders.some(o => o.symbol === APYX_HEDGE_SYMBOL && (o.clientOrderId === client || o.remoteId === report.remoteId))) {
          return fail('原号仍在 STRC 挂单列表中，须等待交易所确认撤余或成交');
        }
        proof.terminal = report;
        keep();
        return store.tx(() => {
          current();
          const at = now();
          // 仅此同步事务内把已核实的冻结还原为普通证据，继续经过原有记账校验。任一步失败均恢复原冻结。
          store.updateHedge({ ...order, remoteId: source.remoteId, error: null, binanceAccountKey: key });
          store.setMeta(strcEvidenceKey(client), JSON.stringify({ account: key, positionId, remoteId: source.remoteId, floor: proof.floor }));
          const next = { ...order, ...strcGtxCancelEvidence(order, report, at), binanceAccountKey: key };
          const booked = store.saveHedgeAndAccruePosition(next, at, report);
          const saved = store.getHedge(client);
          if (!saved || saved.status !== next.status || saved.remoteId !== source.remoteId || saved.filledQty !== next.filledQty
            || store.getMeta(strcEvidenceKey(client)) !== null) return fail('原单和持仓未完整记账，保留冻结');
          checkedPosition(store, saved, key);
          const check = coordinator.evaluateAccountSnapshot({ engineId, accountKey: key, snapshot: final,
            extraExternal: { readLocalL205: eng.readLocalL205, peerBusySymbols: eng.peerBusySymbols }, blockOnPeerUnsettled: false });
          if (!['none', 'adl_deficit', 'external_short'].includes(check.driftKind)) {
            fail(check.driftKind === 'unattributed_orders' ? '原账户仍有 STRC 挂单或条件单，不能核清' : '共享账户存在外部占用、反向持仓或账本异常');
          }
          const pending = coordinator.reviewPending(key, engineId, client, report.remoteId);
          if (pending === null || cmp(add(check.totalOwnNetShort, pending), check.remoteShort) !== 0) {
            return fail('CoW 和循环贷的 STRC 明细合计与原账户净空不符，或另一账本未接入');
          }
          const message = `STRC 原单已核实，累计成交 ${report.filledQuantity}，本次补记 ${booked.deltaQty}。请核对剩余仓位，未恢复自动执行。`;
          const prior = before.attentionReason;
          holdPosition(store, positionId, prior && !prior.includes('STRC 原单冻结') ? prior + '；' + message : message, at);
          store.setMeta('strc_review_audit:' + client, JSON.stringify({ requestId, subject, at, order, source, proof,
            byEngine: check.byEngine, pending, remoteShort: check.remoteShort, previousReason: before.attentionReason }));
          return finish(true, message);
        });
      } catch (error) {
        if (error instanceof ContractError && error.code === 'request_reused') throw error;
        return finish(false, error instanceof StrcOrderFrozen ? error.message : '原账户读取或证据落库失败，请检查连接、原单明细及两份执行库后重试');
      }
    });
  });
}
