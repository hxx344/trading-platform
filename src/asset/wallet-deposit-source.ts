import { anySignal } from '../any-signal.mjs';
import type { Chain } from '../chain-arb/model.ts';
import { isGateBaseSymbol } from '../chain-arb/model.ts';
import { isSettlementOrNative } from '../chain-arb/networks.ts';
import type { AssetDb } from './db.ts';
import { historyGeneration } from './history-cache.ts';
import { revisionOf, type Unseal } from './positions-service.ts';
import { PositionsPermissionError } from './positions-values.ts';
import {
  MAX_DEPOSIT_CACHE_SLOTS,
  MAX_DEPOSIT_JOB_WAITERS,
  createDepositRateWindow,
  detachSharedWork,
  ensureBoundedDepositSlot,
} from './deposit-proof-guard.ts';
import { untilAborted } from '../until-aborted.ts';

export type DbWalletConnection = { kind?: 'db'; database: AssetDb; importedAt: string; encrypted: string; keyFile: string };
export interface ExternalWalletPermission {
  current(): boolean;
  deny(): void;
  readonly signal: AbortSignal;
  readonly deniedAt: number;
}
export type ExternalWalletConnection<C = unknown> = {
  kind: 'external';
  sourceId: string;
  revision: string;
  credential: C;
  permission: () => ExternalWalletPermission;
};
export type WalletConnection<C = never> = DbWalletConnection | ExternalWalletConnection<C>;
type Times = { at: number; expiresAt: number };
export type WalletProof = Readonly<Times & { symbol: string; chain: Chain; contract: string; minDeposit: string }>;
export type WalletNetwork = { symbol: string; chain: Chain; network: string; contract: string; minDeposit: string };
export type WalletRead<C> = { credential: C; fetcher: typeof fetch; signal: AbortSignal; now: () => number; deniedAt: number; check(): void };
type Directory = Times & { rows: Map<string, WalletNetwork> };
type Job<T> = { work: Promise<T>; stop: AbortController; waiters: number };
type Slot<T> = { latest?: T; job?: Job<T>; retryAt?: number };
type Deposit = Times & { proof: WalletProof; address: string };
type ScopeBase<C> = DbWalletConnection | Omit<ExternalWalletConnection<C>, 'permission'>;
type Scope<C> = ScopeBase<C> & {
  directory: Slot<Directory>;
  deposits: Map<string, Slot<Deposit>>;
  stop: AbortController;
  permission: ExternalWalletPermission;
};
function same<C>(a: ScopeBase<C>, b: ScopeBase<C>): boolean {
  if (a.kind === 'external' || b.kind === 'external') {
    return a.kind === 'external' && b.kind === 'external' && a.sourceId === b.sourceId && a.revision === b.revision;
  }
  return a.database === b.database && a.encrypted === b.encrypted && a.importedAt === b.importedAt && a.keyFile === b.keyFile;
}
export const evmAddress = (value: unknown): value is string => typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value);

interface WalletReader<C> {
  name: 'binance' | 'bitget';
  ttl: number;
  invalid(): Error;
  parse(raw: unknown): C;
  sameKey(a: C, b: C): boolean;
  throttleDelay(error: unknown): number;
  networks(ctx: WalletRead<C>): Promise<Directory>;
  address(ctx: WalletRead<C>, row: WalletNetwork): Promise<{ at: number; address: string }>;
}

