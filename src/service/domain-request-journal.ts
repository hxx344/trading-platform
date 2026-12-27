import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ContractError, UUID, text } from '../contracts.ts';
import { withImmediateTransaction } from '../core/sqlite-base.ts';
import { TRADE_REQUEST_CONFLICT_CODE, type TradeRequestReceipt, type TradeRequestRejectionCode, type TradeRequestResolution } from '../trade-request.ts';

export interface DomainRequest {
  requestId: string;
  subject: string;
}

interface Accepted {
  receipt: TradeRequestReceipt;
  value: unknown;
  index?: string;
}

interface Refused {
  rejection: TradeRequestRejectionCode;
  status: number;
  code: string;
  message: string;
}

type Evidence = Accepted | Refused;

export interface DomainRequestEditor {
  markDispatched?(): void;
  record(reference: TradeRequestReceipt['reference'], value: unknown, acceptedAt?: number, index?: string): void;
}

type Stored = {
  operation: string;
  owner: string;
  fingerprint: string;
  accepted: string | null;
};
const readRequestSql = 'SELECT operation, owner, fingerprint, accepted FROM domain_trade_requests WHERE id = ?';

interface RunOptions<T> {
  replay?: () => T;
  allowWithoutReceipt?: boolean;
  onStorageError?: (cause: unknown) => void;
  refusal?: (cause: unknown) => Refused | undefined;
}

export function preflightRefusal(status: number, code: string, message: string): Refused | undefined {
  if (status === 400 || status === 422) return { rejection: 'invalid_request', status, code, message };
  if (status === 409 && code !== 'trade_request_pending') return { rejection: 'precondition_failed', status, code, message };
  return undefined;
}

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value) ?? 'undefined').digest('hex');
export const domainRequestOwner = (subject: string): string => digest(subject);

function assertScope(row: Stored, operation: string, owner: string, fingerprint: string): void {
  if (row.operation !== operation || row.owner !== owner || row.fingerprint !== fingerprint) {
    throw new ContractError(409, TRADE_REQUEST_CONFLICT_CODE, '请求编号已被用于其他操作');
  }
}

/** Numbered legacy operations also accept their original non-UUID IDs. */
export function domainRequest(requestId: unknown, subject: string | undefined, pattern = UUID): DomainRequest | undefined {
  if (requestId === undefined || subject === undefined) return undefined;
  return { requestId: text(requestId, '请求编号', pattern), subject };
}

