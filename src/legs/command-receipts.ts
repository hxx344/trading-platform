import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ContractError, reject } from '../contracts.ts';
import { TRADE_REQUEST_CONFLICT_CODE, type TradeRequestResolution } from '../trade-request.ts';

export const commandDigest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

interface CommandReceipt {
  kind: string;
  digest: string;
  session: string;
  job_id: string;
  accepted_at: number | null;
  pair_identity: string | null;
  refusal_code: string | null;
  refusal_message: string | null;
}

/** The published schema version stays fixed. Older writers can keep their original commands and pruning SQL. */
export function installCommandReceipts(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS trade_request_receipts (
      request_id TEXT PRIMARY KEY, kind TEXT NOT NULL, digest TEXT NOT NULL, session TEXT NOT NULL,
      job_id TEXT NOT NULL, accepted_at INTEGER NOT NULL, pair_identity TEXT, refusal_code TEXT, refusal_message TEXT);
    CREATE TRIGGER IF NOT EXISTS trade_request_archive AFTER DELETE ON commands
    BEGIN
      INSERT OR IGNORE INTO trade_request_receipts(request_id, kind, digest, session, job_id, accepted_at)
        VALUES (OLD.request_id, OLD.kind, OLD.digest, OLD.session, OLD.job_id, OLD.accepted_at);
    END;
    CREATE TRIGGER IF NOT EXISTS trade_request_no_reuse BEFORE INSERT ON commands
      WHEN EXISTS (SELECT 1 FROM trade_request_receipts WHERE request_id = NEW.request_id)
    BEGIN
      SELECT RAISE(ABORT, 'request_reused');
    END;
  `);
}

export function readCommandReceipt(db: DatabaseSync, requestId: string): CommandReceipt | undefined {
  const row = db.prepare(`
    SELECT kind, digest, session, job_id, accepted_at, pair_identity, refusal_code, refusal_message
      FROM trade_request_receipts WHERE request_id = ?
    UNION ALL
    SELECT kind, digest, session, job_id, accepted_at, NULL, NULL, NULL FROM commands WHERE request_id = ?
    LIMIT 1`).get(requestId, requestId) as CommandReceipt | undefined;
  return row ?? readNativeStart(db, requestId);
}

function readNativeStart(db: DatabaseSync, requestId: string): CommandReceipt | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'native_spread_rules'").get()) return;
  // Native starts already recorded the preview ID, original request and session atomically in this table.
  const rule = db.prepare(`
    SELECT id, session, CASE WHEN json_valid(json) THEN json_extract(json, '$.createdAt') END AS accepted_at
      FROM native_spread_rules WHERE request = ?`).get(requestId) as { id: string; session: string; accepted_at: number | null } | undefined;
  if (!rule) return;
  return { kind: 'native-start', digest: commandDigest({ kind: 'native-start', previewId: rule.id, confirmLive: true }),
    session: rule.session, job_id: rule.id, accepted_at: rule.accepted_at, pair_identity: null, refusal_code: null, refusal_message: null };
}

export function replayedCommand(db: DatabaseSync, requestId: string, kind: string, digest: string, session: string, { acceptedOnly = false } = {}): CommandReceipt | undefined {
  const row = readCommandReceipt(db, requestId);
  if (row && (row.kind !== kind || row.digest !== digest || row.session !== session)) {
    reject(TRADE_REQUEST_CONFLICT_CODE, '请求编号已用于其他内容', 409);
  }
  if (row?.refusal_code) {
    if (acceptedOnly) return;
    reject(row.refusal_code, row.refusal_message ?? '预览已不可用，请重新预览', 409);
  }
  return row;
}

interface CommandInput {
  requestId: string; kind: string; digest: string; session: string; target: string; acceptedAt: number;
}

/** Keep the original stop transaction available if the optional receipt projection fails. */
export function applyStopCommand<T>(db: DatabaseSync, write: <R>(operation: () => R) => R,
    command: CommandInput & { pairIdentity?: string }, apply: () => T, replay: () => T): T {
  const { requestId, kind, digest, session } = command;
  const result = write(() => {
    const original = db.prepare('SELECT kind,digest,session FROM commands WHERE request_id=?').get(requestId);
    let archived;
    try {
      // Read only this row even if a column used by the public status projection is damaged.
      archived = db.prepare('SELECT * FROM trade_request_receipts WHERE request_id=?').get(requestId);
    } catch { /* The original command table and fenced stop are still usable. */ }
    const prior = original ?? archived ?? readNativeStart(db, requestId);
    for (const row of [prior, archived]) {
      if (row && ((row.kind !== undefined && row.kind !== kind) || (row.digest !== undefined && row.digest !== digest) ||
        (row.session !== undefined && row.session !== session))) {
        reject(TRADE_REQUEST_CONFLICT_CODE, '请求编号已用于其他内容', 409);
      }
    }
    const value = prior ? replay() : apply();
    let receiptAvailable = false;
    try {
      if (!prior) recordCommand(db, command);
      const receipt = readCommandReceipt(db, requestId);
      receiptAvailable = !!receipt && !receipt.refusal_code;
    } catch (error) {
      if (!db.isTransaction) throw error;
    }
    return { value, receiptAvailable };
  });
  if (!result.receiptAvailable) reject('trade_request_unavailable', '已记录停止，请求回执暂不可用', 503);
  return result.value;
}

export function decidePreviewCommand<T>(db: DatabaseSync, write: <R>(operation: () => R) => R, command: CommandInput, run: () => T): T {
  const decision = write(() => {
    db.exec('SAVEPOINT decide_trade_preview');
    try {
      const value = run();
      db.exec('RELEASE decide_trade_preview');
      return { ok: true as const, value };
    } catch (error) {
      if (!(error instanceof ContractError) || error.status !== 409 ||
          !['preview_invalid', 'preview_generation', 'native_preview'].includes(error.code)) throw error;
      db.exec('ROLLBACK TO decide_trade_preview; RELEASE decide_trade_preview');
      const preview = db.prepare('SELECT session FROM previews WHERE id=?').get(command.target);
      if (preview && preview.session !== command.session) throw error;
      // An authorized lookup of this normalized preview has already proved it cannot dispatch.
      db.prepare(`INSERT OR IGNORE INTO trade_request_receipts
        (request_id, kind, digest, session, job_id, accepted_at, refusal_code, refusal_message)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(command.requestId, command.kind, command.digest, command.session, command.target, command.acceptedAt, error.code, error.message);
      return { ok: false as const, refusal: error };
    }
  });
  if (!decision.ok) throw decision.refusal;
  return decision.value;
}

