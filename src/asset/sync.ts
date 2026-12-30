// The connection writes and the exchange sync of A-3/A-4. Adapted from project_aggregation modules/asset/lib/store.ts at
// 0014655: connect, disconnect, asterStatements, connectAsterAccount, deleteAsterAccount and refresh. The rules, the
// statuses and the messages are the workbench's. Changes:
// - no owner; the caller (store.ts) parses the body and holds the sync lock (sync-lock.ts); every write goes through
//   lease.write, which also refuses once the ledger was imported again (the import replaces it without the lock);
// - a change and its daily snapshot are written in one transaction: the snapshot is computed from the ledger read
//   inside that transaction (currentLedger) after the change (the workbench commits the change, then reads the ledger
//   and commits the snapshot in a second transaction). The sync writes each source in its own transaction, as the
//   workbench does, and the snapshot last;
// - the credentials are sealed with this data directory's key (credentials.ts), the additional data being the
//   connection name alone;
// - the reads (exchanges, quotes, the yuan rate) come from an injected AssetSources (the copied src/asset/sources/*
//   functions with an injected fetch by default); each request times out after 12 s (Variational's python read 20 s,
//   23 s in all) and is not retried
//   (sources/http.ts); a failed read marks that row "同步失败 · 保留旧值" and its `<exchange>-status` error, the next
//   sync (the server's 5-minute background loop, and the page every 60 s while open) reads again;
// - the timestamps come from the injected clock;
// - disconnect clears the fill cache of that connection in the same transaction (A-5), as the workbench does;
// - the daily snapshot carries the cached positions through the context's peek (A-5; writes.ts saveSnapshot);
// - a read that returns the quote it converted with (Hyperliquid's USDC/USD) stores it on the row as `quote`, so every
//   later daily snapshot of that row keeps the price, its source and times for the position attribution (issue #63);
// - an Aster account write needs the ledger's Aster row: without one it is refused with the connect message
//   '未找到交易所资产' before anything is read (the workbench would fail on the missing row while writing);
// - the market row is refreshed only when the ledger has one (the workbench assumes it);
// - a source's result and its failure are written by one statement list (the workbench writes the failure from the
//   catch around both the read and the write); a refusal of the write itself (lease lost, imported again, database
//   error) is not recorded as the source's failure but ends the sync with that refusal.
import { anySignal } from '../any-signal.mjs';
import type { AssetDb } from './db.ts';
import type { DexAccountsState } from '../dex/keys.ts';
import { historyGeneration } from './history-cache.ts';
import { revisionOf } from './positions-service.ts';
import { PositionsPermissionError } from './positions-values.ts';
import { AssetConflict, type SyncLease } from './sync-lock.ts';
import type { Asset, AssetCredentialFallback, AsterAccount, AssetVariationalSession, AssetVariationalSessionView, AssetVariationalStatus, Balance, FxStatus, Ledger, QuoteEvidence } from './types.ts';
import type { Vault } from './credentials.ts';
import { asterKey, aggregateAster, mergeAsterRefresh, readAsterAccounts, type AsterRefresh } from './aster-accounts.ts';
import { knownAssetValue, refreshMarketAsset } from './asset-values.ts';
import { isBitgetProject, isGateProject, isHyperliquidProject, isVariationalProject } from './source-ledger.ts';
import { BITGET_DEPOSIT_TTL } from '../chain-arb/bitget-deposit-proof.ts';
import type { ExternalWalletPermission } from './wallet-deposit-source.ts';
import { saveSetting, saveSnapshot, type PositionsPeek } from './writes.ts';
import {
  aggregateDexSpread, DEX_DEDUP_IDENTITIES_KEY, DEX_SPREAD_ACCOUNTS_KEY, DEX_SPREAD_VENUE_NAMES, hashAddress,
  hashLighterIndex, hashRhIndex, nextRowAllocation, pruneDexSpreadOnConnect, readDedupIdentities, readDexSpreadState,
  readStoredSetting, updateDedupIdentity, type DexSpreadStoredAccount, type DexSpreadStoredState, type DexVenue,
} from './dex-spread.ts';
// The ledger is read through ledger-read.ts, so this module does not load the store that calls it.
import { currentLedger } from './ledger-read.ts';
import { parseConnection, type AsterAccountInput, type ConnectionExchange, type Credentials, type EvmWalletInput } from './validation.ts';
import {
  aggregateEvmWallets, emptyEvmCooldown, EVM_BUDGET_MS, EVM_COOLDOWN_KEY, EVM_INTERVAL_MS, EVM_PENDING_RETRY_MS, EVM_SPACING_MS, EVM_WALLET_LIMIT, EVM_WALLETS_KEY,
  evmCooldownMessage, evmPreparingWaitMs, evmRateLimitMessage, evmRateLimitRemainingMs, evmRateLimitRetryWaitMs, evmRetryMs, evmWalletConnection, evmWalletCooldownRemainingMs, evmWalletDue,
  readEvmCooldown, readEvmWallets, ZERION_CONNECTION, nextEvmCapReward, EVM_PORTFOLIO_INTERVAL_MS, isEvmPortfolioFailure, isEvmRateLimit,
  type EvmCapRewardsRead, type EvmCooldownState, type EvmKeyState, type EvmLimits, type EvmWalletsState, type EvmWalletState,
} from './evm-wallets.ts';
import { readZerionPortfolio, readZerionPositions, verifyZerionKey, ZerionError, type ZerionRead } from './sources/zerion.ts';
import { mapConcurrent, settleIndependent } from './sources/concurrency.ts';
import type { Fetcher } from './sources/http.ts';
import { sharePublicReads } from './sources/shared-reads.ts';
import type { Quote } from './sources/quotes.ts';
import { quotes } from './sources/quotes.ts';
import { syncBinance, syncBybit, type BinanceCredential, type BybitCredential } from './sources/exchanges.ts';
import { syncAster, validateAsterWallet, type AsterCredential, type AsterWallet } from './sources/aster.ts';
import { syncOkx, type OkxCredential } from './sources/okx.ts';
import { BitgetReadThrottle, bitgetDepositUnavailable, type BitgetAuthCredential, type BitgetCredential } from './sources/bitget-deposit.ts';
import { syncBitget, type BitgetBalanceRead, type SyncBitgetOptions } from './sources/bitget.ts';
import { syncGate, type GateCredential } from './sources/gate.ts';
import { syncHyperliquid, type HyperliquidCredential } from './sources/hyperliquid.ts';
import { readRhLighterSnapshot, syncRhLighter, type RhLighterCredential } from './sources/rh-lighter.ts';
import { syncLighterAccount, syncRhLighterAccount, type LighterIndexRead } from './sources/lighter-account.ts';
import { syncVariational, type VariationalCredential } from './sources/variational.ts';
import { VARIATIONAL_ERRORS } from './sources/variational-shared.ts';
import { yuanQuote } from './sources/fx.ts';
import { readHyperLendAccount, type HyperLendReadOptions, type HyperLendReadResult } from './sources/hyperevm-hyperlend.ts';
import { readMultiChainAaveHealth, type MultiChainAaveHealthResult, type MultiChainAaveReadOptions } from './sources/aave-health.ts';
import { readHyperCoreSpotShield, type HyperCoreShieldReadOptions, type HyperCoreShieldReadResult } from './spot-shield-guardian.ts';

export type { AssetVariationalSession, AssetVariationalSessionView, AssetVariationalStatus } from './types.ts';

type Prices = Record<string, Quote>;
type Read = { total: number; details: Balance[]; updatedAt?: string; quote?: QuoteEvidence };
type DatedRead = Read & { updatedAt: string };
/** The external reads, as the workbench's lib modules export them. */
export interface AssetSources {
  quotes(): Promise<Prices>;
  yuanQuote(now: number): Promise<{ rate: number; status: FxStatus }>;
  syncBinance(c: BinanceCredential, prices: Prices): Promise<Read>;
  syncBybit(c: BybitCredential, prices: Prices): Promise<Read>;
  syncAster(c: AsterCredential, prices: Prices): Promise<Read>;
  validateAsterWallet(c: AsterCredential): Pick<AsterWallet, 'address'>;
  syncOkx(c: OkxCredential): Promise<DatedRead>;
  syncGate(c: GateCredential): Promise<DatedRead>;
  syncBitget(c: BitgetAuthCredential, options?: SyncBitgetOptions): Promise<BitgetBalanceRead>;
  syncVariational(c: VariationalCredential, signal?: AbortSignal): Promise<DatedRead>;
  syncHyperliquid(c: HyperliquidCredential, options: { verifyRole?: boolean }): Promise<DatedRead>;
  syncRhLighter(c: RhLighterCredential): Promise<DatedRead>;
  syncLighterAccount?(accountIndex: number): Promise<LighterIndexRead>;
  syncRhLighterAccount?(accountIndex: number): Promise<LighterIndexRead>;
  rhLighterAccountIndices?(c: RhLighterCredential): Promise<number[]>;
  verifyZerionKey(apiKey: string, signal?: AbortSignal): Promise<void>;
  readZerionPositions(apiKey: string, address: string, signal?: AbortSignal, mode?: 'positions' | 'portfolio'): Promise<ZerionRead>;
  readHyperLendAccount?(walletAddress: string, options?: HyperLendReadOptions): Promise<HyperLendReadResult>;
  readMultiChainAaveHealth?(walletAddress: string, options?: MultiChainAaveReadOptions): Promise<MultiChainAaveHealthResult>;
  readHyperCoreSpotShield?(walletAddress: string, options?: HyperCoreShieldReadOptions): Promise<HyperCoreShieldReadResult>;
}
/** The copied readers over `fetcher`; Variational reads its portfolio through python3 (sources/variational-python.ts). */
export function liveSources(source: Fetcher = fetch, shared = sharePublicReads(source), now: () => number = Date.now): AssetSources {
  // One wrapper for the life of the store, the one its positions service also reads through: the Hyperliquid readers
  // key their market and token-name caches by the fetcher they are given.
  const { fetcher } = shared;
  return {
    quotes: () => quotes(fetcher),
    yuanQuote: now => yuanQuote(fetcher, now),
    syncBinance: (c, prices) => syncBinance(c, prices, fetcher),
    syncBybit: (c, prices) => syncBybit(c, prices, fetcher),
    syncAster: (c, prices) => syncAster(c, prices, fetcher),
    validateAsterWallet,
    syncOkx: c => syncOkx(c, fetcher),
    syncGate: c => syncGate(c, fetcher),
    syncBitget: (c, options) => syncBitget(c, { fetcher: source, quoteFetcher: fetcher, now, ...options }),
    syncVariational: (c, signal) => syncVariational(c, fetcher, undefined, signal),
    syncHyperliquid: (c, options) => syncHyperliquid(c, fetcher, options),
    syncRhLighter: c => syncRhLighter(c, fetcher),
    syncLighterAccount: accountIndex => syncLighterAccount(accountIndex, fetcher),
    syncRhLighterAccount: accountIndex => syncRhLighterAccount(accountIndex, fetcher),
    rhLighterAccountIndices: c => readRhLighterSnapshot(c.walletAddress, fetcher).then(snapshot => snapshot.accounts.map(account => account.index)),
    // Zerion's requests carry the key, so they go through the plain fetcher, never the shared public reads.
    verifyZerionKey: (apiKey, signal) => verifyZerionKey(apiKey, source, signal),
    readZerionPositions: (apiKey, address, signal, mode) =>
      (mode === 'portfolio' ? readZerionPortfolio : readZerionPositions)(apiKey, address, source, signal),
    readHyperLendAccount: (walletAddress, opts) => readHyperLendAccount(walletAddress, { fetcher: source, ...opts }),
    readMultiChainAaveHealth: (walletAddress, opts) => readMultiChainAaveHealth(walletAddress, { fetcher: source, ...opts }),
    readHyperCoreSpotShield: (walletAddress, opts) => readHyperCoreSpotShield(walletAddress, { fetcher: source, ...opts }),
  };
}

export interface SyncContext {
  database: AssetDb;
  lease: SyncLease;
  vault: Vault;
  sources: AssetSources;
  now: () => number;
  /** The cached positions for the daily snapshot (A-5); none leaves `positions` out. */
  positions?: PositionsPeek;
  /** Read-only DEX spread account identifiers from the DEX service; omitted when DEX spread is disabled. */
  dexAccounts?: (signal?: AbortSignal) => Promise<DexAccountsState>;
  /** Clears stale failed dex-spread rows and cached accounts when DEX is intentionally inactive/standby. */
  dexSpreadInactive?: boolean;
  /** Shared Variational session (monitor-variational-session.json) reused instead of asset.sqlite connections. */
  variationalSession?: AssetVariationalSession;
  /** Optional cross-module credential fallback (used only when asset.sqlite has no own connection for that exchange). */
  credentialFallback?: AssetCredentialFallback;
  /** Shared Bitget throttle & L209 permission-revocation guard coordinated with bitgetDeposits in store.ts. */
  bitgetGuard?: {
    throttleRemaining(): number;
    recordThrottle(error: unknown): void;
    revocationTime(c: BitgetAuthCredential): number;
    watchReconnect(c: BitgetAuthCredential): (() => void) | undefined;
    externalPermission(revision: string): ExternalWalletPermission;
  };
  /** Overrides of the EVM wallet pacing (tests). */
  evm?: Partial<EvmPacing>;
  /** Each EVM wallet's accrued Cap Pendle YT `$CAP` from the Cap YT module (docs/cap-yt.md); null or absent skips it. */
  capRewards?: () => EvmCapRewardsRead | null;
  /** Optional cancellation signal (used by background auto-sync on service shutdown). */
  signal?: AbortSignal;
  /** 跨模块复用变更后的首轮同步允许跳过全局 30 秒节流（仍遵守 Bitget 自身 429 限流）。 */
  bypassThrottle?: boolean;
}
type Run = () => void;
const iso = (at: number) => new Date(at).toISOString();
/**
 * A read's values with the quote evidence of that same read (issue #63): a read without one drops the row's earlier
 * evidence, so a quote never stays with values it did not price. A failed read keeps the old values and their evidence.
 */
