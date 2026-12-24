import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, unlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { ContractError } from '../contracts.ts';
import type { TradeRequestResolution } from '../trade-request.ts';
import { isIncrementalOrder, isMakerMode, type Job, type LegacyVenue, type Observation, type Order, type PairConfig, type RebalanceState, type Receipt, type State } from './types.ts';
import { disarmAdl, reportAdlTransition, settleAdlStatus } from './adl-outcome.ts';
import { ownedSymbolMap } from './pair.ts';

export const venues = ['GATE', 'BINANCE', 'OKX'] as const;
export const flat = (): Record<LegacyVenue, string> => ({ GATE: '0', BINANCE: '0', OKX: '0' });
export const digest = (text: string) => createHash('sha256').update(text).digest('hex');

export type FillSample = { first: number; last: number; average: string | null };

export interface PendingEvidence {
  pendingId: string | null;
  pendingFill: string;
  pendingUpdate: number;
  pendingOrderUpdate?: number;
  pendingOrderFill?: string;
  pendingOrderAvg?: string | null;
  pendingOrderRegressed?: boolean;
  pendingPositive: boolean;
  pendingConflict: boolean;
  /** Only an isolated maker report conflict can carry a completed batch's position evidence. */
  pendingMakerRecheck?: {
    firstGateFillAt?: number;
    positions?: Partial<Record<LegacyVenue, [string, string]>>;
    samples?: [string, FillSample][];
  };
  pendingIdentityConflict?: boolean;
  pendingAliases?: Observation[];
  pendingReads: number;
  pendingTrades: Record<string, Observation>;
  orderEvidence: boolean;
}
export type EvidenceSlot = 'pending' | 'ioc' | 'rebalance';
export const emptyEvidence = (): PendingEvidence => ({
  pendingId: null, pendingFill: '0', pendingUpdate: 0, pendingOrderUpdate: 0, pendingOrderFill: '0', pendingOrderAvg: null,
  pendingOrderRegressed: false, pendingPositive: false, pendingMakerRecheck: undefined,
  pendingConflict: false, pendingIdentityConflict: false, pendingAliases: [], pendingReads: 0, pendingTrades: {}, orderEvidence: false,
});
export interface Ledger extends PendingEvidence {
  adl?: import('./adl.ts').AdlState;
  iocEvidence?: PendingEvidence;
  binding: { uid: string; fingerprint: string } | null;
  bindingVersion: string;
  leverage: State['pendingLeverage'];
  notice: string | null;
  owned: Record<LegacyVenue, string>;
  ownedBySymbol?: Record<string, string>;
  activePair?: PairConfig;
  /** 独立于最近的任务，任何非空仓位均沿用原除息归属，禁止被普通部分平仓覆盖。 */
  dividendPosition?: Job['plan'];
  rebalance?: RebalanceState;
  job: Job | null;
  // Persisted from before the first dispatch through BOTH terminal fills and the subsequent position read.
  inBatch: boolean;
  pendingAt: number | null;
}
export interface Command { requestId: string; operation: string; subject: string; hash: string }
type StoredExecution = Order & { _performanceBinding?: string };
function readExecution(payload: string) {
  const parsed = JSON.parse(payload) as StoredExecution;
  const binding = parsed._performanceBinding;
  delete parsed._performanceBinding;
  return { order: parsed as Order, binding };
}
export interface ExecutionRecord { rowid: number; jobId: string | null; order: Order }
interface Decision extends Command { at: number; receipt: Receipt | null; rejection: string | null }
export const conflict = (message: string) => new ContractError(409, 'precondition_failed', message);

type Stmt = ReturnType<DatabaseSync['prepare']>;
interface PreparedStatements {
  selectCmd: Stmt;
  insertCmd: Stmt;
  updateCmdReject: Stmt;
  updateLedger: Stmt;
  insertExec: Stmt;
  pruneCmds: Stmt;
  pruneExecs: Stmt;
}