export function createWalletDepositSource<C>(reader: WalletReader<C>, connection: () => WalletConnection<C> | null, unseal: Unseal, fetcher: typeof fetch, now: () => number) {
  const invalid = reader.invalid;
  let scope: Scope<C> | undefined, closed = false, changedAt = 0, retryAt = 0, permissionRetryAt = 0, running = 0;
  const allowRate = createDepositRateWindow(6, 1000);
  function recordThrottle(error: unknown) {
    const delay = reader.throttleDelay(error);
    if (delay > 0) retryAt = Math.max(retryAt, now() + delay);
  }
  function reset() {
    const old = scope;
    scope = undefined;
    if (old) { changedAt = Math.max(changedAt, now()); old.stop.abort(); }
  }
  function observe() {
    if (closed) return;
    let found: WalletConnection<C> | null;
    try { found = connection(); } catch { reset(); throw invalid(); }
    if (scope && (!found || !same(scope, found))) reset();
    if (scope && !scope.permission.current()) { const old = scope; scope = undefined; old.stop.abort(); }
    if (!scope && found) {
      if (found.kind === 'external') {
        const { permission: getPerm, ...rest } = found;
        scope = { ...rest, directory: {}, deposits: new Map(), stop: new AbortController(), permission: getPerm() };
      } else {
        const database = found.database;
        scope = { ...found, directory: {}, deposits: new Map(), stop: new AbortController(),
          permission: historyGeneration(() => database, reader.name, revisionOf(found.encrypted), now) };
      }
    }
    return scope;
  }
  function credential(saved: Scope<C>) {
    return saved.kind === 'external' ? saved.credential : reader.parse(unseal(saved.encrypted, reader.name));
  }
  function denyIfSame(saved: Scope<C>) {
    const active = observe();
    if (active && same(active, saved)) active.permission.deny();
  }
  function fresh<T extends Times>(slot: Slot<T>) {
    const value = slot.latest, time = now();
    if (value && value.at <= time && time < value.expiresAt) return value;
    delete slot.latest;
  }
  function recipient(proof: WalletProof) {
    try {
      const saved = observe();
      if (!saved || !fresh(saved.directory)) return;
      const slot = saved.deposits.get(proof.symbol + ':' + proof.chain);
      const result = slot && fresh(slot);
      return result?.proof === proof ? result.address : undefined;
    } catch { return; }
  }
  // Permissions and the balance-free network projection are shared across symbols. Address reads share only an exact coin/network.
  async function load<T extends Times>(saved: Scope<C>, slot: Slot<T>, caller: AbortSignal, read: (ctx: WalletRead<C>) => Promise<T>): Promise<T> {
    caller.throwIfAborted();
    const value = fresh(slot);
    if (value) return value;
    if (!slot.job || slot.job.stop.signal.aborted) {
      const started = now();
      if (running >= 3 || started < Math.max(retryAt, permissionRetryAt, slot.retryAt ?? 0) || !allowRate(started)) throw invalid();
      running++;
      const stop = new AbortController(), signal = anySignal([stop.signal, saved.stop.signal, saved.permission.signal], 8_000);
      const check = () => {
        signal.throwIfAborted();
        if (observe() !== saved || now() < started || now() < Math.max(retryAt, permissionRetryAt)) throw invalid();
      };
      const run = async () => {
        try {
          const result = await read({ credential: credential(saved), fetcher, signal, now, deniedAt: Math.max(changedAt, saved.permission.deniedAt), check });
          check();
          if (now() < result.at || now() >= result.expiresAt) throw invalid();
          slot.latest = result;
          return result;
        } catch (error) {
          recordThrottle(error);
          if (error instanceof PositionsPermissionError) {
            denyIfSame(saved);
            if (scope && same(scope, saved)) permissionRetryAt = Math.max(permissionRetryAt, now() + 3000);
          }
          if (!signal.aborted && observe() === saved) slot.retryAt = now() + 3000;
          throw invalid();
        }
      };
      slot.job = { stop, waiters: 0, work: detachSharedWork(untilAborted(run(), signal).finally(() => { running--; })) };
    }
    const job = slot.job;
    if (job.waiters >= MAX_DEPOSIT_JOB_WAITERS) throw invalid();
    job.waiters++;
    try { return await untilAborted(job.work, caller); }
    finally {
      if (--job.waiters === 0) { job.stop.abort(); if (slot.job === job) delete slot.job; }
    }
  }
  return {
    async proof(symbol: string, chain: Chain, contract: string, signal: AbortSignal) {
      try {
        signal.throwIfAborted();
        if (!isGateBaseSymbol(symbol) || (chain !== 'ethereum' && chain !== 'arbitrum' && chain !== 'bsc') || !evmAddress(contract)
          || isSettlementOrNative(chain, contract)) throw invalid();
        const saved = observe();
        if (!saved) throw invalid();
        const directory = await load(saved, saved.directory, signal, async ctx => {
          const value = await reader.networks(ctx);
          saved.deposits.clear();
          return value;
        });
        const key = symbol + ':' + chain, row = directory.rows.get(key);
        if (!row || row.contract !== contract.toLowerCase() || observe() !== saved || fresh(saved.directory) !== directory) throw invalid();
        const slot = ensureBoundedDepositSlot(saved.deposits, key, () => ({}), value => !value.job, invalid, MAX_DEPOSIT_CACHE_SLOTS);
        const result = await load(saved, slot, signal, async ctx => {
          const answer = await reader.address(ctx, row);
          if (fresh(saved.directory) !== directory) throw invalid();
          const at = Math.min(directory.at, answer.at), expiresAt = at + reader.ttl;
          const proof = Object.freeze({ symbol, chain, contract: row.contract, minDeposit: row.minDeposit, at, expiresAt });
          return { proof, address: answer.address, at, expiresAt };
        });
        signal.throwIfAborted();
        if (!recipient(result.proof)) throw invalid();
        return result.proof;
      } catch { throw invalid(); }
    },
    recipient,
    current: (proof: WalletProof) => !!recipient(proof),
    connected(): boolean {
      try {
        const saved = observe();
        if (!saved) return false;
        credential(saved);
        return true;
      } catch { return false; }
    },
    throttleRemaining: () => Math.max(0, retryAt - now()),
    recordThrottle,
    revocationTime(candidate: C): number {
      const saved = observe();
      if (!saved) return changedAt;
      let old: C;
      try { old = credential(saved); } catch { return changedAt; } // Allow replacing damaged credentials.
      return reader.sameKey(candidate, old) ? Math.max(changedAt, saved.permission.deniedAt) : changedAt;
    },
    watchReconnect(candidate: C) {
      try {
        const saved = observe();
        if (!saved) return;
        const c = credential(saved);
        if (!reader.sameKey(candidate, c)) return;
        return () => denyIfSame(saved);
      } catch { return; }
    },
    reset,
    close() { closed = true; reset(); },
  };
}
