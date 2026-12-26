import { SCANNER_DB, scannerScope } from '../shared/scanner-cache-scope.ts';

type Channel = 'history' | 'metrics';
const MAX_ROWS = 20_000;
const MAX_ROW_SIZE = 16_384;
export const MAX_RETENTION_MS = 86_400_000;

export interface ScannerStore {
  read: () => Promise<Map<string, string>>;
  write: (changes: Map<string, string | null>) => void;
  close?: () => void;
}

// Checksum for accidental corruption, not an authentication mechanism.
export function checksum(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) hash = Math.imul(hash ^ input.charCodeAt(i), 16777619);
  return hash >>> 0;
}

function openStore(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(SCANNER_DB, 1);
    request.onupgradeneeded = () => {
      for (const name of ['history', 'metrics']) {
        request.result.createObjectStore(name, { keyPath: 'key' }).createIndex('savedAt', 'savedAt');
      }
    };
    let blocked = false;
    request.onblocked = request.onerror = () => { blocked = true; reject(new Error('缓存不可用')); };
    request.onsuccess = () => {
      const db = request.result;
      if (blocked) { db.close(); return; }
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

// One bounded read on first demand. Keep unused payloads encoded until those
// contracts enter the selection. Writes only cover changed pairs, never a scan.
export function scannerStore(channel: Channel, stream: string): ScannerStore | undefined {
  const scope = scannerScope(true);
  if (!scope) return;
  try { if (!globalThis.indexedDB) return; } catch { return; }
  let database: IDBDatabase | undefined;
  let closed = false;
  return {
    close() { closed = true; database?.close(); database = undefined; },
    async read() {
      const rows = new Map<string, string>();
      let timedOut = false;
      const load = async () => {
        const db = await openStore();
        if (closed || timedOut || scannerScope() !== scope) { db.close(); return; }
        database = db;
        const index = db.transaction(channel).objectStore(channel).index('savedAt');
        const now = Date.now();
        const request = index.getAll(IDBKeyRange.bound(now - MAX_RETENTION_MS, now), MAX_ROWS);
        await new Promise<void>((resolve, reject) => {
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            if (!closed && !timedOut && scannerScope() === scope) for (const row of request.result) {
              if (row?.scope !== scope || row.stream !== stream || typeof row.key !== 'string'
                || typeof row.payload !== 'string' || row.payload.length > MAX_ROW_SIZE
                || row.check !== checksum(row.key + row.payload)) continue;
              rows.set(row.key, row.payload);
            }
            resolve();
          };
        });
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([load().catch(() => {}), new Promise<void>(resolve => {
        timer = setTimeout(() => { timedOut = true; resolve(); }, 1200);
      })]);
      clearTimeout(timer);
      return rows;
    },
    write(changes) {
      if (!database || !changes.size || scannerScope() !== scope) return;
      try {
        const store = database.transaction(channel, 'readwrite').objectStore(channel);
        const savedAt = Date.now();
        for (const [key, payload] of changes) {
          if (!payload || payload.length > MAX_ROW_SIZE) store.delete(key);
          else store.put({ key, payload, scope, stream, savedAt, check: checksum(key + payload) });
        }
        const count = store.count();
        count.onsuccess = () => {
          let extra = count.result - MAX_ROWS;
          if (extra <= 0) return;
          const cursor = store.index('savedAt').openKeyCursor();
          cursor.onsuccess = () => {
            if (!cursor.result) return;
            store.delete(cursor.result.primaryKey);
            if (--extra > 0) cursor.result.continue();
          };
        };
      } catch { /* Keep the memory cache when storage is unavailable. */ }
    },
  };
}
