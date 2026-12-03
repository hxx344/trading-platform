import { createHash } from 'node:crypto';
import { TRADE_REQUEST_CONFLICT_CODE, TRADE_REQUEST_VERSION,
  type TradeRequestReceipt, type TradeRequestResolution, type TradeRequestStatus, type TradeRequestRejectionCode,
} from '../trade-request.ts';
import { dexCommandKey, type DexCommandWrite } from './command-write.ts';
import type { DexPageAnswer } from './protocol.ts';
import { DEX_COMMANDS, dexReductionInput, isDexCommandId, isDexOperation, type DexOperation } from './trade-commands.ts';

interface CommandRow {
  subject: string;
  operation: DexOperation;
  fingerprint: string;
  receipt?: TradeRequestReceipt;
  result?: unknown;
  rejected?: { status: number; code: string };
}

interface CommandStorage {
  state<T>(key: string): T | null;
  setState(key: string, value: unknown, at: number): void;
  writeLiveTransaction(write: () => void): void;
}

type Project = (operation: DexOperation, reference: string) => unknown;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
const unknownRequest: TradeRequestResolution = { state: 'unknown' };

function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 64) throw new Error('交易参数嵌套过深');
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item, depth + 1)).join(',')}]`;
  if (!record(value)) return JSON.stringify(value);
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key], depth + 1)}`).join(',')}}`;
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

export function createDexCommandStore(store: CommandStorage, now: () => number) {
  const retainedReductions = new Map<string, CommandRow>();
  function readRow(key: string): CommandRow | null {
    const row = store.state<CommandRow>(key);
    if (row === null) return null;
    if (!row || !/^[a-f0-9]{64}$/.test(row.subject) || !/^[a-f0-9]{64}$/.test(row.fingerprint) || !isDexOperation(row.operation)
      || row.receipt && (row.rejected || row.receipt.reference?.kind !== DEX_COMMANDS[row.operation].reference
        || typeof row.receipt.reference.id !== 'string' || !row.receipt.reference.id || typeof row.receipt.acceptedAt !== 'number'
        || !Number.isFinite(row.receipt.acceptedAt) || row.receipt.acceptedAt < 0)
      || row.rejected && (!Number.isInteger(row.rejected.status) || row.rejected.status < 400 || row.rejected.status >= 500
        || typeof row.rejected.code !== 'string')) throw new Error('DEX 交易命令记录无效');
    return row;
  }

  function get(id: string): CommandRow | null {
    const key = id.toLowerCase();
    const readReduction = () => retainedReductions.get(key) ?? readRow(reductionKey(key));
    let row: CommandRow | null;
    try { row = readRow(dexCommandKey(key)); }
    catch (error) {
      const retained = readReduction();
      if (retained) return retained;
      throw error;
    }
    return row ?? readReduction();
  }

  function resolve(row: CommandRow, project: Project): TradeRequestResolution {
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
    read(operation: DexOperation, requestId: string, subject: string, project: Project): TradeRequestResolution {
      const row = get(requestId);
      return row?.subject === digest(subject) && row.operation === operation ? resolve(row, project) : unknownRequest;
    },

    async submit(operation: DexOperation, raw: unknown, session: string,
      run: (input: Record<string, unknown>, commit?: DexCommandWrite) => Promise<DexPageAnswer>, project: Project): Promise<DexPageAnswer> {
      if (!record(raw) || !isDexCommandId(raw.requestId)) return refused(400, 'request_id', '交易请求编号无效');
      const { requestId, input } = raw;
      if (Object.keys(raw).length !== 2 || !record(input) || Object.hasOwn(input, 'requestId')) {
        return refused(400, 'invalid_body', '交易参数须为独立对象，且只能指定一个请求编号');
      }
      let fingerprint: string;
      try { fingerprint = digest(canonicalJson(input)); }
      catch { return refused(400, 'invalid_body', '交易参数格式无效'); }

      const row: CommandRow = { subject: digest(session), operation, fingerprint };
      const save = () => store.setState(dexCommandKey(requestId), row, now());
      const reply = (resolution: TradeRequestResolution): DexPageAnswer => ({ status: 200, body: dexTradeStatus(operation, requestId, resolution) });
      const existingReply = (previous: CommandRow): DexPageAnswer => {
        if (previous.subject !== row.subject || previous.operation !== operation || previous.fingerprint !== fingerprint) {
          return refused(409, TRADE_REQUEST_CONFLICT_CODE, '这个编号已用于另一请求，请核对原操作');
        }
        if (previous.rejected) return refused(previous.rejected.status, previous.rejected.code, '原请求未受理，请刷新核对', requestId);
        return reply(resolve(previous, project));
      };
      const reduction = dexReductionInput(operation, input);
      const reduce = async (body: Record<string, unknown>): Promise<DexPageAnswer> => {
        await run(body);
        return reply(unknownRequest);
      };
      const claim: { prior: CommandRow | null } = { prior: null };
      try {
        const prior = get(requestId);
        if (prior) return existingReply(prior);
        store.writeLiveTransaction(() => {
          claim.prior = get(requestId);
          if (!claim.prior) save();
        });
      } catch (error) {
        if (claim.prior) return existingReply(claim.prior);
        if (!reduction) throw error;
        // Keep the original identity even if the normal journal could not record it.
        const key = requestId.toLowerCase();
        let prior: CommandRow | null = null;
        try { prior = get(requestId); } catch { /* The journal is still unavailable. */ }
        if (prior) return existingReply(prior);
        try { store.writeLiveTransaction(() => store.setState(reductionKey(key), row, now())); }
        catch { retainedReductions.set(key, row); }
        return reduce(reduction);
      }
      if (claim.prior) return existingReply(claim.prior);

      let receipt: TradeRequestReceipt | undefined;
      let commitAttempted = false, receiptFailed = false;
      const commit: DexCommandWrite = Object.assign((write: () => void, reference: string, result?: unknown) => {
        if (commitAttempted || !reference) throw new Error('DEX 交易命令提交无效');
        commitAttempted = true;
        const entry: TradeRequestReceipt = { acceptedAt: now(), reference: { kind: DEX_COMMANDS[operation].reference, id: reference } };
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