export function openLedger(dir: string, assertWriter: () => void, onBlock?: () => void, now = Date.now,
  notify?: (key: string, message: string) => void) {
  assertWriter();
  const dbPath = join(dir, 'crossex-koru.sqlite');
  let revision = 0;
  let state: Ledger = {
    binding: null, bindingVersion: randomUUID(), leverage: null, notice: null, owned: flat(), job: null,
    inBatch: false, pendingAt: null, ...emptyEvidence(),
  };
  let unsaved: PendingEvidence | undefined;
  let unsavedIoc: PendingEvidence | undefined;
  let unsavedRebalance: PendingEvidence | undefined;
  const blocked = () => !!(unsaved || unsavedIoc || unsavedRebalance);
  let closed = false;
  let commits = 0;
  let db: DatabaseSync | null = null;
  let stmts: PreparedStatements | null = null;
  const marker = (text: string) => join(dir, 'crossex-koru-' + digest(text) + '.hold');
  const adlMarker = () => state.adl?.arm?.idle
    ? marker(JSON.stringify(['adl-stop', state.bindingVersion, state.adl.arm.job, state.adl.arm.since])) : undefined;
  function holdAdlRestart() {
    const path = adlMarker();
    if (!path) return;
    try {
      assertWriter();
      writeFileSync(path, '', { flag: 'wx', mode: 0o600, flush: true });
    } catch { /* The writer stays halted even if both persistence paths fail. */ }
  }

  function assertOpen() {
    if (closed) throw new Error('执行账本已关闭');
  }
  function close() {
    if (closed) return;
    closed = true;
    const handle = db;
    db = null;
    stmts = null;
    handle?.close();
  }
  function ensureDb(): { db: DatabaseSync; stmts: PreparedStatements } {
    assertOpen();
    if (db && stmts) return { db, stmts };
    const handle = new DatabaseSync(dbPath);
    try {
      handle.exec(`
        PRAGMA busy_timeout = 0;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS commands (requestId TEXT PRIMARY KEY, operation TEXT, subject TEXT, hash TEXT, at INTEGER, receipt TEXT, rejection TEXT);
        CREATE TABLE IF NOT EXISTS executions (text TEXT PRIMARY KEY, jobId TEXT, payload TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS idx_executions_jobId ON executions(jobId);
      `);
      handle.prepare('INSERT OR IGNORE INTO ledger VALUES(1,0,?)').run(JSON.stringify(state));
      const prepared: PreparedStatements = {
        selectCmd: handle.prepare('SELECT * FROM commands WHERE requestId=?'),
        insertCmd: handle.prepare('INSERT INTO commands VALUES(?,?,?,?,?,?,?)'),
        updateCmdReject: handle.prepare('UPDATE commands SET receipt=NULL, rejection=? WHERE requestId=?'),
        updateLedger: handle.prepare('UPDATE ledger SET payload=?, revision=revision+1 WHERE id=1 AND revision=?'),
        insertExec: handle.prepare('INSERT INTO executions VALUES(?,?,?)'),
        pruneCmds: handle.prepare(`
          DELETE FROM commands WHERE requestId IS NOT ? AND requestId IS NOT ? AND rowid NOT IN (
            SELECT rowid FROM commands ORDER BY rowid DESC LIMIT 500
          )
        `),
        pruneExecs: handle.prepare(`
          DELETE FROM executions WHERE jobId IS NOT ? AND rowid NOT IN (
            SELECT rowid FROM executions ORDER BY rowid DESC LIMIT 1000
          )
        `),
      };
      db = handle;
      stmts = prepared;
      return { db, stmts };
    } catch (error) {
      try { handle.close(); } catch { /* ignore */ }
      db = null;
      stmts = null;
      throw error;
    }
  }
  function decision(requestId: string): Decision | null {
    assertOpen();
    if (!stmts) return null;
    const row = stmts.selectCmd.get(requestId);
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
    assertOpen();
    assertWriter();
    const { stmts: s } = ensureDb();
    s.insertCmd.run(cmd.requestId, cmd.operation, cmd.subject, cmd.hash, at, null, reason);
  }
  // No state escapes an unsuccessful commit. The revision also fences a replaced writer's stale snapshot.
  function commit(
    change: (draft: Ledger) => void,
    result?: Decision,
    order?: Order,
    reject?: { requestId: string; rejection: string },
  ) {
    assertOpen();
    const previous = state;
    const draft = structuredClone(state);
    change(draft);
    if (draft.adl) settleAdlStatus(previous, draft, now());
    assertWriter();
    const { db: handle, stmts: s } = ensureDb();
    handle.exec('BEGIN IMMEDIATE');
    try {
      if (s.updateLedger.run(JSON.stringify(draft), revision).changes !== 1) throw conflict('执行账本已由其他实例接手');
      if (result) s.insertCmd.run(
        result.requestId, result.operation, result.subject, result.hash, result.at,
        result.receipt ? JSON.stringify(result.receipt) : null, result.rejection,
      );
      if (reject && s.updateCmdReject.run(reject.rejection, reject.requestId).changes !== 1) {
        throw conflict('未找到待更新的命令记录');
      }
      if (order) s.insertExec.run(order.text, draft.job!.id, JSON.stringify({ ...order, _performanceBinding: draft.bindingVersion }));
      if ((commits + 1) % 64 === 0) {
        s.pruneCmds.run(draft.leverage?.requestId ?? null, result?.requestId ?? reject?.requestId ?? null);
        s.pruneExecs.run(draft.job?.id ?? null);
      }
      handle.exec('COMMIT');
      state = draft;
      revision++;
      commits++;
    } catch (error) {
      try { if (handle.isTransaction) handle.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
    if (notify && state.adl?.incident) {
      try { reportAdlTransition(previous, state, notify); } catch { /* A committed result survives notification failure. */ }
    }
  }
  function update(change: (draft: Ledger) => void, result?: Decision, order?: Order) {
    assertOpen();
    if (blocked()) throw conflict('委托证据尚未落盘，暂停变更');
    commit(change, result, order);
  }
  function rejectAccepted(requestId: string, rejection: string, change: (draft: Ledger) => void) {
    assertOpen();
    if (blocked()) throw conflict('委托证据尚未落盘，暂停变更');
    commit(change, undefined, undefined, { requestId, rejection });
  }
  // Keep one source of truth in the existing rebalance record, including on upgrades.
  function rebalanceEvidence(): PendingEvidence | undefined {
    if (unsavedRebalance) return unsavedRebalance;
    const p = state.rebalance?.pending;
    if (!p) return;
    return {
      pendingId: p.orderId, pendingFill: p.filled, pendingUpdate: p.orderUpdateAt ?? 0,
      pendingOrderUpdate: p.orderRowAt ?? 0, pendingOrderFill: p.orderFill ?? '0',
      pendingOrderAvg: p.orderAvg ?? null, pendingOrderRegressed: Boolean(p.orderRegressed),
      pendingPositive: p.positive, pendingConflict: p.conflict, pendingIdentityConflict: p.conflict,
      orderEvidence: !!p.evidenceSeen,
      pendingReads: p.reads, pendingTrades: p.trades ?? {}, pendingAliases: p.aliases,
    };
  }
  function applyRebalanceEvidence(draft: Ledger, next: PendingEvidence) {
    const p = draft.rebalance!.pending!;
    // Start the conflict window on detection. An old history row replayed when
    // refreshing the handoff screen must not restart it on every read.
    if (!p.conflict && next.orderEvidence) p.updatedAt = now();
    else if (p.conflict && next.pendingUpdate > p.updatedAt) p.updatedAt = Math.min(next.pendingUpdate, now());
    p.orderId = next.pendingId;
    p.filled = next.pendingFill;
    p.orderUpdateAt = next.pendingUpdate;
    p.orderRowAt = next.pendingOrderUpdate ?? 0;
    p.orderFill = next.pendingOrderFill ?? '0';
    p.orderAvg = next.pendingOrderAvg ?? null;
    p.orderRegressed = Boolean(next.pendingOrderRegressed);
    p.positive = next.pendingPositive;
    p.conflict = next.pendingConflict;
    p.evidenceSeen = next.orderEvidence;
    p.reads = next.pendingReads;
    p.trades = next.pendingTrades;
    p.aliases = next.pendingAliases;
  }
  // Never let a failed observation be followed by a successful settlement or handoff.
  // The marker contains no account data. A crash before recovery makes this one intent
  // unverifiable. A crash before dispatch, with no evidence, has no such marker.
  function saveEvidence(next: PendingEvidence, slot: EvidenceSlot = 'pending') {
    const text = slot === 'rebalance' ? state.rebalance!.pending!.intent.text : state.job![slot]!.text;
    try { update(draft => {
      if (slot === 'rebalance') applyRebalanceEvidence(draft, next);
      else if (slot === 'ioc') draft.iocEvidence = next;
      else Object.assign(draft, next);
    }); }
    catch (error) {
      const firstBlock = !blocked();
      if (slot === 'rebalance') unsavedRebalance = next;
      else if (slot === 'ioc') unsavedIoc = next;
      else unsaved = next;
      try {
        assertWriter();
        writeFileSync(marker(text), '', { flag: 'wx', mode: 0o600, flush: true });
      } catch { /* A previous failed write may already have fenced this intent. */ }
      if (firstBlock) onBlock?.();
      throw error;
    }
  }
  function recover(change: (draft: Ledger) => void) {
    const adlStop = adlMarker();
    const texts = [unsaved && state.job?.pending?.text, unsavedIoc && state.job?.ioc?.text,
      unsavedRebalance && state.rebalance?.pending?.intent.text];
    commit(draft => {
      if (unsaved) Object.assign(draft, unsaved);
      if (unsavedIoc) draft.iocEvidence = unsavedIoc;
      if (unsavedRebalance) applyRebalanceEvidence(draft, unsavedRebalance);
      change(draft);
    });
    for (const text of texts) if (text) {
      try { unlinkSync(marker(text)); } catch { /* Surviving markers fail closed on restart. */ }
    }
    if (adlStop && !state.adl?.arm) {
      try { unlinkSync(adlStop); } catch { /* Only this grant is fenced. */ }
    }
    unsaved = undefined;
    unsavedIoc = undefined;
    unsavedRebalance = undefined;
  }
  if (existsSync(dbPath)) {
    try {
      const { db: handle } = ensureDb();
      const row = handle.prepare('SELECT revision,payload FROM ledger WHERE id=1').get()!;
      revision = Number(row.revision);
      state = JSON.parse(String(row.payload)) as Ledger;
      const adlStop = adlMarker();
      if (adlStop && lstatSync(adlStop, { throwIfNoEntry: false })) {
        update(draft => {
          const reason = '上次停止保护时账本写入失败，已撤销自动只减，请人工核对';
          disarmAdl(draft, reason);
          draft.adl!.restartNote = reason;
        });
        try { unlinkSync(adlStop); } catch { /* The matching grant is already disarmed. */ }
      }
      for (const slot of ['pending', 'ioc'] as const) {
        const text = state.job?.[slot]?.text;
        if (!text) continue;
        const evidence = slot === 'ioc' ? state.iocEvidence : state;
        let interrupted = false;
        try { lstatSync(marker(text)); interrupted = true; }
        catch (error) { interrupted = (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
        if (interrupted || !evidence || evidence.pendingReads > 0 || !evidence.pendingTrades) {
          update(draft => {
            const e = slot === 'ioc' ? draft.iocEvidence ??= emptyEvidence() : draft;
            if (isMakerMode(draft.job?.plan.mode) && isIncrementalOrder(draft.job?.[slot])
                && (interrupted || !evidence?.pendingTrades)) {
              e.pendingIdentityConflict = true;
            }
            e.pendingTrades ??= {};
            e.pendingReads = 0;
            delete e.pendingMakerRecheck;
            e.pendingConflict = e.orderEvidence = true;
          });
          if (interrupted) {
            try { unlinkSync(marker(text)); } catch { /* ignore */ }
          }
        }
      }
      if (!state.ownedBySymbol) state.ownedBySymbol = ownedSymbolMap(state.owned);
      if (state.rebalance?.pending?.intent?.text) {
        const rebText = state.rebalance.pending.intent.text;
        let interrupted = false;
        try { lstatSync(marker(rebText)); interrupted = true; }
        catch (error) { interrupted = (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
        if (interrupted || state.rebalance.pending.reads > 0) {
          update(draft => {
            if (draft.rebalance?.pending) {
              draft.rebalance.pending.reads = 0;
              draft.rebalance.pending.conflict = true;
              draft.rebalance.pending.updatedAt = now();
            }
          });
          if (interrupted) {
            try { unlinkSync(marker(rebText)); } catch { /* ignore */ }
          }
        }
      }
      if (!state.bindingVersion) update(draft => { draft.bindingVersion = randomUUID(); });
    } catch (error) {
      close();
      throw error;
    }
  }
  return {
    get state() { return state; }, get revision() { return revision; },
    performanceOrders() {
      assertOpen();
      const owned = ownedSymbolMap(state.owned, state.ownedBySymbol);
      const pending = !!(state.job?.pending || state.job?.ioc || state.rebalance?.pending || state.inBatch || blocked());
      const raw = db?.prepare('SELECT rowid, jobId, payload FROM executions ORDER BY rowid DESC LIMIT 5001').all() ?? [];
      const orders: Order[] = [];
      let gap = raw.length > 5000;
      let previous = 0;
      for (const row of raw.slice(0, 5000).reverse()) {
        const rowid = Number(row.rowid);
        if (rowid !== previous + 1) gap = true;
        previous = rowid;
        const { order, binding } = readExecution(String(row.payload));
        if (binding === state.bindingVersion || (binding === undefined && state.job && row.jobId === state.job.id)) orders.push(order);
        else if (!binding) gap = true;
      }
      return { orders, owned, pending, gap };
    },
    // The executions index retains this job across pruning. Never use the 20-row display tail as a ledger.
    currentExecutions(limit: number): Order[] {
      assertOpen();
      if (!db || !state.job) return [];
      return db.prepare('SELECT payload FROM executions WHERE jobId=? ORDER BY rowid LIMIT ?')
        .all(state.job.id, limit).map(row => readExecution(String(row.payload)).order);
    },
    recentExecutions(limit: number): { rows: ExecutionRecord[]; truncated: boolean } {
      assertOpen();
      if (!db || limit <= 0) return { rows: [], truncated: false };
      const raw = db.prepare('SELECT rowid, jobId, payload FROM executions ORDER BY rowid DESC LIMIT ?')
        .all(limit + 1) as { rowid: number; jobId: string | null; payload: string }[];
      const truncated = raw.length > limit;
      const sliced = truncated ? raw.slice(0, limit) : raw;
      sliced.reverse();
      return {
        rows: sliced.map(row => ({
          rowid: Number(row.rowid),
          jobId: row.jobId === null ? null : String(row.jobId),
          order: readExecution(String(row.payload)).order,
        })),
        truncated,
      };
    },
    get evidence() { return unsaved ?? state; }, get iocEvidence() { return unsavedIoc ?? state.iocEvidence; },
    get rebalanceEvidence() { return rebalanceEvidence(); },
    get blocked() { return blocked(); },
    saveEvidence, recover, rejectAccepted, holdAdlRestart,
    replay, status, decision, refuse, update, close,
  };
}
export type Book = ReturnType<typeof openLedger>;
