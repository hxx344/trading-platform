// Live positions of the saved asset connections. Adapted from project_aggregation modules/asset/lib/hub-positions.ts at
// 7745181 (same as 0014655). The cache, refresh pacing (5 s, 30 s for Variational and Lighter RH), the 25 s deadline,
// 90 s staleness, 15 min idle eviction, the concurrency limits (3 reads, 1 cycle summary), the Binance account-mode
// exclusion, the connection re-check before answering and the daily-snapshot peek are unchanged. Changes:
// - no owner: this service has one user, so the cache key, the connection queries and the credential names drop it
//   (credential names are the connection names, as in sync.ts);
// - the database comes from a getter on every use instead of a long-lived handle: store.ts drops and reopens its handle
//   when the file is imported again, and a missing handle (or a file without a connections table) reads as no
//   connections, so a credential that disappears stops the read;
// - the statements run synchronously (node:sqlite), so peek is synchronous and can run inside a write's transaction;
// - unseal is the local vault (synchronous); the fetch every reader uses is injectable (tests);
// - close() stops every entry (the workbench's service lives as long as its process).
import { createHash } from 'node:crypto';
import type { AssetDb, SnapshotDb } from './db.ts';
import { parseConnection, type Credentials } from './validation.ts';
import { BINANCE_OPTIONS_SCOPE, POSITIONS_CATALOG } from './positions-catalog.ts';
import type { PositionsExchangeId, ScopeDefinition } from './positions-catalog.ts';
import type { HubPositions, Position, PositionCycle, PositionsScope } from './positions-types.ts';
import { CAP_CASH_TTL, pendingCash, type CapCashRead } from '../cap-yt/cash.ts';
import { isBinanceCapShort, isCapYtBinanceScope } from '../cap-yt/contracts.ts';
import { CapCashEvidence, CashPending, capSignature, createBnbPriceReader, readCapCash, restoreCapCash } from './cap-history.ts';
import { historyContext } from './positions-history.ts';
import type { SnapshotScope } from './daily-positions.ts';
import { POSITIONS_FAILED, PositionsPermissionError } from './positions-values.ts';
import { accountHistory, historyGeneration, historyPermission, type AccountHistory, type HistoryGeneration } from './history-cache.ts';
import { POSITION_DISPLAY_AGE, POSITION_TTL, verifiedPositionSnapshot } from './position-snapshots.ts';
import { cycleUnavailable } from './positions-cycle.ts';
import { boundPositionEvidence } from './positions-evidence.ts';
import { cycleSupported, CycleRetry, readPositionCycle } from './positions-cycle-readers.ts';
import type { CycleRequest } from './positions-cycle-readers.ts';
import { readBinancePositions, readBybitPositions, readOkxPositions, readAsterPositions, verifyAssetPermission } from './positions-readers.ts';
import type { BinanceScope, BybitScope } from './positions-readers.ts';
import { readVariationalPythonPositions } from './sources/variational-python.ts';
import { VARIATIONAL_ERRORS } from './sources/variational-shared.ts';
import type { AssetCredentialFallback, AssetVariationalSession, AssetVariationalStatus } from './types.ts';
import { readRhLighterPositions } from './sources/rh-lighter.ts';
import { readHyperliquidPositions } from './sources/hyperliquid.ts';
import { anySignal } from '../any-signal.mjs';

export type Database = Pick<AssetDb, 'prepare'>;
/** The open asset.sqlite at the moment of the call; null before the first import. */
export type DatabaseSource = () => Pick<AssetDb, 'prepare' | 'transaction'> | null;
export type ConnectionRow = { exchange: string; encrypted: string };
export type SourceAccount = {
  id: string;
  name: string;
  exchange: PositionsExchangeId;
  key: string;
  row?: ConnectionRow;
  sharedVar?: { revision: string; sessionRevision: number; status?: AssetVariationalStatus };
  reusedHl?: { revision: string; walletAddress: string };
};
export type Unseal = (encrypted: string, name: string) => unknown;
export type Fetcher = typeof fetch;
type Read = (credentials: Credentials, scope: string, signal: AbortSignal) => Promise<Position[]>;
type CycleRead = (credentials: Credentials, scope: string, request: CycleRequest, signal: AbortSignal, history: AccountHistory) => Promise<PositionCycle>;
/** `entryPrice` joins the signature so a close and same-size reopen between two reads is not mistaken for the old cycle. */
type CycleSlot = { side: Position['side']; quantity: string; entryPrice: string | null; cycle: PositionCycle; at: number };
type Entry = { revision: string; sessionRevision?: number; scope: PositionsScope; attemptedAt: number; touchedAt: number; pending?: Promise<void>; abort?: AbortController;
  capOnly?: boolean;
  capJob?: AbortController;
  capPromise?: Promise<void>;
  capResult?: { signature: string; at: number; generation: HistoryGeneration; value: CapCashRead };
  cycleIds?: Set<string>;
  restoredUnder?: HistoryGeneration; positionGeneration?: HistoryGeneration; cycles?: Map<string, CycleSlot>; cycleGeneration?: HistoryGeneration; cycleJob?: Promise<void>; cycleAbort?: AbortController };
// Variational reads start a Python process per refresh. Lighter RH shares a 60-requests-per-minute limit with other
// modules; its reader also reuses one account read per address for 30 seconds.
const SLOW_TTL: Partial<Record<PositionsExchangeId, number>> = { variational: 30_000, 'rh-lighter': 30_000, hyperliquid: 30_000 };
const STALE_AFTER = 90_000;
const DEADLINE = 25_000;
const SNAPSHOT_WAIT = 12_000;
const CAP_YT_CATALOG = POSITIONS_CATALOG.filter(item => item.id === 'binance')
  .map(item => ({ ...item, scopes: item.scopes.filter(scope => isCapYtBinanceScope(scope.id)) }));
