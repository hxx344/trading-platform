import type { Runtime } from './execution.ts';
import type { AdlView } from './types.ts';
import type { PrivateSocket } from './private-stream.ts';
import { capturePush } from './evidence.ts';
import { pairKey } from './pair.ts';

const RETRY_LADDER_MS = [250, 500, 1000, 2000, 4000, 8000, 15_000] as const;
const MAX_BUFFERED_PUSHES = 8;

// The independent order subscription can wake verification and accelerate pending
// ADL settlement, but stays strictly read-only ('orders-only') and never sends orders.
export function adlStream(
  rt: Runtime,
  receive: (row: Record<string, unknown>) => void,
  onLost?: () => void,
) {
  type Session = {
    key: string;
    controller: AbortController;
    socket?: Pick<PrivateSocket, 'close' | 'alive' | 'uid'>;
  };
  let session: Session | undefined, retryAt = 0, failures = 0, generation = '';
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let bufferedText = '';
  let bufferedRows: Record<string, unknown>[] = [];
  let bufferedOverflow = false;
  let overflowNotified = false;
  let lastLostAt = 0;
  let connectedAt = 0;
  const unsafeTexts = new Set<string>();
  const waiters = new Map<string, Set<(gotPush: boolean) => void>>();

  function markUnsafe(text: string) {
    if (!text) return;
    if (unsafeTexts.size >= 32 && !unsafeTexts.has(text)) {
      const oldest = unsafeTexts.values().next().value;
      if (oldest) unsafeTexts.delete(oldest);
    }
    unsafeTexts.add(text);
  }
  function wakeWaiters(text: string, gotPush: boolean) {
    const set = waiters.get(text);
    if (!set) return;
    waiters.delete(text);
    for (const fn of set) fn(gotPush);
  }
  function clearBuffer() {
    const oldText = bufferedText;
    if (oldText && (bufferedRows.length > 0 || bufferedOverflow)) markUnsafe(oldText);
    bufferedText = '';
    bufferedRows = [];
    bufferedOverflow = false;
    overflowNotified = false;
    if (oldText) wakeWaiters(oldText, false);
    for (const key of [...waiters.keys()]) wakeWaiters(key, false);
  }
  function clearRetryTimer() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  }
  function scope() {
    const s = rt.book.state, arm = s.adl?.arm;
    if (rt.stopping() || rt.book.blocked || !arm || !s.binding || !s.activePair ||
        arm.job !== s.job?.id || arm.pair !== pairKey(s.activePair)) return '';
    return JSON.stringify([s.bindingVersion, s.binding.uid, arm.job, arm.pair, arm.since]);
  }
  function disconnectSession() {
    clearRetryTimer();
    const old = session;
    session = undefined;
    connectedAt = 0;
    old?.controller.abort();
    old?.socket?.close();
    clearBuffer();
  }
  function close() {
    disconnectSession();
    unsafeTexts.clear();
    lastLostAt = 0;
  }
  function handleCommon(row: Record<string, unknown>, uid: string, symbols: readonly string[]) {
    if (row.user_id !== uid || row.attribute !== 'COMMON' ||
        typeof row.symbol !== 'string' || !symbols.includes(row.symbol)) return;
    const pending = rt.book.state.rebalance?.pending;
    if (!pending?.adlOrderId) return;
    let captureFailed = false;
    try { capturePush(rt.book, row, false); } catch { captureFailed = true; }
    const text = pending.intent.text;
    const rowMatches = row.text === text
      || ((row.text == null || row.text === '') && row.client_order_id === text)
      || (pending.orderId != null && row.order_id === pending.orderId);
    if (!rowMatches) return;
    if (bufferedText !== text) {
      bufferedText = text;
      bufferedRows = [];
      bufferedOverflow = unsafeTexts.has(text);
      overflowNotified = false;
    }
    if (captureFailed) {
      bufferedOverflow = true;
      overflowNotified = false;
      markUnsafe(text);
    }
    if (bufferedRows.length >= MAX_BUFFERED_PUSHES) {
      bufferedRows.shift();
      bufferedOverflow = true;
      overflowNotified = false;
      markUnsafe(text);
    }
    bufferedRows.push(row);
    wakeWaiters(text, true);
  }
  function sync() {
    const key = scope();
    if (key !== generation) {
      close();
      generation = key;
      retryAt = failures = 0;
    }
    if (!key || session) return;
    const remaining = retryAt - rt.now();
    if (remaining > 0) {
      if (!retryTimer) {
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          sync();
        }, remaining);
        retryTimer.unref?.();
      }
      return;
    }
    clearRetryTimer();
    const current: Session = { key, controller: new AbortController() };
    session = current;
    const { binding, activePair: pair } = rt.book.state;
    const symbols = [pair!.legA.symbol, pair!.legB.symbol];
    const valid = () => session === current && current.key === scope();
    function lost() {
      if (session !== current) return;
      lastLostAt = rt.now();
      const liveScope = scope();
      if (!liveScope || current.key !== liveScope) {
        close();
        return;
      }
      disconnectSession();
      let clientBackoff = 0;
      try { clientBackoff = rt.client().readBackoff?.() ?? 0; } catch { /* ignore */ }
      const base = RETRY_LADDER_MS[Math.min(RETRY_LADDER_MS.length - 1, failures++)]!;
      const waitMs = Math.max(base, clientBackoff);
      retryAt = rt.now() + waitMs;
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        sync();
      }, waitMs);
      retryTimer.unref?.();
      try { onLost?.(); } catch { /* ignore */ }
    }
    async function connect() {
      const client = rt.client();
      if (!client.openAdl) return lost();
      const socket = await client.openAdl(
        symbols,
        row => {
          if (!valid() || row.user_id !== binding!.uid || row.attribute !== 'ADL' ||
              typeof row.symbol !== 'string' || !symbols.includes(row.symbol)) return;
          receive(row);
          if (!valid() && session === current) close();
        },
        lost,
        current.controller.signal,
        row => {
          if (!valid()) return;
          handleCommon(row, binding!.uid, symbols);
        },
      );
      if (!valid() || !socket.alive || socket.uid !== binding!.uid) {
        socket.close();
        lost();
        return;
      }
      current.socket = socket;
      connectedAt = rt.now();
      failures = 0;
    }
    void connect().catch(lost);
  }
  function status(): AdlView['stream'] {
    const key = scope();
    if (!key) return 'off';
    if (session?.key !== key) return 'fallback';
    if (!session.socket) return 'connecting';
    return session.socket.alive ? 'live' : 'fallback';
  }
  const orderPush: NonNullable<Runtime['adlOrderPush']> = {
    live: () => status() === 'live',
    markUnsafe(text: string) {
      markUnsafe(text);
      if (bufferedText === text) {
        bufferedOverflow = true;
        overflowNotified = true;
      }
    },
    take(text: string, sentAt?: number) {
      if (sentAt !== undefined && ((lastLostAt > 0 && lastLostAt >= sentAt) || connectedAt === 0 || connectedAt >= sentAt)) {
        markUnsafe(text);
      }
      const stickyUnsafe = unsafeTexts.has(text);
      if (bufferedText !== text) {
        return { rows: [], overflow: stickyUnsafe };
      }
      if (!bufferedRows.length && !bufferedOverflow && !stickyUnsafe) return { rows: [], overflow: false };
      const rows = bufferedRows;
      const overflow = bufferedOverflow || stickyUnsafe;
      bufferedRows = [];
      if (overflow) overflowNotified = true;
      return { rows, overflow };
    },
    wait(text: string, ms: number) {
      if (bufferedText === text && (bufferedRows.length > 0 || (bufferedOverflow && !overflowNotified))) return Promise.resolve(true);
      if (ms <= 0 || status() !== 'live') return Promise.resolve(false);
      return new Promise<boolean>(resolve => {
        let settled = false;
        const done = (gotPush: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const set = waiters.get(text);
          if (set) {
            set.delete(onPush);
            if (!set.size) waiters.delete(text);
          }
          resolve(gotPush);
        };
        const onPush = (gotPush: boolean) => done(gotPush);
        let set = waiters.get(text);
        if (!set) { set = new Set(); waiters.set(text, set); }
        set.add(onPush);
        const timer = setTimeout(() => done(false), ms);
        timer.unref?.();
      });
    },
  };
  return { sync, close, status, orderPush };
}
