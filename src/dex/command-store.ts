import { createHash } from 'node:crypto';
import { TRADE_REQUEST_CONFLICT_CODE, TRADE_REQUEST_VERSION, tradeRequestResolution,
  type TradeRequestReceipt, type TradeRequestResolution, type TradeRequestStatus, type TradeRequestRejectionCode,
} from '../trade-request.ts';
import { dexCommandKey, type DexCommandWrite } from './command-write.ts';
import type { DexPageAnswer } from './protocol.ts';
import { DEX_COMMANDS, canonicalJson, dexReductionInput, isDexCommandId, isLegacyDexCommandId, isDexOperation, isPureDexReduction, type DexOperation } from './trade-commands.ts';

interface CommandIdentity {
  subject: string;
  operation: DexOperation;
  fingerprint: string;
}

interface CommandRow extends CommandIdentity {
  receipt?: TradeRequestReceipt;
  result?: unknown;
  rejected?: { status: number; code: string };
}

export interface CommandStorage {
  commandIdentity(primary: string, fallback: string): unknown;
  state<T>(key: string): T | null;
  setState(key: string, value: unknown, at: number): void;
  writeLiveTransaction(write: () => void): void;
  /** 可选：仅压缩超龄终态的 result，永久保留请求身份、占位及终态，返回压缩条数。 */
  pruneCommandStates?(olderThan: number, limit: number): number;
}

type Project = (operation: DexOperation, reference: string) => unknown;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
const unknownRequest: TradeRequestResolution = { state: 'unknown' };
const unavailableRequest: TradeRequestResolution = { state: 'unavailable' };

function isIdentity(value: unknown): value is CommandIdentity {
  return record(value) && typeof value.subject === 'string' && /^[a-f0-9]{64}$/.test(value.subject)
    && isDexOperation(value.operation) && typeof value.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(value.fingerprint);
}

function sameIdentity(a: CommandIdentity, b: CommandIdentity): boolean {
  return a.subject === b.subject && a.operation === b.operation && a.fingerprint === b.fingerprint;
}

export function dexTradeStatus(operation: DexOperation, requestId: string, resolution: TradeRequestResolution): TradeRequestStatus {
  return { ...resolution, version: TRADE_REQUEST_VERSION, domain: 'dex', operation, requestId };
}

function refused(status: number, code: string, message: string, requestId?: string): DexPageAnswer {
  return { status, body: { code, message, ...(requestId && { rejectedRequestId: requestId }) } };
}

function accepted(receipt: TradeRequestReceipt, value?: unknown): TradeRequestResolution {
  return { state: 'accepted', receipt, result: value === undefined ? { state: 'unavailable' } : { state: 'available', value } };
}

const reductionKey = (id: string) => `dexCommandReduction:v1:${id}`;

type Claim = CommandIdentity & { rowKey: string | null; at: number };
type Lookup = Claim | null | 'unavailable';

export const MAX_RETAINED_CLAIMS = 2_000;
export const MAX_NULL_ROW_CLAIMS = 500;
export const COMMAND_RETENTION_MS = 90 * 86_400_000;
const COMMAND_PRUNE_INTERVAL_MS = 3_600_000;
const COMMAND_PRUNE_BATCH = 200;