const IDLE = 15 * 60_000;
// Cycle summaries walk fill history, so they refresh far less often than positions: on a quantity change after
// CYCLE_MIN_AGE, otherwise after CYCLE_TTL (CYCLE_RETRY after a failure). One summary is read at a time globally.
const CYCLE_TTL = 5 * 60_000, CYCLE_RETRY = 60_000, CYCLE_MIN_AGE = 30_000, CYCLE_DEADLINE = 45_000;
const CYCLE_LOADING = '正在统计本轮平仓…';
export const revisionOf = (value: string) => createHash('sha256').update(value).digest('hex');

export async function defaultRead(credentials: Credentials, scope: string, signal: AbortSignal, fetcher: Fetcher = fetch, authorized?: () => void): Promise<Position[]> {
  switch (credentials.exchange) {
    case 'binance': return readBinancePositions(credentials, fetcher, signal, scope as BinanceScope, authorized);
    case 'bybit': return readBybitPositions(credentials, scope as BybitScope, fetcher, signal, authorized);
    case 'okx': return readOkxPositions(credentials, scope as 'SWAP' | 'FUTURES', fetcher, signal, authorized);
    case 'aster': return readAsterPositions(credentials, fetcher, signal);
    case 'variational': return readVariationalPythonPositions(credentials, signal);
    case 'rh-lighter': return readRhLighterPositions(credentials, fetcher, signal);
    default: throw new Error(POSITIONS_FAILED);
  }
}

/** A file imported before A-3 and opened read-only has no connections table: nothing is connected. */
function withoutTable<T>(read: () => T, empty: T): T {
  try { return read(); }
  catch (error) { if (error instanceof Error && /no such table/.test(error.message)) return empty; throw error; }
}
export function connectionRows(database: Database | null): ConnectionRow[] {
  return database ? withoutTable(() => database.prepare('SELECT exchange,encrypted FROM connections').rows<ConnectionRow>(), []) : [];
}
export function connectionRow(database: Database | SnapshotDb | null, key: string): { encrypted: string } | null {
  return database ? withoutTable(() => database.prepare('SELECT encrypted FROM connections WHERE exchange = ?').bind(key).get<{ encrypted: string }>(), null) : null;
}

// Cap YT doesn't depend on another venue's account directory, session or fallback.
function capYtAccount(database: Database | null): SourceAccount {
  const row = connectionRow(database, 'binance');
  return { id: 'default', name: '默认账号', exchange: 'binance', key: 'binance',
    row: row ? { exchange: 'binance', encrypted: row.encrypted } : undefined };
}

function sharedVarSlot(variationalSession?: AssetVariationalSession): { revision: string; sessionRevision: number; status: AssetVariationalStatus } | null | undefined {
  if (!variationalSession) return undefined;
  const view = variationalSession.view();
  if (!view.configured) return null;
  return {
    revision: revisionOf(`shared-var:${view.credentialVersion}:${view.addressMasked ?? ''}`),
    sessionRevision: view.revision,
    status: view.status,
  };
}

function reusedHlSlot(credentialFallback?: AssetCredentialFallback): { revision: string; walletAddress: string } | null {
  const fb = credentialFallback?.hyperliquid() ?? null;
  if (!fb) return null;
  return {
    revision: revisionOf(`reused-hl:${fb.revision}:${fb.walletAddress.toLowerCase()}`),
    walletAddress: fb.walletAddress,
  };
}

export function sourceAccounts(database: Database | null, variationalSession?: AssetVariationalSession, credentialFallback?: AssetCredentialFallback): SourceAccount[] {
  const stored = connectionRows(database);
  const settings = database ? withoutTable(() => database.prepare('SELECT value FROM settings WHERE key = ?').bind('aster-accounts').get<{ value: string }>(), null) : null;
  const accounts: SourceAccount[] = POSITIONS_CATALOG.filter(item => item.id !== 'aster').map(item => {
    if (item.id === 'variational' && variationalSession) {
      const slot = sharedVarSlot(variationalSession);
      return { id: 'default', name: '默认账号', exchange: item.id, key: item.id, ...(slot ? { sharedVar: slot } : {}) };
    }
    const row = stored.find(entry => entry.exchange === item.id);
    if (!row && item.id === 'hyperliquid' && credentialFallback) {
      const slot = reusedHlSlot(credentialFallback);
      return { id: 'default', name: '默认账号', exchange: item.id, key: item.id, ...(slot ? { reusedHl: slot } : {}) };
    }
    return { id: 'default', name: '默认账号', exchange: item.id, key: item.id, row };
  });
  const aster = new Map<string, string>();
  if (settings) {
    const values: unknown = JSON.parse(settings.value);
    if (!Array.isArray(values) || values.length > 10) throw new Error(POSITIONS_FAILED);
    for (const value of values) {
      if (!value || typeof value !== 'object' || !/^(default|[a-f0-9-]{36})$/i.test(value.id) || typeof value.name !== 'string' || value.name.length > 40) throw new Error(POSITIONS_FAILED);
      aster.set(value.id, value.name);
    }
  }
  for (const row of stored) {
    const id = row.exchange === 'aster' ? 'default' : row.exchange.startsWith('aster:') ? row.exchange.slice(6) : null;
    if (id && /^(default|[a-f0-9-]{36})$/i.test(id) && !aster.has(id)) aster.set(id, id === 'default' ? '默认账号' : 'Aster 账号');
  }
  if (!aster.size) aster.set('default', '默认账号');
  for (const [id, name] of aster) {
    const key = id === 'default' ? 'aster' : 'aster:' + id;
    accounts.push({ id, name, exchange: 'aster', key, row: stored.find(row => row.exchange === key) });
  }
  return accounts;
}

export type PositionsReadOptions = { exchange?: PositionsExchangeId; wait?: boolean; waitMs?: number; signal?: AbortSignal };
export type PositionsServiceOptions = { now?: () => number; ttl?: number; deadline?: number; waitMs?: number; concurrency?: number; read?: Read; cycle?: CycleRead | null; fetcher?: Fetcher; permission?: typeof verifyAssetPermission; variationalSession?: AssetVariationalSession; credentialFallback?: AssetCredentialFallback };
export type PositionsService = ReturnType<typeof createPositionsService>;