const withQuote = (asset: Asset, result: Pick<Read, 'quote'>): Asset => {
  const { quote: _previous, ...rest } = asset;
  return result.quote ? { ...rest, quote: result.quote } : rest;
};
const message = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

const assetStatement = (database: AssetDb, asset: Asset): Run => () => { database.prepare('UPDATE assets SET data = ? WHERE id = ?').bind(JSON.stringify(asset), asset.id).run(); };
const upsertAsset = (database: AssetDb, asset: Asset): Run => () => { database.prepare('INSERT INTO assets(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').bind(asset.id, JSON.stringify(asset)).run(); };
const settingStatement = (database: AssetDb, key: string, value: unknown): Run => () => { saveSetting(database, key, value); };
const saveConnection = (database: AssetDb, name: string, encrypted: string, at: number): Run => () => {
  database.prepare('DELETE FROM asset_history_windows WHERE account = ?').bind(name).run();
  database.prepare('DELETE FROM asset_position_snapshots WHERE account = ?').bind(name).run();
  database.prepare('INSERT INTO connections(exchange,encrypted,updated_at) VALUES(?,?,?) ON CONFLICT(exchange) DO UPDATE SET encrypted=excluded.encrypted,updated_at=excluded.updated_at').bind(name, encrypted, iso(at)).run();
};
const deleteConnection = (database: AssetDb, name: string): Run => () => { database.prepare('DELETE FROM connections WHERE exchange = ?').bind(name).run(); };
const storedConnection = (database: Pick<AssetDb, 'prepare'>, name: string) => database.prepare('SELECT encrypted FROM connections WHERE exchange = ?').bind(name).get<{ encrypted: string }>();
const asterConnections = (database: Pick<AssetDb, 'prepare'>) => database.prepare("SELECT exchange,encrypted FROM connections WHERE exchange = 'aster' OR exchange LIKE 'aster:%'").rows<{ exchange: string; encrypted: string }>();

/** Runs the statements and the daily snapshot of the ledger they leave, in one lease transaction. */
function commit(ctx: SyncContext, statements: Run[]): void {
  const at = ctx.now();
  ctx.lease.write(() => {
    for (const run of statements) run();
    snapshotNow(ctx, at);
  });
}
/** The workbench's snapshot(), inside a transaction already open. */
function snapshotNow(ctx: SyncContext, at: number): void { saveSnapshot(ctx.database, currentLedger(ctx.database, at, ctx.variationalSession?.view(), ctx.credentialFallback), at, ctx.positions); }
const ledgerReader = (database: AssetDb, at: number, session?: AssetVariationalSession, fallback?: AssetCredentialFallback) => currentLedger(database, at, session?.view(), fallback);

const MATCHED_BY_PROJECT: Partial<Record<ConnectionExchange, (project: string) => boolean>> = {
  variational: isVariationalProject, gate: isGateProject, bitget: isBitgetProject, hyperliquid: isHyperliquidProject,
  binance: project => project.trim().toLowerCase() === 'binance', okx: project => project.trim().toLowerCase() === 'okx',
};
const CREATABLE: readonly ConnectionExchange[] = ['binance', 'okx', 'gate', 'bitget', 'variational', 'hyperliquid', 'rh-lighter'];
const BITGET_DEFAULT_SCOPE = 'Bitget 账户总资产估值（USD）与充值核验';
const bitgetScope = (mode: BitgetCredential['accountMode']) =>
  mode === 'uta' ? '统一账户净权益 + 资金账户（USD）与充值核验' : '经典各子账户折合 USDT（换算 USD）与充值核验';

/** 验证 Bitget 只读凭据与账户模式，完成首轮总资产估值同步并保存连接；同一凭据重连不重写密文以保留充值证明代际。 */
export async function connectBitget(ctx: SyncContext, c: BitgetCredential): Promise<boolean> {
  const { database, sources, vault, bitgetGuard } = ctx;
  const ledger = ledgerReader(database, ctx.now(), ctx.variationalSession);
  const matches = ledger.assets.filter(a => a.mode === 'bitget' || (a.mode === 'manual' && isBitgetProject(a.project)));
  if (matches.length > 1) throw new Error('已有多条交易所资产，请先合并重复记录');

  const checkThrottle = () => {
    const remaining = bitgetGuard?.throttleRemaining() ?? 0;
    if (remaining > 0) throw new BitgetReadThrottle(remaining);
  };
  checkThrottle();
  const deny = bitgetGuard?.watchReconnect(c);
  const deniedAt = bitgetGuard?.revocationTime(c) ?? 0;
  let result: BitgetBalanceRead;
  try {
    result = await sources.syncBitget(c, { signal: ctx.signal, deniedAt, check: checkThrottle });
  } catch (error) {
    bitgetGuard?.recordThrottle(error);
    if (error instanceof PositionsPermissionError) deny?.();
    throw error;
  }
  const nowMs = ctx.now();
  const latestDenied = bitgetGuard?.revocationTime(c) ?? deniedAt;
  if (result.verifiedAt <= latestDenied || nowMs < result.verifiedAt || nowMs >= result.verifiedAt + BITGET_DEPOSIT_TTL) {
    throw bitgetDepositUnavailable();
  }

  return ctx.lease.write(() => {
    const live = ledgerReader(database, nowMs, ctx.variationalSession);
    const currentMatches = live.assets.filter(a => a.mode === 'bitget' || (a.mode === 'manual' && isBitgetProject(a.project)));
    if (currentMatches.length > 1) throw new Error('已有多条交易所资产，请先合并重复记录');
    let target = currentMatches[0];
    if (!target) {
      const allocated = nextRowAllocation(live.assets);
      target = { id: allocated.id, project: 'Bitget', kind: '资产', quantity: 0, price: 1, value: 0, cell: allocated.cell, mode: 'bitget', updatedAt: '', status: '' };
    }
    const saved = storedConnection(database, 'bitget');
    let same = false;
    if (saved) {
      try {
        const prior = parseConnection(vault.unseal(saved.encrypted, 'bitget'));
        same = prior.exchange === 'bitget' && prior.accountMode === c.accountMode && prior.apiKey === c.apiKey &&
          prior.apiSecret === c.apiSecret && prior.passphrase === c.passphrase;
      } catch { /* A newly verified connection can replace damaged ciphertext. */ }
    }
    if (!same) saveConnection(database, 'bitget', vault.seal(c, 'bitget'), nowMs)();
    const next: Asset = {
      ...withQuote(target, result),
      mode: 'bitget',
      quantity: result.total,
      price: 1,
      value: result.total,
      details: result.details,
      updatedAt: result.updatedAt,
      status: DATED.bitget.status,
      error: undefined,
    };
    upsertAsset(database, next)();
    saveSetting(database, 'bitget-status', {
      configured: true,
      accountMode: c.accountMode,
      lastSync: iso(result.verifiedAt),
      error: null,
      scope: bitgetScope(c.accountMode),
      label: c.apiKey.slice(-4),
    });
    snapshotNow(ctx, nowMs);
    return !same;
  });
}

export async function connect(ctx: SyncContext, input: Exclude<Credentials, BitgetCredential>): Promise<void> {
  if (input.exchange === 'aster') return connectAsterAccount(ctx, { ...input, id: 'default', name: '默认账号' }, 'legacy');
  const { database, sources, vault } = ctx;
  const ledger = ledgerReader(database, ctx.now(), ctx.variationalSession);
  const byProject = MATCHED_BY_PROJECT[input.exchange];
  const matches = ledger.assets.filter(a => a.mode === input.exchange || (a.mode === 'manual' && !!byProject?.(a.project)));
  if (matches.length > 1) throw new Error('已有多条交易所资产，请先合并重复记录');
  let asset = matches[0];
  if (!asset) {
    if (!CREATABLE.includes(input.exchange)) throw new Error('未找到交易所资产');
    const allocated = nextRowAllocation(ledger.assets);
    asset = { id: allocated.id, project: input.exchange === 'variational' ? 'var' : input.exchange === 'hyperliquid' ? 'Hyperliquid' : input.exchange === 'rh-lighter' ? 'Lighter RH' : input.exchange, kind: '资产', quantity: 0, price: 1, value: 0, cell: allocated.cell, mode: input.exchange, updatedAt: '', status: '' };
  }
  const encrypted = vault.seal(input, input.exchange);
  const result: Read & { updatedAt?: string } =
    input.exchange === 'variational' ? await sources.syncVariational(input)
      : input.exchange === 'okx' ? await sources.syncOkx(input)
        : input.exchange === 'gate' ? await sources.syncGate(input)
          : input.exchange === 'hyperliquid' ? await sources.syncHyperliquid(input, { verifyRole: true })
            : input.exchange === 'rh-lighter' ? await sources.syncRhLighter(input)
              : await (async () => {
                const prices = await sources.quotes();
                return input.exchange === 'binance' ? sources.syncBinance(input, prices) : sources.syncBybit(input, prices);
              })();
  const at = ctx.now(), now = iso(at);
  const updatedAt = result.updatedAt ?? now;
  const status = input.exchange === 'gate' || input.exchange === 'hyperliquid' ? '只读同步 · 估值时间' : input.exchange === 'variational' || input.exchange === 'rh-lighter' ? '只读同步 · 获取时间' : '只读同步';
  const next: Asset = { ...withQuote(asset, result), mode: input.exchange, quantity: result.total, price: 1, value: result.total, status, updatedAt, error: undefined, details: result.details };
  const label = input.exchange === 'variational' ? {} : { label: input.exchange === 'hyperliquid' || input.exchange === 'rh-lighter' ? input.walletAddress.slice(-4) : input.apiKey.slice(-4) };
  const connection = { configured: true, lastSync: now, error: null, scope: ledger.connections[input.exchange].scope, ...label };
  let rhIndexHashes: string[] | undefined;
  if (input.exchange === 'rh-lighter' && sources.rhLighterAccountIndices) {
    try { rhIndexHashes = (await sources.rhLighterAccountIndices(input)).map(hashRhIndex); } catch { rhIndexHashes = undefined; }
  }
  const extra = input.exchange === 'hyperliquid'
    ? [pruneDexSpreadOnConnect(database, 'hyperliquid', { walletHash: hashAddress(input.walletAddress) }, now)]
    : input.exchange === 'rh-lighter'
      ? [pruneDexSpreadOnConnect(database, 'rh-lighter', { walletHash: hashAddress(input.walletAddress), ...(rhIndexHashes ? { indexHashes: rhIndexHashes } : {}) }, now)]
      : [];
  // Persist a verified connection and its balance together; failed verification changes neither.
  commit(ctx, [saveConnection(database, input.exchange, encrypted, at), upsertAsset(database, next), settingStatement(database, input.exchange + '-status', connection), ...extra]);
}

export async function disconnect(ctx: SyncContext, exchange: ConnectionExchange): Promise<void> {
  if (exchange === 'aster') return deleteAsterAccount(ctx, 'default', 'disconnect');
  const { database } = ctx;
  const ledger = ledgerReader(database, ctx.now(), ctx.variationalSession), asset = ledger.assets.find(a => a.mode === exchange);
  const nextStatus = exchange === 'bitget'
    ? { configured: false, lastSync: ledger.connections.bitget.lastSync, error: null, scope: BITGET_DEFAULT_SCOPE }
    : { configured: false, lastSync: ledger.connections[exchange].lastSync, error: null, scope: ledger.connections[exchange].scope };
  commit(ctx, [
    deleteConnection(database, exchange),
    () => { database.prepare('DELETE FROM fill_cache WHERE account = ?').bind(exchange).run(); },
    () => { database.prepare('DELETE FROM asset_history_windows WHERE account = ?').bind(exchange).run(); },
    () => { database.prepare('DELETE FROM asset_position_snapshots WHERE account = ?').bind(exchange).run(); },
    settingStatement(database, exchange + '-status', nextStatus),
    ...(asset ? [assetStatement(database, { ...asset, status: '已断开 · 保留旧值', error: undefined })] : []),
  ]);
}

function asterStatements(database: AssetDb, accounts: AsterAccount[], asset: Asset, at: number, credential?: { key: string; encrypted?: string }): Run[] {
  const aggregate = aggregateAster(accounts, asset, iso(at));
  const statements = [settingStatement(database, 'aster-accounts', accounts), settingStatement(database, 'aster-status', aggregate.connection), assetStatement(database, aggregate.asset)];
  if (credential) statements.push(credential.encrypted === undefined ? deleteConnection(database, credential.key) : saveConnection(database, credential.key, credential.encrypted, at));
  return statements;
}
const asterAsset = (ledger: Ledger): Asset => {
  const asset = ledger.assets.find(a => a.mode === 'aster');
  if (!asset) throw new Error('未找到交易所资产');
  return asset;
};
const walletOf = (value: unknown): string | undefined => {
  const address = (value as { walletAddress?: unknown } | null)?.walletAddress;
  return typeof address === 'string' ? address : undefined;
};

