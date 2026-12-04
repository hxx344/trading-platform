import { randomUUID } from 'node:crypto';
import { anySignal } from '../any-signal.mjs';
import { isObject } from '../contracts.ts';
import type { RunContext } from '../executor-module.ts';
import type { MarketClient } from '../market/ipc.ts';
import { OBSERVER_PROTOCOL, OBSERVER_TIMEOUT_MS, type ObserverGroup } from '../market/observer-protocol.ts';
import { MarketError } from '../market/protocol.ts';
import type { ModuleJsonReply } from '../module-routes.ts';
import type { ObserverRequest } from './observer-http.ts';

const PEER_CHECK_MS = 1_000;
const CLAIM_TIMEOUT_MS = 5_000;
const staleReply = (): ModuleJsonReply => ({ status: 503, body: { code: 'not_ready', message: '公开行情服务已切换，请重新读取' } });

/** 远端行情服务在线且同代，但尚未实现该增量只读操作（旧版本同行优雅降级用）。 */
export class ObserverUnsupportedError extends Error {
  constructor(message = '当前行情服务版本暂不支持该查询') {
    super(message);
    this.name = 'ObserverUnsupportedError';
  }
}

interface ObserverProjection {
  claim(): Record<string, unknown>;
  retryAt(value: unknown): void;
  frame(value: Record<string, unknown>): void;
  clear(): void;
}

/** Switches owners only on evidence from the current market connection. An outage never starts an extra collector. */
export function createObserverBridge<Feed extends { close(): void }>(
  group: ObserverGroup,
  loadLocal: () => Promise<() => Feed>,
  market?: MarketClient,
  projection?: ObserverProjection,
) {
  let local: { epoch: string | null; feed: Feed } | undefined;
  let remote: { epoch: string; owner: string; ready: boolean; abort: AbortController } | undefined;
  let stopping = false;

  function closeLocal() {
    const previous = local;
    local = undefined;
    previous?.feed.close();
  }

  function localCurrent(owner: NonNullable<typeof local>) {
    return !stopping && local === owner && (market?.epoch() ?? null) === owner.epoch;
  }

  function remoteCurrent(owner: NonNullable<typeof remote>) {
    return !stopping && remote === owner && owner.ready && market?.epoch() === owner.epoch && !owner.abort.signal.aborted;
  }

  async function runLocal(context: RunContext, epoch: string | null) {
    const create = await loadLocal();
    if (context.stopped() || stopping || (market?.epoch() ?? null) !== epoch) return;
    local = { epoch, feed: create() };
    try {
      while (!context.stopped() && local && localCurrent(local)) await context.pause(market ? PEER_CHECK_MS : 60_000);
    } finally { closeLocal(); }
  }

  async function runRemote(client: MarketClient, context: RunContext, epoch: string) {
    const owner = { epoch, owner: randomUUID(), ready: false, abort: new AbortController() };
    remote = owner;
    const claimDeadline = performance.now() + CLAIM_TIMEOUT_MS;
    let closeStream = () => {};
    function down() {
      owner.abort.abort();
      if (remote === owner) projection?.clear();
      closeStream();
    }
    try {
      closeStream = client.stream(group + '.owner', { owner: owner.owner, ...projection?.claim() }, {
        data(value) {
          if (stopping || context.stopped() || owner.abort.signal.aborted || client.epoch() !== epoch) return;
          try {
            if (!isObject(value)) throw new Error('公开采集帧无效');
            if (!owner.ready) {
              if (value.type !== 'ready' || value.protocol !== OBSERVER_PROTOCOL) throw new Error('公开采集未确认');
              projection?.retryAt(value.retryAt);
              owner.ready = true;
            } else if (value.type === 'retry') {
              projection?.retryAt(value.retryAt);
            } else {
              projection?.frame(value);
            }
          } catch { down(); }
        },
        down,
      });
      while (!context.stopped() && !stopping && !owner.abort.signal.aborted && client.epoch() === epoch
        && (owner.ready || performance.now() < claimDeadline)) {
        await context.pause(PEER_CHECK_MS);
      }
      // Stop new reads first. On orderly shutdown the last confirmed Var deadline is returned after the feed closes.
      if (owner.ready && !owner.abort.signal.aborted && client.epoch() === epoch) {
        owner.ready = false;
        try {
          const result = await client.call<unknown>(group + '.release', { owner: owner.owner }, AbortSignal.timeout(OBSERVER_TIMEOUT_MS));
          if (isObject(result)) projection?.retryAt(result.retryAt);
        } catch { /* The stream also releases the collector when closed. */ }
      }
    } finally {
      down();
      remote = undefined;
    }
  }

  return {
    local(request?: ObserverRequest): Feed | undefined {
      const owner = local;
      if (!owner || !localCurrent(owner)) return undefined;
      request?.guardReply(() => localCurrent(owner) ? undefined : staleReply());
      return owner.feed;
    },

    ready(): boolean { return !!remote && remoteCurrent(remote); },

    async read<T>(
      operation: string,
      input: Record<string, unknown>,
      request?: ObserverRequest,
      options?: { reportUnsupported?: boolean },
    ): Promise<T | null> {
      const owner = remote;
      if (!market || !owner || !remoteCurrent(owner)) return null;
      request?.guardReply(() => remoteCurrent(owner) ? undefined : staleReply());
      const signal = anySignal([owner.abort.signal, ...(request ? [request.signal] : [])], OBSERVER_TIMEOUT_MS);
      try {
        const result = await market.call<T>(group + '.' + operation, { ...input, owner: owner.owner }, signal);
        return !signal.aborted && remoteCurrent(owner) ? result : null;
      } catch (error) {
        if (options?.reportUnsupported && !signal.aborted && remoteCurrent(owner) && error instanceof MarketError && error.status === 404) {
          throw new ObserverUnsupportedError('当前行情服务版本暂不支持历史资金费');
        }
        return null;
      }
    },

    async run(context: RunContext): Promise<void> {
      if (!market) { await runLocal(context, null); return; }
      while (!context.stopped() && !stopping) {
        const epoch = market.epoch();
        if (epoch !== null) {
          let mode: 'remote' | 'legacy' | undefined;
          try {
            const result = await market.call<unknown>(group + '.capability', null, AbortSignal.timeout(OBSERVER_TIMEOUT_MS));
            if (isObject(result) && result.protocol === OBSERVER_PROTOCOL) mode = 'remote';
          } catch (error) {
            if (error instanceof MarketError && error.status === 404) mode = 'legacy';
          }
          if (market.epoch() === epoch && !context.stopped() && !stopping) {
            if (mode === 'remote') await runRemote(market, context, epoch);
            if (mode === 'legacy') await runLocal(context, epoch);
          }
        }
        if (!context.stopped() && !stopping) await context.pause(PEER_CHECK_MS);
      }
    },

    beginStop() {
      stopping = true;
      closeLocal();
      projection?.clear();
    },
  };
}
