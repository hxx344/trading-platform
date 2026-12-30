// The service's reads and writes of asset.sqlite. The file is opened on first use and only if it exists, so a service
// started before the first import serves "not imported" and picks the data up once import.ts has written it (WAL lets
// the import commit while this connection stays open). Since A-2 it is opened read-write and falls back to read-only
// when the service cannot write it; the writes (writes.ts) run under the sync lock (sync-lock.ts). The answers of the
// read endpoints come from a second, read-only connection to the same file, each in one short synchronous read
// transaction (db.ts snapshot()): the import record and the data of one answer are read from one committed state, so an
// import committed by another process between two of its statements cannot mix two ledgers (issue #11). A write commits
// before its answer is read, so the answer shows it. Since A-5 it also holds the positions and fills services (positions-service.ts,
// fills-service.ts): they read the saved connections of the open file on every use and live as long as the store.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { lstatSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { anySignal } from '../any-signal.mjs';
import type { AssetDb, SnapshotDb } from './db.ts';
import type { DexAccountsState } from '../dex/keys.ts';
import { assertOwnFiles, openAssetDb, strcInvalidatedAt } from './db.ts';
import { markImmutableView } from '../read-view-server.ts';
import type { QueryDatabase } from './query.ts';
import type { Asset } from './types.ts';
import type { SourceLedger } from './seed.ts';
import { EXAMPLE_SOURCE } from './source-ledger.ts';
import { knownAssetValue } from './asset-values.ts';
import { chinaDay } from './withdrawals.ts';
import { CASH_FLOW_KEY, parseCashFlow, readCashFlowAudit, type CashFlowRecord } from './cash-flows.ts';
import { EVM_WALLETS_KEY, evmWalletConnection, readEvmWallets, type EvmCapRewardsRead } from './evm-wallets.ts';
import { acquireSyncLock, AssetConflict, ledgerGeneration, LOCK_BUSY, NOT_IMPORTED, type SyncLease } from './sync-lock.ts';
import {
  parseAsterAccount, parseAsterAccountDelete, parseConnection, parseDisconnect, parseEdit, parseEvmKey, parseEvmKeyDelete,
  parseEvmWalletAdd, parseEvmWalletEdit, parseEvmWalletId, parseEvmWalletRefresh, parseFx, parseWithdrawal, parseWithdrawalId,
} from './validation.ts';
import { CREDENTIAL_KEY_FILE, KEY_MISSING, UNSEALED_FAILED, dataDirVault } from './credentials.ts';
import { readLedger } from './ledger-read.ts';
export { currentLedger, readLedger } from './ledger-read.ts';
import * as sync from './sync.ts';
import type { AssetCredentialFallback, AssetVariationalSession } from './types.ts';
export type { AssetCredentialFallback, AssetReusedBitgetCredential, AssetReusedGateCredential, AssetReusedHyperliquidCredential, AssetVariationalSession, AssetVariationalSessionView, AssetVariationalStatus } from './types.ts';
import type { BitgetAuthCredential } from './sources/bitget-deposit.ts';
import type { ExternalWalletPermission, WalletConnection } from './wallet-deposit-source.ts';
import { connectionRow, createPositionsService, revisionOf, type PositionsReadOptions, type PositionsServiceOptions } from './positions-service.ts';
import { createOkxScanDirectory } from './okx-scan-directory.ts';
import type { OkxDirectorySource } from '../chain-arb/okx-network.ts';
import { createGateDepositSource } from './gate-deposit-proof.ts';
import { createBitgetDepositSource } from './bitget-deposit-proof.ts';
import type { BitgetDepositSource } from '../chain-arb/bitget-deposit-proof.ts';
import { createBinanceDepositSource } from './binance-deposit-proof.ts';
import type { BinanceDepositSource } from '../chain-arb/binance-deposit-proof.ts';
import { historyGeneration, onHistoryPermissionDenied } from './history-cache.ts';
import { readStrcAuthorization, readStrcZeroSnapshots, type BinanceStrcZeroSnapshot } from './position-snapshots.ts';
import { PositionsPermissionError } from './positions-values.ts';
import type { GateDepositSource } from '../chain-arb/gate-deposit-proof.ts';
import { createFillsService, type FillsServiceOptions } from './fills-service.ts';
import type { HubPositions } from './positions-types.ts';
import type { FillMarket, HubFills } from './fills-types.ts';
import { liveSources, type AssetSources, type EvmPacing, type SyncContext } from './sync.ts';
import { sharePublicReads } from './sources/shared-reads.ts';
import type { Fetcher } from './sources/http.ts';
import * as writes from './writes.ts';
import { importSource, parseImportBody } from './source-import.ts';
import type { ImportReply } from './views.ts';
export type { ImportReply } from './views.ts';
import { DAILY_CHANGE_DAYS, readDailyChanges, readLatestDailyChange, shiftDay, type LatestDailyChangeReport } from './daily-changes.ts';
import {
  createSpotShieldGuardian,
  emptySpotShieldView,
  type AssetSpotShieldView,
  type SpotShieldGuardianOptions,
  type TrackedSpotShieldWallet,
} from './spot-shield-guardian.ts';
import { normalizeEvmAddress } from './sources/evm-rpc.ts';
import {
  cashFlowsView, historyView, ledgerView, notImported, withdrawalsView,
  type AssetCashFlowsView, type AssetDailyChangesView, type AssetHistoryView, type AssetLedgerView, type AssetPeriodView, type AssetState, type AssetWithdrawalsView, type ImportInfo,
} from './views.ts';

const DAILY_KEY = "date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'";
type LedgerIdentity = ImportInfo & { generation: string };
const IMPORT_INFO = "SELECT value FROM settings WHERE key = 'import-info'";
/** Adapted from loadCashFlows in project_aggregation modules/asset/lib/cash-flow-store.ts (0014655): no owner. */
export async function loadCashFlows(database: QueryDatabase): Promise<CashFlowRecord[]> {
  const row = await database.prepare('SELECT value FROM settings WHERE key = ?').bind(CASH_FLOW_KEY).first<{ value: string }>();
  return readCashFlowAudit(row?.value);
}

/**
 * The rows of one recorded period. Adapted from GET in project_aggregation modules/asset/app/api/history/route.ts
 * (0014655): no owner; null where the workbench answers 404.
 */
export async function readPeriodRows(database: QueryDatabase, id: string): Promise<Asset[] | null> {
  const recorded = /^daily-\d{4}-\d{2}-\d{2}$/.test(id) || /^archive-[a-f0-9-]{36}-\d+$/.test(id);
  // Both statements start before the first await, so a snapshot read (db.ts) runs them in one read transaction.
  const [source, row] = await Promise.all([
    database.prepare("SELECT value FROM settings WHERE key = 'source-ledger'").first<{ value: string }>(),
    recorded ? database.prepare('SELECT data FROM snapshots WHERE date = ?').bind(id.startsWith('daily-') ? id.slice(6) : id).first<{ data: string }>() : Promise.resolve(null),
  ]);
  const raw: SourceLedger | null = source ? JSON.parse(source.value) : null;
  const original = raw?.periods.find(p => p.id === id);
  if (original) return original.rows.map(row => ({ ...row, value: knownAssetValue(row) })) as Asset[];
  if (!row) return null;
  const rows = JSON.parse(row.data).assets as Asset[] | undefined;
  return rows?.map(asset => ({ ...asset, value: knownAssetValue(asset) })) ?? [];
}

export function parseImportInfo(value: string): ImportInfo {
  const info = JSON.parse(value) as Partial<ImportInfo>;
  if (typeof info.importedAt !== 'string' || typeof info.file !== 'string' || typeof info.owner !== 'string') throw new Error('资产库的导入记录（import-info）无效，请重新导入');
  return { importedAt: info.importedAt, file: info.file, owner: info.owner, assets: Number(info.assets) || 0, snapshots: Number(info.snapshots) || 0, settings: Array.isArray(info.settings) ? info.settings.filter(key => typeof key === 'string') : [] };
}


