import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ContractError, UUID, text } from '../contracts.ts';
import { TRADE_REQUEST_CONFLICT_CODE, type TradeRequestReceipt, type TradeRequestResolution } from '../trade-request.ts';

export interface DomainRequest {
  requestId: string;
  subject: string;
}

interface Accepted {
  receipt: TradeRequestReceipt;
  value: unknown;
}

export interface DomainRequestEditor {
  record(reference: TradeRequestReceipt['reference'], value: unknown, acceptedAt?: number): void;
}

type Stored = {
  operation: string;
  owner: string;
  fingerprint: string;
  accepted: Accepted | null;
};

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Numbered legacy operations also accept their original non-UUID IDs. */
export function domainRequest(requestId: unknown, subject: string | undefined, pattern = UUID): DomainRequest | undefined {
  if (requestId === undefined || subject === undefined) return undefined;
  return { requestId: text(requestId, '请求编号', pattern), subject };
}

/** Each caller supplies its own database, already protected by its normal single-writer rules. */
export function openDomainRequestJournal(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS domain_trade_requests (
    id TEXT PRIMARY KEY, operation TEXT NOT NULL, owner TEXT NOT NULL, fingerprint TEXT NOT NULL,
    reference_id TEXT, accepted TEXT
  );
  CREATE INDEX IF NOT EXISTS domain_trade_requests_reference ON domain_trade_requests(reference_id)`);
  const get = db.prepare('SELECT operation, owner, fingerprint, accepted FROM domain_trade_requests WHERE id = ?');
  const insert = db.prepare('INSERT OR IGNORE INTO domain_trade_requests (id, operation, owner, fingerprint) VALUES (?, ?, ?, ?)');
  const update = db.prepare('UPDATE domain_trade_requests SET reference_id = ?, accepted = ? WHERE id = ?');
  const related = db.prepare('SELECT id, operation, accepted FROM domain_trade_requests WHERE reference_id = ?');
  const save = (id: string, accepted: Accepted): void => { update.run(accepted.receipt.reference.id, JSON.stringify(accepted), id); };

  function read(id: string): Stored | null {
    const row = get.get(id) as { operation: string; owner: string; fingerprint: string; accepted: string | null } | undefined;
    return row ? { ...row, accepted: row.accepted === null ? null : JSON.parse(row.accepted) as Accepted } : null;
  }

  async function run<T>(
    request: DomainRequest | undefined,
    operation: string,
    intent: unknown,
    perform: (editor?: DomainRequestEditor) => T | Promise<T>,
    replay?: () => T,
  ): Promise<T> {
    if (!request) return perform();
    const { requestId, subject } = request;
    const owner = digest(subject), fingerprint = digest(intent);
    if (insert.run(requestId, operation, owner, fingerprint).changes === 0) {
      const previous = read(requestId);
      if (!previous || previous.operation !== operation || previous.owner !== owner || previous.fingerprint !== fingerprint) {
        throw new ContractError(409, TRADE_REQUEST_CONFLICT_CODE, '请求编号已被用于其他操作');
      }
      if (!previous.accepted) throw new ContractError(409, 'trade_request_pending', '原请求结果尚未确认，请用原编号查询');
      return replay ? replay() : previous.accepted.value as T;
    }
    return perform({
      record(reference, value, acceptedAt = Date.now()) {
        const previous = read(requestId)?.accepted;
        if (previous && (previous.receipt.reference.kind !== reference.kind || previous.receipt.reference.id !== reference.id)) {
          throw new Error('交易回执的业务引用已变化');
        }
        const receipt = previous?.receipt ?? { reference, acceptedAt };
        save(requestId, { receipt, value });
      },
    });
  }

  return {
    run,
    has: (id: string): boolean => !!get.get(id),
    status(operation: string, id: string, subject: string): TradeRequestResolution {
      const row = read(id);
      if (!row?.accepted || row.operation !== operation || row.owner !== digest(subject)) return { state: 'unknown' };
      return { state: 'accepted', receipt: row.accepted.receipt, result: { state: 'available', value: row.accepted.value } };
    },
    revise(referenceId: string, project: (operation: string, value: unknown) => unknown | undefined): void {
      const records = related.all(referenceId) as { id: string; operation: string; accepted: string }[];
      for (const row of records) {
        const accepted = JSON.parse(row.accepted) as Accepted;
        const value = project(row.operation, accepted.value);
        if (value !== undefined) save(row.id, { ...accepted, value });
      }
    },
  };
}
