// Only public display data is persisted. A local generation retires late reads
// and writes across tabs without ever storing a session or an account id.
export const SCANNER_SCOPE_KEY = 'market-monitor:scanner-scope:v1';
export const RANKING_PREVIEW_KEY = 'market-monitor:funding-preview:v1';
export const PREVIEW_RETIRED_KEY = 'market-monitor:funding-retired:v1';
export const SCANNER_RESET = 'tp:scanner-reset';
export const SCANNER_DB = 'tp-perpetual-scanner-v1';
// Shared read-session code also runs in the headless test client.
const host = globalThis as {
  dispatchEvent?: (event: Event) => boolean;
  addEventListener?: (type: 'storage', listener: (event: { key: string | null; oldValue: string | null }) => void) => void;
  indexedDB?: { deleteDatabase: (name: string) => unknown };
};

export function scannerScope(create = false): string | null {
  try {
    let value = localStorage.getItem(SCANNER_SCOPE_KEY);
    if (!value && create) {
      value = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
      localStorage.setItem(SCANNER_SCOPE_KEY, value);
    }
    return value;
  } catch { return null; }
}

export function resetScannerStorage() {
  try {
    localStorage.removeItem(SCANNER_SCOPE_KEY);
    localStorage.removeItem(RANKING_PREVIEW_KEY);
    localStorage.removeItem(PREVIEW_RETIRED_KEY);
  } catch { /* Private browsing may disable storage. */ }
  host.dispatchEvent?.(new Event(SCANNER_RESET));
  try { host.indexedDB?.deleteDatabase(SCANNER_DB); } catch { /* Optional. */ }
}

host.addEventListener?.('storage', event => {
  if (event.key === null || (event.key === SCANNER_SCOPE_KEY && event.oldValue !== null)) {
    host.dispatchEvent?.(new Event(SCANNER_RESET));
  }
});
