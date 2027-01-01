// A non-authorizing fingerprint of the authenticated HTTP session. A running page
// never switches principals in place: old confirmations and callbacks must expire.
let onChange: (() => void) | undefined;
let scope: string | undefined;
let expired = false;
export const validSessionScope = (raw: unknown): raw is string =>
  typeof raw === 'string' && /^[a-f0-9]{64}$/.test(raw);

export function requireTradeSession(reload: () => void) { onChange = reload; }
export const tradeSessionReady = () => !expired && (!onChange || !!scope);
export function expireTradeSession() {
  if (expired) return;
  expired = true;
  onChange?.();
}
export function observeTradeSession(value: string | null) {
  if (!validSessionScope(value) || expired) return;
  if (!scope) scope = value;
  else if (value !== scope) expireTradeSession();
}
export function tradeSession() {
  if (!tradeSessionReady()) throw new Error('尚未核实当前登录，请刷新页面后重新确认');
  return scope;
}

type LoginStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export const loginReviewKey = (scope: string, requestId: string) => 'tp:handoff:' + scope + ':' + requestId;
export function legacyReviewed(storage: LoginStorage, scope: string, requestId: string) {
  return !!storage.getItem(loginReviewKey(scope, requestId));
}

// Old (unpartitioned) execution and DEX records still go through their own
// original-number recovery. Never move them to a login merely because it opened a tab.
export function loginStorage(storage: LoginStorage, login = tradeSession()): LoginStorage {
  if (!login) return storage;
  const name = (key: string) => key + ':login:' + login;
  const archived = (entry: { requestId: string }) => legacyReviewed(storage, login, entry.requestId);
  const split = (key: string) => {
    const raw = storage.getItem(key);
    if (!raw) return { visible: raw, kept: [] as unknown[] };
    let value;
    try { value = JSON.parse(raw); } catch { return { visible: raw, kept: [] as unknown[] }; }
    if (!Array.isArray(value)) return { visible: value?.requestId && archived(value) ? null : raw, kept: [] as unknown[] };
    const visible = value.filter(x => !x?.requestId || !archived(x));
    return { visible: visible.length ? JSON.stringify(visible) : null, kept: value.filter(x => x?.requestId && archived(x)) };
  };
  return {
    getItem(key) {
      const own = storage.getItem(name(key));
      const legacy = split(key).visible;
      if (!legacy) return own;
      if (own === null) return legacy;
      const older = JSON.parse(legacy), current = JSON.parse(own);
      if (!Array.isArray(older) || !Array.isArray(current)) throw new Error('旧请求与新记录同时存在，请核对');
      return JSON.stringify([...older, ...current]);
    },
    setItem(key, raw) {
      const { visible: old, kept } = split(key);
      if (old === null) return storage.setItem(name(key), raw);
      const entries = JSON.parse(old), next = JSON.parse(raw);
      if (!Array.isArray(entries) || !Array.isArray(next)) throw new Error('原确认记录未核清');
      const ids = new Set(entries.map(x => x.requestId));
      // A response must never erase another login's entries. Existing callers
      // remove an original only after its authoritative answer or manual handoff.
      storage.setItem(name(key), JSON.stringify(next.filter(x => !ids.has(x.requestId))));
      const prior = [...kept, ...next.filter(x => ids.has(x.requestId))];
      if (prior.length) storage.setItem(key, JSON.stringify(prior));
      else storage.removeItem(key);
    },
    removeItem(key) {
      storage.removeItem(name(key));
      const { visible, kept } = split(key);
      if (visible !== null) {
        if (kept.length) storage.setItem(key, JSON.stringify(kept));
        else storage.removeItem(key);
      }
    },
  };
}
