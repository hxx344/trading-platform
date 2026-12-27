import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { ContractError } from '../contracts.ts';
import { TRADE_REQUEST_CONFLICT_CODE, type TradeRequestResolution } from '../trade-request.ts';
import { domainRequestOwner, openDomainRequestJournal, type DomainRequest, type preflightRefusal } from './domain-request-journal.ts';

type StoredMarker = { id: string; owner: string; session: string; at: number };
type Marker = StoredMarker & { saved?: boolean; accepted?: boolean };
const reference = (session: string) => ({ kind: 'mev-live-session', id: session });
const stopped = () => ({ mode: 'observe' });
function busy(cause: unknown) {
  const code = Number((cause as { errcode?: number })?.errcode) & 255;
  return code === 5 || code === 6; // SQLITE_BUSY / SQLITE_LOCKED, including extended result codes.
}

/** Only the reducing command uses a no-wait connection. An independent file can bind its ID even while mev.sqlite is write-locked. */
export function mevStopReceipts(file: string, now: () => number, report: (cause: unknown) => void) {
  const retryFile = join(dirname(file), 'mev-stop-retries.sqlite');
  const pending = new Map<string, Marker>();
  let db: DatabaseSync | undefined, journal: ReturnType<typeof openDomainRequestJournal> | undefined;
  let retryDb: DatabaseSync | undefined, loaded = !existsSync(retryFile);
  let retryStmts: {
    selectOne: StatementSync;
    selectBatch: StatementSync;
    insertStop: StatementSync;
    deleteStop: StatementSync;
  } | undefined;
  let cursor = '';
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  const unavailable = () => new ContractError(503, 'trade_request_unavailable', '暂时无法核对原停止编号，请使用原编号重试');

  function primary() {
    if (closed) throw unavailable();
    if (journal) return journal;
    const opened = new DatabaseSync(file);
    try {
      opened.exec('PRAGMA busy_timeout=0; PRAGMA synchronous=FULL');
      db = opened;
      return journal = openDomainRequestJournal(opened);
    } catch (cause) {
      try { opened.close(); } catch { /* preserve open error */ }
      throw cause;
    }
  }
  function retryStore() {
    if (closed) throw unavailable();
    if (retryDb && retryStmts) return retryStmts;
    const opened = new DatabaseSync(retryFile);
    try {
      opened.exec('PRAGMA busy_timeout=0; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS stops (id TEXT PRIMARY KEY, owner TEXT NOT NULL, session TEXT NOT NULL, at INTEGER NOT NULL)');
      retryStmts = {
        selectOne: opened.prepare('SELECT id,owner,session,at FROM stops WHERE id=?'),
        selectBatch: opened.prepare('SELECT id,owner,session,at FROM stops WHERE id>? ORDER BY id LIMIT 8'),
        insertStop: opened.prepare('INSERT INTO stops(id,owner,session,at) VALUES (?,?,?,?)'),
        deleteStop: opened.prepare('DELETE FROM stops WHERE id=?'),
      };
      retryDb = opened;
      return retryStmts;
    } catch (cause) { opened.close(); throw cause; }
  }
  function load(id?: string) {
    if (loaded || closed) return;
    const stmts = retryStore();
    if (id !== undefined) {
      const row = stmts.selectOne.get(id) as StoredMarker | undefined;
      if (row) pending.set(id, { ...row, saved: true });
      return;
    }
    const rows = stmts.selectBatch.all(cursor) as StoredMarker[];
    for (const row of rows) { pending.set(row.id, { ...row, saved: true }); cursor = row.id; }
    loaded = rows.length < 8;
  }
  function saveMarker(marker: Marker) {
    const written = retryStore().insertStop.run(marker.id, marker.owner, marker.session, marker.at);
    if (!written.changes) throw new Error('停止补记未能保存');
    marker.saved = true;
  }
  function advance(marker: Marker): boolean {
    if (!marker.accepted) {
      try {
        primary().recoverAcceptance(marker.id, 'live-stop', marker.owner, [marker.session],
          { reference: reference(marker.session), acceptedAt: marker.at }, stopped());
        marker.accepted = true;
      } catch (cause) {
        if (!busy(cause)) report(cause);
        if (!marker.saved) {
          try { saveMarker(marker); }
          catch (error) { if (!busy(error)) report(error); }
        }
        return false;
      }
    }
    if (marker.saved) {
      try { retryStore().deleteStop.run(marker.id); }
      catch (cause) {
        if (!busy(cause)) report(cause);
        return false;
      }
    }
    return true;
  }
  function schedule(delay: number) {
    if (closed) return;
    timer ??= setTimeout(() => {
      timer = undefined;
      if (closed) return;
      try { load(); } catch (cause) { if (!busy(cause)) report(cause); }
      // Rotate even on a busy store so other IDs can use whichever database is already writable.
      let remaining = Math.min(8, pending.size);
      for (const marker of pending.values()) {
        pending.delete(marker.id);
        if (!advance(marker)) pending.set(marker.id, marker);
        if (--remaining === 0) break;
      }
      if (!closed && (!loaded || pending.size)) schedule(Math.min(delay * 2, 5_000));
    }, delay).unref();
  }
  if (!loaded) schedule(250);

  function remember(request: DomainRequest, session: string, at: number) {
    if (closed) return;
    const marker = { id: request.requestId, owner: domainRequestOwner(request.subject), session, at };
    pending.set(marker.id, marker);
    try { saveMarker(marker); }
    catch (cause) { report(cause); }
    schedule(250);
  }
  function replay(request: DomainRequest, session?: string) {
    if (!pending.has(request.requestId)) load(request.requestId);
    const marker = pending.get(request.requestId);
    if (!marker) return false;
    if (marker.session !== session || marker.owner !== domainRequestOwner(request.subject)) {
      throw new ContractError(409, TRADE_REQUEST_CONFLICT_CODE, '请求编号已被用于其他操作');
    }
    return true;
  }
  function primaryReplay(fast: ReturnType<typeof primary>, request: DomainRequest, session: string) {
    try {
      const receipt = fast.lookupReceipt(request, 'live-stop', [session]);
      if (!receipt) return false;
      if (receipt.reference.kind === 'mev-live-session' && receipt.reference.id === session) return true;
      throw unavailable();
    } catch (cause) {
      if (cause instanceof ContractError) throw cause;
      report(cause);
      throw unavailable();
    }
  }
  return {
    assertNotDeferredStop(request: DomainRequest): void { replay(request); },
    pendingStatus(requestId: string, subject: string): TradeRequestResolution {
      if (closed) return { state: 'unavailable' };
      if (!pending.has(requestId)) {
        try { load(requestId); }
        catch (cause) {
          if (!busy(cause)) report(cause);
          return { state: 'unavailable' };
        }
      }
      const marker = pending.get(requestId);
      if (!marker || marker.owner !== domainRequestOwner(subject)) return { state: 'unknown' };
      return {
        state: 'accepted',
        receipt: { reference: reference(marker.session), acceptedAt: marker.at },
        result: { state: 'available', value: stopped() },
      };
    },
    async stop(request: DomainRequest, session: string,
      apply: () => unknown, refusal: (cause: unknown) => ReturnType<typeof preflightRefusal>) {
      let markerReadable = true;
      try {
        if (replay(request, session)) return stopped();
      } catch (cause) {
        if (cause instanceof ContractError) throw cause;
        report(cause);
        markerReadable = false;
      }
      let fast: ReturnType<typeof primary>;
      try { fast = primary(); }
      catch (cause) { report(cause); throw unavailable(); }
      if (!markerReadable) {
        if (primaryReplay(fast, request, session)) return stopped();
        throw unavailable();
      }
      let storageFailed = false;
      const failed = (cause: unknown) => { storageFailed = true; report(cause); };
      return fast.run(request, 'live-stop', [session], editor => {
        // The fallback can mean a failed read or a failed insert. Only a verified missing row permits a new stop.
        if (!editor && primaryReplay(fast, request, session)) return stopped();
        const result = apply(), at = now();
        try {
          if (editor) {
            editor.record(reference(session), result, at);
            if (fast.status('live-stop', request.requestId, request.subject).state !== 'accepted') throw new Error('停止回执未能保存');
          }
        }
        catch (cause) { failed(cause); }
        if (storageFailed) remember(request, session, at);
        return result;
      }, { allowWithoutReceipt: true, onStorageError: failed, refusal });
    },
    close() {
      closed = true;
      clearTimeout(timer);
      timer = undefined;
      retryStmts = undefined;
      if (retryDb?.isOpen) retryDb.close();
      retryDb = undefined;
      if (db?.isOpen) db.close();
      db = undefined;
      journal = undefined;
    },
  };
}
