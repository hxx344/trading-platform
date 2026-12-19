// Replaces AbortSignal.any() and AbortSignal.any([..., AbortSignal.timeout(ms)]) on the server.
//
// On Node 24.15, every AbortSignal.any() call that includes a long-lived signal (a service's stop signal, a connection
// lifetime) keeps memory that garbage collection never returns: about 1.7 KB per call when a timeout signal is among the
// sources, about 170 B without one, measured with forced GC after the timeouts had fired. The trading service calls it on
// every market read, so the heap grew for hours until full collections stalled the event loop past the writer lease.
//
// Here each source gets a single 'abort' listener that forwards to the results currently linked to it, so unlinking stays
// O(1) however many requests share a source. How long a source holds a result depends on its deadline:
// - With `timeoutMs`, the result is held strongly until it aborts (a source aborted or the timer fired), as Node holds an
//   AbortSignal.timeout() signal; the timer bounds the hold.
// - Without one, the result is held strongly while it has 'abort' listeners of its own and weakly otherwise, as Node
//   does for AbortSignal.any(): a consumer that only listens (a promise settled by the abort alone) still sees the abort,
//   and once the listeners are gone (fetch removes its listener when the request is collected, readers in finally) a
//   result whose request ended without any source aborting is unlinked when collected instead of pinning ~1.6 KB on a
//   long-lived source. The forwarding listener of a result used as another call's source does not count. Listeners are
//   seen through the instance's addEventListener/removeEventListener (fetch, http.request, events.once, addAbortListener
//   and `onabort =` all go through them; EventTarget.prototype.addEventListener.call does not), and a listener left on
//   a result pins it with its sources until a source aborts, so remove listeners on success (`onabort = null` does not).
//   A result with no listener must stay reachable for as long as its abort matters: referenced from a frame or closure
//   that live I/O or a timer still reaches. test/any-signal.test.ts checks fetch, http.request and listener-only waits.
// Unlike the native implementation, a result aborts from its source's listener: source listeners registered before the
// first anySignal() call on that source see the result still pending, and one calling stopImmediatePropagation() would
// stop the forwarding (no code here does).

import { getEventListeners } from 'node:events';

/** @typedef {{ sources: AbortSignal[]; timer: ReturnType<typeof setTimeout> | null; held: AbortController | null; result: WeakRef<AbortSignal> | null; cancelSignals: Set<AbortSignal> | null }} Link */

/** @type {WeakMap<AbortSignal, Set<Link>>} The results linked to each source, forwarded by its one listener. */
const hubs = new WeakMap();
/** @type {WeakMap<AbortSignal, AbortController>} Keeps a weakly held result's controller alive exactly as long as its signal. */
const owners = new WeakMap();
/** @type {WeakMap<AbortSignal, Link>} Maps an untimed result signal back to its link for strong-hold propagation up chains. */
const linkOf = new WeakMap();
/** @type {WeakMap<AbortSignal, Set<Link>>} Tracks links with abort listeners registered via `{ signal: cancelSignal }`. */
const cancelHubs = new WeakMap();

/** @param {AbortSignal} signal */
function hasStrongDependent(signal) {
  const hub = hubs.get(signal);
  if (!hub) return false;
  for (const child of hub) {
    if (child.held !== null) return true;
  }
  return false;
}

/** @param {Link} link */
function detachCancelSignals(link) {
  if (!link.cancelSignals) return;
  for (const cs of link.cancelSignals) cancelHubs.get(cs)?.delete(link);
  link.cancelSignals.clear();
}

/**
 * Holds an untimed result strongly while it has direct 'abort' listeners OR at least one strongly held downstream
 * dependent (timed or listened), and propagates hold transitions upward through chained untimed signals.
 * @param {Link} link
 * @param {AbortSignal} signal
 */
function track(link, signal) {
  if (!link.result) return;
  const own = getEventListeners(signal, 'abort').length - (hubs.has(signal) ? 1 : 0);
  if (own <= 0) detachCancelSignals(link);
  const wantHold = own > 0 || hasStrongDependent(signal);
  const wasHeld = link.held !== null;
  if (wantHold === wasHeld) return;
  link.held = wantHold ? (owners.get(signal) ?? null) : null;
  for (const source of link.sources) {
    const parent = linkOf.get(source);
    if (parent) track(parent, source);
  }
}

