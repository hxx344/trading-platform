import { READ_BASE, READ_VERSION, ReadViewCache, readVersion, restoreView, versionLength, type ReadView } from '../../../src/read-view.ts';

const views = new ReadViewCache();
const parsedViews = new WeakMap<ReadView, unknown>();
const pending = new Map<string, { readers: number; latest: number; revision: number }>();
let fallbackSha256: Promise<(data: Uint8Array) => string> | null = null;

function loadFallbackSha256(): Promise<(data: Uint8Array) => string> {
  if (!fallbackSha256) {
    fallbackSha256 = import('ethers/crypto').then(
      mod => mod.sha256,
      error => {
        fallbackSha256 = null;
        throw error;
      },
    );
  }
  return fallbackSha256;
}

async function contentVersion(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  // Plain HTTP on a LAN has no SubtleCrypto. Use the existing SHA-256 implementation there.
  if (!globalThis.crypto?.subtle) {
    const sha256 = await loadFallbackSha256();
    return readVersion(sha256(bytes).slice(2), text.length);
  }
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
  return readVersion(Array.from(digest.subarray(0, 16), b => b.toString(16).padStart(2, '0')).join(''), text.length);
}

export function invalidateReadViews(key?: string): void {
  if (key === undefined) { views.clear(); pending.clear(); }
  else { views.delete(key); pending.delete(key); }
}

// A completed edit can use its last body as a delta base. Changing the account, login or monitor scope drops it.
export function invalidateMutationReads(path: string, finished: boolean): void {
  const sharedVar = /^\/api\/(?:monitor\/oil\/exchanges\/variational\/session|native-spread\/var-session|asset\/variational\/session)(?:\/(?:refresh|remove))?$/.test(path);
  if (sharedVar) {
    for (const groupPrefix of ['/api/asset/', '/api/monitor/oil/', '/api/native-spread/']) {
      views.deletePrefix(groupPrefix);
      for (const key of pending.keys()) {
        if (key.startsWith(groupPrefix)) pending.delete(key);
      }
    }
    return;
  }
  if (path === '/api/credential-reuse') {
    for (const groupPrefix of ['/api/credential-reuse', '/api/asset/', '/api/risk/overview']) {
      views.deletePrefix(groupPrefix);
      for (const key of pending.keys()) {
        if (key.startsWith(groupPrefix)) pending.delete(key);
      }
    }
    return;
  }
  const monitor = /^\/api\/monitor\/(oil|goldoil|hynix|anthropic|perpetual)\//.exec(path);
  const tickerConfig = path === '/api/ticker-tape/config';
  const prefix = tickerConfig ? '/api/ticker-tape' : path.startsWith('/api/asset/') ? '/api/asset/' : path.startsWith('/api/cap-yt/') ? '/api/cap-yt' : monitor?.[0] ?? '/api/';
  const changesScope = tickerConfig
    || /^\/api\/(?:asset\/(?:connections|aster-accounts|evm-wallets|import)(?:\/|$)|cap-yt\/(?:cost-basis|hedges\/)|import$)/.test(path)
    || Boolean(monitor && /\/control$/.test(path));
  if (changesScope) {
    views.deletePrefix(prefix);
    if (path.startsWith('/api/asset/')) views.deletePrefix('/api/cap-yt');
  }
  // The ledger can show its saved values while a valuation sync is still contacting exchanges.
  if (!changesScope && !finished) return;
  for (const [key, group] of pending) {
    const relatedCapYt = changesScope && path.startsWith('/api/asset/') && key.startsWith('/api/cap-yt');
    if (!key.startsWith(prefix) && !relatedCapYt) continue;
    if (changesScope) pending.delete(key);
    else group.revision++;
  }
}

async function decodeView<T>(response: Response, base: ReadView | undefined, version: string | null, from: string | null): Promise<{ text: string; data: T; reusedBase?: ReadView }> {
  const length = versionLength(version);
  let text: string;
  if (response.status === 204) {
    if (!base || from !== null || version !== base.version) throw Error('缺少已核对的数据版本');
    if (version !== null && length !== base.text.length) throw Error('数据版本无效');
    const cached = parsedViews.get(base);
    if (cached !== undefined) return { text: base.text, data: cached as T, reusedBase: base };
    text = base.text;
  } else if (from !== null) {
    if (!base || base.version !== from || length < 0) throw Error('缺少增量数据对应的版本');
    text = restoreView(base.text, await response.json(), length);
  } else text = await response.text();
  if (version !== null && (length !== text.length || response.status !== 204 && await contentVersion(text) !== version)) throw Error('数据版本无效');
  const data = JSON.parse(text);
  if (data === null) throw Error('数据为空');
  return { text, data: data as T };
}

/** A saved body can only be used after the server has answered this particular read. */
export async function readDisplayView<T>(key: string, request: (known: string) => Promise<Response>, signal: AbortSignal): Promise<T> {
  if (!globalThis.crypto?.subtle) {
    // Overlap the fallback SHA-256 chunk download with the initial HTTP read on plain HTTP hosts.
    void loadFallbackSha256().catch(() => {});
  }
  const group = pending.get(key) ?? { readers: 0, latest: 0, revision: 0 };
  pending.set(key, group);
  group.readers++;
  const order = ++group.latest;
  const current = () => {
    signal.throwIfAborted();
    if (pending.get(key) !== group) throw Error('数据已更新，请重新读取');
  };
  let base = views.get(key);
  let retriedWrite = false, retriedBody = false;
  const retryAfterWrite = () => {
    if (retriedWrite) throw Error('数据持续更新，本次读取未完成');
    retriedWrite = true;
    base = views.get(key);
  };
  try {
    for (;;) {
      const revision = group.revision;
      let response: Response;
      try { response = await request(base?.version ?? '1'); }
      catch (error) {
        // A permission response already removed this group. Its original status must reach the page.
        if (signal.aborted || pending.get(key) !== group || group.revision === revision) throw error;
        retryAfterWrite();
        continue;
      }
      current();
      const version = response.headers.get(READ_VERSION);
      const from = response.headers.get(READ_BASE);
      let decoded;
      if (group.revision === revision) decoded = await decodeView<T>(response, base, version, from).catch(() => undefined);
      else void response.body?.cancel().catch(() => {});
      current();
      // A same-scope write can finish while fetching or verifying the body. Only a new server read may settle it.
      if (group.revision !== revision) {
        retryAfterWrite();
        continue;
      }
      if (decoded) {
        if (group.latest === order) {
          if (version) {
            const record = decoded.reusedBase && decoded.reusedBase.version === version && decoded.reusedBase.text === decoded.text
              ? decoded.reusedBase
              : { version, text: decoded.text };
            parsedViews.set(record, decoded.data);
            views.set(key, record);
          } else {
            views.delete(key);
          }
        }
        return decoded.data;
      }
      // A dropped baseline or broken patch gets one full read under the same deadline.
      if (group.latest === order) views.delete(key);
      if (retriedBody || (response.status !== 204 && from === null && version === null)) throw Error('响应无法解析，稍后自动重试');
      retriedBody = true;
      base = undefined;
    }
  } finally {
    if (--group.readers === 0 && pending.get(key) === group) pending.delete(key);
  }
}