export interface AssetEvmWalletRef {
  id: string;
  name: string;
  label: string;
  address: string | null;
  unreadable: boolean;
}
export interface AssetEvmWalletsResult {
  imported: boolean;
  wallets: AssetEvmWalletRef[];
}
export interface CachedHeldPositionRef {
  exchange: string;
  scope: string;
  symbol: string;
  instrumentId: string;
  fetchedAt: number;
}
export interface CachedHeldPositionsSnapshot {
  ready: boolean;
  positions: CachedHeldPositionRef[];
}
interface ExternalArbBinanceSource {
  credential: { apiKey: string; apiSecret: string };
  revision: string;
  deniedAt?: () => number;
  deny?: (error?: unknown) => void;
  readStrcZeroSnapshots?: () => readonly BinanceStrcZeroSnapshot[];
  readStrcAuthorization?: () => Partial<Record<'um' | 'pm-um', number>>;
  onStrcDenied?: (listener: (at: number) => void) => () => void;
}
export interface AssetStore extends OkxDirectorySource, GateDepositSource, BinanceDepositSource, BitgetDepositSource {
  state(): Promise<AssetState>;
  ledger(): Promise<AssetLedgerView>;
  history(): Promise<AssetHistoryView>;
  dailyChanges(): Promise<AssetDailyChangesView>;
  /** 驾驶舱总览专用：单次快照事务内同时返回账本汇总与最新单日变动，避免双次 stat/事务与 90 天快照全解析。 */
  overviewSnapshot?(): Promise<{ ledger: AssetLedgerView; dailyChanges: LatestDailyChangeReport & { imported: boolean; importedAt: string | null; generation: string | null } }>;
  /** 每日汇报专用：单次只读快照事务内同时返回 state、ledger 与 dailyChanges，杜绝跨导入代际混用（#210）。 */
  dailyReportSnapshot?(): Promise<{ state: AssetState; ledger: AssetLedgerView; dailyChanges: AssetDailyChangesView }>;
  withdrawals(): Promise<AssetWithdrawalsView>;
  cashFlows(): Promise<AssetCashFlowsView>;
  /** null: imported, but no such period. */
  period(id: string, generation?: string): Promise<AssetPeriodView | null>;
  /**
   * The writes (A-2) take the request body as it came: invalid input throws AssetInputError, a refusal because of the
   * ledger's state (not imported, read-only file, lock busy or lost, imported again) AssetConflict, a refused edit a
   * plain Error with the workbench's message. HTTP passes the generation from the page (never undefined).
   * Internal calls without a page such as a background sync acquire the current generation. Each answers with the view the page shows next.
   */
  editAsset(body: unknown, generation?: string): Promise<AssetLedgerView>;
  editFx(body: unknown, generation?: string): Promise<AssetLedgerView>;
  saveWithdrawal(body: unknown, editing: boolean, generation?: string): Promise<AssetLedgerView>;
  deleteWithdrawal(body: unknown, generation?: string): Promise<AssetLedgerView>;
  saveCashFlow(body: unknown, generation?: string): Promise<AssetCashFlowsView>;
  /**
   * The workbook import (A-6, the workbench's POST /api/import): a preview answers the summary and the fingerprint to
   * apply with; an applied import (or the same file again) answers the new ledger view, with the summary and the backup.
   */
  importSource(body: unknown, generation?: string): Promise<ImportReply>;
  /**
   * The connection writes and the sync (A-3/A-4), same contract. A failed exchange verification is a plain Error with the
   * exchange's message (nothing saved); a credential that cannot be opened, the network and the database are errors the
   * HTTP layer answers with 503. The sync answers the ledger as it is when the last attempt was less than 30 s ago.
   */
  sync(body: unknown, options?: { signal?: AbortSignal }): Promise<AssetLedgerView>;
  connect(body: unknown, generation?: string): Promise<AssetLedgerView>;
  disconnect(body: unknown, generation?: string): Promise<AssetLedgerView>;
  saveAsterAccount(body: unknown, editing: boolean, generation?: string): Promise<AssetLedgerView>;
  deleteAsterAccount(body: unknown, generation?: string): Promise<AssetLedgerView>;
  /** The EVM wallets (docs/asset.md《EVM 钱包地址资产扫描》): the Zerion key, then the addresses; same contract. */
  saveEvmKey(body: unknown, generation?: string): Promise<AssetLedgerView>;
  deleteEvmKey(body: unknown, generation?: string): Promise<AssetLedgerView>;
  addEvmWallet(body: unknown, generation?: string): Promise<AssetLedgerView>;
  editEvmWallet(body: unknown, generation?: string): Promise<AssetLedgerView>;
  deleteEvmWallet(body: unknown, generation?: string): Promise<AssetLedgerView>;
  refreshEvmWallets(body: unknown, generation?: string): Promise<AssetLedgerView>;
  /**
   * The positions and fills of the saved connections (A-5), read-only and cached (the workbench's hub positions and
   * fills). Before the import every account is unconfigured. A failure throws (the HTTP layer answers 503).
   */
  positions(options?: PositionsReadOptions): Promise<HubPositions>;
  capYtPositions(): Promise<HubPositions & { capCash: () => import('../cap-yt/cash.ts').CapCashRead }>;
  /** 纯本地/内存只读持仓快照，绝不触发任何外部交易所刷新请求。 */
  cachedPositions?(): Promise<HubPositions>;
  /** 驾驶舱总览专用纯本地只读持仓快照（跳过周期历史查库，无缓存时 O(1) 返回）。 */
  cachedOverviewPositions?(): Promise<HubPositions>;
  /** 仅供进程内公开行情调度。只读已有的有效持仓缓存，不打开账本或访问账户。 */
  cachedFundingContracts(): ReadonlySet<string>;
  /** 仅供底栏行情导入公开标的代码。纯内存同步读取已验证持仓缓存，绝不返回数量/金额/盈亏/账户信息。 */
  cachedHeldPositions?(): CachedHeldPositionsSnapshot;
  fills(market: FillMarket): Promise<HubFills>;
  /** 跨链借贷健康度（HyperLend E-Mode / Aave v3 HF）与同账号 HyperCore Spot USDC 热备盾只读监控视图（脱敏不含原始 0x 地址）。 */
  spotShield(options?: { refresh?: boolean; signal?: AbortSignal }): Promise<AssetSpotShieldView>;
  /** 仅限服务端内部使用：在快照事务中解出已配置 EVM 钱包地址，绝不直接序列化到对外视图。 */
  evmWalletAddresses(): Promise<AssetEvmWalletsResult>;
  /** Shared Variational session endpoints reused by the asset connections panel. */
  variationalSession?: {
    view(): unknown;
    update(body: unknown): Promise<unknown>;
    refreshNow(body: unknown): Promise<unknown>;
    remove(body: unknown): Promise<unknown>;
  };
  markSharedVariationalDisconnected?(): Promise<void>;
  /** 仅读取 asset.sqlite 自身 connections 表中的 Gate 只读凭据（严禁回读跨模块复用，防止循环）。 */
  readGateCredentialForReuse?(): { apiKey: string; apiSecret: string; revision: string } | null;
  /** 仅限进程内 analytics 外部套利同步器使用：读取已保存的只读钱包地址与 Binance 只读凭据，严禁序列化对外输出。 */
  readExternalArbSources?(): Promise<{
    evmWallets: Array<{ label: string; address: string }>;
    hyperliquidAddresses: Array<{ label: string; address: string }>;
    lighterAddresses: Array<{ label: string; address: string }>;
    binance: ExternalArbBinanceSource | null;
  }>;
  /** 仅查询 asset.sqlite 自身 connections 表是否已配置独立连接（不含复用态）。 */
  ownConnectionFlags?(): { gate: boolean; hyperliquid: boolean; bitget: boolean };
  /** 跨模块 API 复用配置变更时即时撤销在途与已发外部复用凭证并失效读缓存（L207）。 */
  onCredentialReuseChange?(): void;
  close(): void;
}
/** A write refused because the service may not write the file (opened read-only). */
export const READ_ONLY = '资产库不可写：asset.sqlite 或其 -wal/-shm 不归服务账户或没有写权限，请把它们改回服务账户所有（chown）并可写后重试';
/** SQLite's answers for a file this account may not write: READONLY, PERM, CANTOPEN (primary result codes). */
const NOT_WRITABLE_CODES = new Set([8, 3, 14]);
const sqliteCode = (error: unknown): number | undefined => { const code = (error as { errcode?: unknown } | null)?.errcode; return typeof code === 'number' ? code & 0xff : undefined; };

