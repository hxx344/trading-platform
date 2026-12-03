import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ContractError, reject } from '../contracts.ts';
import { TRADE_REQUEST_CONFLICT_CODE, type TradeRequestResolution } from '../trade-request.ts';

export const commandDigest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

interface CommandIdentity {
  kind: string;
  digest: string;
  session: string;
  job_id: string;
  accepted_at: number | null;
  refusal_code: string | null;
  refusal_message: string | null;
}

interface CommandReceipt extends CommandIdentity {
  pair_identity: string | null;
}

interface CommandInput {
  requestId: string; kind: string; digest: string; session: string; target: string; acceptedAt: number;
}

type CommandScope = Pick<CommandInput, 'kind' | 'session'>;
type ExpectedIdentity = CommandScope & Pick<CommandInput, 'digest'> & { target?: string };
const conflict = (): never => reject(TRADE_REQUEST_CONFLICT_CODE, '请求编号已用于其他内容', 409);

export function rethrowCommandWrite(error: unknown): never {
  const sqlite = error as { code?: string; errcode?: number; message?: string } | null;
  if (sqlite?.code === 'ERR_SQLITE_ERROR' && sqlite.errcode === 1811 && sqlite.message === TRADE_REQUEST_CONFLICT_CODE) conflict();
  throw error;
}

function assertIdentity(row: CommandIdentity, expected: ExpectedIdentity): void {
  if (row.kind !== expected.kind || row.session !== expected.session || row.digest !== expected.digest ||
    (expected.target !== undefined && row.job_id !== expected.target)) conflict();
}