function prepareJournal(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS domain_trade_requests (
    id TEXT PRIMARY KEY, operation TEXT NOT NULL, owner TEXT NOT NULL, fingerprint TEXT NOT NULL,
    reference_id TEXT, accepted TEXT
  );
  CREATE INDEX IF NOT EXISTS domain_trade_requests_reference ON domain_trade_requests(reference_id)`);
  const get = db.prepare(readRequestSql);
  const insert = db.prepare('INSERT OR IGNORE INTO domain_trade_requests (id, operation, owner, fingerprint) VALUES (?, ?, ?, ?)');
  const update = db.prepare('UPDATE domain_trade_requests SET reference_id = ?, accepted = ? WHERE id = ?');
  const delPending = db.prepare('DELETE FROM domain_trade_requests WHERE id = ? AND accepted IS NULL');
  const related = db.prepare('SELECT id, operation, accepted FROM domain_trade_requests WHERE reference_id = ?');
  return {
    read: (id: string) => get.get(id) as Stored | undefined,
    insert,
    related,
    removePending: (id: string) => delPending.run(id),
    save: (id: string, evidence: Evidence) => update.run('receipt' in evidence ? evidence.index ?? evidence.receipt.reference.id : null, JSON.stringify(evidence), id),
  };
}

function decision(row: Stored | undefined): Evidence | null {
  if (!row?.accepted) return null;
  const value: unknown = JSON.parse(row.accepted);
  if (value === null || typeof value !== 'object' || !('receipt' in value || 'rejection' in value)) throw new Error('交易回执记录无法解析');
  return value as Evidence;
}

/** Each caller supplies its own database, already protected by its normal single-writer rules. */
export function openDomainRequestJournal(db: DatabaseSync) {
  let ledger: ReturnType<typeof prepareJournal> | undefined;
  try { ledger = prepareJournal(db); }
  catch { /* Keep the native store available. A command can try opening the receipt ledger again. */ }

  async function run<T>(
    request: DomainRequest | undefined,
    operation: string,
    intent: unknown,
    perform: (editor?: DomainRequestEditor) => T | Promise<T>,
    options: RunOptions<T> = {},
  ): Promise<T> {
    if (!request) return perform();
    const { requestId, subject } = request;
    const owner = domainRequestOwner(subject), fingerprint = digest(intent);
    let statements: ReturnType<typeof prepareJournal>, previous: Stored | undefined;
    try {
      statements = ledger ??= prepareJournal(db);
      previous = statements.read(requestId);
      if (!previous && statements.insert.run(requestId, operation, owner, fingerprint).changes === 0) {
        previous = statements.read(requestId);
        if (!previous) throw new Error('原交易请求无法读取');
      }
    } catch (cause) {
      if (!options.allowWithoutReceipt) throw cause;
      options.onStorageError?.(cause);
      return perform();
    }
    if (previous) {
      assertScope(previous, operation, owner, fingerprint);
      let recorded: Evidence | null;
      try { recorded = decision(previous); }
      catch (cause) {
        if (!options.allowWithoutReceipt) throw cause;
        options.onStorageError?.(cause);
        return perform();
      }
      if (!recorded) throw new ContractError(409, 'trade_request_pending', '原请求结果尚未确认，请用原编号查询');
      if ('rejection' in recorded) throw new ContractError(recorded.status, recorded.code, recorded.message);
      return options.replay ? options.replay() : recorded.value as T;
    }
    let acceptanceWritten = false;
    let dispatched = false;
    try {
      return await perform({
        markDispatched() {
          dispatched = true;
        },
        record(reference, value, acceptedAt = Date.now(), index) {
          dispatched = true;
          const recorded = decision(statements.read(requestId));
          if (recorded && (!('receipt' in recorded) || recorded.receipt.reference.kind !== reference.kind || recorded.receipt.reference.id !== reference.id || recorded.index !== index)) {
            throw new Error('交易回执的业务引用已变化');
          }
          const receipt = recorded?.receipt ?? { reference, acceptedAt };
          statements.save(requestId, { receipt, value, ...(index === undefined ? {} : { index }) });
          acceptanceWritten = true;
        },
      });
    } catch (cause) {
      const refusal = !acceptanceWritten ? options.refusal?.(cause) : undefined;
      if (refusal) {
        try { statements.save(requestId, refusal); }
        catch (error) { options.onStorageError?.(error); }
      } else if (!acceptanceWritten && !dispatched) {
        try { statements.removePending(requestId); }
        catch (error) { options.onStorageError?.(error); }
      }
      throw cause;
    }
  }

  function acceptedRow(operation: string, id: string): Accepted | undefined {
    if (!ledger) throw new Error('交易回执库不可用');
    const row = ledger.read(id);
    const evidence = row?.operation === operation ? decision(row) : null;
    return evidence && 'receipt' in evidence ? evidence : undefined;
  }

  return {
    run,
    /** A missing row is meaningful only when the lookup succeeded. This read does not require a writable journal. */
    lookupReceipt(request: DomainRequest, operation: string, intent: unknown): TradeRequestReceipt | undefined {
      const row = ledger ? ledger.read(request.requestId) : db.prepare(readRequestSql).get(request.requestId) as Stored | undefined;
      if (!row) return undefined;
      assertScope(row, operation, domainRequestOwner(request.subject), digest(intent));
      const evidence = decision(row);
      if (!evidence) throw new ContractError(409, 'trade_request_pending', '原请求结果尚未确认，请用原编号查询');
      if ('rejection' in evidence) throw new ContractError(evidence.status, evidence.code, evidence.message);
      return evidence.receipt;
    },
    /** A reducing command already happened. Persist its original evidence without dispatching the command again. */
    recoverAcceptance(id: string, operation: string, owner: string, intent: unknown, receipt: TradeRequestReceipt, value: unknown): void {
      const statements = ledger ??= prepareJournal(db);
      const fingerprint = digest(intent);
      withImmediateTransaction(db, () => {
        const row = statements.read(id);
        if (row) assertScope(row, operation, owner, fingerprint);
        const existing = decision(row);
        if (existing) {
          if (!('receipt' in existing) || existing.receipt.reference.kind !== receipt.reference.kind || existing.receipt.reference.id !== receipt.reference.id) {
            throw new Error('交易回执的业务引用已变化');
          }
        } else {
          if (!row && !statements.insert.run(id, operation, owner, fingerprint).changes) throw new Error('交易请求编号未能登记');
          if (!statements.save(id, { receipt, value }).changes) throw new Error('交易回执未能保存');
        }
      });
    },
    // A native transaction may provide its own binding when this ledger cannot record a reducing action.
    assertScopeIfKnown(request: DomainRequest, operation: string, intent: unknown): void {
      let row: Stored | undefined;
      try { row = ledger?.read(request.requestId); }
      catch { return; }
      if (row) assertScope(row, operation, domainRequestOwner(request.subject), digest(intent));
    },
    // Local reconciliation already has the exact recorded ID. The public reader always uses status and checks its owner.
    acceptedValue(operation: string, id: string): unknown {
      return acceptedRow(operation, id)?.value;
    },
    reviseRequest(operation: string, id: string, project: (value: unknown) => unknown | undefined): boolean {
      if (!ledger) throw new Error('交易回执库不可用');
      return withImmediateTransaction(db, () => {
        const accepted = acceptedRow(operation, id);
        if (!accepted) return false;
        const value = project(accepted.value);
        if (value === undefined) return false;
        ledger!.save(id, { ...accepted, value });
        return true;
      });
    },
    has(id: string): boolean {
      if (!ledger) throw new Error('交易回执库不可用');
      return ledger.read(id) !== undefined;
    },
    status(operation: string, id: string, subject: string): TradeRequestResolution {
      if (!ledger) return { state: 'unavailable' };
      const row = ledger.read(id);
      if (!row || row.operation !== operation || row.owner !== domainRequestOwner(subject)) return { state: 'unknown' };
      const recorded = decision(row);
      if (!recorded) return { state: 'unknown' };
      if ('rejection' in recorded) return { state: 'rejected', code: recorded.rejection };
      return { state: 'accepted', receipt: recorded.receipt, result: { state: 'available', value: recorded.value } };
    },
    values(referenceIndex: string): unknown[] {
      if (!ledger) return [];
      const records = ledger.related.all(referenceIndex) as { accepted: string | null }[];
      const out: unknown[] = [];
      for (const row of records) {
        if (!row.accepted) continue;
        const recorded = decision({ operation: '', owner: '', fingerprint: '', accepted: row.accepted });
        if (recorded && 'receipt' in recorded) out.push(recorded.value);
      }
      return out;
    },
    revise(referenceId: string, project: (operation: string, value: unknown) => unknown | undefined): void {
      const statements = ledger ??= prepareJournal(db);
      withImmediateTransaction(db, () => {
        const records = statements.related.all(referenceId) as { id: string; operation: string; accepted: string | null }[];
        for (const row of records) {
          if (!row.accepted) continue;
          const recorded = decision({ operation: row.operation, owner: '', fingerprint: '', accepted: row.accepted });
          if (!recorded || !('receipt' in recorded)) continue;
          const value = project(row.operation, recorded.value);
          if (value !== undefined) statements.save(row.id, { ...recorded, value });
        }
      });
    },
  };
}