export async function connectAsterAccount(ctx: SyncContext, input: AsterAccountInput, editing: boolean | 'legacy'): Promise<void> {
  const { database, sources, vault } = ctx;
  const ledger = ledgerReader(database, ctx.now(), ctx.variationalSession), accounts = ledger.asterAccounts, existing = accounts.find(a => a.id === input.id);
  if (editing === true && !existing) throw new Error('未找到该 Aster 账号，请刷新页面');
  if (editing === false && existing) throw new Error('账号已存在，请使用更新连接');
  if (!existing && accounts.length >= 10) throw new Error('最多添加 10 个 Aster 账号');
  if (accounts.some(a => a.id !== input.id && a.name === input.name)) throw new Error('账号名称已存在');
  const asset = asterAsset(ledger);
  const credentials: AsterCredential & { exchange: 'aster' } = { exchange: 'aster', walletAddress: input.walletAddress, privateKey: input.privateKey, includeSpot: input.includeSpot };
  const wallet = sources.validateAsterWallet(credentials), key = asterKey(input.id);
  if (accounts.some(a => a.id !== input.id && a.walletAddress?.toLowerCase() === wallet.address.toLowerCase())) throw new Error('该 API 钱包已存在，请更新或移除已有账号');
  for (const row of asterConnections(database)) {
    if (row.exchange === key) continue;
    let other: string | undefined;
    try { other = walletOf(vault.unseal(row.encrypted, row.exchange)); } catch { throw new Error('已有 Aster 连接无法读取，请先更新或移除异常账号'); }
    if (other?.toLowerCase() === wallet.address.toLowerCase()) throw new Error('该 API 钱包已连接，请更新已有账号');
    const account = accounts.find(a => asterKey(a.id) === row.exchange);
    if (account) account.walletAddress = other;
  }
  const encrypted = vault.seal(credentials, key);
  const result = await sources.syncAster(credentials, await sources.quotes());
  const at = ctx.now(), now = iso(at);
  const account: AsterAccount = { id: input.id, name: input.name, includeSpot: input.includeSpot, walletAddress: wallet.address, configured: true, lastSync: now, updatedAt: result.updatedAt ?? now, error: null, scope: input.includeSpot ? 'API Pro · 合约 + 现货' : 'API Pro · 合约净权益', label: wallet.address.slice(-4), value: result.total, details: result.details };
  commit(ctx, asterStatements(database, existing ? accounts.map(a => a.id === input.id ? account : a) : [...accounts, account], asset, at, { key, encrypted }));
}

export async function deleteAsterAccount(ctx: SyncContext, id: string, action: 'disconnect' | 'remove'): Promise<void> {
  const { database, vault } = ctx;
  const ledger = ledgerReader(database, ctx.now(), ctx.variationalSession), existing = ledger.asterAccounts.find(a => a.id === id);
  if (!existing) throw new Error('未找到该 Aster 账号，请刷新页面');
  const asset = asterAsset(ledger);
  if (action === 'disconnect' && !existing.walletAddress) {
    const row = storedConnection(database, asterKey(id));
    if (row) { try { existing.walletAddress = walletOf(vault.unseal(row.encrypted, asterKey(id))); } catch { /* A broken connection can still be disconnected. */ } }
  }
  const accounts = action === 'remove' ? ledger.asterAccounts.filter(a => a.id !== id) : ledger.asterAccounts.map(a => a.id === id ? { ...a, configured: false, error: null } : a);
  commit(ctx, asterStatements(database, accounts, asset, ctx.now(), { key: asterKey(id) }));
}