/** The original writer/pruner keeps its published schema version and only depends on the durable identity archive. */
export function installCommandReceipts(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS trade_request_identities (
      request_id TEXT PRIMARY KEY, kind TEXT NOT NULL, digest TEXT NOT NULL, session TEXT NOT NULL,
      job_id TEXT NOT NULL, accepted_at INTEGER NOT NULL, refusal_code TEXT, refusal_message TEXT);
    CREATE TABLE IF NOT EXISTS trade_request_receipts (
      request_id TEXT PRIMARY KEY, kind TEXT NOT NULL, digest TEXT NOT NULL, session TEXT NOT NULL,
      job_id TEXT NOT NULL, pair_identity TEXT NOT NULL);
    DROP TRIGGER IF EXISTS trade_request_archive;
    DROP TRIGGER IF EXISTS trade_request_no_reuse;
    CREATE TRIGGER trade_request_archive AFTER DELETE ON commands
    BEGIN
      INSERT OR IGNORE INTO trade_request_identities(request_id, kind, digest, session, job_id, accepted_at)
        VALUES (OLD.request_id, OLD.kind, OLD.digest, OLD.session, OLD.job_id, OLD.accepted_at);
    END;
    CREATE TRIGGER trade_request_no_reuse BEFORE INSERT ON commands
      WHEN EXISTS (SELECT 1 FROM trade_request_identities WHERE request_id = NEW.request_id)
    BEGIN
      SELECT RAISE(ABORT, 'request_reused');
    END;
  `);
  db.exec('DROP TRIGGER IF EXISTS trade_request_command_native_no_reuse; DROP TRIGGER IF EXISTS trade_request_native_no_reuse');
  if (hasNativeStarts(db)) {
    // Both writers from v0.166.2 still use these original tables after a rollback.
    db.exec(`
      CREATE TRIGGER trade_request_command_native_no_reuse BEFORE INSERT ON commands
        WHEN EXISTS (SELECT 1 FROM native_spread_rules WHERE request=NEW.request_id)
      BEGIN
        SELECT RAISE(ABORT, 'request_reused');
      END;
      CREATE TRIGGER trade_request_native_no_reuse BEFORE INSERT ON native_spread_rules
        WHEN EXISTS (SELECT 1 FROM commands WHERE request_id=NEW.request)
          OR EXISTS (SELECT 1 FROM trade_request_identities WHERE request_id=NEW.request)
      BEGIN
        SELECT RAISE(ABORT, 'request_reused');
      END;
    `);
  }
}

function readIdentity(db: DatabaseSync, requestId: string, {
  expected, visibility,
}: { expected?: ExpectedIdentity; visibility?: CommandScope } = {}): CommandIdentity | undefined {
  const stored = db.prepare(`
    SELECT kind, digest, session, job_id, accepted_at, refusal_code, refusal_message
      FROM trade_request_identities WHERE request_id=?
    UNION ALL
    SELECT kind, digest, session, job_id, accepted_at, NULL, NULL FROM commands WHERE request_id=?
    LIMIT 1`).get(requestId, requestId) as CommandIdentity | undefined;
  if (!stored || (visibility && (stored.session !== visibility.session || stored.kind !== visibility.kind))) return;
  if (expected) assertIdentity(stored, expected);
  return stored;
}

function hasNativeStarts(db: DatabaseSync): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='native_spread_rules'").get();
}

function readNativeStart(db: DatabaseSync, requestId: string): CommandIdentity | undefined {
  if (!hasNativeStarts(db)) return;
  // Native starts already recorded the preview ID, original request and session atomically in this table.
  const rule = db.prepare(`
    SELECT id, session, CASE WHEN json_valid(json) THEN json_extract(json, '$.createdAt') END AS accepted_at
      FROM native_spread_rules WHERE request=?`).get(requestId) as { id: string; session: string; accepted_at: number | null } | undefined;
  if (!rule) return;
  return { kind: 'native-start', digest: commandDigest({ kind: 'native-start', previewId: rule.id, confirmLive: true }),
    session: rule.session, job_id: rule.id, accepted_at: rule.accepted_at, refusal_code: null, refusal_message: null };
}

export function verifyNativeNumber(db: DatabaseSync, requestId: string): void {
  if (hasNativeStarts(db) && db.prepare('SELECT 1 FROM native_spread_rules WHERE request=?').get(requestId)) conflict();
}

export function readCommandReceipt(db: DatabaseSync, requestId: string, scope?: CommandScope): CommandReceipt | undefined {
  const identity = readIdentity(db, requestId, { visibility: scope })
    ?? (!scope || scope.kind === 'native-start' ? readNativeStart(db, requestId) : undefined);
  if (!identity || (scope && (scope.kind !== identity.kind || scope.session !== identity.session))) return;
  let pairIdentity: string | null = null;
  if (['transfer-enable', 'transfer-config', 'adl-config'].includes(identity.kind)) {
    try {
      const projection = db.prepare('SELECT pair_identity FROM trade_request_receipts WHERE request_id=? AND kind=? AND session=? AND job_id=? AND digest=?')
        .get(requestId, identity.kind, identity.session, identity.job_id, identity.digest)?.pair_identity;
      if (typeof projection === 'string') pairIdentity = projection;
    } catch { /* The committed identity remains authoritative. */ }
  }
  return { ...identity, pair_identity: pairIdentity };
}

export function replayedCommand(db: DatabaseSync, requestId: string, kind: string, digest: string, session: string, { acceptedOnly = false, target }: { acceptedOnly?: boolean; target?: string } = {}): CommandIdentity | undefined {
  const expected = { kind, digest, session, target };
  let row = readIdentity(db, requestId, { expected });
  if (!row && kind === 'native-start') {
    row = readNativeStart(db, requestId);
    if (row) assertIdentity(row, expected);
  } else if (!row) {
    verifyNativeNumber(db, requestId);
  }
  if (row?.refusal_code) {
    if (acceptedOnly) return;
    reject(row.refusal_code, row.refusal_message ?? '预览已不可用，请重新预览', 409);
  }
  return row;
}

/** Stop commits its established business state and its original command together. */
export function applyStopCommand<T>(db: DatabaseSync, write: <R>(operation: () => R) => R, command: CommandInput, apply: () => T, replay: () => T): T {
  return write(() => {
    const prior = readIdentity(db, command.requestId, { expected: command });
    if (prior) {
      if (prior.refusal_code) reject(prior.refusal_code, prior.refusal_message ?? '原请求已拒绝', 409);
      return replay();
    }
    verifyNativeNumber(db, command.requestId);
    // A conflict from the original command table vetoes the action before changing any business state.
    recordCommand(db, command);
    return apply();
  });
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
      recordCommandRefusal(db, command, error);
      return { ok: false as const, refusal: error };
    }
  });
  if (!decision.ok) throw decision.refusal;
  return decision.value;
}

export function recordCommandRefusal(db: DatabaseSync, command: CommandInput, error: Pick<ContractError, 'code' | 'message'>): void {
  try {
    db.prepare(`INSERT INTO trade_request_identities
      (request_id, kind, digest, session, job_id, accepted_at, refusal_code, refusal_message)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(request_id) DO NOTHING`)
      .run(command.requestId, command.kind, command.digest, command.session, command.target, command.acceptedAt, error.code, error.message);
  } catch (error) { rethrowCommandWrite(error); }
}

export function recordCommand(db: DatabaseSync, { requestId, kind, digest, session, target, acceptedAt, pairIdentity }: CommandInput & { pairIdentity?: string }): void {
  try {
    db.prepare('INSERT INTO commands(request_id, kind, digest, session, job_id, accepted_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(requestId, kind, digest, session, target, acceptedAt);
  } catch (error) { rethrowCommandWrite(error); }
  if (pairIdentity === undefined) return;
  try {
    db.prepare('INSERT INTO trade_request_receipts(request_id, kind, digest, session, job_id, pair_identity) VALUES (?, ?, ?, ?, ?, ?)')
      .run(requestId, kind, digest, session, target, pairIdentity);
  } catch (error) {
    // A normal command can still proceed if the original transaction holds and the pair projection is unavailable.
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
