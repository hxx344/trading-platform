import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ContractError } from '../contracts.ts';
import { TRADE_REQUEST_CONFLICT_CODE } from '../trade-request.ts';
import { domainRequestOwner, openDomainRequestJournal, type DomainRequest, type preflightRefusal } from './domain-request-journal.ts';

type StoredMarker = { id: string; owner: string; session: string; at: number };
type Marker = StoredMarker & { saved?: boolean };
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
  let cursor = '';
  let timer: NodeJS.Timeout | undefined;

  function primary() {
    if (journal) return journal;
    db ??= new DatabaseSync(file);
    db.exec('PRAGMA busy_timeout=0; PRAGMA synchronous=FULL');
    return journal = openDomainRequestJournal(db);
  }
  function retryStore() {
    if (retryDb) return retryDb;
    const opened = new DatabaseSync(retryFile);
    try {
      opened.exec('PRAGMA busy_timeout=0; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS stops (id TEXT PRIMARY KEY, owner TEXT NOT NULL, session TEXT NOT NULL, at INTEGER NOT NULL)');
      return retryDb = opened;
    } catch (cause) { opened.close(); throw cause; }
  }
  function load(id?: string) {
    if (loaded) return;
    const store = retryStore();
    if (id !== undefined) {
      const row = store.prepare('SELECT id,owner,session,at FROM stops WHERE id=?').get(id) as StoredMarker | undefined;
      if (row) pending.set(id, { ...row, saved: true });
      return;
    }
    const rows = store.prepare('SELECT id,owner,session,at FROM stops WHERE id>? ORDER BY id LIMIT 8').all(cursor) as StoredMarker[];
    for (const row of rows) { pending.set(row.id, { ...row, saved: true }); cursor = row.id; }
    loaded = rows.length < 8;
  }
  function saveMarker(marker: Marker) {
    const written = retryStore().prepare('INSERT INTO stops(id,owner,session,at) VALUES (?,?,?,?)').run(marker.id, marker.owner, marker.session, marker.at);
    if (!written.changes) throw new Error('停止补记未能保存');
    marker.saved = true;
  }
  function schedule(delay: number) {
    timer ??= setTimeout(() => {
      timer = undefined;
      try {
        load();
        // Each pass visits at most eight markers. A damaged row must not prevent later IDs from recovering.
        let remaining = Math.min(8, pending.size);
        for (const marker of pending.values()) {
          try {
            primary().recoverAcceptance(marker.id, 'live-stop', marker.owner, [marker.session],
              { reference: reference(marker.session), acceptedAt: marker.at }, stopped());
            if (marker.saved) retryStore().prepare('DELETE FROM stops WHERE id=?').run(marker.id);
            pending.delete(marker.id);
          } catch (cause) {
            if (!marker.saved) { try { saveMarker(marker); } catch (error) { report(error); } }
            if (busy(cause)) break;
            report(cause);
            pending.delete(marker.id); pending.set(marker.id, marker);
          }
          if (--remaining === 0) break;
        }
      } catch (cause) { if (!busy(cause)) report(cause); }
      if (!loaded || pending.size) schedule(Math.min(delay * 2, 5_000));
    }, delay).unref();
  }
  if (!loaded) schedule(250);

  function remember(request: DomainRequest, session: string, at: number) {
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
  return {
    assertNotDeferredStop(request: DomainRequest): void { replay(request); },
    async stop(request: DomainRequest, session: string, authority: ReturnType<typeof openDomainRequestJournal>,
      apply: () => unknown, refusal: (cause: unknown) => ReturnType<typeof preflightRefusal>) {
      let fast: ReturnType<typeof primary>;
      let scopeChecked = false;
      try {
        if (replay(request, session)) return stopped();
        scopeChecked = true;
        fast = primary();
      } catch (cause) {
        if (cause instanceof ContractError) throw cause;
        report(cause);
        authority.assertScopeIfKnown(request, 'live-stop', [session]);
        const result = apply();
        if (scopeChecked) remember(request, session, now());
        return result;
      }
      let storageFailed = false;
      const failed = (cause: unknown) => { storageFailed = true; report(cause); };
      return fast.run(request, 'live-stop', [session], editor => {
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
      clearTimeout(timer); retryDb?.close(); retryDb = undefined; db?.close(); db = undefined; journal = undefined;
    },
  };
}