export function createDexCommandStore(store: CommandStorage, now: () => number) {
  const retainedClaims = new Map<string, Claim>();
  const storedResults = new Map<string, { key: string; at: number }>();
  let nullRowClaims = 0;
  let lastPruneAt = -Infinity;

  function deleteRetained(id: string): void {
    const existing = retainedClaims.get(id);
    if (!existing) return;
    retainedClaims.delete(id);
    if (existing.rowKey === null) nullRowClaims = Math.max(0, nullRowClaims - 1);
  }

  function retainClaim(id: string, claim: Claim): void {
    deleteRetained(id);
    retainedClaims.set(id, claim);
    if (claim.rowKey === null) nullRowClaims++;

    if (nullRowClaims > MAX_NULL_ROW_CLAIMS) {
      for (const [key, entry] of retainedClaims) {
        if (entry.rowKey === null) {
          deleteRetained(key);
          if (nullRowClaims <= MAX_NULL_ROW_CLAIMS) break;
        }
      }
    }
    if (retainedClaims.size <= MAX_RETAINED_CLAIMS) return;
    for (const [key, entry] of retainedClaims) {
      if (entry.rowKey !== null) {
        deleteRetained(key);
        if (retainedClaims.size <= MAX_RETAINED_CLAIMS) break;
      }
    }
    if (retainedClaims.size > MAX_RETAINED_CLAIMS) {
      for (const key of retainedClaims.keys()) {
        deleteRetained(key);
        if (retainedClaims.size <= MAX_RETAINED_CLAIMS) break;
      }
    }
  }

  function prune(at = now()): number {
    const cutoff = at - COMMAND_RETENTION_MS;
    lastPruneAt = at;
    let cleaned = 0;
    if (store.pruneCommandStates) {
      try {
        cleaned += Math.max(0, store.pruneCommandStates(cutoff, COMMAND_PRUNE_BATCH));
      } catch { /* 非关键清理失败不影响主流程 */ }
    }
    // 定期裁减超过保留期的历史回执载荷 result（保留身份与 receipt 证明），并回收过期的内存缓存。
    let trimmed = 0;
    for (const [id, entry] of storedResults) {
      if (entry.at >= cutoff || trimmed >= COMMAND_PRUNE_BATCH) break;
      storedResults.delete(id);
      try {
        const current = store.state<CommandRow>(entry.key);
        if (current && isIdentity(current) && current.result !== undefined) {
          const compact: CommandRow = {
            subject: current.subject,
            operation: current.operation,
            fingerprint: current.fingerprint,
            ...(current.receipt !== undefined ? { receipt: current.receipt } : {}),
            ...(current.rejected !== undefined ? { rejected: current.rejected } : {}),
          };
          store.writeLiveTransaction(() => { store.setState(entry.key, compact, current.receipt?.acceptedAt ?? entry.at); });
          trimmed++;
        }
      } catch { /* 忽略清理期瞬态失败 */ }
    }
    for (const [id, claim] of retainedClaims) {
      if (claim.at < cutoff) deleteRetained(id);
    }
    return cleaned + trimmed;
  }

  function maybePrune(at: number): void {
    if (at - lastPruneAt >= COMMAND_PRUNE_INTERVAL_MS || at < lastPruneAt) prune(at);
  }

  function find(id: string): Lookup {
    const retained = retainedClaims.get(id);
    if (retained) {
      retainedClaims.delete(id);
      retainedClaims.set(id, retained);
      return retained;
    }
    const primary = dexCommandKey(id), fallback = reductionKey(id);
    try {
      const row = store.commandIdentity(primary, fallback);
      if (row === null) return null;
      if (!record(row) || !isIdentity(row) || (row.key !== primary && row.key !== fallback)) return 'unavailable';
      const claim: Claim = { subject: row.subject, operation: row.operation, fingerprint: row.fingerprint, rowKey: row.key, at: now() };
      retainClaim(id, claim);
      return claim;
    } catch { return 'unavailable'; }
  }

  function readRow(claim: Claim): CommandRow | undefined {
    if (claim.rowKey === null) return claim;
    try {
      const row = store.state<CommandRow>(claim.rowKey);
      if (!isIdentity(row) || !sameIdentity(row, claim)) return undefined;
      const { receipt, rejected } = row;
      if (receipt !== undefined && (rejected !== undefined || typeof receipt?.acceptedAt !== 'number'
        || receipt.reference?.kind !== DEX_COMMANDS[claim.operation].reference
        || tradeRequestResolution({ state: 'accepted', receipt, result: { state: 'unavailable' } }).state !== 'accepted')) return undefined;
      if (rejected !== undefined && (!rejected || !Number.isInteger(rejected.status) || rejected.status < 400
        || rejected.status >= 500 || typeof rejected.code !== 'string')) return undefined;
      return row;
    } catch { return undefined; }
  }

  // A null return here means this transaction successfully reserved a previously unused number.
  function reserve(id: string, row: CommandRow, rowKey: string): Lookup {
    const at = now();
    const observed: { prior: Lookup } = { prior: null };
    store.writeLiveTransaction(() => {
      observed.prior = find(id);
      if (observed.prior === null) store.setState(rowKey, row, at);
    });
    if (observed.prior === null) retainClaim(id, { ...row, rowKey, at });
    return observed.prior;
  }

  function resolve(row: CommandRow | undefined, project: Project): TradeRequestResolution {
    if (!row) return unavailableRequest;
    if (row.rejected) {
      const { status } = row.rejected;
      const code: TradeRequestRejectionCode = status === 400 ? 'invalid_request'
        : status === 401 || status === 403 ? 'not_permitted' : 'precondition_failed';
      return { state: 'rejected', code };
    }
    if (!row.receipt) return unknownRequest;
    if (row.result !== undefined) return accepted(row.receipt, row.result);
    let value: unknown;
    try { value = project(row.operation, row.receipt.reference.id); } catch { /* The durable receipt can still be reported. */ }
    return accepted(row.receipt, value);
  }

  return {
    prune,
    retainedCount: () => ({ total: retainedClaims.size, nullRows: nullRowClaims }),
    read(operation: DexOperation, requestId: string, subject: string, project: Project): TradeRequestResolution {
      if (!isDexCommandId(requestId, operation)) return unknownRequest;
      const claim = find(requestId);
      if (claim === 'unavailable') return unavailableRequest;
      return claim?.subject === digest(subject) && claim.operation === operation ? resolve(readRow(claim), project) : unknownRequest;
    },

    async submit(operation: DexOperation, raw: unknown, session: string,
      run: (input: Record<string, unknown>, commit?: DexCommandWrite) => Promise<DexPageAnswer>, project: Project): Promise<DexPageAnswer> {
      maybePrune(now());
      if (!record(raw) || !isDexCommandId(raw.requestId, operation)) return refused(400, 'request_id', '交易请求编号无效');
      const { requestId, input } = raw;
      if (Object.keys(raw).length !== 2 || !record(input) || Object.hasOwn(input, 'requestId')) {
        return refused(400, 'invalid_body', '交易参数须为独立对象，且只能指定一个请求编号');
      }
      const pureStop = isPureDexReduction(operation, input);
      if (!isDexCommandId(requestId, operation, pureStop ? 'stop' : 'write')) {
        return refused(409, TRADE_REQUEST_CONFLICT_CODE, '请求编号的停发范围与提交参数不符，请核对原操作');
      }
      let fingerprint: Buffer;
      try { fingerprint = createHash('sha256').update(canonicalJson(input)).digest(); }
      catch { return refused(400, 'invalid_body', '交易参数格式无效'); }

      if (!requestId.endsWith(`.${fingerprint.toString('base64url')}`)) {
        return refused(409, TRADE_REQUEST_CONFLICT_CODE, '请求编号的参数指纹与提交内容不符，请核对原操作');
      }

      const primary = dexCommandKey(requestId);
      const row: CommandRow = { subject: digest(session), operation, fingerprint: fingerprint.toString('hex') };
      const save = () => store.setState(primary, row, now());
      const reply = (resolution: TradeRequestResolution): DexPageAnswer => ({ status: 200, body: dexTradeStatus(operation, requestId, resolution) });
      const existingReply = (prior: Exclude<Lookup, null>): DexPageAnswer => {
        if (prior === 'unavailable') return reply(unavailableRequest);
        if (!sameIdentity(prior, row)) return refused(409, TRADE_REQUEST_CONFLICT_CODE, '这个编号已用于另一请求，请核对原操作');
        const previous = readRow(prior);
        if (previous?.rejected) return refused(previous.rejected.status, previous.rejected.code, '原请求未受理，请刷新核对', requestId);
        return reply(resolve(previous, project));
      };
      const reduction = dexReductionInput(operation, input);
      const reduce = async (body: Record<string, unknown>): Promise<DexPageAnswer> => {
        await run(body);
        return reply(unknownRequest);
      };
      const prior = find(requestId);
      if (prior !== null) return existingReply(prior);
      // 旧版可能已删除这个编号的回执，查无不能证明从未派发。
      if (isLegacyDexCommandId(requestId)) return reply(unknownRequest);
      try {
        const concurrent = reserve(requestId, row, primary);
        if (concurrent !== null) return existingReply(concurrent);
      } catch (error) {
        if (!reduction) throw error;
        // Fall back to a stop only while a trustworthy lookup still finds the number unused.
        const afterFailure = find(requestId);
        if (afterFailure !== null) return existingReply(afterFailure);
        try {
          const concurrent = reserve(requestId, row, reductionKey(requestId));
          if (concurrent !== null) return existingReply(concurrent);
        } catch {
          const uncertain = find(requestId);
          if (uncertain !== null) return existingReply(uncertain);
          // With no durable claim, only a validated pure-stop id can prove its intent after restart.
          if (!pureStop) throw error;
          retainClaim(requestId, { ...row, rowKey: null, at: now() });
        }
        return reduce(reduction);
      }

      let receipt: TradeRequestReceipt | undefined;
      let commitAttempted = false, receiptFailed = false;
      const commit: DexCommandWrite = Object.assign((write: () => void, reference: string, result?: unknown) => {
        if (commitAttempted || !reference) throw new Error('DEX 交易命令提交无效');
        commitAttempted = true;
        const acceptedAt = now();
        const entry: TradeRequestReceipt = { acceptedAt, reference: { kind: DEX_COMMANDS[operation].reference, id: reference } };
        let businessFailed = false;
        try {
          store.writeLiveTransaction(() => {
            try { write(); }
            catch (error) { businessFailed = true; throw error; }
            row.receipt = entry;
            if (result !== undefined) row.result = result;
            save();
          });
        } catch (error) {
          receiptFailed = !businessFailed;
          throw error;
        }
        receipt = entry;
        if (result !== undefined) {
          storedResults.delete(requestId);
          storedResults.set(requestId, { key: primary, at: acceptedAt });
          if (storedResults.size > MAX_RETAINED_CLAIMS) {
            const oldest = storedResults.keys().next().value;
            if (oldest !== undefined) storedResults.delete(oldest);
          }
        }
      }, { requestId });

      let answer: DexPageAnswer;
      try { answer = await run(input, commit); }
      catch (error) {
        if (receiptFailed && reduction) return reduce(reduction);
        throw error;
      }
      if (receipt) return reply(accepted(receipt, row.result ?? (answer.status === 200 ? answer.body : undefined)));
      if (receiptFailed && reduction) return reduce(reduction);
      if (!commitAttempted && answer.status >= 400 && answer.status < 500) {
        const body = answer.body as { code: string; message: string };
        row.rejected = { status: answer.status, code: body.code };
        store.writeLiveTransaction(save);
        return refused(answer.status, body.code, body.message, requestId);
      }
      // A claimed request without a committed business write stays unknown across a crash. Never dispatch it again.
      return reply(unknownRequest);
    },
  };
}
