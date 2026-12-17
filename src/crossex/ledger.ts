import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, unlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { ContractError } from '../contracts.ts';
import type { TradeRequestResolution } from '../trade-request.ts';
import type { Job, Observation, Order, Receipt, State, Venue } from './types.ts';

export const venues = ['GATE', 'BINANCE', 'OKX'] as const;
export const flat = () => ({ GATE: '0', BINANCE: '0', OKX: '0' });
export const digest = (text: string) => createHash('sha256').update(text).digest('hex');

export interface PendingEvidence {
  pendingId: string | null;
  pendingFill: string;
  pendingUpdate: number;
  pendingPositive: boolean;
  pendingConflict: boolean;
  pendingReads: number;
  pendingTrades: Record<string, Observation>;
  orderEvidence: boolean;
}
export const emptyEvidence = (): PendingEvidence => ({
  pendingId: null, pendingFill: '0', pendingUpdate: 0, pendingPositive: false,
  pendingConflict: false, pendingReads: 0, pendingTrades: {}, orderEvidence: false,
});
export interface Ledger extends PendingEvidence {
  binding: { uid: string; fingerprint: string } | null;
  bindingVersion: string;
  leverage: State['pendingLeverage'];
  notice: string | null;
  owned: Record<Venue, string>;
  job: Job | null;
  // Persisted from before the first dispatch through BOTH terminal fills and the subsequent position read.
  inBatch: boolean;
  pendingAt: number | null;
}
export interface Command { requestId: string; operation: string; subject: string; hash: string }
interface Decision extends Command { at: number; receipt: Receipt | null; rejection: string | null }
export const conflict = (message: string) => new ContractError(409, 'precondition_failed', message);

export function openLedger(dir: string, assertWriter: () => void) {
  assertWriter();
  const db = new DatabaseSync(join(dir, 'crossex-koru.sqlite'));
  try {
    db.exec(`
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS commands (requestId TEXT PRIMARY KEY, operation TEXT, subject TEXT, hash TEXT, at INTEGER, receipt TEXT, rejection TEXT);
      CREATE TABLE IF NOT EXISTS executions (text TEXT PRIMARY KEY, jobId TEXT, payload TEXT NOT NULL);
    `);
    const initial: Ledger = {
      binding: null, bindingVersion: randomUUID(), leverage: null, notice: null, owned: flat(), job: null,
      inBatch: false, pendingAt: null, ...emptyEvidence(),
    };
    db.prepare('INSERT OR IGNORE INTO ledger VALUES(1,0,?)').run(JSON.stringify(initial));
    const row = db.prepare('SELECT revision,payload FROM ledger WHERE id=1').get()!;
    let revision = Number(row.revision);
    let state = JSON.parse(String(row.payload)) as Ledger;
    let unsaved: PendingEvidence | undefined;
    const marker = (text: string) => join(dir, 'crossex-koru-' + digest(text) + '.hold');
    function decision(requestId: string): Decision | null {
      const row = db.prepare('SELECT * FROM commands WHERE requestId=?').get(requestId);
      return row ? { ...row, receipt: row.receipt ? JSON.parse(String(row.receipt)) : null } as Decision : null;
    }
    function status(operation: string, requestId: string, subject: string): TradeRequestResolution {
      const record = decision(requestId);
      if (!record || record.subject !== digest(subject) || operation !== record.operation) return { state: 'unknown' };
      if (record.rejection) return { state: 'rejected', code: 'precondition_failed' };
      return {
        state: 'accepted',
        receipt: { acceptedAt: record.at, reference: { kind: 'crossex', id: record.receipt?.jobId ?? requestId } },
        result: { state: 'available', value: record.receipt },
      };
    }
    function replay(cmd: Command): Receipt | null {
      const row = decision(cmd.requestId);
      if (!row) return null;
      if (row.operation !== cmd.operation || row.subject !== cmd.subject || (row.hash !== cmd.hash && row.hash !== 'sealed')) {
        throw new ContractError(409, 'request_reused', '请求编号已被其他操作使用');
      }
      if (row.rejection) throw conflict(row.rejection);
      return row.receipt;
    }
    // An explicit rejection never touches the active job, account revision or concurrent preview.
    function refuse(cmd: Command, reason: string, at: number) {
      assertWriter();
      db.prepare('INSERT INTO commands VALUES(?,?,?,?,?,NULL,?)').run(
        cmd.requestId, cmd.operation, cmd.subject, cmd.hash, at, reason,
      );
    }
    // No state escapes an unsuccessful commit. The revision also fences a replaced writer's stale snapshot.
    function commit(change: (draft: Ledger) => void, result?: Decision, order?: Order) {
      const draft = structuredClone(state);
      change(draft);
      assertWriter();
      db.exec('BEGIN IMMEDIATE');
      try {
        if (db.prepare('UPDATE ledger SET payload=?, revision=revision+1 WHERE id=1 AND revision=?')
          .run(JSON.stringify(draft), revision).changes !== 1) throw conflict('执行账本已由其他实例接手');
        if (result) db.prepare('INSERT INTO commands VALUES(?,?,?,?,?,?,?)').run(
          result.requestId, result.operation, result.subject, result.hash, result.at,
          result.receipt ? JSON.stringify(result.receipt) : null, result.rejection,
        );
        if (order) db.prepare('INSERT INTO executions VALUES(?,?,?)').run(order.text, draft.job!.id, JSON.stringify(order));
        db.exec('COMMIT');
        state = draft;
        revision++;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
    function update(change: (draft: Ledger) => void, result?: Decision, order?: Order) {
      if (unsaved) throw conflict('委托证据尚未落盘，暂停变更');
      commit(change, result, order);
    }
    // Never let a failed observation be followed by a successful settlement or handoff.
    // The marker contains no account data. A crash before recovery makes this one intent
    // unverifiable. A crash before dispatch, with no evidence, has no such marker.
    function saveEvidence(next: PendingEvidence) {
      const text = state.job!.pending!.text;
      try { update(draft => Object.assign(draft, next)); }
      catch (error) {
        unsaved = next;
        try {
          assertWriter();
          writeFileSync(marker(text), '', { flag: 'wx', mode: 0o600, flush: true });
        } catch { /* A previous failed write may already have fenced this intent. */ }
        throw error;
      }
    }
    function recover(change: (draft: Ledger) => void) {
      const text = state.job?.pending?.text;
      commit(draft => {
        if (unsaved) Object.assign(draft, unsaved);
        change(draft);
      });
      if (unsaved && text) {
        try { unlinkSync(marker(text)); } catch { /* Surviving markers fail closed on restart. */ }
      }
      unsaved = undefined;
    }
    if (state.job?.pending) {
      let interrupted = false;
      try { lstatSync(marker(state.job.pending.text)); interrupted = true; }
      catch (error) { interrupted = (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
      if (interrupted || state.pendingReads > 0 || !state.pendingTrades) update(draft => {
        draft.pendingTrades ??= {};
        draft.pendingReads = 0;
        draft.pendingConflict = draft.orderEvidence = true;
      });
    }
    if (!state.bindingVersion) update(draft => { draft.bindingVersion = randomUUID(); });
    return {
      get state() { return state; }, get revision() { return revision; },
      get evidence() { return unsaved ?? state; }, get blocked() { return !!unsaved; },
      saveEvidence, recover,
      replay, status, decision, refuse, update, close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
export type Book = ReturnType<typeof openLedger>;