/** Each poll reads current vault revisions. Only normalized positions of positively verified connections can be restored. */
export function createPositionsService(options: PositionsServiceOptions = {}) {
  const now = options.now ?? Date.now;
  const fetcher = options.fetcher ?? fetch;
  const variationalSession = options.variationalSession;
  const credentialFallback = options.credentialFallback;
  const defaultCycle: CycleRead = (credentials, scope, request, signal, history) => readPositionCycle(credentials, scope, request, { signal, fetcher, now, history });
  // An injected position reader has no matching fill history unless a cycle reader is injected with it.
  const cycleRead = options.cycle !== undefined ? options.cycle : options.read ? null : defaultCycle;
  const cyclesFor = (exchange: PositionsExchangeId, scope: string) => !!cycleRead && cycleSupported(exchange, scope);
  const ttlFor = (exchange: PositionsExchangeId) => options.ttl ?? SLOW_TTL[exchange] ?? POSITION_TTL;
  const entries = new Map<string, Entry>();
  let activeFile: Database | null = null;
  function limiter(limit: number) {
    let active = 0, turn = 0;
    const lastTurn = new Map<PositionsExchangeId | undefined, number>();
    const queue: { exchange?: PositionsExchangeId; start: () => void }[] = [];
    function dispatch() {
      while (active < limit && queue.length) {
        // Each waiting venue gets a turn. FIFO within a venue (and for the single cycle queue).
        let first = 0;
        for (let i = 1; i < queue.length; i++) {
          if ((lastTurn.get(queue[i]!.exchange) ?? 0) < (lastTurn.get(queue[first]!.exchange) ?? 0)) first = i;
        }
        const [job] = queue.splice(first, 1);
        lastTurn.set(job!.exchange, ++turn);
        active++;
        job!.start();
      }
    }
    return async (work: () => Promise<void>, exchange?: PositionsExchangeId) => {
      await new Promise<void>(start => {
        queue.push({ exchange, start });
        // Let the synchronous catalog walk enqueue all venues before taking the first three slots.
        if (active < limit && queue.length === 1) queueMicrotask(dispatch);
      });
      try { await work(); } finally { active--; dispatch(); }
    };
  }
  const concurrency = Math.max(1, Math.min(3, options.concurrency ?? 3));
  const limited = limiter(concurrency), cycleLimited = limiter(1);
  const filteredLimits = new Map(POSITIONS_CATALOG.map(({ id }) => [id, limiter(Math.max(1, concurrency - 1))]));
  const stop = (entry: Entry) => { entry.abort?.abort(); entry.cycleAbort?.abort(); entry.capJob?.abort(); };
  const cacheKey = (key: string, scope: string) => JSON.stringify([key, scope]);
  function selectFile(file: Database | null) {
    if (file === activeFile) return;
    for (const entry of entries.values()) stop(entry);
    entries.clear(); capEvidence = undefined; activeFile = file;
  }
  function hideRevoked(scope: PositionsScope) {
    scope.status = 'error'; scope.positions = []; scope.fetchedAt = null; scope.error = POSITIONS_FAILED;
  }
  function checkRestored(entry: Entry) {
    if (!entry.restoredUnder) return;
    const age = now() - Date.parse(entry.scope.fetchedAt ?? '');
    if (entry.restoredUnder.current() && age >= 0 && age < POSITION_DISPLAY_AGE) return;
    hideRevoked(entry.scope); entry.restoredUnder = undefined;
  }
  function currentSample(fetchedAt: string | null) {
    const age = fetchedAt ? now() - Date.parse(fetchedAt) : NaN;
    return age >= 0 && age < STALE_AFTER;
  }
  function inactiveScopes(account: SourceAccount, scopes: ScopeDefinition[], revision: string | null) {
    const healthyMode = (mode: ScopeDefinition['accountMode']) => scopes.some(scope => {
      if (!mode || scope.accountMode !== mode) return false;
      const entry = entries.get(cacheKey(account.key, scope.id));
      if (entry) checkRestored(entry);
      return !!revision && entry?.revision === revision && entry.scope.status === 'live'
        && currentSample(entry.scope.fetchedAt) && entry.positionGeneration?.permissionCurrent() !== false;
    });
    // Binance account modes are exclusive; suppress an unread mode only if its counterpart is working.
    const classic = healthyMode('classic'), portfolio = healthyMode('portfolio');
    if (classic === portfolio) return new Set<string>();
    return new Set(scopes.filter(scope => scope.accountMode === (classic ? 'portfolio' : 'classic')).map(scope => scope.id));
  }
  function empty(scope: ScopeDefinition, configured: boolean): PositionsScope {
    return { id: scope.id, label: scope.label, status: !configured ? 'unconfigured' : scope.unsupported ? 'unsupported' : 'loading',
      refreshing: false, fetchedAt: null, error: configured ? scope.unsupported ?? null : null, positions: [] };
  }
  function current(database: DatabaseSource, account: SourceAccount, revision: string) {
    if (account.sharedVar) return sharedVarSlot(variationalSession)?.revision === revision;
    if (account.reusedHl) return !connectionRow(database(), account.key) && reusedHlSlot(credentialFallback)?.revision === revision;
    const row = connectionRow(database(), account.key);
    return !!row && revisionOf(row.encrypted) === revision;
  }
  function usableCycle(entry: Entry, id: string) {
    const slot = entry.cycles?.get(id);
    if (!slot) return;
    const tick = now();
    if (slot.at <= tick && (!slot.cycle.updatedAt || Date.parse(slot.cycle.updatedAt) <= tick)) return slot;
  }
  function cycleView(entry: Entry, item: Position): PositionCycle {
    const slot = usableCycle(entry, item.id);
    // A slot from the same side stays visible while a newer one loads; its updatedAt dates it.
    return slot && slot.side === item.side ? { ...slot.cycle } : cycleUnavailable(CYCLE_LOADING, null, 'loading');
  }
  // A full snapshot can confirm a close even when this caller doesn't need fill history.
  // A reopened position may have the same ID. Never re-add it to an older batch.
  function discardClosedCycles(entry: Entry) {
    if (!entry.cycles?.size && !entry.cycleIds?.size) return;
    const held = new Set(entry.scope.positions.map(item => item.id));
    for (const id of entry.cycles?.keys() ?? []) if (!held.has(id)) entry.cycles?.delete(id);
    for (const id of entry.cycleIds ?? []) if (!held.has(id)) entry.cycleIds?.delete(id);
  }
  function scheduleCycles(database: DatabaseSource, account: SourceAccount, entry: Entry, key: string, credentials: Credentials, snapshotAt: number, generation: HistoryGeneration) {
    if (!cycleRead) return;
    if (!entry.cycleGeneration?.current()) entry.cycles?.clear();
    entry.cycleGeneration = generation;
    const cycles = entry.cycles ??= new Map(), positions = entry.scope.positions, scope = entry.scope.id;
    if (entry.cycleJob) return;
    const due = positions.filter(item => {
      const slot = usableCycle(entry, item.id), age = slot ? now() - slot.at : Infinity;
      if (!slot || slot.side !== item.side) return true;
      if (slot.quantity !== item.quantity || slot.entryPrice !== item.entryPrice) return age >= CYCLE_MIN_AGE;
      return age >= (slot.cycle.status === 'unavailable' ? CYCLE_RETRY : CYCLE_TTL);
    });
    if (!due.length) return;
    const file = database();
    const active = entry.cycleIds = new Set(due.map(item => item.id));
    const abort = entry.cycleAbort = new AbortController();
    entry.cycleJob = cycleLimited(async () => {
      for (const item of due) {
        if (!generation.current() || entries.get(key) !== entry || abort.signal.aborted || !current(database, account, entry.revision)) return;
        if (!active.has(item.id)) continue;
        // A position closed while its summary was read must not regain a slot.
        const store = (cycle: PositionCycle) => {
          if (!active.has(item.id)) return;
          if (generation.current() && !abort.signal.aborted && snapshotAt <= now() && entries.get(key) === entry && current(database, account, entry.revision) && entry.scope.positions.some(held => held.id === item.id)) {
            cycles.set(item.id, { side: item.side, quantity: item.quantity, entryPrice: item.entryPrice, cycle, at: now() });
          }
        };
        try {
          const signal = anySignal([abort.signal, generation.signal], CYCLE_DEADLINE);
          const history = accountHistory(database, account.key, entry.revision, scope, () => !signal.aborted && entries.get(key) === entry && current(database, account, entry.revision), generation);
          store(await cycleRead(credentials, scope, { position: item, siblings: positions, snapshotAt }, signal, history));
        } catch (error) {
          if (error instanceof PositionsPermissionError) {
            // A second read may already have renewed permissions. Revoke the current generation only for this saved credential.
            if (database() === file && current(database, account, entry.revision)) {
              historyGeneration(database, account.key, entry.revision, now).deny(error);
            }
            return;
          }
          if (!(error instanceof CycleRetry) && !abort.signal.aborted) store(cycleUnavailable('本轮成交读取超时，稍后重试', new Date(now()).toISOString()));
        }
      }
    }).catch(() => {}).finally(() => {
      if (entry.cycleAbort === abort) { entry.cycleJob = undefined; entry.cycleAbort = undefined; entry.cycleIds = undefined; }
    });
  }
  const bnbPrices = createBnbPriceReader(fetcher);
  let capRequestedAt = -Infinity;
  let capEvidence: { signal: AbortSignal; proof: CapCashEvidence } | undefined;
  // No extra connection, permission probe or credential cache. Only a verified Binance sample can start this job.
  function scheduleCapCash(database: DatabaseSource, account: SourceAccount, entry: Entry, key: string,
    c: Extract<Credentials, { exchange: 'binance' }>, at: number, generation: HistoryGeneration) {
    const { positions, id: scope } = entry.scope;
    if (entry.capJob || (scope !== 'um' && scope !== 'pm-um') || now() - capRequestedAt > 45_000) return;
    const signature = capSignature(positions);
    const last = entry.capResult;
    if (last?.generation.current() && last.signature === signature && at >= last.at
      && at - last.at < (last.value.cash ? 60_000 : 20_000)) return;
    const abort = new AbortController();
    const signal = anySignal([abort.signal, generation.signal], CYCLE_DEADLINE);
    const valid = () => !signal.aborted && entries.get(key) === entry && current(database, account, entry.revision)
      && entry.scope.status === 'live' && capSignature(entry.scope.positions) === signature;
    const history = accountHistory(database, account.key, entry.revision, scope, valid, generation);
    const ctx = historyContext('binance', c, { signal, fetcher, now, history });
    const save = (value: CapCashRead) => {
      if (!abort.signal.aborted && generation.current() && entries.get(key) === entry
        && current(database, account, entry.revision) && capSignature(entry.scope.positions) === signature) {
        entry.capResult = { signature, at, generation, value };
      }
    };
    // The data signal identifies one verified database/account/revision generation, even with independent database getters.
    if (capEvidence?.signal !== generation.signal) capEvidence = { signal: generation.signal, proof: new CapCashEvidence() };
    const other = accountHistory(database, account.key, entry.revision, scope === 'um' ? 'pm-um' : 'um', valid, generation);
    // Restore only into a freshly authorized entry. Keep the real accounting timestamp and never
    // replace a more recent pending/conflicting read with a previously successful result.
    if (!last) {
      try {
        const hit = restoreCapCash(history, other, positions, at, capEvidence.proof, scope);
        if (hit && hit.at > generation.deniedAt) {
          entry.capResult = { signature, at: hit.at, generation, value: { cash: hit, issue: null } };
          return;
        }
      } catch {
        save(pendingCash('Binance 流水缓存暂不可核对，稍后重试'));
        return;
      }
    }
    const onDenied = (error: PositionsPermissionError) => {
      if (generation.permissionCurrent() && current(database, account, entry.revision)) generation.deny(error);
    };
    entry.capJob = abort;
    entry.capPromise = readCapCash(ctx, scope, positions, at, history, bnbPrices(signal), { proof: capEvidence.proof, other, onDenied }).then(cash => {
      history.check();
      save({ cash, issue: null });
    }).catch(error => {
      if (error instanceof PositionsPermissionError) onDenied(error);
      else save(pendingCash(error instanceof CashPending ? error.message : 'Binance 成交或资金费账单暂不可用，稍后重试'));
    }).finally(() => { entry.capJob = undefined; entry.capPromise = undefined; }).catch(() => { entry.capResult = undefined; });
  }

  function refresh(database: DatabaseSource, account: SourceAccount, entry: Entry, key: string, unseal: Unseal, reserveForPeer: boolean) {
    if (entry.pending) return;
    entry.scope.refreshing = true;
    const generation = historyGeneration(database, account.key, entry.revision, now);
    const schedule = (work: () => Promise<void>) => reserveForPeer
      ? filteredLimits.get(account.exchange)!(() => limited(work, account.exchange))
      : limited(work, account.exchange);
    entry.pending = schedule(async () => {
      if (entries.get(key) !== entry || !current(database, account, entry.revision)) return;
      const abort = new AbortController(); entry.abort = abort;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let sampleStartedAt: number | undefined;
      let sharedVarSessionRev: number | undefined;
      try {
        const work = async () => {
          let c: Credentials;
          if (account.sharedVar) {
            const cur = variationalSession!.current();
            sharedVarSessionRev = cur.revision;
            entry.sessionRevision = cur.revision;
            if (!cur.token) throw new Error(POSITIONS_FAILED);
            c = { exchange: 'variational', vrToken: cur.token };
          } else if (account.reusedHl) {
            c = { exchange: 'hyperliquid', walletAddress: account.reusedHl.walletAddress };
          } else {
            c = parseConnection(unseal(account.row!.encrypted, account.key));
          }
          if (!generation.current() || c.exchange !== account.exchange || !current(database, account, entry.revision)) throw new Error(POSITIONS_FAILED);
          const signal = anySignal([abort.signal, generation.signal]);
          const scope = entry.scope.id;
          const read = (s: AbortSignal) => options.read ? options.read(c, scope, s) : defaultRead(c, scope, s, fetcher, generation.assertVerified);
          if (c.exchange === 'binance' || c.exchange === 'bybit' || c.exchange === 'okx') {
            await generation.verify(shared => (options.permission ?? verifyAssetPermission)(c, fetcher, shared));
            if (c.exchange === 'binance' && scope === BINANCE_OPTIONS_SCOPE) {
              // Options have no fill replay consumer. A reopened database needs a new EAPI observation.
              const startedAt = now();
              const positions = await read(signal);
              signal.throwIfAborted(); generation.assertVerified();
              const completedAt = now();
              if (completedAt < startedAt) throw new Error(POSITIONS_FAILED);
              return { c, positions, startedAt, observedAt: new Date(completedAt).toISOString(), restored: false };
            }
            const snapshot = await verifiedPositionSnapshot({ database, account, scope, revision: entry.revision, generation, signal, now, maxAge: ttlFor(c.exchange) }, read,
              entry.scope.fetchedAt ? undefined : saved => {
                entry.restoredUnder = generation;
                entry.scope = { ...entry.scope, status: 'stale', positions: saved.positions, fetchedAt: new Date(saved.completedAt).toISOString(), error: null };
              });
            return { c, positions: snapshot.positions, startedAt: snapshot.startedAt, observedAt: new Date(snapshot.completedAt).toISOString(), restored: snapshot.restored };
          }
          const startedAt = now();
          if (!options.read && c.exchange === 'hyperliquid') {
            return { c, ...await readHyperliquidPositions(c, scope, fetcher, signal, now), startedAt, restored: false };
          }
          return { c, positions: await read(signal), startedAt, observedAt: new Date(now()).toISOString(), restored: false };
        };
        const reading = work().catch(error => {
          if (error instanceof PositionsPermissionError) generation.deny(error);
          throw error;
        });
        void reading.catch(() => {});
        const { c, positions, startedAt, observedAt, restored } = await Promise.race([reading, new Promise<never>((_, reject) => {
          timer = setTimeout(() => { abort.abort(); reject(new Error(POSITIONS_FAILED)); }, options.deadline ?? DEADLINE);
        })]);
        if (entries.get(key) !== entry || !current(database, account, entry.revision)) return;
        if (!generation.current()) throw new Error(POSITIONS_FAILED);
        if (account.sharedVar && sharedVarSessionRev !== undefined) variationalSession?.report?.(sharedVarSessionRev, 'ready');
        const previousObservation = c.exchange === 'hyperliquid' ? entry.scope.fetchedAt : null;
        if (previousObservation && observedAt < previousObservation) throw new Error(POSITIONS_FAILED);
        entry.restoredUnder = restored ? generation : undefined;
        if (c.exchange === 'binance' || c.exchange === 'bybit' || c.exchange === 'okx') {
          sampleStartedAt = startedAt;
          entry.positionGeneration = generation;
        }
        entry.scope = { ...entry.scope, positions: observedAt === previousObservation ? entry.scope.positions : positions,
          status: 'live', refreshing: false, fetchedAt: observedAt, error: null };
        discardClosedCycles(entry);
        // A restored snapshot passed the same permission check and is younger than the position TTL.
        // Always use its actual start as the upper bound, never the time of restoration.
        if (c.exchange === 'binance' && !options.read && now() - capRequestedAt <= 45_000) {
          scheduleCapCash(database, account, entry, key, c, startedAt, generation);
        }
        if (!entry.capOnly && cyclesFor(account.exchange, entry.scope.id)) scheduleCycles(database, account, entry, key, c, startedAt, generation);
      } catch (error) {
        if (error instanceof PositionsPermissionError) generation.deny(error);
        if (account.sharedVar && sharedVarSessionRev !== undefined && error instanceof Error && error.message === VARIATIONAL_ERRORS.unauthorized) {
          variationalSession?.report?.(sharedVarSessionRev, 'rejected');
        }
        let still = false;
        try { still = current(database, account, entry.revision); } catch { /* the file is gone: the next poll rebuilds */ }
        if (entries.get(key) === entry && still) {
          checkRestored(entry);
          entry.scope = { ...entry.scope, status: entry.scope.status === 'stale' ? 'stale' : 'error', refreshing: false, error: POSITIONS_FAILED };
        }
      } finally {
        clearTimeout(timer); entry.attemptedAt = sampleStartedAt ?? now(); entry.scope.refreshing = false; entry.abort = undefined;
      }
    }).catch(() => {
      if (entries.get(key) === entry) entry.scope = { ...entry.scope, status: 'error', refreshing: false, error: POSITIONS_FAILED };
    }).finally(() => { entry.pending = undefined; });
  }
  /** Waits for pending refreshes up to timeoutMs or caller abort using manual timer/listener cleanup (L206) without aborting shared refreshes. */
  function waitPending(pending: Set<Promise<void>>, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (!pending.size || signal?.aborted) return Promise.resolve();
    return new Promise<void>(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, timeoutMs));
      timer.unref?.();
      signal?.addEventListener('abort', done, { once: true });
      void Promise.allSettled(pending).then(done);
    });
  }
  async function readSnapshot(database: DatabaseSource, unseal: Unseal, spec: { exchange?: PositionsExchangeId; pending?: Set<Promise<void>>; triggerRefresh: boolean; overview?: boolean; capYt?: boolean }): Promise<HubPositions> {
    const { exchange, pending, triggerRefresh, overview, capYt } = spec;
    const file = database(); selectFile(file);
    const allAccounts = capYt ? [capYtAccount(file)] : sourceAccounts(file, variationalSession, credentialFallback);
    // A cold configured scope must stay visible as loading. This projection never schedules a refresh.
    if (overview && !triggerRefresh && entries.size === 0 && !allAccounts.some(a => a.row || a.sharedVar || a.reusedHl)) {
      return { schemaVersion: 1, generatedAt: new Date(now()).toISOString(), exchanges: [] };
    }
    // Build eviction keep-set from every configured account so a single-exchange read never evicts sibling exchange caches.
    const keep = new Set<string>();
    for (const catalog of POSITIONS_CATALOG) {
      for (const account of allAccounts) {
        if (account.exchange !== catalog.id) continue;
        for (const scope of catalog.scopes) keep.add(cacheKey(account.key, scope.id));
      }
    }
    const catalogList = capYt ? CAP_YT_CATALOG : exchange ? POSITIONS_CATALOG.filter(item => item.id === exchange) : POSITIONS_CATALOG;
    const targetAccounts = exchange ? allAccounts.filter(account => account.exchange === exchange) : allAccounts;
    // A single-venue caller can arrive first. Leave a slot for a later caller reading another configured venue.
    const reserveForPeer = !!exchange && allAccounts.some(account => account.exchange !== exchange && (account.row || account.sharedVar || account.reusedHl));
    const checkedViews: { scope: PositionsScope; allowed: () => boolean; clear: boolean }[] = [];
    const cycleViews: { account: SourceAccount; entry: Entry; positions: Position[] }[] = [];
    const exchanges = catalogList.map(catalog => ({ id: catalog.id, name: catalog.name,
      accounts: targetAccounts.filter(account => account.exchange === catalog.id).map(account => {
        const revision = account.sharedVar ? account.sharedVar.revision : account.row ? revisionOf(account.row.encrypted) : account.reusedHl ? account.reusedHl.revision : null;
        const inactive = inactiveScopes(account, catalog.scopes, revision);
        return { id: account.id, name: account.name, configured: !!revision, revision, scopes: catalog.scopes.flatMap(scope => {
          const key = cacheKey(account.key, scope.id);
          let entry = entries.get(key);
          if (entry && entry.revision !== revision) { stop(entry); entries.delete(key); entry = undefined; }
          if (!revision || scope.unsupported) return [empty(scope, !!revision)];
          if (inactive.has(scope.id)) return [];
          if (!entry) {
            if (!triggerRefresh) return [empty(scope, true)];
            entry = { revision, scope: empty(scope, true), attemptedAt: -Infinity, touchedAt: now() }; entries.set(key, entry);
          }
          if (triggerRefresh) entry.touchedAt = now();
          checkRestored(entry);
          const sessionRotatedAfterError = Boolean(account.sharedVar && entry.scope.status === 'error' && entry.sessionRevision !== account.sharedVar.sessionRevision);
          // The asset page may have obtained the fresh position just before the Cap page opened.
          // Reuse it through the normal verified reader instead of waiting an entire Cap poll.
          const firstCapRead = account.exchange === 'binance' && isCapYtBinanceScope(scope.id)
            && now() - capRequestedAt <= 45_000 && !entry.capResult && !entry.capJob && entry.scope.status === 'live' && !options.read;
          const attemptAge = now() - entry.attemptedAt;
          if (triggerRefresh && attemptAge < 0) {
            entry.cycleAbort?.abort();
            entry.cycleJob = undefined;
            entry.cycleAbort = undefined;
            entry.cycleIds = undefined;
            entry.cycles?.clear();
          }
          // A regular caller joining a Cap refresh still needs cycle history. A later caller
          // can reuse the verified full snapshot to start cycles without waiting for the TTL.
          if (triggerRefresh && !capYt && entry.pending) entry.capOnly = false;
          const firstCycleRead = !capYt && entry.capOnly && entry.scope.status === 'live'
            && entry.scope.positions.length > 0 && cyclesFor(account.exchange, scope.id);
          if (triggerRefresh && !entry.pending && (firstCapRead || firstCycleRead || sessionRotatedAfterError || attemptAge < 0 || attemptAge >= ttlFor(account.exchange))) {
            entry.capOnly = capYt;
            refresh(database, account, entry, key, unseal, reserveForPeer);
          }
          if (entry.pending) pending?.add(entry.pending);
          const result = { ...entry.scope, positions: entry.scope.positions.map(item => ({ ...item })) };
          if (entry.restoredUnder) checkedViews.push({ scope: result, allowed: entry.restoredUnder.current, clear: true });
          if (entry.positionGeneration) {
            checkedViews.push({
              scope: result,
              allowed: entry.positionGeneration.permissionCurrent,
              clear: account.exchange === 'binance' && scope.id === BINANCE_OPTIONS_SCOPE,
            });
          }
          if (!capYt && !overview && result.positions.length && cyclesFor(account.exchange, scope.id)) cycleViews.push({ account, entry, positions: result.positions });
          if (result.status === 'live' && !currentSample(result.fetchedAt)) result.status = 'stale';
          return [result];
        }) };
      }),
    }));
    for (const [key, entry] of entries) {
      if ((!capYt && !keep.has(key)) || now() - entry.touchedAt > IDLE) { stop(entry); entries.delete(key); }
    }
    // The workbench awaits its asynchronous database here and re-checks the connections. With this synchronous database
    // the re-check below only covers writes already queued as microtasks; a replaced key is kept out by the revision in
    // every cache key and by the current() checks before and after each refresh, not by this yield.
    await Promise.resolve();
    if (database() !== file) throw new Error(POSITIONS_FAILED);
    const latest = capYt ? null : connectionRows(file);
    for (const account of targetAccounts) {
      if (variationalSession && account.exchange === 'variational') {
        if ((sharedVarSlot(variationalSession)?.revision ?? null) !== (account.sharedVar?.revision ?? null)) throw new Error(POSITIONS_FAILED);
        continue;
      }
      const row = latest ? latest.find(item => item.exchange === account.key) : connectionRow(file, account.key);
      if ((row?.encrypted ?? null) !== (account.row?.encrypted ?? null)) throw new Error(POSITIONS_FAILED);
      if (!row && account.exchange === 'hyperliquid' && credentialFallback) {
        if ((reusedHlSlot(credentialFallback)?.revision ?? null) !== (account.reusedHl?.revision ?? null)) throw new Error(POSITIONS_FAILED);
      }
    }
    for (const view of checkedViews) {
      if (view.allowed()) continue;
      if (view.clear) hideRevoked(view.scope);
      else if (view.scope.status === 'live' || view.scope.status === 'stale') {
        view.scope.status = 'error';
        view.scope.error = POSITIONS_FAILED;
      }
    }
    for (const { account, entry, positions } of cycleViews) {
      const allowed = entry.cycleGeneration?.current() && historyPermission(database(), account.key, entry.revision) === 'verified';
      for (const item of positions) item.cycle = allowed ? cycleView(entry, item) : cycleUnavailable(CYCLE_LOADING, null, 'loading');
    }
    return boundPositionEvidence({ schemaVersion: 1, generatedAt: new Date(now()).toISOString(), exchanges });
  }
  async function readWithWait(database: DatabaseSource, unseal: Unseal, readOptions: PositionsReadOptions, capYt = false): Promise<HubPositions> {
    const { exchange } = readOptions;
    const pending = readOptions.wait ? new Set<Promise<void>>() : undefined;
    const first = await readSnapshot(database, unseal, { exchange, capYt, pending, triggerRefresh: true });
    if (!pending?.size || readOptions.signal?.aborted) return first;
    const maxWait = Math.min(readOptions.waitMs ?? options.waitMs ?? SNAPSHOT_WAIT, options.deadline ?? DEADLINE);
    await waitPending(pending, maxWait, readOptions.signal);
    if (readOptions.signal?.aborted) return first;
    return readSnapshot(database, unseal, { exchange, capYt, triggerRefresh: false });
  }
  function read(database: DatabaseSource, unseal: Unseal, readOptions: PositionsReadOptions = {}) {
    return readWithWait(database, unseal, readOptions);
  }
  async function readForCapYt(database: DatabaseSource, unseal: Unseal) {
    capRequestedAt = now();
    const positions = await readWithWait(database, unseal, { exchange: 'binance', wait: true, waitMs: 1800 }, true);
    const account = positions.exchanges.find(x => x.id === 'binance')?.accounts.find(a => a.configured);
    if (!account) return { ...positions, capCash: () => pendingCash('未连接 Binance 只读账户，历史流水待核') };
    const scopes = account.scopes;
    const scope = scopes[0];
    // Reconcile both CAPUSDT sides. Filter only the caller's copy, never a product-wide cache.
    const signature = scope && capSignature(scope.positions);
    for (const item of scopes) item.positions = item.positions.filter(isBinanceCapShort);
    if (scopes.length !== 1 || !scope || scope.status !== 'live' || scope.error) {
      return { ...positions, capCash: () => pendingCash('等待 Binance 普通或组合保证金持仓确认') };
    }
    const key = cacheKey('binance', scope.id);
    const entry = entries.get(key);
    const sample = Date.parse(scope.fetchedAt ?? '');
    const revision = account.revision;
    const sampleGeneration = entry?.positionGeneration;
    const capCash = (): CapCashRead => {
      const result = entry?.capResult;
      if (!entry || !revision || entry.revision !== revision || entries.get(key) !== entry || !sampleGeneration?.current() || !result?.generation.current()
        || historyPermission(database(), 'binance', revision) !== 'verified' || entry.scope.status !== 'live'
        || result.signature !== signature || capSignature(entry.scope.positions) !== signature
        || !Number.isFinite(sample) || result.at > sample || now() - result.at > CAP_CASH_TTL
        || revisionOf(connectionRow(database(), 'binance')?.encrypted ?? '') !== revision) return pendingCash();
      return result.value;
    };
    // This private accessor never enters the HTTP positions view or the daily ledger.
    return { ...positions, capCash };
  }
  return {
    read, readForCapYt,
    /** Pure cached/local positions snapshot without triggering any external exchange refresh. */
    readCached(database: DatabaseSource, unseal: Unseal): Promise<HubPositions> {
      return readSnapshot(database, unseal, { triggerRefresh: false });
    },
    /** 驾驶舱总览专用：无缓存条目时 O(1) 返回空数组，有条目时保持完整权限/吊销校验并跳过周期历史查库。 */
    readCachedOverview(database: DatabaseSource, unseal: Unseal): Promise<HubPositions> {
      return readSnapshot(database, unseal, { triggerRefresh: false, overview: true });
    },
    /** Share the live reads, but cap how long the ledger waits and leave cycle reads in the background. */
    async refreshForSnapshot(database: DatabaseSource, unseal: Unseal, signal?: AbortSignal): Promise<void> {
      if (signal?.aborted) return;
      const pending = new Set<Promise<void>>();
      await readSnapshot(database, unseal, { pending, triggerRefresh: true });
      await waitPending(pending, options.waitMs ?? SNAPSHOT_WAIT, signal);
    },
    /** Cached scopes for daily snapshots; never starts a read and does not keep idle entries alive. */
    peek(database: Database | null): SnapshotScope[] {
      selectFile(database);
      const scopes: SnapshotScope[] = [];
      for (const account of sourceAccounts(database, variationalSession, credentialFallback)) {
        if (!account.row && !account.sharedVar && !account.reusedHl) continue;
        const revision = account.sharedVar ? account.sharedVar.revision : account.row ? revisionOf(account.row.encrypted) : account.reusedHl!.revision, catalog = POSITIONS_CATALOG.find(item => item.id === account.exchange)!;
        const generation = revisionOf('daily-snapshot:' + revision).slice(0, 16), inactive = inactiveScopes(account, catalog.scopes, revision);
        for (const definition of catalog.scopes) {
          if (definition.unsupported || inactive.has(definition.id)) continue;
          const cached = entries.get(cacheKey(account.key, definition.id)), entry = cached?.revision === revision ? cached : undefined;
          if (entry) checkRestored(entry);
          const fetchedAt = entry?.scope.fetchedAt;
          // A sibling read may revoke this credential after a position read succeeds. Renewal cannot validate the old sample.
          const authorized = entry?.positionGeneration?.permissionCurrent() ?? true;
          const optionsRevoked = !authorized && account.exchange === 'binance' && definition.id === BINANCE_OPTIONS_SCOPE;
          if (!entry || !fetchedAt || optionsRevoked) {
            // Keep evidence of unread configured scopes so a successful read elsewhere can't turn missing data into zero.
            scopes.push({ exchange: account.exchange, account: account.id, accountName: account.name, generation, scope: definition.id, fetchedAt: '', status: 'stale', positions: [] });
            continue;
          }
          const cycles = cyclesFor(account.exchange, definition.id);
          scopes.push({ exchange: account.exchange, account: account.id, accountName: account.name, generation, scope: definition.id, fetchedAt,
            status: authorized && entry.scope.status === 'live' && currentSample(fetchedAt) ? 'live' : 'stale',
            positions: entry.scope.positions.map(item => {
              // Unlike the live view, a snapshot keeps a summary only while it still describes the held size and entry.
              const slot = cycles && entry.cycleGeneration?.current() && historyPermission(database, account.key, revision) === 'verified' ? usableCycle(entry, item.id) : undefined;
              const cycle = !cycles ? null : slot && slot.side === item.side && slot.quantity === item.quantity && slot.entryPrice === item.entryPrice
                ? slot.cycle : cycleUnavailable(CYCLE_LOADING, null, 'loading');
              return { id: item.id, symbol: item.symbol, instrumentId: item.instrumentId, side: item.side, quantity: item.quantity, quantityUnit: item.quantityUnit,
                unrealizedPnl: item.unrealizedPnl, pnlCurrency: item.pnlCurrency,
                cycle: cycle && { status: cycle.status, since: cycle.since, realizedPnl: cycle.realizedPnl, fees: cycle.fees, funding: cycle.funding, net: cycle.net, currency: cycle.currency, updatedAt: cycle.updatedAt } };
            }) });
        }
      }
      return scopes;
    },
    /** Pure in-memory held symbol refs for public market ticker display (zero account/size/PnL fields, zero disk/network I/O). */
    peekHeld(database: Database | null, maxAgeMs = 30 * 60_000): {
      ready: boolean;
      positions: { exchange: PositionsExchangeId; scope: string; symbol: string; instrumentId: string; fetchedAt: number }[];
    } {
      selectFile(database);
      let ready = false;
      const positions: { exchange: PositionsExchangeId; scope: string; symbol: string; instrumentId: string; fetchedAt: number }[] = [];
      const currentNow = now();
      for (const account of sourceAccounts(database, variationalSession, credentialFallback)) {
        if (!account.row && !account.sharedVar && !account.reusedHl) continue;
        if (account.sharedVar && (account.sharedVar.status === 'rejected' || account.sharedVar.status === 'expired')) {
          continue;
        }
        const revision = account.sharedVar ? account.sharedVar.revision : account.row ? revisionOf(account.row.encrypted) : account.reusedHl!.revision;
        const catalog = POSITIONS_CATALOG.find(item => item.id === account.exchange)!;
        const inactive = inactiveScopes(account, catalog.scopes, revision);
        for (const definition of catalog.scopes) {
          if (definition.unsupported || inactive.has(definition.id)) continue;
          const cached = entries.get(cacheKey(account.key, definition.id));
          const entry = cached?.revision === revision ? cached : undefined;
          if (entry) checkRestored(entry);
          const authorized = entry?.positionGeneration?.permissionCurrent() ?? true;
          const rawFetchedAt = entry?.scope.fetchedAt;
          if (!entry || !authorized || !rawFetchedAt) continue;
          const fetchedAt = Date.parse(rawFetchedAt);
          if (!Number.isFinite(fetchedAt) || fetchedAt <= 0 || currentNow - fetchedAt > maxAgeMs || fetchedAt > currentNow + 5_000) {
            continue;
          }
          ready = true;
          for (const item of entry.scope.positions) {
            if (!/[1-9]/.test(item.quantity)) continue;
            positions.push({
              exchange: account.exchange,
              scope: definition.id,
              symbol: item.symbol,
              instrumentId: item.instrumentId,
              fetchedAt,
            });
          }
        }
      }
      return { ready, positions };
    },
    async idle() {
      while ([...entries.values()].some(entry => entry.pending || entry.cycleJob || entry.capPromise)) await Promise.allSettled([...entries.values()].flatMap(entry => [entry.pending, entry.cycleJob, entry.capPromise]));
    },
    close() { for (const entry of entries.values()) stop(entry); entries.clear(); },
  };
}