/** How the EVM wallet reads are paced (tests shorten them): the pause between two Zerion requests, the budget and the wait. */
export type EvmPacing = { spacingMs: number; budgetMs: number; sleep: (ms: number) => Promise<void> };
function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise(resolve => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
const pacing = (ctx: SyncContext): EvmPacing => ({
  spacingMs: EVM_SPACING_MS, budgetMs: EVM_BUDGET_MS, sleep: ms => abortableSleep(ms, ctx.signal), ...ctx.evm,
});
const EVM_KEY_UNREADABLE = 'Zerion API Key 无法读取，请重新保存 Key';
const EVM_WALLET_UNREADABLE = '地址无法读取，请删除后重新添加';
const EVM_WALLET_MISSING = '未找到该 EVM 地址，请刷新页面';
const EVM_PENDING = 'Zerion 正在准备该地址的数据，约 1 分钟后自动重读';
const EVM_TIMEOUT = 'Zerion 请求超时，已保留上次数据，请稍后重试';
const evmState = (database: Pick<AssetDb, 'prepare'>) => readEvmWallets(readStoredSetting(database, EVM_WALLETS_KEY));
const evmCooldownEntry = (database: Pick<AssetDb, 'prepare'>) => {
  const raw = readStoredSetting(database, EVM_COOLDOWN_KEY);
  return { persisted: raw !== undefined, cooldown: readEvmCooldown(raw) };
};
const evmCooldown = (database: Pick<AssetDb, 'prepare'>) => evmCooldownEntry(database).cooldown;
const saveEvmCooldown = (database: AssetDb, state: EvmCooldownState) => saveSetting(database, EVM_COOLDOWN_KEY, state);
const pruneEvmCooldown = (cooldown: EvmCooldownState, wallets: readonly Pick<EvmWalletState, 'id'>[]): EvmCooldownState => {
  const valid = new Set(wallets.map(wallet => wallet.id));
  const next: Record<string, number> = {};
  for (const [id, at] of Object.entries(cooldown.wallets)) if (valid.has(id)) next[id] = at;
  return { ...cooldown, wallets: next };
};
const evmWalletRows = (database: Pick<AssetDb, 'prepare'>) => database.prepare("SELECT exchange,encrypted FROM connections WHERE exchange LIKE 'evm-wallet:%'").rows<Stored>();
const asZerion = (error: unknown) => error instanceof ZerionError ? error : new ZerionError('network');
function openKey(vault: Vault, encrypted: string): string {
  let apiKey: unknown;
  try { apiKey = (vault.unseal(encrypted, ZERION_CONNECTION) as { apiKey?: unknown } | null)?.apiKey; } catch { throw new Error(EVM_KEY_UNREADABLE); }
  if (typeof apiKey !== 'string' || !apiKey) throw new Error(EVM_KEY_UNREADABLE);
  return apiKey;
}
/** Saves the state and rebuilds the summary row from it (or removes the row with the last wallet), in a transaction already open. */
function writeEvmState(database: AssetDb, state: EvmWalletsState, at: number): void {
  saveSetting(database, EVM_WALLETS_KEY, state);
  const assets = database.prepare('SELECT data FROM assets').rows<{ data: string }>().map(row => JSON.parse(row.data) as Asset);
  const existing = assets.find(asset => asset.mode === 'evm-wallet');
  const next = aggregateEvmWallets(state, !!storedConnection(database, ZERION_CONNECTION), existing, () => nextRowAllocation(assets), iso(at));
  if (next) upsertAsset(database, next)();
  else if (existing) database.prepare('DELETE FROM assets WHERE id = ?').bind(existing.id).run();
}
function checkEvmAdd(state: EvmWalletsState, input: EvmWalletInput): void {
  if (state.wallets.some(w => w.id === input.id)) throw new Error('该地址编号已存在，请刷新页面');
  if (state.wallets.length >= EVM_WALLET_LIMIT) throw new Error(`最多添加 ${EVM_WALLET_LIMIT} 个 EVM 地址`);
  if (state.wallets.some(w => w.name === input.name)) throw new Error('地址名称已存在');
}
function checkEvmAddress(database: Pick<AssetDb, 'prepare'>, vault: Vault, input: EvmWalletInput): void {
  const address = input.walletAddress.toLowerCase();
  for (const row of evmWalletRows(database)) {
    let other: string | undefined;
    try { other = walletOf(vault.unseal(row.encrypted, row.exchange)); } catch { throw new Error('已有 EVM 地址无法读取，请先删除异常地址'); }
    if (other?.toLowerCase() === address) throw new Error('该地址已添加');
  }
}

/** Verifies the key with Zerion, then saves it; every wallet is due at once. A refused key saves nothing. */
export async function saveEvmKey(ctx: SyncContext, apiKey: string): Promise<void> {
  const { database, sources, vault } = ctx;
  try { await sources.verifyZerionKey(apiKey, AbortSignal.timeout(pacing(ctx).budgetMs)); }
  catch (error) { throw new Error(asZerion(error).message); }
  const encrypted = vault.seal({ apiKey }, ZERION_CONNECTION), at = ctx.now();
  ctx.lease.write(() => {
    const state = evmState(database);
    saveConnection(database, ZERION_CONNECTION, encrypted, at)();
    writeEvmState(database, {
      wallets: state.wallets.map(wallet => ({ ...wallet, nextAttemptAt: null })),
      key: { label: apiKey.slice(-4), error: null, lastSync: iso(at) },
    }, at);
    saveEvmCooldown(database, emptyEvmCooldown());
    snapshotNow(ctx, at);
  });
}

/** Removes the key; the wallets keep their last values and are not read until a key is saved again. */
export async function deleteEvmKey(ctx: SyncContext): Promise<void> {
  const { database } = ctx, at = ctx.now();
  ctx.lease.write(() => {
    if (!storedConnection(database, ZERION_CONNECTION)) throw new Error('尚未保存 Zerion API Key');
    deleteConnection(database, ZERION_CONNECTION)();
    const state = evmState(database);
    writeEvmState(database, { ...state, key: { ...state.key, error: null } }, at);
    const cooldown = pruneEvmCooldown(evmCooldown(database), state.wallets);
    saveEvmCooldown(database, { wallets: cooldown.wallets, rateLimitedUntil: null });
    snapshotNow(ctx, at);
  });
}

/** Changes to the shared limits stay local until the caller rechecks the stored key in its write transaction. */
function evmLimits({ rateLimitedUntil, limitedRounds, portfolioUntil }: EvmCooldownState): EvmLimits {
  return { rateLimitedUntil, limitedRounds, portfolioUntil };
}

type EvmReadMode = 'positions' | 'portfolio';
type EvmReadOutcome =
  | { ok: true; read: ZerionRead; mode: EvmReadMode }
  | { ok: false; failure: ZerionError; mode: EvmReadMode };

async function readEvmValue(ctx: SyncContext, apiKey: string, address: string, limits: EvmLimits, signal: AbortSignal, deadline: number): Promise<EvmReadOutcome> {
  let portfolio = (limits.portfolioUntil ?? 0) > ctx.now();
  let first: ZerionError | undefined;
  for (;;) {
    try {
      const read = await ctx.sources.readZerionPositions(apiKey, address, signal, portfolio ? 'portfolio' : 'positions');
      limits.rateLimitedUntil = null;
      limits.limitedRounds = 0;
      // Do not slide the window forward on each successful standard read.
      if (portfolio && first) limits.portfolioUntil = ctx.now() + EVM_PORTFOLIO_INTERVAL_MS;
      return { ok: true, read, mode: portfolio ? 'portfolio' : 'positions' };
    } catch (error) {
      const failure = asZerion(error);
      if (failure.kind === 'rate-limited' && !first && !portfolio && !limits.limitedRounds && !signal.aborted) {
        const wait = evmRateLimitRetryWaitMs(failure.retryAfterMs);
        if (wait !== null && ctx.now() + wait < deadline) {
          await pacing(ctx).sleep(wait);
          if (!signal.aborted && ctx.now() < deadline) {
            // An advanced quota can run out while standard requests still have capacity.
            first = failure;
            portfolio = !failure.perSecond;
            continue;
          }
        }
      }
      // Even a timeout during the one follow-up must not erase an observed 429.
      const limited = isEvmRateLimit(failure.kind) ? failure : first;
      if (limited && failure.kind !== 'unauthorized') {
        const rounds = limits.limitedRounds ?? 0;
        limits.rateLimitedUntil = ctx.now() + evmRetryMs(limited, rounds);
        limits.limitedRounds = Math.min(5, rounds + 1);
        if (limited.kind === 'rate-limited' && (!portfolio || first !== undefined) && (!limited.perSecond || first || rounds > 0)) {
          limits.portfolioUntil = limits.rateLimitedUntil + EVM_PORTFOLIO_INTERVAL_MS;
        }
      }
      return { ok: false, failure: signal.aborted && first ? first : failure, mode: portfolio ? 'portfolio' : 'positions' };
    }
  }
}

/**
 * Reads the new wallet once before saving it. While Zerion is preparing a new address (202/503) the read is repeated up to
 * twice after its Retry-After (1–12 s), within the budget; still preparing, the wallet is saved without a value and read
 * again a minute later. Any other refusal saves nothing.
 */
export async function addEvmWallet(ctx: SyncContext, input: EvmWalletInput): Promise<void> {
  const { database, vault } = ctx;
  const keyRow = storedConnection(database, ZERION_CONNECTION);
  if (!keyRow) throw new Error('请先保存 Zerion API Key');
  const state = evmState(database);
  checkEvmAdd(state, input);
  checkEvmAddress(database, vault, input);
  const { persisted, cooldown } = evmCooldownEntry(database);
  const remaining = evmRateLimitRemainingMs(state, cooldown, ctx.now(), !persisted);
  if (remaining > 0) throw new AssetConflict('rate_limited', evmRateLimitMessage(remaining));
  const limits = evmLimits(cooldown);
  const apiKey = openKey(vault, keyRow.encrypted);
  const { budgetMs, sleep } = pacing(ctx), started = ctx.now(), signal = AbortSignal.timeout(budgetMs);
  let result: ZerionRead | null = null;
  for (let attempt = 0; ; attempt++) {
    const outcome = await readEvmValue(ctx, apiKey, input.walletAddress, limits, signal, started + budgetMs);
    if (outcome.ok) { result = outcome.read; break; }
    const { failure, mode } = outcome;
    const limited = (limits.rateLimitedUntil ?? 0) > ctx.now();
    const portfolioRejected = mode === 'portfolio' && (failure.kind === 'invalid' || failure.kind === 'rejected');
    // A rejected portfolio ends the shared preference only when no saved wallet can still use it.
    // Never transfer a late result to a replacement key.
    if (limited || portfolioRejected || limits.portfolioUntil !== cooldown.portfolioUntil) {
      ctx.lease.write(() => {
        if (storedConnection(database, ZERION_CONNECTION)?.encrypted !== keyRow.encrypted) {
          throw new AssetConflict('busy', 'Zerion API Key 已更换，请重新添加地址');
        }
        const nextLimits = { ...limits };
        if (portfolioRejected && evmState(database).wallets.every(wallet => isEvmPortfolioFailure(wallet.error))) {
          delete nextLimits.portfolioUntil;
        }
        if (limited || nextLimits.portfolioUntil !== cooldown.portfolioUntil) {
          saveEvmCooldown(database, { wallets: evmCooldown(database).wallets, ...nextLimits });
        }
      });
      if (limited) throw new AssetConflict('rate_limited', failure.message + '。地址未添加，限流结束后请重新提交。');
    }
    if (failure.kind !== 'preparing') throw new Error(failure.message);
    const wait = evmPreparingWaitMs(failure.retryAfterMs);
    if (attempt >= 2 || ctx.now() - started + wait >= budgetMs) break;
    await sleep(wait);
  }
  const at = ctx.now(), now = iso(at), key = evmWalletConnection(input.id);
  const wallet: EvmWalletState = result
    ? { id: input.id, name: input.name, label: input.walletAddress.slice(-4), value: result.total, details: result.details, summaryOnly: result.summaryOnly, updatedAt: result.updatedAt, lastSync: now, nextAttemptAt: iso(at + EVM_INTERVAL_MS), error: null }
    : { id: input.id, name: input.name, label: input.walletAddress.slice(-4), value: null, details: [], updatedAt: '', lastSync: null, nextAttemptAt: iso(at + EVM_PENDING_RETRY_MS), error: EVM_PENDING };
  const encrypted = vault.seal({ walletAddress: input.walletAddress }, key);
  ctx.lease.write(() => {
    if (storedConnection(database, ZERION_CONNECTION)?.encrypted !== keyRow.encrypted) throw new Error('Zerion API Key 已更换，请重新添加地址');
    const current = evmState(database);
    checkEvmAdd(current, input);
    checkEvmAddress(database, vault, input);
    saveConnection(database, key, encrypted, at)();
    const nextWallets = [...current.wallets, wallet];
    writeEvmState(database, { wallets: nextWallets, key: { ...current.key, error: null, lastSync: now } }, at);
    const cooldown = pruneEvmCooldown(evmCooldown(database), nextWallets);
    saveEvmCooldown(database, {
      wallets: { ...cooldown.wallets, [input.id]: at },
      ...limits,
    });
    snapshotNow(ctx, at);
  });
}

export async function editEvmWallet(ctx: SyncContext, input: { id: string; name: string }): Promise<void> {
  const { database } = ctx, at = ctx.now();
  ctx.lease.write(() => {
    const state = evmState(database);
    if (!state.wallets.some(w => w.id === input.id)) throw new Error(EVM_WALLET_MISSING);
    if (state.wallets.some(w => w.id !== input.id && w.name === input.name)) throw new Error('地址名称已存在');
    writeEvmState(database, { ...state, wallets: state.wallets.map(w => w.id === input.id ? { ...w, name: input.name } : w) }, at);
    snapshotNow(ctx, at);
  });
}

export async function deleteEvmWallet(ctx: SyncContext, id: string): Promise<void> {
  const { database } = ctx, at = ctx.now();
  ctx.lease.write(() => {
    const state = evmState(database);
    if (!state.wallets.some(w => w.id === id)) throw new Error(EVM_WALLET_MISSING);
    deleteConnection(database, evmWalletConnection(id))();
    const nextWallets = state.wallets.filter(w => w.id !== id);
    writeEvmState(database, { ...state, wallets: nextWallets }, at);
    saveEvmCooldown(database, pruneEvmCooldown(evmCooldown(database), nextWallets));
    snapshotNow(ctx, at);
  });
}

type EvmRefresh = { id: string; credential: string; attemptedAt: number | null; patch: Partial<EvmWalletState> };
type EvmBatchResult = {
  results: EvmRefresh[];
  keyPatch: Partial<EvmKeyState> | null;
  refused: boolean;
  timedOut: boolean;
  limits: EvmLimits;
  portfolioRejected: boolean;
  unauthorizedAttempt: { id: string; at: number } | null;
};
const evmAttemptOf = (wallet: Pick<EvmWalletState, 'nextAttemptAt'>) => {
  const t = Date.parse(wallet.nextAttemptAt ?? '');
  return Number.isFinite(t) ? t : 0;
};

/** Reads one ordered batch of EVM wallets from Zerion, `spacingMs` apart within `budgetMs`. */
async function readEvmWalletsBatch(ctx: SyncContext, stored: readonly Stored[], targets: readonly EvmWalletState[], keyRow: Stored, cooldown: EvmCooldownState): Promise<EvmBatchResult> {
  const { vault } = ctx;
  const limits = evmLimits(cooldown);
  const started = ctx.now();
  const { spacingMs, budgetMs, sleep } = pacing(ctx);
  const signal = ctx.signal ? anySignal([ctx.signal], budgetMs) : AbortSignal.timeout(budgetMs);
  const results: EvmRefresh[] = [];
  let keyPatch: Partial<EvmKeyState> | null = null, refused = false, timedOut = false;
  let portfolioSucceeded = false, portfolioRejected = false;
  let unauthorizedAttempt: { id: string; at: number } | null = null;
  let apiKey: string | null = null;
  try { apiKey = openKey(vault, keyRow.encrypted); } catch { keyPatch = { error: EVM_KEY_UNREADABLE }; refused = true; }
  for (const [index, wallet] of apiKey === null ? [] : targets.entries()) {
    if (index > 0 && spacingMs > 0) await sleep(spacingMs);
    if (signal.aborted || ctx.now() - started >= budgetMs) { timedOut = true; break; }
    const row = stored.find(item => item.exchange === evmWalletConnection(wallet.id));
    let address: string | undefined;
    if (row) {
      try { address = walletOf(vault.unseal(row.encrypted, row.exchange)); } catch { address = undefined; }
    }
    if (!row || !address) {
      results.push({ id: wallet.id, credential: row?.encrypted ?? '', attemptedAt: null, patch: { error: EVM_WALLET_UNREADABLE, nextAttemptAt: iso(ctx.now() + EVM_INTERVAL_MS) } });
      continue;
    }
    const outcome = await readEvmValue(ctx, apiKey!, address, limits, signal, started + budgetMs);
    if (outcome.ok) {
      const { read, mode } = outcome;
      if (mode === 'portfolio') portfolioSucceeded = true;
      const at = ctx.now(), now = iso(at);
      results.push({ id: wallet.id, credential: row.encrypted, attemptedAt: at, patch: {
        value: read.total, details: read.details, summaryOnly: read.summaryOnly, updatedAt: read.updatedAt,
        lastSync: now, nextAttemptAt: iso(at + EVM_INTERVAL_MS), error: null,
      } });
      keyPatch = { error: null, lastSync: now };
    } else {
      const { failure, mode } = outcome;
      const at = ctx.now();
      const limited = (limits.rateLimitedUntil ?? 0) > at;
      // An ordinary read cut off by the round budget stays due. A known limit still needs its backoff.
      if (signal.aborted && !limited) { timedOut = true; break; }
      if (failure.kind === 'unauthorized') {
        keyPatch = { error: failure.message };
        refused = true;
        unauthorizedAttempt = { id: wallet.id, at };
        break;
      }
      if (mode === 'portfolio' && (failure.kind === 'invalid' || failure.kind === 'rejected')) {
        portfolioRejected = true;
      }
      const next = limited
        ? (isEvmRateLimit(failure.kind) ? limits.rateLimitedUntil! : Math.max(limits.rateLimitedUntil!, at + evmRetryMs(failure)))
        : at + evmRetryMs(failure);
      results.push({ id: wallet.id, credential: row.encrypted, attemptedAt: at, patch: { error: failure.message, nextAttemptAt: iso(next) } });
      if (limited) break;
    }
  }
  return { results, keyPatch, refused, timedOut, limits, portfolioRejected: portfolioRejected && !portfolioSucceeded, unauthorizedAttempt };
}

function mergeEvmBatch(database: AssetDb, current: EvmWalletsState, batch: EvmBatchResult, at: number): void {
  const held = iso(at + EVM_INTERVAL_MS);
  const wallets = current.wallets.map(wallet => {
    const result = batch.results.find(item => item.id === wallet.id);
    const storedRow = storedConnection(database, evmWalletConnection(wallet.id));
    const matches = result !== undefined && (result.credential === '' ? !storedRow : storedRow?.encrypted === result.credential);
    const next = matches ? { ...wallet, ...result.patch } : wallet;
    return batch.refused && evmAttemptOf(next) < at + EVM_INTERVAL_MS ? { ...next, nextAttemptAt: held } : next;
  });
  writeEvmState(database, { wallets, key: batch.keyPatch ? { ...current.key, ...batch.keyPatch } : current.key }, at);
  const cooldown = pruneEvmCooldown(evmCooldown(database), wallets);
  const nextWallets = { ...cooldown.wallets };
  for (const result of batch.results) {
    if (result.attemptedAt === null) continue;
    const storedRow = storedConnection(database, evmWalletConnection(result.id));
    if (storedRow?.encrypted === result.credential && wallets.some(w => w.id === result.id)) {
      nextWallets[result.id] = Math.max(nextWallets[result.id] ?? 0, result.attemptedAt);
    }
  }
  if (batch.unauthorizedAttempt && wallets.some(w => w.id === batch.unauthorizedAttempt!.id)) {
    const { id, at: failedAt } = batch.unauthorizedAttempt;
    nextWallets[id] = Math.max(nextWallets[id] ?? 0, failedAt);
  }
  const nextLimits = { ...batch.limits };
  if (batch.portfolioRejected && wallets.every(wallet => isEvmPortfolioFailure(wallet.error))) {
    delete nextLimits.portfolioUntil;
  }
  saveEvmCooldown(database, { wallets: nextWallets, ...nextLimits });
}

/**
 * The sync's EVM part: the due wallets one after another, `spacingMs` apart, within the budget (the rest wait for the
 * next round). A refused key (401) stops the round and holds every wallet for the interval; a 429 stops the round. The
 * result is merged into the state as it is at write time: nothing when the key changed meanwhile, and per wallet only
 * while its sealed address is the one read.
 */
async function evmSync(ctx: SyncContext, stored: readonly Stored[]): Promise<void> {
  if (ctx.signal?.aborted) return;
  const { database, lease } = ctx;
  const keyRow = stored.find(row => row.exchange === ZERION_CONNECTION);
  if (!keyRow) return;
  const started = ctx.now();
  // Inside a 429 backoff no wallet is asked, so the wallets a stopped round left due do not spend more requests.
  const { persisted, cooldown } = evmCooldownEntry(database);
  if (evmRateLimitRemainingMs(evmState(database), cooldown, started, !persisted) > 0) return;
  const due = evmState(database).wallets
    .filter(wallet => evmWalletDue(wallet, started) && stored.some(row => row.exchange === evmWalletConnection(wallet.id)))
    .sort((a, b) => evmAttemptOf(a) - evmAttemptOf(b));
  if (!due.length) return;
  const batch = await readEvmWalletsBatch(ctx, stored, due, keyRow, cooldown);
  if (ctx.signal?.aborted || (!batch.results.length && !batch.keyPatch)) return;
  const at = ctx.now();
  lease.write(() => {
    if (storedConnection(database, ZERION_CONNECTION)?.encrypted !== keyRow.encrypted) return;
    mergeEvmBatch(database, evmState(database), batch, at);
  });
}

/**
 * The sync's Cap YT part: each EVM wallet's accrued `$CAP` into the wallet state (and the summary row), written only
 * when a quantity or price changed. A wallet the Cap YT read does not know keeps its old reward.
 */
export function syncEvmCapRewards(ctx: SyncContext): void {
  if (ctx.signal?.aborted) return;
  let read: EvmCapRewardsRead | null = null;
  try { read = ctx.capRewards?.() ?? null; } catch { read = null; }
  if (!read) return;
  const { database } = ctx, at = ctx.now(), found = read;
  ctx.lease.write(() => {
    const state = evmState(database);
    let changed = false;
    const wallets = state.wallets.map(wallet => {
      const capReward = nextEvmCapReward(wallet, found);
      if (capReward === (wallet.capReward ?? null)) return wallet;
      changed = true;
      return { ...wallet, capReward };
    });
    if (changed) writeEvmState(database, { ...state, wallets }, at);
  });
}

/**
 * Manual EVM wallet refresh (docs/asset.md《EVM 钱包地址资产扫描》): bypasses the 30-minute auto interval for one
 * wallet (`id`) or all wallets, while enforcing the 10-second anti-spam cooldown and respecting an active 429 window.
 */
export async function refreshEvmWallets(ctx: SyncContext, id?: string): Promise<void> {
  const { database, lease } = ctx;
  const keyRow = storedConnection(database, ZERION_CONNECTION);
  if (!keyRow) throw new Error('请先保存 Zerion API Key');
  const state = evmState(database);
  const { persisted, cooldown } = evmCooldownEntry(database);
  const started = ctx.now();
  let targets: EvmWalletState[];
  if (id !== undefined) {
    const wallet = state.wallets.find(item => item.id === id);
    if (!wallet) throw new Error(EVM_WALLET_MISSING);
    const rateLimited = evmRateLimitRemainingMs(state, cooldown, started, !persisted);
    if (rateLimited > 0) throw new AssetConflict('rate_limited', evmRateLimitMessage(rateLimited));
    const remaining = evmWalletCooldownRemainingMs(wallet, cooldown, started);
    if (remaining > 0) throw new AssetConflict('cooldown', evmCooldownMessage(true, remaining));
    targets = [wallet];
  } else {
    if (!state.wallets.length) throw new Error('尚未添加 EVM 地址');
    const rateLimited = evmRateLimitRemainingMs(state, cooldown, started, !persisted);
    if (rateLimited > 0) throw new AssetConflict('rate_limited', evmRateLimitMessage(rateLimited));
    const eligible = state.wallets
      .filter(wallet => evmWalletCooldownRemainingMs(wallet, cooldown, started) === 0)
      .sort((a, b) => evmAttemptOf(a) - evmAttemptOf(b));
    if (!eligible.length) {
      const shortest = Math.min(...state.wallets.map(wallet => evmWalletCooldownRemainingMs(wallet, cooldown, started)));
      throw new AssetConflict('cooldown', evmCooldownMessage(false, shortest));
    }
    targets = eligible;
  }
  const keyStored: Stored = { exchange: ZERION_CONNECTION, encrypted: keyRow.encrypted };
  const stored: Stored[] = [keyStored, ...evmWalletRows(database)];
  const batch = await readEvmWalletsBatch(ctx, stored, targets, keyStored, cooldown);
  if (!batch.results.length && !batch.keyPatch) {
    if (batch.timedOut) throw new Error(EVM_TIMEOUT);
    return;
  }
  const at = ctx.now();
  lease.write(() => {
    if (storedConnection(database, ZERION_CONNECTION)?.encrypted !== keyRow.encrypted) {
      throw new AssetConflict('busy', 'Zerion API Key 已变更，本次更新未保存，请刷新后重试');
    }
    const current = evmState(database);
    if (id !== undefined) {
      if (!current.wallets.some(wallet => wallet.id === id)) throw new Error(EVM_WALLET_MISSING);
      const result = batch.results.find(item => item.id === id);
      if (result) {
        const storedRow = storedConnection(database, evmWalletConnection(id));
        const matches = result.credential === '' ? !storedRow : storedRow?.encrypted === result.credential;
        if (!matches) throw new AssetConflict('busy', '该地址已变更，本次更新未保存，请刷新后重试');
      }
    }
    mergeEvmBatch(database, current, batch, at);
    snapshotNow(ctx, at);
  });
}
/** A sync within this long of the last attempt answers the ledger as it is (the workbench's refresh). */
export const SYNC_THROTTLE_MS = 30_000;
type Stored = { exchange: string; encrypted: string };
type DatedSource = 'okx' | 'gate' | 'bitget' | 'variational' | 'hyperliquid' | 'rh-lighter';
/** Each dated source's asset-row message, valuation status and the prefix its own messages start with (others are hidden). */
const DATED: Record<DatedSource, { missing: string; status: string; prefix: string | null; hidden: string }> = {
  okx: { missing: '未找到交易所资产，请更新连接', status: '只读同步', prefix: null, hidden: '同步暂时失败' },
  gate: { missing: 'Gate 资产记录不存在，请更新连接', status: '只读同步 · 估值时间', prefix: 'Gate ', hidden: 'Gate 同步失败，请更新连接或稍后重试；已保留上次数据' },
  bitget: { missing: 'Bitget 资产记录不存在，请更新连接', status: '只读同步 · 估值时间', prefix: 'Bitget ', hidden: 'Bitget 同步失败，请更新连接或稍后重试；已保留上次数据' },
  variational: { missing: '未找到 Var 资产，请更新连接', status: '只读同步 · 获取时间', prefix: 'Var ', hidden: 'Var 同步失败，请更新会话或稍后重试；已保留上次数据' },
  hyperliquid: { missing: 'Hyperliquid 资产记录不存在，请更新连接', status: '只读同步 · 估值时间', prefix: 'Hyperliquid ', hidden: 'Hyperliquid 同步失败，请更新连接或稍后重试；已保留上次数据' },
  'rh-lighter': { missing: 'Lighter RH 资产记录不存在，请更新连接', status: '只读同步 · 获取时间', prefix: 'Lighter RH ', hidden: 'Lighter RH 同步失败，请更新连接或稍后重试；已保留上次数据' },
};

async function syncSharedVariationalSource(ctx: SyncContext, ledger: Ledger, commitSnapshot: boolean): Promise<void> {
  const session = ctx.variationalSession;
  if (!session) return;
  const { database, lease, sources } = ctx;
  const startView = session.view();
  if (!startView.configured) {
    const rawText = readStoredSetting(database, 'variational-status');
    let rawStatus: { configured?: unknown; error?: unknown } | null = null;
    if (rawText) {
      try { rawStatus = JSON.parse(rawText) as { configured?: unknown; error?: unknown }; }
      catch { rawStatus = { configured: true }; }
    }
    const hasConnMetaUpdate = Boolean(rawStatus && (rawStatus.configured !== false || rawStatus.error !== null));
    const shouldDisconnectRow = (row: Asset) => {
      if (row.mode !== 'variational') return false;
      if (row.error !== undefined) return true;
      if (row.status === '待连接 · 表格值' && rawStatus?.configured !== true) return false;
      return row.status !== '已断开 · 保留旧值';
    };
    const hasVarRowUpdate = ledger.assets.some(shouldDisconnectRow);
    if (!hasVarRowUpdate && !hasConnMetaUpdate) return;
    const at = ctx.now();
    lease.write(() => {
      if (session.view().configured) return;
      const live = currentLedger(database, at, session.view());
      for (const a of live.assets.filter(shouldDisconnectRow)) {
        assetStatement(database, { ...a, status: '已断开 · 保留旧值', error: undefined })();
      }
      settingStatement(database, 'variational-status', {
        configured: false,
        lastSync: live.connections.variational.lastSync,
        error: null,
        scope: live.connections.variational.scope,
      })();
      if (commitSnapshot) snapshotNow(ctx, at);
    });
    return;
  }

  const startSession = session.current();
  const writeSharedError = (err: string, checkRevision: boolean) => {
    const at = ctx.now();
    lease.write(() => {
      const curView = session.view();
      if (!curView.configured) return;
      if (checkRevision && curView.revision !== startSession.revision) return;
      const live = currentLedger(database, at, curView);
      const row = live.assets.find(a => a.mode === 'variational');
      if (row) assetStatement(database, { ...row, status: '同步失败 · 保留旧值', error: err })();
      settingStatement(database, 'variational-status', {
        configured: true,
        lastSync: live.connections.variational.lastSync,
        error: err,
        scope: live.connections.variational.scope,
        sessionRevision: curView.revision,
      })();
      if (commitSnapshot) snapshotNow(ctx, at);
    });
  };

  const matches = ledger.assets.filter(a => a.mode === 'variational' || (a.mode === 'manual' && isVariationalProject(a.project)));
  if (matches.length > 1) {
    writeSharedError('已有多条交易所资产，请先合并重复记录', true);
    return;
  }
  if (!startSession.token) {
    const err = startSession.status === 'expired'
      ? 'Var 会话已过期，请更新 Var token 或等待自动续期；已保留上次数据'
      : VARIATIONAL_ERRORS.unauthorized;
    writeSharedError(err, true);
    return;
  }

  try {
    const result = await sources.syncVariational({ vrToken: startSession.token }, ctx.signal);
    if (ctx.signal?.aborted) return;
    session.report?.(startSession.revision, 'ready');
    const at = ctx.now(), syncedAt = iso(at);
    lease.write(() => {
      const curView = session.view();
      if (!curView.configured || curView.credentialVersion !== startView.credentialVersion) return;
      const live = currentLedger(database, at, curView);
      const currentMatches = live.assets.filter(a => a.mode === 'variational' || (a.mode === 'manual' && isVariationalProject(a.project)));
      if (currentMatches.length > 1) {
        const err = '已有多条交易所资产，请先合并重复记录';
        const row = live.assets.find(a => a.mode === 'variational');
        if (row) assetStatement(database, { ...row, status: '同步失败 · 保留旧值', error: err })();
        settingStatement(database, 'variational-status', {
          configured: true, lastSync: live.connections.variational.lastSync, error: err,
          scope: live.connections.variational.scope, sessionRevision: curView.revision,
        })();
        if (commitSnapshot) snapshotNow(ctx, at);
        return;
      }
      let target = currentMatches[0];
      if (!target) {
        const allocated = nextRowAllocation(live.assets);
        target = { id: allocated.id, project: 'var', kind: '资产', quantity: 0, price: 1, value: 0, cell: allocated.cell, mode: 'variational', updatedAt: '', status: '' };
      }
      const next: Asset = {
        ...withQuote(target, result),
        mode: 'variational',
        quantity: result.total,
        price: 1,
        value: result.total,
        details: result.details,
        updatedAt: result.updatedAt ?? syncedAt,
        status: DATED.variational.status,
        error: undefined,
      };
      upsertAsset(database, next)();
      settingStatement(database, 'variational-status', {
        configured: true,
        lastSync: syncedAt,
        error: null,
        scope: live.connections.variational.scope,
        sessionRevision: curView.revision,
      })();
      if (commitSnapshot) snapshotNow(ctx, at);
    });
  } catch (error) {
    // Shutdown cancellation must not mark a healthy shared session as failed or rejected.
    if (ctx.signal?.aborted) return;
    if (error instanceof Error && error.message === VARIATIONAL_ERRORS.unauthorized) {
      session.report?.(startSession.revision, 'rejected');
    }
    const { prefix, hidden } = DATED.variational;
    const err = prefix && error instanceof Error && error.message.startsWith(prefix) ? error.message : hidden;
    writeSharedError(err, true);
  }
}

export async function syncSharedVariational(ctx: SyncContext): Promise<void> {
  if (!ctx.variationalSession) return;
  const ledger = ledgerReader(ctx.database, ctx.now(), ctx.variationalSession);
  await syncSharedVariationalSource(ctx, ledger, true);
}

export async function markSharedVariationalDisconnected(ctx: SyncContext): Promise<void> {
  if (!ctx.variationalSession || ctx.variationalSession.view().configured) return;
  const ledger = ledgerReader(ctx.database, ctx.now(), ctx.variationalSession);
  await syncSharedVariationalSource(ctx, ledger, true);
}

function cleanupDisconnectedReusedSource(
  ctx: SyncContext,
  ledger: Ledger,
  exchange: 'gate' | 'hyperliquid' | 'bitget',
): void {
  const { database, lease } = ctx;
  const statusKey = `${exchange}-status`;
  const rawText = readStoredSetting(database, statusKey);
  let rawStatus: { configured?: unknown; error?: unknown; reuseRevision?: unknown } | null = null;
  if (rawText) {
    try { rawStatus = JSON.parse(rawText) as { configured?: unknown; error?: unknown; reuseRevision?: unknown }; }
    catch { rawStatus = null; }
  }
  const hasReuseMeta = Boolean(rawStatus && typeof rawStatus.reuseRevision === 'string' && rawStatus.reuseRevision);
  if (!hasReuseMeta) return;
  const shouldCleanRow = (row: Asset) => row.mode === exchange && (row.error !== undefined || row.status !== '已断开 · 保留旧值');
  const hasRowUpdate = ledger.assets.some(shouldCleanRow);
  const hasMetaUpdate = Boolean(rawStatus && (rawStatus.configured !== false || rawStatus.error !== null || hasReuseMeta));
  if (!hasRowUpdate && !hasMetaUpdate) return;
  const at = ctx.now();
  lease.write(() => {
    if (storedConnection(database, exchange)) return;
    const activeFb = exchange === 'gate'
      ? ctx.credentialFallback?.gate()
      : exchange === 'hyperliquid'
        ? ctx.credentialFallback?.hyperliquid()
        : (ctx.credentialFallback?.bitget?.() ?? null);
    if (activeFb) return;
    const live = currentLedger(database, at, ctx.variationalSession?.view(), ctx.credentialFallback);
    for (const a of live.assets.filter(shouldCleanRow)) {
      assetStatement(database, { ...a, status: '已断开 · 保留旧值', error: undefined })();
    }
    settingStatement(database, statusKey, {
      configured: false,
      lastSync: live.connections[exchange].lastSync,
      error: null,
      scope: exchange === 'bitget' ? BITGET_DEFAULT_SCOPE : live.connections[exchange].scope,
    })();
  });
}

async function syncReusedGateSource(ctx: SyncContext, ledger: Ledger): Promise<void> {
  const startFb = ctx.credentialFallback?.gate() ?? null;
  if (!startFb) {
    cleanupDisconnectedReusedSource(ctx, ledger, 'gate');
    return;
  }
  const { database, lease, sources } = ctx;
  const writeReusedError = (err: string) => {
    const at = ctx.now();
    lease.write(() => {
      if (storedConnection(database, 'gate')) return;
      const curFb = ctx.credentialFallback?.gate() ?? null;
      if (!curFb || curFb.revision !== startFb.revision) return;
      const live = currentLedger(database, at, ctx.variationalSession?.view(), ctx.credentialFallback);
      const row = live.assets.find(a => a.mode === 'gate');
      if (row) assetStatement(database, { ...row, status: '同步失败 · 保留旧值', error: err })();
      settingStatement(database, 'gate-status', {
        configured: true,
        lastSync: live.connections.gate.lastSync,
        error: err,
        scope: live.connections.gate.scope,
        reuseRevision: startFb.revision,
      })();
    });
  };
  const matches = ledger.assets.filter(a => a.mode === 'gate' || (a.mode === 'manual' && isGateProject(a.project)));
  if (matches.length > 1) {
    writeReusedError('已有多条交易所资产，请先合并重复记录');
    return;
  }
  try {
    const result = await sources.syncGate({ apiKey: startFb.apiKey, apiSecret: startFb.apiSecret });
    if (ctx.signal?.aborted) return;
    const at = ctx.now(), syncedAt = iso(at);
    lease.write(() => {
      if (storedConnection(database, 'gate')) return;
      const curFb = ctx.credentialFallback?.gate() ?? null;
      if (!curFb || curFb.revision !== startFb.revision) return;
      const live = currentLedger(database, at, ctx.variationalSession?.view(), ctx.credentialFallback);
      const currentMatches = live.assets.filter(a => a.mode === 'gate' || (a.mode === 'manual' && isGateProject(a.project)));
      if (currentMatches.length > 1) {
        const err = '已有多条交易所资产，请先合并重复记录';
        const row = live.assets.find(a => a.mode === 'gate');
        if (row) assetStatement(database, { ...row, status: '同步失败 · 保留旧值', error: err })();
        settingStatement(database, 'gate-status', {
          configured: true, lastSync: live.connections.gate.lastSync, error: err,
          scope: live.connections.gate.scope, reuseRevision: startFb.revision,
        })();
        return;
      }
      let target = currentMatches[0];
      if (!target) {
        const allocated = nextRowAllocation(live.assets);
        target = { id: allocated.id, project: 'gate', kind: '资产', quantity: 0, price: 1, value: 0, cell: allocated.cell, mode: 'gate', updatedAt: '', status: '' };
      }
      const next: Asset = {
        ...withQuote(target, result),
        mode: 'gate',
        quantity: result.total,
        price: 1,
        value: result.total,
        details: result.details,
        updatedAt: result.updatedAt ?? syncedAt,
        status: DATED.gate.status,
        error: undefined,
      };
      upsertAsset(database, next)();
      settingStatement(database, 'gate-status', {
        configured: true,
        lastSync: syncedAt,
        error: null,
        scope: live.connections.gate.scope,
        reuseRevision: startFb.revision,
      })();
    });
  } catch (error) {
    if (ctx.signal?.aborted) return;
    const { prefix, hidden } = DATED.gate;
    const err = prefix && error instanceof Error && error.message.startsWith(prefix) ? error.message : hidden;
    writeReusedError(err);
  }
}

async function syncReusedHyperliquidSource(
  ctx: SyncContext,
  ledger: Ledger,
  startFb: { walletAddress: string; revision: string } | null,
): Promise<'ok' | 'failed' | 'none'> {
  if (!startFb) {
    cleanupDisconnectedReusedSource(ctx, ledger, 'hyperliquid');
    return 'none';
  }
  const { database, lease, sources } = ctx;
  const walletHash = hashAddress(startFb.walletAddress);
  const writeReusedError = (err: string) => {
    const at = ctx.now();
    lease.write(() => {
      if (storedConnection(database, 'hyperliquid')) return;
      const curFb = ctx.credentialFallback?.hyperliquid() ?? null;
      if (!curFb || curFb.revision !== startFb.revision) return;
      const live = currentLedger(database, at, ctx.variationalSession?.view(), ctx.credentialFallback);
      const row = live.assets.find(a => a.mode === 'hyperliquid');
      if (row) assetStatement(database, { ...row, status: '同步失败 · 保留旧值', error: err })();
      settingStatement(database, 'hyperliquid-status', {
        configured: true,
        lastSync: live.connections.hyperliquid.lastSync,
        error: err,
        scope: live.connections.hyperliquid.scope,
        reuseRevision: startFb.revision,
      })();
    });
  };
  const matches = ledger.assets.filter(a => a.mode === 'hyperliquid' || (a.mode === 'manual' && isHyperliquidProject(a.project)));
  if (matches.length > 1) {
    writeReusedError('已有多条交易所资产，请先合并重复记录');
    return 'failed';
  }
  try {
    const result = await sources.syncHyperliquid({ walletAddress: startFb.walletAddress }, {});
    if (ctx.signal?.aborted) return 'failed';
    const at = ctx.now(), syncedAt = iso(at);
    let wrote = false;
    lease.write(() => {
      if (storedConnection(database, 'hyperliquid')) return;
      const curFb = ctx.credentialFallback?.hyperliquid() ?? null;
      if (!curFb || curFb.revision !== startFb.revision) return;
      const live = currentLedger(database, at, ctx.variationalSession?.view(), ctx.credentialFallback);
      const currentMatches = live.assets.filter(a => a.mode === 'hyperliquid' || (a.mode === 'manual' && isHyperliquidProject(a.project)));
      if (currentMatches.length > 1) {
        const err = '已有多条交易所资产，请先合并重复记录';
        const row = live.assets.find(a => a.mode === 'hyperliquid');
        if (row) assetStatement(database, { ...row, status: '同步失败 · 保留旧值', error: err })();
        settingStatement(database, 'hyperliquid-status', {
          configured: true, lastSync: live.connections.hyperliquid.lastSync, error: err,
          scope: live.connections.hyperliquid.scope, reuseRevision: startFb.revision,
        })();
        return;
      }
      let target = currentMatches[0];
      if (!target) {
        const allocated = nextRowAllocation(live.assets);
        target = { id: allocated.id, project: 'Hyperliquid', kind: '资产', quantity: 0, price: 1, value: 0, cell: allocated.cell, mode: 'hyperliquid', updatedAt: '', status: '' };
      }
      const next: Asset = {
        ...withQuote(target, result),
        mode: 'hyperliquid',
        quantity: result.total,
        price: 1,
        value: result.total,
        details: result.details,
        updatedAt: result.updatedAt ?? syncedAt,
        status: DATED.hyperliquid.status,
        error: undefined,
      };
      upsertAsset(database, next)();
      settingStatement(database, 'hyperliquid-status', {
        configured: true,
        lastSync: syncedAt,
        error: null,
        scope: live.connections.hyperliquid.scope,
        reuseRevision: startFb.revision,
      })();
      updateDedupIdentity(database, 'hyperliquid', { walletHash });
      wrote = true;
    });
    return wrote ? 'ok' : 'failed';
  } catch (error) {
    if (ctx.signal?.aborted) return 'failed';
    const { prefix, hidden } = DATED.hyperliquid;
    const err = prefix && error instanceof Error && error.message.startsWith(prefix) ? error.message : hidden;
    writeReusedError(err);
    return 'failed';
  }
}

async function syncReusedBitgetSource(ctx: SyncContext, ledger: Ledger): Promise<void> {
  const startFb = ctx.credentialFallback?.bitget?.() ?? null;
  if (!startFb) {
    cleanupDisconnectedReusedSource(ctx, ledger, 'bitget');
    return;
  }
  const { database, lease, sources, bitgetGuard } = ctx;
  const scopeText = bitgetScope(startFb.accountMode);
  const writeReusedError = (err: string) => {
    const at = ctx.now();
    lease.write(() => {
      if (storedConnection(database, 'bitget')) return;
      const curFb = ctx.credentialFallback?.bitget?.() ?? null;
      if (!curFb || curFb.revision !== startFb.revision) return;
      const live = currentLedger(database, at, ctx.variationalSession?.view(), ctx.credentialFallback);
      const row = live.assets.find(a => a.mode === 'bitget');
      if (row) assetStatement(database, { ...row, status: '同步失败 · 保留旧值', error: err })();
      settingStatement(database, 'bitget-status', {
        configured: true,
        accountMode: startFb.accountMode,
        lastSync: live.connections.bitget.lastSync,
        error: err,
        scope: scopeText,
        reuseRevision: startFb.revision,
      })();
    });
  };
  const matches = ledger.assets.filter(a => a.mode === 'bitget' || (a.mode === 'manual' && isBitgetProject(a.project)));
  if (matches.length > 1) {
    writeReusedError('已有多条交易所资产，请先合并重复记录');
    return;
  }
  const perm = bitgetGuard?.externalPermission(startFb.revision);
  const stop = new AbortController();
  const signal = anySignal([stop.signal, ctx.signal, perm?.signal]);
  try {
    const check = () => {
      signal.throwIfAborted();
      if (perm && !perm.current()) throw new Error(DATED.bitget.hidden);
      const curFb = ctx.credentialFallback?.bitget?.() ?? null;
      if (!curFb || curFb.revision !== startFb.revision || storedConnection(database, 'bitget')) {
        throw new Error(DATED.bitget.hidden);
      }
      const remaining = bitgetGuard?.throttleRemaining() ?? 0;
      if (remaining > 0) throw new BitgetReadThrottle(remaining);
    };
    check();
    const authCred: BitgetAuthCredential = {
      exchange: 'bitget',
      accountMode: startFb.accountMode,
      apiKey: startFb.apiKey,
      apiSecret: startFb.apiSecret,
      passphrase: startFb.passphrase,
      allowTradeKeyRead: true,
      ...(startFb.uid ? { expectedUid: startFb.uid } : {}),
    };
    const deniedFloor = () => Math.max(perm?.deniedAt ?? 0, bitgetGuard?.revocationTime(authCred) ?? 0);
    const result = await sources.syncBitget(authCred, {
      signal,
      deniedAt: deniedFloor(),
      check,
    });
    if (ctx.signal?.aborted || (perm && !perm.current()) || storedConnection(database, 'bitget')) return;
    const curFbBeforeWrite = ctx.credentialFallback?.bitget?.() ?? null;
    if (!curFbBeforeWrite || curFbBeforeWrite.revision !== startFb.revision) return;
    const latestDenied = deniedFloor();
    if (result.verifiedAt <= latestDenied) throw new Error(DATED.bitget.hidden);
    const at = ctx.now(), syncedAt = iso(at);
    lease.write(() => {
      if (storedConnection(database, 'bitget')) return;
      const curFb = ctx.credentialFallback?.bitget?.() ?? null;
      if (!curFb || curFb.revision !== startFb.revision) return;
      if ((perm && !perm.current()) || result.verifiedAt <= Math.max(latestDenied, perm?.deniedAt ?? 0)) return;
      const live = currentLedger(database, at, ctx.variationalSession?.view(), ctx.credentialFallback);
      const currentMatches = live.assets.filter(a => a.mode === 'bitget' || (a.mode === 'manual' && isBitgetProject(a.project)));
      if (currentMatches.length > 1) {
        const err = '已有多条交易所资产，请先合并重复记录';
        const row = live.assets.find(a => a.mode === 'bitget');
        if (row) assetStatement(database, { ...row, status: '同步失败 · 保留旧值', error: err })();
        settingStatement(database, 'bitget-status', {
          configured: true, accountMode: startFb.accountMode, lastSync: live.connections.bitget.lastSync,
          error: err, scope: scopeText, reuseRevision: startFb.revision,
        })();
        return;
      }
      let target = currentMatches[0];
      if (!target) {
        const allocated = nextRowAllocation(live.assets);
        target = { id: allocated.id, project: 'Bitget', kind: '资产', quantity: 0, price: 1, value: 0, cell: allocated.cell, mode: 'bitget', updatedAt: '', status: '' };
      }
      const next: Asset = {
        ...withQuote(target, result),
        mode: 'bitget',
        quantity: result.total,
        price: 1,
        value: result.total,
        details: result.details,
        updatedAt: result.updatedAt,
        status: DATED.bitget.status,
        error: undefined,
      };
      upsertAsset(database, next)();
      settingStatement(database, 'bitget-status', {
        configured: true,
        accountMode: startFb.accountMode,
        lastSync: syncedAt,
        error: null,
        scope: scopeText,
        reuseRevision: startFb.revision,
      })();
    });
  } catch (error) {
    bitgetGuard?.recordThrottle(error);
    const wasCurrent = !perm || perm.current();
    if (error instanceof PositionsPermissionError && wasCurrent) perm?.deny();
    if (ctx.signal?.aborted || !wasCurrent) return;
    const { prefix, hidden } = DATED.bitget;
    const err = prefix && error instanceof Error && error.message.startsWith(prefix) ? error.message : hidden;
    writeReusedError(err);
  } finally {
    stop.abort();
  }
}

/** 同步独立 Bitget 连接（兼容 v0.433.1 存量库无 mode='bitget' 行或已有手动 Bitget 行的原位升级，以及 L209 拒权/重置时钟校验）。 */
async function syncOwnBitgetSource(ctx: SyncContext, ledger: Ledger, row: Stored): Promise<void> {
  const { database, lease, sources, vault, bitgetGuard } = ctx;
  const revision = revisionOf(row.encrypted);
  const permission = storedConnection(database, 'bitget')?.encrypted === row.encrypted
    ? historyGeneration(() => database, 'bitget', revision, ctx.now)
    : null;
  const writeOwnError = (err: string, modeHint?: BitgetCredential['accountMode'], labelHint?: string) => {
    const at = ctx.now();
    lease.write(() => {
      if (storedConnection(database, 'bitget')?.encrypted !== row.encrypted) return;
      const live = currentLedger(database, at, ctx.variationalSession?.view(), ctx.credentialFallback);
      const existing = live.assets.find(a => a.mode === 'bitget');
      if (existing) assetStatement(database, { ...existing, status: '同步失败 · 保留旧值', error: err })();
      settingStatement(database, 'bitget-status', {
        ...live.connections.bitget,
        ...(modeHint ? { accountMode: modeHint, scope: bitgetScope(modeHint) } : {}),
        ...(labelHint ? { label: labelHint } : {}),
        configured: true,
        error: err,
      })();
    });
  };
  let credentials: BitgetCredential;
  try {
    const parsed = parseConnection(vault.unseal(row.encrypted, 'bitget'));
    if (parsed.exchange !== 'bitget') throw new Error(DATED.bitget.hidden);
    credentials = parsed;
  } catch {
    if (!ctx.signal?.aborted) writeOwnError(DATED.bitget.hidden);
    return;
  }
  const matches = ledger.assets.filter(a => a.mode === 'bitget' || (a.mode === 'manual' && isBitgetProject(a.project)));
  if (matches.length > 1) {
    writeOwnError('已有多条交易所资产，请先合并重复记录', credentials.accountMode, credentials.apiKey.slice(-4));
    return;
  }
  const stop = new AbortController();
  const signal = anySignal([stop.signal, ctx.signal, permission?.signal]);
  const deniedFloor = () => Math.max(permission?.deniedAt ?? 0, bitgetGuard?.revocationTime(credentials) ?? 0);
  const check = () => {
    signal.throwIfAborted();
    if (permission && !permission.current()) throw new Error(DATED.bitget.hidden);
    if (storedConnection(database, 'bitget')?.encrypted !== row.encrypted) throw new Error(DATED.bitget.hidden);
    const remaining = bitgetGuard?.throttleRemaining() ?? 0;
    if (remaining > 0) throw new BitgetReadThrottle(remaining);
  };
  try {
    check();
    const result = await sources.syncBitget(credentials, { signal, deniedAt: deniedFloor(), check });
    if (ctx.signal?.aborted || (permission && !permission.current()) || storedConnection(database, 'bitget')?.encrypted !== row.encrypted) return;
    const latestDenied = deniedFloor();
    if (result.verifiedAt <= latestDenied) {
      throw new Error(DATED.bitget.hidden);
    }
    const at = ctx.now(), syncedAt = iso(at);
    lease.write(() => {
      if (storedConnection(database, 'bitget')?.encrypted !== row.encrypted) return;
      if ((permission && !permission.current()) || result.verifiedAt <= Math.max(latestDenied, permission?.deniedAt ?? 0)) return;
      const live = currentLedger(database, at, ctx.variationalSession?.view(), ctx.credentialFallback);
      const currentMatches = live.assets.filter(a => a.mode === 'bitget' || (a.mode === 'manual' && isBitgetProject(a.project)));
      if (currentMatches.length > 1) {
        const err = '已有多条交易所资产，请先合并重复记录';
        const existing = live.assets.find(a => a.mode === 'bitget');
        if (existing) assetStatement(database, { ...existing, status: '同步失败 · 保留旧值', error: err })();
        settingStatement(database, 'bitget-status', {
          ...live.connections.bitget,
          configured: true, accountMode: credentials.accountMode, scope: bitgetScope(credentials.accountMode),
          label: credentials.apiKey.slice(-4), error: err,
        })();
        return;
      }
      let target = currentMatches[0];
      if (!target) {
        const allocated = nextRowAllocation(live.assets);
        target = { id: allocated.id, project: 'Bitget', kind: '资产', quantity: 0, price: 1, value: 0, cell: allocated.cell, mode: 'bitget', updatedAt: '', status: '' };
      }
      const next: Asset = {
        ...withQuote(target, result),
        mode: 'bitget',
        quantity: result.total,
        price: 1,
        value: result.total,
        details: result.details,
        updatedAt: result.updatedAt,
        status: DATED.bitget.status,
        error: undefined,
      };
      upsertAsset(database, next)();
      settingStatement(database, 'bitget-status', {
        configured: true,
        accountMode: credentials.accountMode,
        lastSync: syncedAt,
        error: null,
        scope: bitgetScope(credentials.accountMode),
        label: credentials.apiKey.slice(-4),
      })();
    });
  } catch (error) {
    bitgetGuard?.recordThrottle(error);
    const wasCurrent = !permission || permission.current();
    if (error instanceof PositionsPermissionError && wasCurrent && storedConnection(database, 'bitget')?.encrypted === row.encrypted) {
      permission?.deny(error);
    }
    if (ctx.signal?.aborted || !wasCurrent) return;
    const { prefix, hidden } = DATED.bitget;
    const err = prefix && error instanceof Error && error.message.startsWith(prefix) ? error.message : hidden;
    writeOwnError(err, credentials.accountMode, credentials.apiKey.slice(-4));
  } finally {
    stop.abort();
  }
}

/** The workbench's refresh(): false when it was skipped (an attempt less than 30 s ago). */
export async function refresh(ctx: SyncContext, refreshPositions?: () => Promise<void>): Promise<boolean> {
  if (ctx.signal?.aborted) return false;
  const { database, lease, sources, vault } = ctx;
  const ledger = ledgerReader(database, ctx.now(), ctx.variationalSession, ctx.credentialFallback);
  const last = database.prepare("SELECT value FROM settings WHERE key = 'last-attempt'").get<{ value: string }>();
  if (!ctx.bypassThrottle && last && ctx.now() - Number(last.value) < SYNC_THROTTLE_MS) return false;
  lease.write(() => saveSetting(database, 'last-attempt', String(ctx.now())));
  const stored = database.prepare('SELECT exchange,encrypted FROM connections').rows<Stored>();
  const gateConn = stored.find(item => item.exchange === 'gate');
  const bitgetConn = stored.find(item => item.exchange === 'bitget');
  const hlConn = stored.find(item => item.exchange === 'hyperliquid');
  const rhConn = stored.find(item => item.exchange === 'rh-lighter');
  const reusedHl = !hlConn ? (ctx.credentialFallback?.hyperliquid() ?? null) : null;
  const unsealWalletHash = (row: Stored | undefined, exchange: 'hyperliquid' | 'rh-lighter'): { status: 'none' } | { status: 'ok'; walletHash: string } | { status: 'error' } => {
    if (!row) return { status: 'none' };
    try {
      const cred = vault.unseal(row.encrypted, exchange) as { walletAddress?: unknown };
      return typeof cred?.walletAddress === 'string' && cred.walletAddress ? { status: 'ok', walletHash: hashAddress(cred.walletAddress) } : { status: 'error' };
    } catch {
      return { status: 'error' };
    }
  };
  const hlIdentity = hlConn
    ? unsealWalletHash(hlConn, 'hyperliquid')
    : reusedHl
      ? { status: 'ok' as const, walletHash: hashAddress(reusedHl.walletAddress) }
      : { status: 'none' as const };
  const hlRetainedAtStart = ledger.assets.some(asset => asset.mode === 'hyperliquid' && knownAssetValue(asset) !== null);
  const savedIdentitiesAtStart = readDedupIdentities(readStoredSetting(database, DEX_DEDUP_IDENTITIES_KEY));
  const hlRetainedMatchesReused = hlRetainedAtStart
    && reusedHl !== null
    && savedIdentitiesAtStart.hyperliquid?.walletHash === hashAddress(reusedHl.walletAddress);
  const waitReusedHlForDedup = !hlConn && reusedHl !== null && !hlRetainedMatchesReused;
  let resolveReusedHlRound: ((status: 'ok' | 'failed') => void) | null = null;
  const reusedHlRoundPromise: Promise<'ok' | 'failed'> = waitReusedHlForDedup
    ? new Promise<'ok' | 'failed'>(resolve => { resolveReusedHlRound = resolve; })
    : Promise.resolve('ok');
  const rhIdentity = unsealWalletHash(rhConn, 'rh-lighter');
  type RhRoundInfo =
    | { status: 'none' }
    | { status: 'decrypt_error' }
    | { status: 'ok'; walletHash: string; indices?: number[] }
    | { status: 'failed'; walletHash: string };
  let resolveRhRound: ((info: RhRoundInfo) => void) | null = null;
  const rhRoundPromise: Promise<RhRoundInfo> = rhIdentity.status === 'none'
    ? Promise.resolve({ status: 'none' })
    : rhIdentity.status === 'error'
      ? Promise.resolve({ status: 'decrypt_error' })
      : new Promise<RhRoundInfo>(resolve => { resolveRhRound = resolve; });

  // A source result is written only while its credential is still the one read here; the check shares the lease transaction.
  const sourceWrite = (row: Stored, statements: Run[]) => lease.write(() => {
    if (storedConnection(database, row.exchange)?.encrypted === row.encrypted) for (const run of statements) run();
  });
  /** Reads one source and writes its result, or its failure with the old values kept. */
  async function source(exchange: ConnectionExchange, read: (row: Stored, asset: Asset, permission: ReturnType<typeof historyGeneration> | null) => Promise<{ asset: Asset }>, failure: (error: unknown) => string, extraOnSuccess: Run[] = []): Promise<void> {
    const row = stored.find(item => item.exchange === exchange);
    if (!row) return;
    const revision = revisionOf(row.encrypted);
    const permission = (exchange === 'binance' || exchange === 'bybit' || exchange === 'okx' || exchange === 'gate' || exchange === 'bitget') && storedConnection(database, exchange)?.encrypted === row.encrypted
      ? historyGeneration(() => database, exchange, revision, ctx.now) : null;
    const asset = ledger.assets.find(a => a.mode === exchange);
    let outcome: { asset: Asset; at: number } | { error: string };
    try {
      if (!asset) throw new Error(exchange in DATED ? DATED[exchange as DatedSource].missing : '未找到交易所资产，请更新连接');
      outcome = { ...(await read(row, asset, permission)), at: ctx.now() };
    } catch (error) {
      if (ctx.signal?.aborted) return;
      if (error instanceof PositionsPermissionError && permission && storedConnection(database, exchange)?.encrypted === row.encrypted) permission.deny(error);
      outcome = { error: failure(error) };
    }
    if (ctx.signal?.aborted) return;
    const connection = ledger.connections[exchange];
    sourceWrite(row, 'error' in outcome
      ? [...(asset ? [assetStatement(database, { ...asset, status: '同步失败 · 保留旧值', error: outcome.error })] : []), settingStatement(database, exchange + '-status', { ...connection, error: outcome.error })]
      : [assetStatement(database, outcome.asset), settingStatement(database, exchange + '-status', { ...connection, lastSync: iso(outcome.at), error: null }), ...extraOnSuccess]);
  }
  const dated = (exchange: DatedSource, read: (credentials: never) => Promise<DatedRead>, extraOnSuccess: Run[] = []) => source(exchange, async (row, asset) => {
    const credentials = vault.unseal(row.encrypted, exchange) as never;
    const result = await read(credentials);
    return { asset: { ...withQuote(asset, result), quantity: result.total, price: 1, value: result.total, details: result.details, updatedAt: result.updatedAt, status: DATED[exchange].status, error: undefined } };
  }, error => {
    const { prefix, hidden } = DATED[exchange];
    if (prefix === null) return message(error, hidden);
    // Neither transport nor decryption exceptions may expose session material.
    return error instanceof Error && error.message.startsWith(prefix) ? error.message : hidden;
  }, extraOnSuccess);

  await settleIndependent([async () => {
    const [marketResult] = await Promise.allSettled([sources.quotes()]);
    if (ctx.signal?.aborted) return;
    const prices = marketResult.status === 'fulfilled' ? marketResult.value : undefined;
    const marketError = marketResult.status === 'rejected' ? message(marketResult.reason, '无法获取行情') : undefined;
    const virtual = ledger.assets.find(a => a.mode === 'market');
    if (virtual) {
      const next = prices ? refreshMarketAsset(virtual, prices.VIRTUAL!) : { ...virtual, status: '行情失败 · 保留旧值', error: marketError };
      lease.write(assetStatement(database, next));
    }
    const walletSync = (exchange: 'bybit' | 'binance') => source(exchange, async (row, asset) => {
      if (!prices) throw new Error(marketError);
      const c = vault.unseal(row.encrypted, row.exchange);
      const result = await (exchange === 'binance' ? sources.syncBinance(c as BinanceCredential, prices) : sources.syncBybit(c as BybitCredential, prices));
      return { asset: { ...asset, quantity: result.total, price: 1, value: result.total, details: result.details, updatedAt: result.updatedAt ?? iso(ctx.now()), status: '只读同步', error: undefined } };
    }, error => message(error, '同步暂时失败'));
    const asterSync = async () => {
      if (!ledger.asterAccounts.length) return;
      const refreshed = await mapConcurrent(ledger.asterAccounts, 3, async (account): Promise<AsterRefresh | null> => {
        const row = stored.find(r => r.exchange === asterKey(account.id));
        if (!row) return null;
        try {
          if (!prices) throw new Error(marketError);
          const credentials = vault.unseal(row.encrypted, row.exchange) as AsterCredential;
          const result = await sources.syncAster(credentials, prices), now = iso(ctx.now());
          return { id: account.id, credential: row.encrypted, patch: { walletAddress: credentials.walletAddress, value: result.total, details: result.details, lastSync: now, updatedAt: result.updatedAt ?? now, error: null } };
        } catch (error) { return { id: account.id, credential: row.encrypted, patch: { error: message(error, '同步暂时失败') } }; }
      });
      const asterRow = ledger.assets.find(a => a.mode === 'aster');
      if (!asterRow || ctx.signal?.aborted) return;
      // Rebuild from the current account list, not the one read at the start, so removed, added or re-keyed accounts keep their newer state.
      lease.write(() => {
        const saved = database.prepare("SELECT value FROM settings WHERE key = 'aster-accounts'").get<{ value: string }>()?.value;
        const keys = asterConnections(database);
        const row = database.prepare('SELECT data FROM assets WHERE id = ?').bind(asterRow.id).get<{ data: string }>();
        if (!row) return;
        const parsed = JSON.parse(row.data) as Asset, asset = { ...parsed, value: knownAssetValue(parsed) };
        const current = readAsterAccounts(saved, keys.map(k => k.exchange), asset, ledger.connections.aster);
        const accounts = mergeAsterRefresh(current, refreshed.filter(r => r !== null), new Map(keys.map(k => [k.exchange, k.encrypted])));
        for (const run of asterStatements(database, accounts, asset, ctx.now())) run();
      });
    };
    const completed = await Promise.allSettled([walletSync('bybit'), walletSync('binance'), asterSync()]);
    for (const result of completed) if (result.status === 'rejected') throw result.reason;
  },
  () => dated('okx', c => sources.syncOkx(c)),
  () => gateConn ? dated('gate', c => sources.syncGate(c)) : syncReusedGateSource(ctx, ledger),
  () => bitgetConn ? syncOwnBitgetSource(ctx, ledger, bitgetConn) : syncReusedBitgetSource(ctx, ledger),
  () => ctx.variationalSession ? syncSharedVariationalSource(ctx, ledger, false) : dated('variational', c => sources.syncVariational(c, ctx.signal)),
  async () => {
    if (hlConn) {
      await dated('hyperliquid', c => sources.syncHyperliquid(c, {}), hlIdentity.status === 'ok' ? [() => updateDedupIdentity(database, 'hyperliquid', { walletHash: hlIdentity.walletHash })] : []);
      return;
    }
    let res: 'ok' | 'failed' | 'none' = 'failed';
    try {
      res = await syncReusedHyperliquidSource(ctx, ledger, reusedHl);
    } finally {
      resolveReusedHlRound?.(res === 'ok' ? 'ok' : 'failed');
    }
  },
  async () => {
    if (rhIdentity.status !== 'ok') {
      await dated('rh-lighter', c => sources.syncRhLighter(c));
      return;
    }
    let outcome: RhRoundInfo = { status: 'failed', walletHash: rhIdentity.walletHash };
    let indexHashes: string[] | undefined;
    try {
      await source('rh-lighter', async (row, asset) => {
        const credentials = vault.unseal(row.encrypted, 'rh-lighter') as RhLighterCredential;
        const result = await sources.syncRhLighter(credentials);
        let indices: number[] | undefined;
        if (ctx.dexAccounts && sources.rhLighterAccountIndices) {
          try { indices = await sources.rhLighterAccountIndices(credentials); } catch { indices = undefined; }
        }
        if (indices) indexHashes = indices.map(hashRhIndex);
        outcome = { status: 'ok', walletHash: rhIdentity.walletHash, ...(indices ? { indices } : {}) };
        return { asset: { ...withQuote(asset, result), quantity: result.total, price: 1, value: result.total, details: result.details, updatedAt: result.updatedAt, status: DATED['rh-lighter'].status, error: undefined } };
      }, error => {
        const { prefix, hidden } = DATED['rh-lighter'];
        return prefix && error instanceof Error && error.message.startsWith(prefix) ? error.message : hidden;
      }, [() => updateDedupIdentity(database, 'rh-lighter', { walletHash: rhIdentity.walletHash, ...(indexHashes ? { indexHashes } : {}) })]);
    } finally {
      resolveRhRound?.(outcome);
    }
  },
  async () => {
    if (!ctx.dexAccounts) {
      if (ctx.dexSpreadInactive) {
        lease.write(() => {
          const prevState = readDexSpreadState(readStoredSetting(database, DEX_SPREAD_ACCOUNTS_KEY));
          const rows = database.prepare('SELECT data FROM assets').rows<{ data: string }>();
          const existing = rows.map(row => JSON.parse(row.data) as Asset).find(asset => asset.mode === 'dex-spread');
          if (prevState.accounts.length || prevState.deduped.length) {
            saveSetting(database, DEX_SPREAD_ACCOUNTS_KEY, { accounts: [], deduped: [] } satisfies DexSpreadStoredState);
          }
          if (existing) database.prepare('DELETE FROM assets WHERE id = ?').bind(existing.id).run();
        });
      }
      return;
    }
    const safeDexServiceError = (error: unknown): string => {
      if (error instanceof Error && error.message.startsWith('DEX 价差')) return error.message.slice(0, 200);
      return '无法连接 DEX 价差服务，已保留上次数据';
    };
    const safeProblem = (text: string): string => text.replace(/(?:0x[0-9a-fA-F]{40,}|\b[0-9a-fA-F]{40,}\b)/g, '（已隐去）').slice(0, 200);
    const safeVenueError = (venue: DexVenue, error: unknown): string => {
      const prefix = venue === 'lighter' ? 'Lighter 主网 ' : venue === 'rh' ? 'Lighter RH ' : 'Hyperliquid ';
      const fallback = `${DEX_SPREAD_VENUE_NAMES[venue]} 同步失败，请稍后重试；已保留上次数据`;
      return error instanceof Error && error.message.startsWith(prefix) ? error.message.slice(0, 200) : fallback;
    };
    let dexState: DexAccountsState;
    try {
      dexState = await ctx.dexAccounts(ctx.signal);
    } catch (error) {
      if (ctx.signal?.aborted) return;
      const reason = safeDexServiceError(error);
      lease.write(() => {
        const rows = database.prepare('SELECT data FROM assets').rows<{ data: string }>();
        const existing = rows.map(row => JSON.parse(row.data) as Asset).find(asset => asset.mode === 'dex-spread');
        if (existing) assetStatement(database, { ...existing, status: '同步失败 · 保留旧值', error: reason })();
      });
      return;
    }
    if (ctx.signal?.aborted) return;
    if (dexState.problem !== null) {
      const reason = safeProblem(dexState.problem);
      lease.write(() => {
        const rows = database.prepare('SELECT data FROM assets').rows<{ data: string }>();
        const existing = rows.map(row => JSON.parse(row.data) as Asset).find(asset => asset.mode === 'dex-spread');
        if (existing) assetStatement(database, { ...existing, status: '同步失败 · 保留旧值', error: reason })();
      });
      return;
    }

    const hlRetained = ledger.assets.some(asset => asset.mode === 'hyperliquid' && knownAssetValue(asset) !== null);
    const rhRetained = ledger.assets.some(asset => asset.mode === 'rh-lighter' && knownAssetValue(asset) !== null);
    const prevState = readDexSpreadState(readStoredSetting(database, DEX_SPREAD_ACCOUNTS_KEY));
    const savedIdentities = readDedupIdentities(readStoredSetting(database, DEX_DEDUP_IDENTITIES_KEY));
    // 复用 Hyperliquid 且账本尚无历史估值行时，须等待本轮复用同步结果；首次失败时不从 dex-spread 剔除同地址估值（防止静默蒸发）
    const reusedHlStatus = waitReusedHlForDedup ? await reusedHlRoundPromise : 'ok';
    const hlDedup = hlIdentity.status === 'error'
      ? { kind: 'error' as const, reason: '无法核对与 Hyperliquid 连接是否重复' }
      : hlIdentity.status === 'ok' && (!waitReusedHlForDedup || reusedHlStatus === 'ok')
        ? { kind: 'active' as const, walletHash: hlIdentity.walletHash }
        : hlRetained && savedIdentities.hyperliquid?.walletHash
          ? { kind: 'retained' as const, walletHash: savedIdentities.hyperliquid.walletHash }
          : { kind: 'none' as const };

    type VenueOutcome =
      | { kind: 'none' }
      | { kind: 'deduped'; venue: DexVenue; discoveredRhIndexHash?: string }
      | { kind: 'keep'; record: DexSpreadStoredAccount };

    const lighterTask = async (): Promise<VenueOutcome> => {
      const entry = dexState.accounts.lighter;
      if (!entry) return { kind: 'none' };
      const accountHash = hashLighterIndex(entry.accountIndex);
      const prev = prevState.accounts.find(item => item.venue === 'lighter' && item.accountHash === accountHash);
      try {
        if (!sources.syncLighterAccount) throw new Error('missing source');
        const res = await sources.syncLighterAccount(entry.accountIndex);
        return { kind: 'keep', record: { venue: 'lighter', accountHash, value: res.total, details: res.details, updatedAt: res.updatedAt, error: null } };
      } catch (error) {
        const err = safeVenueError('lighter', error);
        return { kind: 'keep', record: prev ? { ...prev, error: err } : { venue: 'lighter', accountHash, value: null, details: [], updatedAt: '', error: err } };
      }
    };

    const syncHyperliquidDexVenue = async (venue: 'entropy' | 'xyz' | 'entropy_scalp', entry: { address: string } | undefined): Promise<VenueOutcome> => {
      if (!entry) return { kind: 'none' };
      const accountHash = hashAddress(entry.address);
      const prev = prevState.accounts.find(item => item.venue === venue && item.accountHash === accountHash);
      if (hlDedup.kind === 'error') {
        return { kind: 'keep', record: { venue, accountHash, value: null, details: [], updatedAt: '', error: hlDedup.reason } };
      }
      if ((hlDedup.kind === 'active' || hlDedup.kind === 'retained') && accountHash === hlDedup.walletHash) {
        return { kind: 'deduped', venue };
      }
      if ((venue === 'entropy_scalp' || venue === 'xyz') && dexState.accounts.entropy && hashAddress(dexState.accounts.entropy.address) === accountHash) {
        return { kind: 'deduped', venue };
      }
      if (venue === 'entropy_scalp' && dexState.accounts.xyz && hashAddress(dexState.accounts.xyz.address) === accountHash) {
        return { kind: 'deduped', venue };
      }
      try {
        const res = await sources.syncHyperliquid({ walletAddress: entry.address }, {});
        return { kind: 'keep', record: { venue, accountHash, value: res.total, details: res.details, updatedAt: res.updatedAt, error: null } };
      } catch (error) {
        const err = safeVenueError(venue, error);
        return { kind: 'keep', record: prev ? { ...prev, error: err } : { venue, accountHash, value: null, details: [], updatedAt: '', error: err } };
      }
    };

    let rhDedupInfo: { kind: 'none' } | { kind: 'error' } | { kind: 'known'; walletHash: string; indexHashes?: string[] } = { kind: 'none' };
    const rhTask = async (): Promise<VenueOutcome> => {
      const rhInfo = await rhRoundPromise;
      if (rhInfo.status === 'decrypt_error') {
        rhDedupInfo = { kind: 'error' };
      } else if (rhInfo.status === 'ok') {
        const indexHashes = rhInfo.indices
          ? rhInfo.indices.map(hashRhIndex)
          : savedIdentities['rh-lighter']?.walletHash === rhInfo.walletHash
            ? savedIdentities['rh-lighter'].indexHashes
            : undefined;
        rhDedupInfo = { kind: 'known', walletHash: rhInfo.walletHash, ...(indexHashes ? { indexHashes } : {}) };
      } else if (rhInfo.status === 'failed') {
        const indexHashes = savedIdentities['rh-lighter']?.walletHash === rhInfo.walletHash
          ? savedIdentities['rh-lighter'].indexHashes
          : undefined;
        rhDedupInfo = { kind: 'known', walletHash: rhInfo.walletHash, ...(indexHashes ? { indexHashes } : {}) };
      } else if (rhRetained && savedIdentities['rh-lighter']) {
        rhDedupInfo = {
          kind: 'known',
          walletHash: savedIdentities['rh-lighter'].walletHash,
          ...(savedIdentities['rh-lighter'].indexHashes ? { indexHashes: savedIdentities['rh-lighter'].indexHashes } : {}),
        };
      }

      const entry = dexState.accounts.rh;
      if (!entry) return { kind: 'none' };
      const accountHash = hashRhIndex(entry.accountIndex);
      const prev = prevState.accounts.find(item => item.venue === 'rh' && item.accountHash === accountHash);
      if (rhDedupInfo.kind === 'error') {
        return { kind: 'keep', record: { venue: 'rh', accountHash, value: null, details: [], updatedAt: '', error: '无法核对与 Lighter RH 连接是否重复' } };
      }
      if (rhDedupInfo.kind === 'known' && rhDedupInfo.indexHashes?.includes(accountHash)) {
        return { kind: 'deduped', venue: 'rh' };
      }
      try {
        if (!sources.syncRhLighterAccount) throw new Error('missing source');
        const res = await sources.syncRhLighterAccount(entry.accountIndex);
        const l1Hash = hashAddress(res.l1Address);
        if (rhDedupInfo.kind === 'known' && l1Hash === rhDedupInfo.walletHash) {
          return { kind: 'deduped', venue: 'rh', discoveredRhIndexHash: accountHash };
        }
        return { kind: 'keep', record: { venue: 'rh', accountHash, l1Hash, value: res.total, details: res.details, updatedAt: res.updatedAt, error: null } };
      } catch (error) {
        if (rhDedupInfo.kind === 'known' && prev?.l1Hash === rhDedupInfo.walletHash) {
          return { kind: 'deduped', venue: 'rh' };
        }
        const err = safeVenueError('rh', error);
        return { kind: 'keep', record: prev ? { ...prev, error: err } : { venue: 'rh', accountHash, value: null, details: [], updatedAt: '', error: err } };
      }
    };

    const [lighterOut, rhOut, entropyOut, xyzOut, entropyScalpOut] = await Promise.all([
      lighterTask(),
      rhTask(),
      syncHyperliquidDexVenue('entropy', dexState.accounts.entropy),
      syncHyperliquidDexVenue('xyz', dexState.accounts.xyz),
      syncHyperliquidDexVenue('entropy_scalp', dexState.accounts.entropy_scalp),
    ]);
    const hlEncryptedAtStart = hlConn?.encrypted ?? null;
    const hlFallbackRevAtStart = reusedHl?.revision ?? null;
    const rhEncryptedAtStart = rhConn?.encrypted ?? null;
    if (ctx.signal?.aborted) return;
    lease.write(() => {
      const currentHl = storedConnection(database, 'hyperliquid')?.encrypted ?? null;
      const currentHlFallbackRev = currentHl ? null : (ctx.credentialFallback?.hyperliquid()?.revision ?? null);
      const currentRh = storedConnection(database, 'rh-lighter')?.encrypted ?? null;
      if (currentHl !== hlEncryptedAtStart || currentHlFallbackRev !== hlFallbackRevAtStart || currentRh !== rhEncryptedAtStart) return;
      if (hlDedup.kind === 'active') updateDedupIdentity(database, 'hyperliquid', { walletHash: hlDedup.walletHash });
      else if (hlDedup.kind === 'none') updateDedupIdentity(database, 'hyperliquid', undefined);
      if (rhDedupInfo.kind === 'known') {
        const discovered = rhOut.kind === 'deduped' && rhOut.discoveredRhIndexHash ? [rhOut.discoveredRhIndexHash] : [];
        const merged = rhDedupInfo.indexHashes || discovered.length
          ? [...(rhDedupInfo.indexHashes ?? []), ...discovered]
          : undefined;
        updateDedupIdentity(database, 'rh-lighter', { walletHash: rhDedupInfo.walletHash, ...(merged ? { indexHashes: merged } : {}) });
      } else if (rhDedupInfo.kind === 'none') {
        updateDedupIdentity(database, 'rh-lighter', undefined);
      }
      const outcomes = [lighterOut, rhOut, entropyOut, xyzOut, entropyScalpOut];
      const nextState: DexSpreadStoredState = {
        accounts: outcomes.flatMap(item => item.kind === 'keep' ? [item.record] : []),
        deduped: outcomes.flatMap(item => item.kind === 'deduped' ? [item.venue] : []),
      };
      saveSetting(database, DEX_SPREAD_ACCOUNTS_KEY, nextState);
      const assets = database.prepare('SELECT data FROM assets').rows<{ data: string }>().map(row => JSON.parse(row.data) as Asset);
      const existing = assets.find(asset => asset.mode === 'dex-spread');
      const nextAsset = aggregateDexSpread(nextState, existing, () => nextRowAllocation(assets), iso(ctx.now()));
      if (nextAsset === null) {
        if (existing) database.prepare('DELETE FROM assets WHERE id = ?').bind(existing.id).run();
      } else {
        upsertAsset(database, nextAsset)();
      }
    });
  },
  () => evmSync(ctx, stored),
  async () => syncEvmCapRewards(ctx),
  async () => {
    // A failed position read must not keep successful balance updates from being snapshotted.
    try { await refreshPositions?.(); } catch { /* peek records whatever is still available */ }
  },
  async () => {
    const [fxResult] = await Promise.allSettled([sources.yuanQuote(ctx.now())]);
    if (ctx.signal?.aborted) return;
    if (fxResult.status === 'fulfilled') lease.write(() => { saveSetting(database, 'fx', String(fxResult.value.rate)); saveSetting(database, 'fx-status', fxResult.value.status); });
    else lease.write(() => saveSetting(database, 'fx-status', { ...ledger.fxStatus, error: '人民币汇率更新失败，保留上次汇率' }));
  }]);
  if (ctx.signal?.aborted) return false;
  const at = ctx.now();
  lease.write(() => snapshotNow(ctx, at));
  return true;
}