export interface SpotShieldStoreOptions extends Omit<SpotShieldGuardianOptions, 'now' | 'fetcher'> {
  /** 只读热备盾快照有效期（ms，默认 20,000；遵循 L049 以真实采样起点计）。 */
  readonly ttlMs?: number;
  /** 手动 refresh=1 最小冷却间隔（ms，默认 5,000，防并发连击打爆公共 RPC）。 */
  readonly manualCooldownMs?: number;
  /** 可选附加观察 0x 地址（测试或显式注入）。 */
  readonly watchedWallets?: readonly { readonly name: string; readonly address: string }[];
}

export interface AssetStoreOptions {
  now?: () => number;
  /** The fetch every external read goes through (tests pass a fake one). */
  fetch?: Fetcher;
  /** Replaces single external readers (tests). */
  sources?: Partial<AssetSources>;
  /** Options of the positions and fills services (tests); their fetch defaults to `fetch` above. */
  positions?: PositionsServiceOptions;
  fills?: FillsServiceOptions;
  /** Read-only DEX spread account identifiers from the DEX service; omitted when DEX spread is disabled. */
  dexAccounts?: (signal?: AbortSignal) => Promise<DexAccountsState>;
  /** Clears stale failed dex-spread rows and cached accounts when DEX is intentionally inactive/standby. */
  dexSpreadInactive?: boolean;
  /** Shared Variational session (monitor-variational-session.json) reused instead of asset.sqlite connections. */
  variationalSession?: AssetVariationalSession;
  /** Optional cross-module credential fallback (used only when asset.sqlite has no own connection for that exchange). */
  credentialFallback?: AssetCredentialFallback;
  /** Shorter EVM wallet pacing (tests). */
  evm?: Partial<EvmPacing>;
  /** Each EVM wallet's accrued Cap Pendle YT `$CAP` (docs/cap-yt.md); read on every sync. */
  capRewards?: () => EvmCapRewardsRead | null;
  /** 跨链借贷与 HyperCore Spot USDC 热备盾守护配置与告警回调。 */
  spotShield?: SpotShieldStoreOptions;
}
export function createAssetStore(file: string, { now = Date.now, fetch: fetcher = fetch, sources: replaced = {}, positions: positionsOptions = {}, fills: fillsOptions = {}, dexAccounts, dexSpreadInactive, variationalSession, credentialFallback, evm, capRewards, spotShield: spotShieldOptions }: AssetStoreOptions = {}): AssetStore {
  // Keep a single stable fetcher identity across the store's lifetime so WeakMap caches and 429 cooldowns in
  // hyperliquid / rh-lighter / lighter-account stay shared between manual sync, auto-sync, and positions reads,
  // while still letting a single sync() propagate its AbortSignal via AsyncLocalStorage.
  const syncSignal = new AsyncLocalStorage<AbortSignal>();
  const signalAware = (base: Fetcher): Fetcher => (input, init) => {
    const active = syncSignal.getStore();
    if (!active) return base(input, init);
    const combined = init?.signal ? anySignal([init.signal, active]) : active;
    return base(input, { ...init, signal: combined });
  };
  const shared = sharePublicReads(fetcher, now);
  const boundFetcher = signalAware(fetcher);
  const boundSharedFetcher = signalAware(shared.fetcher);
  const sources: AssetSources = { ...liveSources(boundFetcher, { fetcher: boundSharedFetcher, reset: shared.reset }, now), ...replaced };
  const vault = dataDirVault(dirname(file));
  const explicitSpotShield = Boolean(
    spotShieldOptions
    || replaced.readHyperLendAccount
    || replaced.readMultiChainAaveHealth
    || replaced.readHyperCoreSpotShield,
  );
  const autoSyncSpotShield = Object.keys(replaced).length === 0 || explicitSpotShield;
  const shieldTtlMs = Math.max(0, spotShieldOptions?.ttlMs ?? 20_000);
  const shieldManualCooldownMs = Math.max(0, spotShieldOptions?.manualCooldownMs ?? 5_000);
  const spotShieldGuardian = createSpotShieldGuardian({
    ...spotShieldOptions,
    now,
    fetcher: boundFetcher,
    readHyperCore: spotShieldOptions?.readHyperCore
      ?? (sources.readHyperCoreSpotShield ? (addr, opts) => sources.readHyperCoreSpotShield!(addr, opts) : undefined),
    readHyperLend: spotShieldOptions?.readHyperLend
      ?? (sources.readHyperLendAccount ? (addr, opts) => sources.readHyperLendAccount!(addr, opts) : undefined),
    readAave: spotShieldOptions?.readAave
      ?? (sources.readMultiChainAaveHealth ? (addr, opts) => sources.readMultiChainAaveHealth!(addr, opts) : undefined),
  });
  let shieldEpoch = 0;
  let shieldScopeKey = '';
  let shieldViewRev = 0;
  let lastShieldStartedAt = 0;
  let lastShieldGeneration: string | null = null;
  let lastShieldView: AssetSpotShieldView | null = null;
  let inFlightShield: { epoch: number; promise: Promise<AssetSpotShieldView> } | null = null;
  const positionsService = createPositionsService({ now, fetcher: boundSharedFetcher, ...(variationalSession ? { variationalSession } : {}), ...(credentialFallback ? { credentialFallback } : {}), ...positionsOptions });
  const fillsService = createFillsService({ now, fetcher, ...fillsOptions });
  // Other ledger writes only peek. An asset sync refreshes the same cache alongside balance reads.
  const context = (database: AssetDb, lease: SyncLease, signal?: AbortSignal, bypassThrottle = false): SyncContext => ({
    database, lease, vault, sources, now, positions: positionsService.peek,
    ...(dexAccounts ? { dexAccounts } : {}), ...(dexSpreadInactive ? { dexSpreadInactive } : {}),
    ...(variationalSession ? { variationalSession } : {}), ...(credentialFallback ? { credentialFallback } : {}),
    bitgetGuard: {
      throttleRemaining: bitgetDeposits.throttleRemaining,
      recordThrottle: bitgetDeposits.recordThrottle,
      revocationTime: bitgetDeposits.revocationTime,
      watchReconnect: bitgetDeposits.watchReconnect,
      externalPermission: externalBitgetPermission,
    },
    ...(bypassThrottle ? { bypassThrottle: true } : {}),
    ...(evm ? { evm } : {}), ...(capRewards ? { capRewards } : {}),
    ...(signal ? { signal } : {}),
  });
  const peek = positionsService.peek;
  // Why the open handle is read-only: the files are not the service's to write, or another writer held the file too long.
  let handle: AssetDb | null = null, opened = '', writable = false, busy = false;
  /** The read-only connection the read answers come from (snapshot() below); opened after `handle`, closed with it. */
  let reader: AssetDb | null = null;
  const keyFile = join(dirname(file), CREDENTIAL_KEY_FILE);
  function savedConnection(exchange: 'gate' | 'okx' | 'binance' | 'bitget') {
    if (!attach()) return null;
    const database = handle!;
    return database.snapshot(snapshot => {
      const info = importInfo(snapshot), row = info && connectionRow(snapshot, exchange);
      if (!info || !row) return null;
      let key;
      try {
        key = lstatSync(keyFile, { bigint: true });
      } catch {
        throw new Error(KEY_MISSING);
      }
      if (!key.isFile()) throw new Error(KEY_MISSING);
      return { database, importedAt: info.importedAt, encrypted: row.encrypted, keyFile: `${key.dev}:${key.ino}:${key.ctimeNs}` };
    });
  }
  // 外部复用 Bitget 的有界 LRU 内存 L209 拒权代次：供 bitgetDeposits 与 syncReusedBitgetSource 共用，任一侧拒权或复用变更即同步撤销已发证明并抬升单调下界。
  type ExternalPermEntry = { data: AbortController; deniedAt: number };
  const externalBitgetPerms = new Map<string, ExternalPermEntry>();
  let externalBitgetDeniedFloor = 0;
  let bypassSyncThrottleOnce = false;
  function externalBitgetPermission(revision: string): ExternalWalletPermission {
    let entry = externalBitgetPerms.get(revision);
    if (entry) {
      // LRU：刷新访问顺序，避免活跃 revision 被淘汰。
      externalBitgetPerms.delete(revision);
      externalBitgetPerms.set(revision, entry);
    } else {
      if (externalBitgetPerms.size >= 32) {
        const oldest = externalBitgetPerms.keys().next().value;
        if (oldest !== undefined) {
          const evicted = externalBitgetPerms.get(oldest);
          if (evicted) {
            externalBitgetDeniedFloor = Math.max(externalBitgetDeniedFloor, evicted.deniedAt);
            evicted.data.abort();
          }
          externalBitgetPerms.delete(oldest);
        }
      }
      entry = { data: new AbortController(), deniedAt: externalBitgetDeniedFloor };
      externalBitgetPerms.set(revision, entry);
    }
    const active = entry;
    return {
      current: () => externalBitgetPerms.get(revision) === active && !active.data.signal.aborted,
      deny: () => {
        if (externalBitgetPerms.get(revision) !== active || active.data.signal.aborted) return;
        const next: ExternalPermEntry = {
          data: new AbortController(),
          deniedAt: Math.max(now(), active.deniedAt, externalBitgetDeniedFloor),
        };
        externalBitgetPerms.delete(revision);
        externalBitgetPerms.set(revision, next);
        active.data.abort();
      },
      get signal() { return active.data.signal; },
      get deniedAt() { return Math.max(active.deniedAt, externalBitgetDeniedFloor); },
    };
  }
  function bitgetDepositConnection(): WalletConnection<BitgetAuthCredential> | null {
    // 独立连接始终优先：即使密文损坏或主密钥缺失（savedConnection 返回行或抛 KEY_MISSING），绝不降级回退到复用源。
    const own = savedConnection('bitget');
    if (own) return own;
    const fb = credentialFallback?.bitget?.() ?? null;
    if (!fb) return null;
    return {
      kind: 'external',
      sourceId: fb.sourceId,
      revision: fb.revision,
      credential: {
        exchange: 'bitget',
        accountMode: fb.accountMode,
        apiKey: fb.apiKey,
        apiSecret: fb.apiSecret,
        passphrase: fb.passphrase,
        allowTradeKeyRead: true,
        ...(fb.uid ? { expectedUid: fb.uid } : {}),
      },
      permission: () => externalBitgetPermission(fb.revision),
    };
  }
  const okxDirectory = createOkxScanDirectory(() => savedConnection('okx'), vault.unseal, fetcher, now);
  const gateDeposits = createGateDepositSource(() => savedConnection('gate'), vault.unseal, fetcher, now);
  const bitgetDeposits = createBitgetDepositSource(bitgetDepositConnection, vault.unseal, fetcher, now);
  const binanceDeposits = createBinanceDepositSource(() => savedConnection('binance'), vault.unseal, fetcher, now);
  let checkpointTimer: ReturnType<typeof setInterval> | null = null;
  const stopCheckpointTimer = () => {
    if (checkpointTimer !== null) {
      clearInterval(checkpointTimer);
      checkpointTimer = null;
    }
  };
  const dropReader = () => {
    const open = reader;
    reader = null;
    open?.close();
    readCache.clear();
    lastLedgerDataVersion = -1;
    lastLedgerHash = '';
  };
  /** 读视图缓存：键包含文件身份(dev:ino)、账本四表内容修订、本进程写序号与日期/Var 会话指纹；瞬态持仓/成交缓存写盘不会误清账本读缓存。 */
  const readCache = new Map<string, { key: string; value: unknown }>();
  let localWriteSeq = 0;
  let lastLedgerDataVersion = -1;
  let lastLedgerHash = '';
  let ledgerRev = 0;
  const dataVersionOf = (database: SnapshotDb): number => {
    const row = database.prepare('PRAGMA data_version').get<{ data_version: number }>();
    return Number(row?.data_version ?? -1);
  };
  const computeLedgerHash = (database: SnapshotDb): string => {
    const h = createHash('sha256');
    for (const row of database.prepare('SELECT id, data FROM assets ORDER BY id').rows<{ id: string; data: string }>()) {
      h.update('A\0'); h.update(row.id); h.update('\0'); h.update(row.data); h.update('\n');
    }
    for (const row of database.prepare('SELECT key, value FROM settings ORDER BY key').rows<{ key: string; value: string }>()) {
      h.update('S\0'); h.update(row.key); h.update('\0'); h.update(row.value); h.update('\n');
    }
    for (const row of database.prepare('SELECT date, data FROM snapshots ORDER BY date').rows<{ date: string; data: string }>()) {
      h.update('N\0'); h.update(row.date); h.update('\0'); h.update(row.data); h.update('\n');
    }
    try {
      for (const row of database.prepare('SELECT exchange, encrypted, updated_at FROM connections ORDER BY exchange').rows<{ exchange: string; encrypted: string; updated_at: string }>()) {
        h.update('C\0'); h.update(row.exchange); h.update('\0'); h.update(row.encrypted); h.update('\0'); h.update(row.updated_at); h.update('\n');
      }
    } catch { /* pre-A-3 read-only file without connections table */ }
    return h.digest('base64');
  };
  const ledgerRevisionOf = (database: SnapshotDb): number => {
    const dv = dataVersionOf(database);
    if (dv === lastLedgerDataVersion) return ledgerRev;
    const hash = computeLedgerHash(database);
    if (hash !== lastLedgerHash) {
      lastLedgerHash = hash;
      ledgerRev++;
    }
    lastLedgerDataVersion = dv;
    return ledgerRev;
  };
  const sharedVarKeyOf = (view: ReturnType<typeof sharedVarView>): string =>
    view ? `${view.configured ? 1 : 0}:${view.status}:${view.revision}` : '';
  async function cachedSnapshot<T extends object>(
    slot: string,
    extraKey: string,
    read: (database: SnapshotDb, info: LedgerIdentity) => Promise<T>,
  ): Promise<T | null> {
    return await snapshot(async (database, info) => {
      const cacheKey = `${opened}|${ledgerRevisionOf(database)}|${localWriteSeq}|${info.generation}|${extraKey}`;
      const hit = readCache.get(slot);
      if (hit && hit.key === cacheKey) return hit.value as T;
      const value = markImmutableView(await read(database, info));
      readCache.set(slot, { key: cacheKey, value });
      return value;
    });
  }
  /** Which file is at the path: a file deleted and imported again is a new one, and the open handle would keep reading the deleted one. */
  const identity = (): string | null => {
    try { const stat = statSync(file, { bigint: true }); return `${stat.dev}:${stat.ino}`; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  };
  const today = (): string => chinaDay(new Date(now()));
  const drop = () => { stopCheckpointTimer(); okxDirectory.reset(); gateDeposits.reset(); binanceDeposits.reset(); bitgetDeposits.reset(); dropReader(); handle?.close(); handle = null; writable = false; busy = false; };
  /** Read-write when the service owns the files and can write them; otherwise read-only, so the reads still work. */
  function open(present: string) {
    try { assertOwnFiles(dirname(file)); }
    catch { handle = openAssetDb(file, { readOnly: true }); writable = false; opened = present; return; }
    try { handle = openAssetDb(file, { mode: 'service' }); writable = true; }
    catch (error) {
      const code = sqliteCode(error);
      // Only a file SQLite cannot write is read-only; busy (an import mid-transaction) keeps the reads and says so on a write.
      if (code === undefined || !(NOT_WRITABLE_CODES.has(code) || code === 5)) throw error;
      handle = openAssetDb(file, { readOnly: true }); writable = false; busy = code === 5;
    }
    opened = present;
    if (writable && handle) {
      stopCheckpointTimer();
      checkpointTimer = setInterval(() => {
        if (writable && handle) handle.checkpointPassive();
      }, 10 * 60_000);
      checkpointTimer.unref?.();
    }
  }
  /** Opens the file at the path (again, once it was replaced); false while there is none. */
  function attach(): boolean {
    const present = identity();
    if (handle && present !== opened) drop();
    if (!handle) {
      if (present === null) return false;
      open(present);
    }
    return true;
  }
  /** The import record; null until an import has committed (an import creating the file has the tables only then). */
  function importInfo(database: Pick<AssetDb, 'prepare'> | SnapshotDb): LedgerIdentity | null {
    let row: { value: string } | null;
    try { row = database.prepare(IMPORT_INFO).get<{ value: string }>(); }
    catch (error) { if (error instanceof Error && /no such table/.test(error.message)) return null; throw error; }
    return row ? { ...parseImportInfo(row.value), generation: ledgerGeneration(row.value) } : null;
  }
  /** The open file and its import record, for the writes and the positions and fills services. */
  async function current(): Promise<{ database: AssetDb; info: LedgerIdentity } | null> {
    if (!attach()) return null;
    const info = importInfo(handle!);
    return info ? { database: handle!, info } : null;
  }
  /**
   * One read answer from one committed state of the file: the import record and every statement `read` starts before
   * returning run in one read transaction of the read-only connection; null until an import has committed. A failure
   * closes that connection (closing ends any transaction left open); the next read opens it again.
   */
  function snapshot<T>(read: (database: SnapshotDb, info: LedgerIdentity) => Promise<T>): Promise<T> | null {
    if (!attach()) return null;
    try {
      reader ??= openAssetDb(file, { mode: 'snapshot' });
      return reader.snapshot(database => { const info = importInfo(database); return info ? read(database, info) : null; });
    } catch (error) { dropReader(); throw error; }
  }
  /** The file for a write; a read-only handle is opened again once (its owner may have been fixed since). */
  async function forWrite(): Promise<AssetDb> {
    if (handle && !writable) drop();
    const found = await current();
    if (!found) throw new AssetConflict('not_imported', NOT_IMPORTED);
    if (!writable) throw busy ? new AssetConflict('busy', LOCK_BUSY) : new AssetConflict('read_only', READ_ONLY);
    return found.database;
  }
  /** Serialize ledger changes (store.ts withLock): the lease is released however the change ends. */
  async function locked<T>(expectedGeneration: string | undefined, change: (database: AssetDb, lease: SyncLease) => Promise<T>): Promise<T> {
    const database = await forWrite();
    const lease = await acquireSyncLock(database, { now, expectedGeneration });
    try { return await change(database, lease); }
    // A failed release must not turn a saved change into an error; the lock then runs out after its TTL.
    finally {
      localWriteSeq++;
      readCache.clear();
      await lease.release().catch(() => undefined);
    }
  }
  /** The open file for the positions and fills services, read again on every use (a re-import reopens it); null before the import. */
  async function source(): Promise<() => AssetDb | null> {
    const found = await current();
    return found ? () => handle : () => null;
  }
  const sharedVarView = () => variationalSession?.view();
  const fallbackKeyOf = (): string => credentialFallback?.revision() ?? '';
  const stamp = (info: LedgerIdentity) => ({ imported: true, importedAt: info.importedAt, generation: info.generation });
  const spotShieldAccountId = (addr: string) =>
    `acc-${createHash('sha256').update(`spot-shield:${addr}`).digest('hex').slice(0, 12)}`;

  async function collectSpotShieldTargets(): Promise<{
    imported: boolean;
    generation: string | null;
    wallets: TrackedSpotShieldWallet[];
  }> {
    const snap = await snapshot(async (database, info) => {
      let rawEvmSetting: string | undefined;
      try {
        rawEvmSetting = database.prepare('SELECT value FROM settings WHERE key = ?').bind(EVM_WALLETS_KEY).get<{ value: string }>()?.value;
      } catch (error) {
        if (!(error instanceof Error && /no such table/.test(error.message))) throw error;
      }
      const evmState = readEvmWallets(rawEvmSetting);
      const byAddress = new Map<string, { name: string; sources: Set<'hyperliquid' | 'evm-wallet' | 'rh-lighter'> }>();
      const unreadable: TrackedSpotShieldWallet[] = [];

      const upsertValid = (rawAddr: string, name: string, src: 'hyperliquid' | 'evm-wallet' | 'rh-lighter', preferName: boolean) => {
        const norm = normalizeEvmAddress(rawAddr);
        if (!norm) return;
        const existing = byAddress.get(norm);
        if (existing) {
          existing.sources.add(src);
          if (preferName && name) existing.name = name;
        } else {
          byAddress.set(norm, { name, sources: new Set([src]) });
        }
      };

      for (const w of evmState.wallets) {
        const connKey = evmWalletConnection(w.id);
        const row = connectionRow(database, connKey);
        if (!row) {
          unreadable.push({
            accountId: `acc-unreadable-${w.id.slice(0, 8)}`,
            name: w.name,
            addressTail: w.label,
            address: null,
            unreadableError: '资产 EVM 钱包连接记录缺失，拒绝按零风险放行',
            sources: ['evm-wallet'],
          });
          continue;
        }
        try {
          const openedConn = vault.unseal(row.encrypted, connKey) as { walletAddress?: unknown } | null;
          const norm = normalizeEvmAddress(openedConn?.walletAddress);
          if (!norm) {
            unreadable.push({
              accountId: `acc-unreadable-${w.id.slice(0, 8)}`,
              name: w.name,
              addressTail: w.label,
              address: null,
              unreadableError: '资产 EVM 钱包地址格式损坏，拒绝按零风险放行',
              sources: ['evm-wallet'],
            });
          } else {
            upsertValid(norm, w.name, 'evm-wallet', true);
          }
        } catch {
          unreadable.push({
            accountId: `acc-unreadable-${w.id.slice(0, 8)}`,
            name: w.name,
            addressTail: w.label,
            address: null,
            unreadableError: '资产 EVM 钱包地址无法解密读取，拒绝按零风险放行',
            sources: ['evm-wallet'],
          });
        }
      }

      const hlRow = connectionRow(database, 'hyperliquid');
      if (hlRow) {
        try {
          const parsed = parseConnection(vault.unseal(hlRow.encrypted, 'hyperliquid'));
          if (parsed.exchange === 'hyperliquid' && parsed.walletAddress) {
            upsertValid(parsed.walletAddress, 'Hyperliquid 主账户', 'hyperliquid', false);
          }
        } catch {
          unreadable.push({
            accountId: 'acc-unreadable-hl',
            name: 'Hyperliquid 主账户',
            addressTail: '----',
            address: null,
            unreadableError: 'Hyperliquid 账户连接无法解密读取',
            sources: ['hyperliquid'],
          });
        }
      } else {
        const fbHl = credentialFallback?.hyperliquid();
        if (fbHl?.walletAddress) {
          upsertValid(fbHl.walletAddress, `Hyperliquid（${fbHl.sourceLabel}）`, 'hyperliquid', false);
        }
      }

      const rhRow = connectionRow(database, 'rh-lighter');
      if (rhRow) {
        try {
          const parsed = parseConnection(vault.unseal(rhRow.encrypted, 'rh-lighter'));
          if (parsed.exchange === 'rh-lighter' && parsed.walletAddress) {
            upsertValid(parsed.walletAddress, 'Lighter L1 账户', 'rh-lighter', false);
          }
        } catch {
          // Lighter 只读地址若解密异常，不静默忽略
          unreadable.push({
            accountId: 'acc-unreadable-rh',
            name: 'Lighter L1 账户',
            addressTail: '----',
            address: null,
            unreadableError: 'Lighter 账户连接无法解密读取',
            sources: ['rh-lighter'],
          });
        }
      }

      for (const extra of spotShieldOptions?.watchedWallets ?? []) {
        upsertValid(extra.address, extra.name || '观察账户', 'evm-wallet', false);
      }

      const validWallets: TrackedSpotShieldWallet[] = [...byAddress.entries()].map(([addr, item]) => ({
        accountId: spotShieldAccountId(addr),
        name: item.name,
        addressTail: addr.slice(-4),
        address: addr,
        sources: [...item.sources],
      }));

      return {
        generation: info.generation,
        wallets: [...validWallets, ...unreadable],
      };
    });

    if (snap === null) {
      return { imported: false, generation: null, wallets: [] };
    }
    return { imported: true, generation: snap.generation, wallets: snap.wallets };
  }

  async function evaluateSpotShield(options?: { refresh?: boolean; bypassCooldown?: boolean; signal?: AbortSignal }): Promise<AssetSpotShieldView> {
    const targets = await collectSpotShieldTargets();
    const nextScopeKey = `${targets.imported ? 1 : 0}|${targets.generation ?? ''}|${targets.wallets.map(w => `${w.accountId}:${w.sources.join(',')}:${w.address ? 1 : 0}`).join(';')}`;
    if (nextScopeKey !== shieldScopeKey) {
      // L089 / L209：账本重导入或连接集合变动时推进代次，丢弃任何旧集合的在途读取并清理已移除账户缓存
      shieldEpoch += 1;
      shieldScopeKey = nextScopeKey;
      lastShieldStartedAt = 0;
      lastShieldView = null;
      lastShieldGeneration = targets.generation;
      spotShieldGuardian.pruneAccounts(new Set(targets.wallets.map(w => w.accountId)));
      shieldViewRev += 1;
    }

    if (!targets.imported || targets.wallets.length === 0) {
      const idleView = markImmutableView(
        emptySpotShieldView(
          { imported: targets.imported, generation: targets.generation },
          targets.imported ? new Date(now()).toISOString() : null,
        ),
      );
      lastShieldView = idleView;
      lastShieldGeneration = targets.generation;
      return idleView;
    }

    const currentAt = now();
    const ageMs = currentAt - lastShieldStartedAt;
    if (
      !options?.refresh
      && lastShieldView
      && lastShieldGeneration === targets.generation
      && lastShieldStartedAt > 0
      && ageMs >= 0
      && ageMs < shieldTtlMs
    ) {
      return lastShieldView;
    }
    if (
      options?.refresh
      && !options.bypassCooldown
      && lastShieldView
      && lastShieldGeneration === targets.generation
      && lastShieldStartedAt > 0
      && ageMs >= 0
      && ageMs < shieldManualCooldownMs
    ) {
      return lastShieldView;
    }

    const runEpoch = shieldEpoch;
    if (inFlightShield && inFlightShield.epoch === runEpoch && !options?.refresh) {
      return inFlightShield.promise;
    }

    const startedAt = now();
    const task = (async () => {
      const { view } = await spotShieldGuardian.evaluateAll(
        targets.wallets,
        { imported: targets.imported, generation: targets.generation },
        options?.signal,
      );
      const frozen = markImmutableView(view);
      if (runEpoch === shieldEpoch) {
        lastShieldStartedAt = startedAt;
        lastShieldGeneration = targets.generation;
        lastShieldView = frozen;
        shieldViewRev += 1;
      }
      return frozen;
    })();

    const tracker = { epoch: runEpoch, promise: task };
    inFlightShield = tracker;
    try {
      return await task;
    } finally {
      if (inFlightShield === tracker) inFlightShield = null;
    }
  }

  async function ledger(): Promise<AssetLedgerView> {
    const day = today();
    const sv = sharedVarView();
    return await cachedSnapshot('ledger', `${day}|${sharedVarKeyOf(sv)}|${fallbackKeyOf()}|${shieldViewRev}`, async (database, info) => {
      const attachedShield = lastShieldView && lastShieldGeneration === info.generation && lastShieldView.configuredAccountCount > 0
        ? { spotShield: lastShieldView }
        : {};
      return {
        ...stamp(info),
        today: day,
        ...ledgerView(await readLedger(database, false, now(), sv, credentialFallback), day),
        ...attachedShield,
      };
    }) ?? notImported.ledger(day);
  }
  async function cashFlows(): Promise<AssetCashFlowsView> {
    return await cachedSnapshot('cashFlows', '', async (database, info) => ({
      ...stamp(info), ...cashFlowsView(await loadCashFlows(database)),
    })) ?? notImported.cashFlows();
  }
  async function readState(database: SnapshotDb, info: LedgerIdentity): Promise<AssetState> {
    const [assets, daily, archived, source] = await Promise.all([
      database.prepare('SELECT COUNT(*) AS count FROM assets').first<{ count: number }>(),
      database.prepare(`SELECT COUNT(*) AS count, MIN(date) AS first, MAX(date) AS last FROM snapshots WHERE ${DAILY_KEY}`).first<{ count: number; first: string | null; last: string | null }>(),
      database.prepare(`SELECT COUNT(*) AS count FROM snapshots WHERE NOT (${DAILY_KEY})`).first<{ count: number }>(),
      database.prepare("SELECT json_extract(value, '$.source') AS source FROM settings WHERE key = 'source-ledger'").first<{ source: string | null }>(),
    ]);
    return {
      ...stamp(info), source: { file: info.file, owner: info.owner },
      dataKind: !source ? null : source.source === EXAMPLE_SOURCE ? 'example' : 'personal',
      assets: Number(assets?.count ?? 0),
      snapshots: { count: Number(daily?.count ?? 0), first: daily?.first ?? null, last: daily?.last ?? null, archived: Number(archived?.count ?? 0) },
    };
  }
  return {
    async state() {
      return await cachedSnapshot('state', '', (database, info) => readState(database, info)) ?? notImported.state();
    },
    ledger,
    async history() {
      const day = today();
      const sv = sharedVarView();
      return await cachedSnapshot('history', `${day}|${sharedVarKeyOf(sv)}|${fallbackKeyOf()}`, async (database, info) => ({
        ...stamp(info), today: day, ...historyView(await readLedger(database, true, now(), sv, credentialFallback), day),
      })) ?? notImported.history(day);
    },
    async dailyChanges() {
      const at = now();
      const day = chinaDay(new Date(at));
      const found = await cachedSnapshot('dailyChanges', day, async (database, info) => ({
        ...stamp(info), ...await readDailyChanges(database, at),
      }));
      if (found) return found;
      return { imported: false, importedAt: null, generation: null, today: day, windowStart: shiftDay(day, -(DAILY_CHANGE_DAYS - 1)), days: [] };
    },
    async overviewSnapshot() {
      const at = now();
      const day = chinaDay(new Date(at));
      const sv = sharedVarView();
      const found = await cachedSnapshot('overview', `${day}|${sharedVarKeyOf(sv)}|${fallbackKeyOf()}`, async (database, info) => {
        const [ledgerData, dailyData] = await Promise.all([
          readLedger(database, false, at, sv, credentialFallback),
          readLatestDailyChange(database, at),
        ]);
        const meta = stamp(info);
        return {
          ledger: { ...meta, today: day, ...ledgerView(ledgerData, day) },
          dailyChanges: { ...meta, ...dailyData },
        };
      });
      if (found) return found;
      return {
        ledger: notImported.ledger(day),
        dailyChanges: { imported: false, importedAt: null, generation: null, today: day, windowStart: shiftDay(day, -(DAILY_CHANGE_DAYS - 1)), days: [] },
      };
    },
    async dailyReportSnapshot() {
      const at = now();
      const day = chinaDay(new Date(at));
      const sv = sharedVarView();
      const found = await cachedSnapshot('dailyReport', `${day}|${sharedVarKeyOf(sv)}|${fallbackKeyOf()}`, async (database, info) => {
        const [stateData, ledgerData, dailyData] = await Promise.all([
          readState(database, info),
          readLedger(database, false, at, sv, credentialFallback),
          readDailyChanges(database, at),
        ]);
        const meta = stamp(info);
        return {
          state: stateData,
          ledger: { ...meta, today: day, ...ledgerView(ledgerData, day) },
          dailyChanges: { ...meta, ...dailyData },
        };
      });
      if (found) return found;
      return {
        state: notImported.state(),
        ledger: notImported.ledger(day),
        dailyChanges: { imported: false, importedAt: null, generation: null, today: day, windowStart: shiftDay(day, -(DAILY_CHANGE_DAYS - 1)), days: [] },
      };
    },
    async withdrawals() {
      const sv = sharedVarView();
      return await cachedSnapshot('withdrawals', `${sharedVarKeyOf(sv)}|${fallbackKeyOf()}`, async (database, info) => ({
        ...stamp(info), ...withdrawalsView(await readLedger(database, false, now(), sv, credentialFallback)),
      })) ?? notImported.withdrawals();
    },
    cashFlows,
    okxScanDirectory: okxDirectory.okxScanDirectory,
    okxScanDirectoryCurrent: okxDirectory.okxScanDirectoryCurrent,
    okxDepositRecipient: okxDirectory.okxDepositRecipient,
    okxDepositRecipientCurrent: okxDirectory.okxDepositRecipientCurrent,
    gateDepositConnected: gateDeposits.gateDepositConnected,
    gateDepositRecipient: gateDeposits.gateDepositRecipient,
    gateDepositProof: gateDeposits.gateDepositProof,
    gateDepositCurrent: gateDeposits.gateDepositCurrent,
    bitgetDepositConnected: bitgetDeposits.bitgetDepositConnected,
    bitgetDepositProof: bitgetDeposits.bitgetDepositProof,
    bitgetDepositCurrent: bitgetDeposits.bitgetDepositCurrent,
    bitgetDepositRecipient: bitgetDeposits.bitgetDepositRecipient,
    binanceDepositConnected: binanceDeposits.binanceDepositConnected,
    binanceDepositProof: binanceDeposits.binanceDepositProof,
    binanceDepositRecipient: binanceDeposits.binanceDepositRecipient,
    binanceDepositCurrent: binanceDeposits.binanceDepositCurrent,
    async period(id, generation) {
      const found = snapshot(async (database, info) => {
        if (generation !== undefined && generation !== info.generation) {
          throw new AssetConflict('reimported', '账本已变更，请刷新历史记录');
        }
        const rows = await readPeriodRows(database, id);
        return rows === null ? null : { ...stamp(info), id, rows };
      });
      return found ? await found : { imported: false, importedAt: null, generation: null, id, rows: [] };
    },
    async editAsset(body, generation) {
      const input = parseEdit(body);
      await locked(generation, async (database, lease) => writes.editAsset(database, lease, await readLedger(database, false, now(), sharedVarView(), credentialFallback), input, now(), peek));
      return ledger();
    },
    async editFx(body, generation) {
      const fx = parseFx(body);
      await locked(generation, async (database, lease) => writes.editFx(database, lease, await readLedger(database, false, now(), sharedVarView(), credentialFallback), fx, now(), peek));
      return ledger();
    },
    async sync(_body?: unknown, options?: { signal?: AbortSignal }) {
      const signal = options?.signal;
      if (signal?.aborted) return ledger();
      const run = async (database: AssetDb, lease: SyncLease) => {
        if (signal?.aborted) return;
        const bypass = bypassSyncThrottleOnce;
        bypassSyncThrottleOnce = false;
        await sync.refresh(context(database, lease, signal, bypass), () => positionsService.refreshForSnapshot(() => handle, vault.unseal, signal));
      };
      await locked(undefined, (database, lease) => (signal ? syncSignal.run(signal, () => run(database, lease)) : run(database, lease)));
      if (autoSyncSpotShield && !signal?.aborted) {
        await evaluateSpotShield({ refresh: true, bypassCooldown: true, signal }).catch(() => undefined);
      }
      return ledger();
    },
    async connect(body, generation) {
      const input = parseConnection(body);
      if (variationalSession && input.exchange === 'variational') {
        throw new Error('Variational 已改用全局共享会话，请在 Variational 卡片中管理共享 Var 会话');
      }
      await locked(generation, async (database, lease) => {
        if (input.exchange === 'bitget') {
          if (await sync.connectBitget(context(database, lease), input)) bitgetDeposits.reset();
          return;
        }
        const deny = input.exchange === 'gate' ? gateDeposits.watchReconnect(input)
          : input.exchange === 'okx' ? okxDirectory.watchReconnect(input)
          : input.exchange === 'binance' ? binanceDeposits.watchReconnect(input) : undefined;
        try { await sync.connect(context(database, lease), input); }
        catch (error) { if (error instanceof PositionsPermissionError) deny?.(); throw error; }
      });
      if (input.exchange === 'okx') okxDirectory.reset();
      if (input.exchange === 'gate') gateDeposits.reset();
      if (input.exchange === 'binance') binanceDeposits.reset();
      return ledger();
    },
    async disconnect(body, generation) {
      const exchange = parseDisconnect(body);
      if (variationalSession && exchange === 'variational') {
        throw new Error('Variational 已改用全局共享会话，请在 Variational 卡片中管理共享 Var 会话');
      }
      await locked(generation, (database, lease) => sync.disconnect(context(database, lease), exchange));
      if (exchange === 'okx') okxDirectory.reset();
      if (exchange === 'gate') gateDeposits.reset();
      if (exchange === 'bitget') bitgetDeposits.reset();
      if (exchange === 'binance') binanceDeposits.reset();
      return ledger();
    },
    async saveAsterAccount(body, editing, generation) {
      const input = parseAsterAccount(body);
      await locked(generation, (database, lease) => sync.connectAsterAccount(context(database, lease), input, editing));
      return ledger();
    },
    async deleteAsterAccount(body, generation) {
      const { id, action } = parseAsterAccountDelete(body);
      await locked(generation, (database, lease) => sync.deleteAsterAccount(context(database, lease), id, action));
      return ledger();
    },
    async saveEvmKey(body, generation) {
      const apiKey = parseEvmKey(body);
      await locked(generation, (database, lease) => sync.saveEvmKey(context(database, lease), apiKey));
      return ledger();
    },
    async deleteEvmKey(body, generation) {
      parseEvmKeyDelete(body);
      await locked(generation, (database, lease) => sync.deleteEvmKey(context(database, lease)));
      return ledger();
    },
    async addEvmWallet(body, generation) {
      const input = parseEvmWalletAdd(body);
      await locked(generation, (database, lease) => sync.addEvmWallet(context(database, lease), input));
      return ledger();
    },
    async editEvmWallet(body, generation) {
      const input = parseEvmWalletEdit(body);
      await locked(generation, (database, lease) => sync.editEvmWallet(context(database, lease), input));
      return ledger();
    },
    async deleteEvmWallet(body, generation) {
      const id = parseEvmWalletId(body);
      await locked(generation, (database, lease) => sync.deleteEvmWallet(context(database, lease), id));
      return ledger();
    },
    async refreshEvmWallets(body, generation) {
      const { id } = parseEvmWalletRefresh(body);
      await locked(generation, (database, lease) => sync.refreshEvmWallets(context(database, lease), id));
      return ledger();
    },
    async saveWithdrawal(body, editing, generation) {
      const input = parseWithdrawal(body);
      await locked(generation, async (database, lease) => writes.saveWithdrawal(database, lease, await readLedger(database, false, now(), sharedVarView(), credentialFallback), input, editing, now(), peek));
      return ledger();
    },
    async deleteWithdrawal(body, generation) {
      const id = parseWithdrawalId(body);
      await locked(generation, async (database, lease) => writes.deleteWithdrawal(database, lease, await readLedger(database, false, now(), sharedVarView(), credentialFallback), id, now(), peek));
      return ledger();
    },
    async importSource(body, generation) {
      const input = parseImportBody(body);
      const result = await locked(generation, async (database, lease) => importSource(database, lease, await readLedger(database, false, now(), sharedVarView(), credentialFallback), input, { dbFile: file, now, peek }));
      if (result.kind === 'preview') return { preview: true, summary: result.summary, fingerprint: result.fingerprint };
      return { ...await ledger(), preview: false, alreadyImported: result.kind === 'already', import: result.kind === 'applied' ? { summary: result.summary, backupName: result.backupName } : null };
    },
    async saveCashFlow(body, generation) {
      // The workbench parses before taking the lock (cash-flow-store.ts); its messages are business errors (400).
      const input = parseCashFlow(body, now());
      await locked(generation, async (database, lease) => writes.saveCashFlow(database, lease, await loadCashFlows(database), input, now()));
      return cashFlows();
    },
    async positions(options?: PositionsReadOptions) { return positionsService.read(await source(), vault.unseal, options); },
    async capYtPositions() { return positionsService.readForCapYt(await source(), vault.unseal); },
    async cachedPositions() { return positionsService.readCached(await source(), vault.unseal); },
    async cachedOverviewPositions() { return positionsService.readCachedOverview(await source(), vault.unseal); },
    cachedFundingContracts() {
      const keys = new Set<string>();
      if (!handle || identity() !== opened) return keys;
      for (const { exchange, scope, status, positions } of peek(handle)) {
        if (status !== 'live' || !['um', 'pm-um', 'linear-usdt', 'linear-usdc', 'SWAP', 'perpetual', 'xyz', 'io'].includes(scope)) continue;
        const venue = exchange === 'hyperliquid' && scope === 'io' ? 'entropy' : exchange;
        for (const { instrumentId } of positions) keys.add(`${venue}:${instrumentId}`);
      }
      return keys;
    },
    cachedHeldPositions(): CachedHeldPositionsSnapshot {
      if (!handle || identity() !== opened) return { ready: false, positions: [] };
      return positionsService.peekHeld(handle);
    },
    async fills(market) { return fillsService.read(await source(), vault.unseal, market); },
    async spotShield(options) {
      return evaluateSpotShield({ refresh: options?.refresh, signal: options?.signal });
    },
    async evmWalletAddresses(): Promise<AssetEvmWalletsResult> {
      const result = await snapshot(async database => {
        let rawSetting: string | undefined;
        try {
          rawSetting = database.prepare('SELECT value FROM settings WHERE key = ?').bind(EVM_WALLETS_KEY).get<{ value: string }>()?.value;
        } catch (error) {
          if (error instanceof Error && /no such table/.test(error.message)) return [];
          throw error;
        }
        const state = readEvmWallets(rawSetting);
        const wallets: AssetEvmWalletRef[] = [];
        for (const wallet of state.wallets) {
          const connKey = evmWalletConnection(wallet.id);
          const row = connectionRow(database, connKey);
          if (!row) {
            wallets.push({ id: wallet.id, name: wallet.name, label: wallet.label, address: null, unreadable: true });
            continue;
          }
          try {
            const opened = vault.unseal(row.encrypted, connKey) as { walletAddress?: unknown } | null;
            const addr = typeof opened?.walletAddress === 'string' ? opened.walletAddress.trim() : '';
            if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) {
              wallets.push({ id: wallet.id, name: wallet.name, label: wallet.label, address: null, unreadable: true });
            } else {
              wallets.push({ id: wallet.id, name: wallet.name, label: wallet.label, address: addr.toLowerCase(), unreadable: false });
            }
          } catch {
            wallets.push({ id: wallet.id, name: wallet.name, label: wallet.label, address: null, unreadable: true });
          }
        }
        return wallets;
      });
      if (result === null) return { imported: false, wallets: [] };
      return { imported: true, wallets: result };
    },
    ...(variationalSession ? {
      variationalSession: {
        view: () => variationalSession.view(),
        update: async (body: unknown) => {
          if (!variationalSession.update) throw new Error('当前环境不支持更新 Variational 会话');
          const reply = await variationalSession.update(body);
          await locked(undefined, (database, lease) => sync.syncSharedVariational(context(database, lease))).catch(() => undefined);
          return reply;
        },
        refreshNow: async (body: unknown) => {
          if (!variationalSession.refreshNow) throw new Error('当前环境不支持续期 Variational 会话');
          const reply = await variationalSession.refreshNow(body);
          if (reply.rotated) {
            await locked(undefined, (database, lease) => sync.syncSharedVariational(context(database, lease))).catch(() => undefined);
          }
          return reply;
        },
        remove: async (body: unknown) => {
          if (!variationalSession.remove) throw new Error('当前环境不支持移除 Variational 会话');
          const reply = await variationalSession.remove(body);
          await locked(undefined, (database, lease) => sync.markSharedVariationalDisconnected(context(database, lease))).catch(() => undefined);
          return reply;
        },
      },
      markSharedVariationalDisconnected: () =>
        locked(undefined, (database, lease) => sync.markSharedVariationalDisconnected(context(database, lease))).catch(() => undefined),
    } : {}),
    readGateCredentialForReuse() {
      try {
        const saved = savedConnection('gate');
        if (!saved) return null;
        const parsed = parseConnection(vault.unseal(saved.encrypted, 'gate'));
        if (parsed.exchange !== 'gate' || !parsed.apiKey || !parsed.apiSecret) return null;
        return {
          apiKey: parsed.apiKey,
          apiSecret: parsed.apiSecret,
          revision: revisionOf(`${saved.keyFile}:${saved.encrypted}`),
        };
      } catch {
        return null;
      }
    },
    async readExternalArbSources() {
      const evmRes = await this.evmWalletAddresses();
      const evmWallets: Array<{ label: string; address: string }> = [];
      for (const w of evmRes.wallets) {
        if (w.unreadable) {
          throw new Error('资产 EVM 钱包地址无法解密读取');
        }
        if (typeof w.address === 'string' && w.address) {
          evmWallets.push({ label: w.label || w.name || '资产 EVM 钱包', address: w.address });
        }
      }
      const hyperliquidAddresses: Array<{ label: string; address: string }> = [];
      const lighterAddresses: Array<{ label: string; address: string }> = [];
      let binance: ExternalArbBinanceSource | null = null;
      const unsealSafe = (encrypted: string, name: string) => {
        try {
          return vault.unseal(encrypted, name);
        } catch (error) {
          if (error instanceof Error && (error.message === KEY_MISSING || error.message === UNSEALED_FAILED)) {
            throw error;
          }
          throw new Error(UNSEALED_FAILED);
        }
      };
      const savedBn = savedConnection('binance');
      if (savedBn) {
        const parsed = parseConnection(unsealSafe(savedBn.encrypted, 'binance'));
        if (parsed.exchange === 'binance' && parsed.apiKey && parsed.apiSecret) {
          const revision = revisionOf(savedBn.encrypted);
          const dbRef = savedBn.database;
          const isCurrentRevision = (): boolean => {
            if (handle !== dbRef) return false;
            try {
              const cur = savedConnection('binance');
              return Boolean(cur && cur.database === dbRef && revisionOf(cur.encrypted) === revision);
            } catch {
              return false;
            }
          };
          const liveDb = () => (isCurrentRevision() ? dbRef : null);
          binance = {
            credential: { apiKey: parsed.apiKey, apiSecret: parsed.apiSecret },
            revision,
            deniedAt: () => (isCurrentRevision()
              ? historyGeneration(liveDb, 'binance', revision, now).deniedAt
              : Number.MAX_SAFE_INTEGER),
            onStrcDenied: listener => onHistoryPermissionDenied(dbRef, (account, rev, at) => {
              if (account === 'binance' && rev === revision) listener(at);
            }),
            readStrcAuthorization: () => {
              if (!isCurrentRevision() || !writable) return {};
              const generation = historyGeneration(liveDb, 'binance', revision, now);
              const denied = Math.max(generation.deniedAt, strcInvalidatedAt(file));
              const starts = readStrcAuthorization(dbRef, revision, denied, now());
              return generation.current() ? starts : {};
            },
            readStrcZeroSnapshots: () => {
              if (!isCurrentRevision() || !writable) return [];
              try {
                const denied = strcInvalidatedAt(file);
                return readStrcZeroSnapshots(dbRef, revision, historyGeneration(liveDb, 'binance', revision, now), now())
                  .filter(sample => sample.startedAt > denied);
              } catch { return []; } // 资产侧尚未重新核准只读权限时，历史流水仍可独立同步。
            },
            deny: (error?: unknown) => {
              if (!isCurrentRevision()) return;
              historyGeneration(liveDb, 'binance', revision, now).deny(
                error instanceof PositionsPermissionError ? error : undefined,
              );
              binanceDeposits.reset();
            },
          };
        }
      }
      if (attach() && handle) {
        handle.snapshot(snap => {
          if (!importInfo(snap)) return;
          for (const ex of ['hyperliquid', 'rh-lighter'] as const) {
            const row = connectionRow(snap, ex);
            if (!row) continue;
            const parsed = parseConnection(unsealSafe(row.encrypted, ex));
            if (parsed.exchange === 'hyperliquid' && parsed.walletAddress) {
              hyperliquidAddresses.push({ label: '资产 Hyperliquid 账户', address: parsed.walletAddress.toLowerCase() });
            } else if (parsed.exchange === 'rh-lighter' && parsed.walletAddress) {
              lighterAddresses.push({ label: '资产 Lighter 账户', address: parsed.walletAddress.toLowerCase() });
            }
          }
        });
      }
      return { evmWallets, hyperliquidAddresses, lighterAddresses, binance };
    },
    ownConnectionFlags() {
      try {
        if (!attach() || !handle) return { gate: false, hyperliquid: false, bitget: false };
        return handle.snapshot(snap => {
          const info = importInfo(snap);
          if (!info) return { gate: false, hyperliquid: false, bitget: false };
          return {
            gate: Boolean(connectionRow(snap, 'gate')),
            hyperliquid: Boolean(connectionRow(snap, 'hyperliquid')),
            bitget: Boolean(connectionRow(snap, 'bitget')),
          };
        });
      } catch {
        return { gate: false, hyperliquid: false, bitget: false };
      }
    },
    onCredentialReuseChange() {
      const floor = Math.max(externalBitgetDeniedFloor, now());
      externalBitgetDeniedFloor = floor;
      for (const [rev, entry] of [...externalBitgetPerms.entries()]) {
        externalBitgetPerms.set(rev, { data: new AbortController(), deniedAt: Math.max(floor, entry.deniedAt) });
        entry.data.abort();
      }
      bitgetDeposits.reset();
      bypassSyncThrottleOnce = true;
      localWriteSeq++;
      readCache.clear();
    },
    close() {
      for (const entry of externalBitgetPerms.values()) entry.data.abort();
      externalBitgetPerms.clear();
      okxDirectory.close(); gateDeposits.close(); binanceDeposits.close(); bitgetDeposits.close(); positionsService.close(); fillsService.close(); shared.reset(); drop();
    },
  };
}