export function recordCommand(db: DatabaseSync, { requestId, kind, digest, session, target, acceptedAt, pairIdentity }: CommandInput & { pairIdentity?: string }): void {
  db.prepare('INSERT INTO commands(request_id, kind, digest, session, job_id, accepted_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(requestId, kind, digest, session, target, acceptedAt);
  if (pairIdentity === undefined) return;
  try {
    db.prepare('INSERT INTO trade_request_receipts(request_id, kind, digest, session, job_id, accepted_at, pair_identity) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(requestId, kind, digest, session, target, acceptedAt, pairIdentity);
  } catch (error) {
    // The original command proves acceptance. Failure to bind its current pair projection cannot veto the action.
    if (!db.isTransaction) throw error;
  }
}

/** A committed receipt still identifies the original command if its current result cannot be read. */
export function commandResolution(row: CommandReceipt, kind: string, project: () => unknown): TradeRequestResolution {
  if (row.refusal_code) return { state: 'rejected', code: 'precondition_failed' };
  const receipt = { acceptedAt: row.accepted_at, reference: { kind, id: row.job_id } };
  try {
    const value = project();
    if (value !== null && value !== undefined) return { state: 'accepted', receipt, result: { state: 'available', value } };
  } catch {
    // Older or damaged business state can be unreadable while the receipt remains intact.
  }
  return { state: 'accepted', receipt, result: { state: 'unavailable' } };
}