/** @param {AbortSignal} cancelSignal @param {Link} link */
function registerCancelSignal(cancelSignal, link) {
  let set = cancelHubs.get(cancelSignal);
  if (!set) {
    const watched = set = new Set();
    cancelHubs.set(cancelSignal, watched);
    cancelSignal.addEventListener('abort', () => {
      cancelHubs.delete(cancelSignal);
      const pending = [...watched];
      watched.clear();
      // Run after EventTarget finishes removing listeners bound to cancelSignal.
      queueMicrotask(() => {
        for (const item of pending) {
          item.cancelSignals?.delete(cancelSignal);
          const live = item.result?.deref();
          if (live) track(item, live);
        }
      });
    }, { once: true });
  }
  set.add(link);
  if (!link.cancelSignals) link.cancelSignals = new Set();
  link.cancelSignals.add(cancelSignal);
}

/** @param {Link} link @param {AbortSignal} signal */
function watchListeners(link, signal) {
  const add = signal.addEventListener, remove = signal.removeEventListener;
  Object.defineProperties(signal, {
    addEventListener: { configurable: true, writable: true, value(/** @type {[string, ...unknown[]]} */ ...args) {
      const result = Reflect.apply(add, this, args);
      if (args[0] === 'abort') {
        const opt = args[2];
        const cancelSignal = opt && typeof opt === 'object' ? /** @type {{ signal?: unknown }} */ (opt).signal : null;
        if (cancelSignal instanceof AbortSignal && !cancelSignal.aborted) {
          registerCancelSignal(cancelSignal, link);
        }
        track(link, signal);
      }
      return result;
    } },
    removeEventListener: { configurable: true, writable: true, value(/** @type {[string, ...unknown[]]} */ ...args) {
      const result = Reflect.apply(remove, this, args);
      if (args[0] === 'abort') track(link, signal);
      return result;
    } },
  });
}

/** @param {Link} link */
function unlink(link) {
  const prevSources = link.sources;
  link.sources = [];
  for (const source of prevSources) {
    hubs.get(source)?.delete(link);
    const parent = linkOf.get(source);
    if (parent) track(parent, source);
  }
  detachCancelSignals(link);
  if (link.timer) clearTimeout(link.timer);
  link.timer = null;
}
const collected = new FinalizationRegistry(unlink);

/** @param {Link} link @param {unknown} reason */
function finish(link, reason) {
  if (!link.sources.length && !link.timer) return;
  const held = link.held, live = link.result?.deref();
  link.held = null; link.result = null;
  unlink(link);
  if (live) { collected.unregister(link); owners.get(live)?.abort(reason); }
  else held?.abort(reason);
}

/** @param {AbortSignal} source */
function hubOf(source) {
  let hub = hubs.get(source);
  if (!hub) {
    const links = hub = new Set();
    hubs.set(source, links);
    source.addEventListener('abort', () => { for (const link of [...links]) finish(link, source.reason); }, { once: true });
  }
  return hub;
}

/**
 * A signal that aborts with the reason of the first source to abort, or, when `timeoutMs` is given, with a TimeoutError
 * DOMException after that many milliseconds (as AbortSignal.timeout would; the value is passed to setTimeout unchecked).
 * Missing sources are skipped.
 * @param {readonly (AbortSignal | null | undefined)[]} sources
 * @param {number} [timeoutMs]
 * @returns {AbortSignal}
 */
export function anySignal(sources, timeoutMs) {
  const controller = new AbortController(), signal = controller.signal;
  const list = /** @type {AbortSignal[]} */ (sources.filter(Boolean));
  const early = list.find(source => source.aborted);
  if (early) { controller.abort(early.reason); return signal; }
  const timed = timeoutMs !== undefined;
  /** @type {Link} */
  const link = { sources: list, timer: null, held: timed ? controller : null, result: timed ? null : new WeakRef(signal), cancelSignals: null };
  if (timed) {
    link.timer = setTimeout(() => finish(link, new DOMException('The operation was aborted due to timeout', 'TimeoutError')), timeoutMs);
    link.timer.unref?.();
  } else if (list.length) {
    owners.set(signal, controller);
    linkOf.set(signal, link);
    collected.register(signal, link, link);
    watchListeners(link, signal);
  }
  for (const source of list) {
    hubOf(source).add(link);
    if (link.held !== null) {
      const parent = linkOf.get(source);
      if (parent) track(parent, source);
    }
  }
  return signal;
}
