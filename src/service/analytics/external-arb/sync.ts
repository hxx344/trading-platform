// 外部与链上套利单飞同步协调器与观察地址管理（docs/analytics.md）：
// - GET 仅读本地 SQLite；模块运行循环和 POST /sync 共用后台任务
// - 全局单飞锁 + 15s 手动冷却 + 90s 总预算（anySignal，L206）；close() 立即中止在途请求
// - 严守自动化钱包地址隔离：拒绝将平台热钱包/金库地址加入手动观察列表，自动发现同步剔除
import { join } from 'node:path';
import { anySignal } from '../../../any-signal.mjs';
import { ContractError } from '../../../contracts.ts';
import type { RunContext } from '../../../executor-module.ts';
import { boundedLocalRead, errorSummary, sanitizeNote, windowBounds, type StrategyAttributionRow } from '../types.ts';
import { buildExternalArbReport } from './attribution.ts';
import { syncBinanceExternalArb } from './binance-sync.ts';
import { syncEthereumAddress } from './ethereum-sync.ts';
import { syncHyperliquidAddress } from './hyperliquid-sync.ts';
import { syncLighterAddress } from './lighter-sync.ts';
import { syncVariationalSettlementPool } from './variational-pool-sync.ts';
import { ALL_SOURCES, AutoSyncSchedule, recordStreamFailures, type SyncSource } from './schedule.ts';
import { addressHash, ExternalArbStore } from './store.ts';
import { queueHistoryStart } from './time-windows.ts';
import {
  EXTERNAL_ARB_DB_FILE,
  EXTERNAL_ARB_LOOKBACK_OPTIONS,
  isExternalArbLookbackDays,
  isExternalArbScope,
  maskEvmAddress,
  normalizeEvmAddress,
  type AssetExternalArbSources,
  type DiscoveredSourceView,
  type ExternalArbDedupKeys,
  type ExternalArbLookbackDays,
  type ExternalArbOverviewBadge,
  type ExternalArbRange,
  type ExternalArbReport,
  type ExternalArbScope,
  type ExternalArbStrategy,
  type WatchWalletView,
} from './types.ts';

const MANUAL_COOLDOWN_MS = 15_000;
const SYNC_DEADLINE_MS = 90_000;

export interface ExternalArbCoordinatorOptions {
  dataDir?: string;
  dbPath?: string;
  now?: () => number;
  fetcher?: typeof fetch;
  spacingMs?: number;
  etherscanApiKey?: string;
  readAssetSources?: (() => Promise<AssetExternalArbSources>) | null;
  readAutomatedDedupKeys?: (() => ExternalArbDedupKeys) | null;
  getEthPriceUsd?: (() => number | null) | null;
  configHyperliquidAddresses?: readonly string[] | (() => readonly string[]);
  onBinancePermissionDenied?: (rev: string, error: unknown) => void;
}

export interface TriggerSyncRequest {
  scope?: 'all' | ExternalArbStrategy;
  lookbackDays?: ExternalArbLookbackDays;
}

export interface ExternalArbCoordinator {
  run(context: RunContext): Promise<void>;
  beginStop(): void;
  isAvailable(): boolean;
  isRunning(): boolean;
  readReport(range: ExternalArbRange, asOf?: number): Promise<{
    report: ExternalArbReport;
    antRow: StrategyAttributionRow;
    apyxOnchainRow: StrategyAttributionRow;
    badge: ExternalArbOverviewBadge;
  }>;
  triggerSync(req?: TriggerSyncRequest): Promise<{
    started: true;
    scope: 'all' | ExternalArbStrategy;
    lookbackDays: ExternalArbLookbackDays;
    startedAt: number;
  }>;
  waitForIdle?(): Promise<void>;
  addWatchWallet(body: unknown): WatchWalletView;
  updateWatchWallet(body: unknown): WatchWalletView;
  deleteWatchWallet(body: unknown): Promise<{ deleted: true; id: string }>;
  drainClose(): Promise<void>;
  close(): void;
}

const EMPTY_DEDUP: ExternalArbDedupKeys = {
  walletAddresses: new Set(),
  txHashes: new Set(),
  binanceOrderIds: new Set(),
};

const EMPTY_ASSET_SOURCES: AssetExternalArbSources = {
  evmWallets: [],
  hyperliquidAddresses: [],
  lighterAddresses: [],
  binance: null,
};

export function createExternalArbCoordinator(opts: ExternalArbCoordinatorOptions): ExternalArbCoordinator {
  const now = opts.now ?? Date.now;
  const fetcher = opts.fetcher ?? fetch;
  const etherscanApiKey = opts.etherscanApiKey ?? process.env.ANALYTICS_ETHERSCAN_API_KEY;

  let store: ExternalArbStore | null = null;
  let storeError: string | null = null;
  const resolvedPath = opts.dbPath ?? (opts.dataDir ? join(opts.dataDir, EXTERNAL_ARB_DB_FILE) : null);

  if (resolvedPath) {
    try {
      store = new ExternalArbStore(resolvedPath);
    } catch (error) {
      storeError = `外部套利隔离库初始化失败（仅降级外部套利分析，不影响原有模块）：${errorSummary(error)}`;
      store = null;
    }
  } else {
    storeError = '未配置数据目录，外部套利隔离账本未启用';
  }

  let closed = false;
  let inFlight: Promise<Map<SyncSource, number>> | null = null;
  let closingPromise: Promise<void> | null = null;
  let lastRunAt: number | null = null;
  let globalCooldownUntil = 0;
  const shutdownAbort = new AbortController();
  const schedule = new AutoSyncSchedule();
  const firstAddress = new Map<SyncSource, number>();
  const rotate = (source: SyncSource, targets: Set<string>) => {
    const addresses = [...targets];
    if (addresses.length < 2) return addresses;
    const index = (firstAddress.get(source) ?? 0) % addresses.length;
    firstAddress.set(source, index + 1);
    return [...addresses.slice(index), ...addresses.slice(0, index)];
  };
  let stopStrcWatch: (() => void) | undefined;
  const beginStop = () => {
    stopStrcWatch?.();
    shutdownAbort.abort(new Error('analytics_closed'));
  };

  const readDedupKeys = (): ExternalArbDedupKeys => {
    try {
      return opts.readAutomatedDedupKeys?.() ?? EMPTY_DEDUP;
    } catch {
      return { ...EMPTY_DEDUP, missingOrderEvidence: true };
    }
  };

  const readAssetSourcesSafe = async (): Promise<{ sources: AssetExternalArbSources; ok: boolean }> => {
    if (!opts.readAssetSources) return { sources: EMPTY_ASSET_SOURCES, ok: true };
    try {
      const sources = await opts.readAssetSources();
      if (!closed && store) {
        stopStrcWatch?.();
        stopStrcWatch = sources.binance?.onStrcDenied?.(at => {
          try { store?.invalidateStrc(at); } catch { /* 不能让分析库故障阻断资产侧的拒权清理。 */ }
        });
      }
      return { sources, ok: true };
    } catch {
      return { sources: EMPTY_ASSET_SOURCES, ok: false };
    }
  };

  const readAssetSourcesStrict = async (): Promise<AssetExternalArbSources> => {
    if (!opts.readAssetSources) return EMPTY_ASSET_SOURCES;
    try {
      return await opts.readAssetSources();
    } catch (error) {
      throw new ContractError(
        503,
        'asset_sources_unavailable',
        `资产自动发现源当前不可用，无法安全核验共享缓存边界：${errorSummary(error)}`,
      );
    }
  };

  const buildDiscoveredViews = (
    assetSources: AssetExternalArbSources,
    automatedWallets: ReadonlySet<string>,
  ): DiscoveredSourceView[] => {
    const out: DiscoveredSourceView[] = [];
    const seen = new Set<string>();

    const pushAddr = (
      kind: DiscoveredSourceView['kind'],
      label: string,
      addr: string,
      scopes: string[],
    ) => {
      const norm = normalizeEvmAddress(addr);
      if (!norm || automatedWallets.has(norm)) return;
      const key = `${kind}:${norm}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({
        kind,
        label: sanitizeNote(label, 40) || '资产源',
        maskedRef: maskEvmAddress(norm),
        scopes,
        ready: true,
      });
    };

    for (const w of assetSources.evmWallets) {
      pushAddr('asset-evm', w.label || '资产 EVM 钱包', w.address, ['evm']);
    }
    for (const w of assetSources.hyperliquidAddresses) {
      pushAddr('asset-hyperliquid', w.label || '资产 Hyperliquid 账户', w.address, ['hyperliquid']);
    }
    for (const w of assetSources.lighterAddresses) {
      pushAddr('asset-lighter', w.label || '资产 Lighter 账户', w.address, ['lighter']);
    }
    const configHlAddrs = typeof opts.configHyperliquidAddresses === 'function'
      ? opts.configHyperliquidAddresses()
      : (opts.configHyperliquidAddresses ?? []);
    for (const addr of configHlAddrs) {
      pushAddr('config-hyperliquid', '配置 Hyperliquid 账户', addr, ['hyperliquid']);
    }
    if (assetSources.binance) {
      out.push({
        kind: 'asset-binance',
        label: '资产 Binance 只读合约连接',
        maskedRef: 'asset:binance',
        scopes: ['binance'],
        ready: true,
      });
    }
    return out;
  };

  const collectTargetAddresses = (
    assetSources: AssetExternalArbSources,
    automatedWallets: ReadonlySet<string>,
  ): {
    evm: Set<string>;
    hyperliquid: Set<string>;
    lighter: Set<string>;
  } => {
    const evm = new Set<string>();
    const hyperliquid = new Set<string>();
    const lighter = new Set<string>();

    const addIfSafe = (set: Set<string>, raw: string) => {
      const norm = normalizeEvmAddress(raw);
      if (norm && !automatedWallets.has(norm)) set.add(norm);
    };

    for (const w of assetSources.evmWallets) addIfSafe(evm, w.address);
    for (const w of assetSources.hyperliquidAddresses) addIfSafe(hyperliquid, w.address);
    for (const w of assetSources.lighterAddresses) addIfSafe(lighter, w.address);
    const configHlAddrs = typeof opts.configHyperliquidAddresses === 'function'
      ? opts.configHyperliquidAddresses()
      : (opts.configHyperliquidAddresses ?? []);
    for (const addr of configHlAddrs) addIfSafe(hyperliquid, addr);

    if (store) {
      for (const w of store.listWatchWalletsInternal()) {
        if (!w.enabled || automatedWallets.has(w.address)) continue;
        if (w.scopes.includes('evm')) evm.add(w.address);
        if (w.scopes.includes('hyperliquid')) hyperliquid.add(w.address);
        if (w.scopes.includes('lighter')) lighter.add(w.address);
      }
    }
    return { evm, hyperliquid, lighter };
  };

  const requireStore = (): ExternalArbStore => {
    if (closed || shutdownAbort.signal.aborted || !store) {
      throw new ContractError(503, 'external_arb_unavailable', storeError ?? '外部套利隔离账本不可用');
    }
    return store;
  };

  const runSyncJob = async (
    scope: 'all' | ExternalArbStrategy,
    lookbackDays: ExternalArbLookbackDays,
    signal: AbortSignal,
    due: ReadonlySet<SyncSource>,
    started: number,
  ): Promise<Map<SyncSource, number>> => {
    const db = requireStore();
    const failed = new Map<SyncSource, number>();
    const { sources: assetSources, ok: assetSourcesOk } = await boundedLocalRead(readAssetSourcesSafe, 5_000, signal);
    if (signal.aborted || closed) return failed;
    if (!assetSourcesOk) for (const source of due) failed.set(source, 0);
    // 无法核验自动化钱包时不向外部接口发送可能属于平台的地址。
    const dedupKeys = opts.readAutomatedDedupKeys?.() ?? EMPTY_DEDUP;

    const targets = collectTargetAddresses(assetSources, dedupKeys.walletAddresses);
    // 手动回补与同一时段的报表共用左界，避免当天早于同步时刻的首日流水始终缺失。
    const lookbackStartMs = Math.max(0, windowBounds(`${lookbackDays}d`, now()).windowStartMs ?? 0);
    const strategies = new Set<ExternalArbStrategy>(
      scope === 'all' ? ['ant-arb', 'apyx-onchain-arb'] : [scope],
    );

    // 自动轮次默认只看 180 天。更早的手动目标在外部请求前登记，覆盖首批限流及未轮到的流。
    if (lookbackDays > 180) {
      for (const address of targets.hyperliquid) {
        const walletHash = addressHash(address);
        for (const kind of ['fills', 'twap', 'funding']) {
          queueHistoryStart(db, `hl:${kind}:${walletHash}`, lookbackStartMs, {
            walletHash, accountRef: maskEvmAddress(address), strategy: 'shared', venue: 'hyperliquid',
          });
        }
      }
      if (strategies.has('apyx-onchain-arb')) for (const address of targets.evm) {
        const walletHash = addressHash(address);
        queueHistoryStart(db, `eth:mainnet:${walletHash}`, lookbackStartMs, {
          walletHash, accountRef: maskEvmAddress(address), strategy: 'apyx-onchain-arb', venue: 'ethereum',
        });
      }
      if (strategies.has('ant-arb')) for (const address of targets.lighter) {
        const walletHash = addressHash(address);
        queueHistoryStart(db, `rh-lighter:account:${walletHash}`, lookbackStartMs, {
          walletHash, accountRef: maskEvmAddress(address), strategy: 'shared', venue: 'rh-lighter',
        });
      }
      const bn = assetSources.binance;
      if (bn) for (const stream of db.listCursors()) {
        if (stream.venue === 'binance' && stream.credentialRev === bn.revision && stream.cursorMs > 0
            && stream.strategy !== 'shared' && strategies.has(stream.strategy)
            && stream.status !== 'idle' && stream.status !== 'permission_denied') {
          queueHistoryStart(db, stream.streamKey, lookbackStartMs);
        }
      }
    }
    const tasks: Array<Promise<void>> = [];
    const collect = (source: SyncSource, work: () => Promise<void>) => {
      if (!due.has(source)) return;
      tasks.push(work().then(() => {
        if (signal.aborted) failed.set(source, 0);
      }, () => { failed.set(source, 0); }));
    };

    // 1. Hyperliquid（ANT 与 STRC 均可能存在）
    collect('hyperliquid', async () => {
      for (const addr of rotate('hyperliquid', targets.hyperliquid)) {
        if (signal.aborted || closed) return;
        await syncHyperliquidAddress({
          store: db,
          address: addr,
          lookbackStartMs,
          now,
          fetcher,
          spacingMs: opts.spacingMs,
          signal,
        });
      }
    });

    // 2. Binance 只读合约（ANTUSDT / ANTHROPICUSDT / STRCUSDT）；若资产侧已解绑则清理旧缓存
    collect('binance', async () => {
      const bn = assetSources.binance;
      if (!bn) {
        if (assetSourcesOk && opts.readAssetSources) db.purgeBinanceOtherCredentialRevs(null);
        return;
      }
      const cooldown = db.listCursors().reduce((until, c) =>
        c.venue === 'binance' && c.credentialRev === bn.revision ? Math.max(until, c.cooldownUntil) : until, 0);
      if (cooldown > now()) {
        failed.set('binance', cooldown);
        return;
      }
      await syncBinanceExternalArb({
        store: db,
        credential: bn.credential,
        credentialRev: bn.revision,
        strategies,
        lookbackStartMs,
        now,
        fetcher,
        spacingMs: opts.spacingMs,
        signal,
        deniedAt: bn.deniedAt,
        readStrcZeroSnapshots: bn.readStrcZeroSnapshots,
        onPermissionDenied: (rev, err) => {
          bn.deny?.(err);
          opts.onBinancePermissionDenied?.(rev, err);
        },
      });
    });

    // 3. Lighter 两网快照，另按 RH 子账户和合约回补 ANT 流水。
    collect('lighter', async () => {
      const rhBudget = { remaining: 44 };
      for (const addr of rotate('lighter', targets.lighter)) {
        if (signal.aborted || closed) return;
        await syncLighterAddress({
          store: db,
          address: addr,
          venues: ['lighter', 'rh-lighter'],
          lookbackStartMs: strategies.has('ant-arb') ? lookbackStartMs : undefined,
          rhBudget,
          spacingMs: opts.spacingMs,
          now,
          fetcher,
          signal,
        });
      }
    });

    // 4. Ethereum 主网链上流水 + Arbitrum Variational EIP-1167 SettlementPool 自动发现（包含 apyx-onchain-arb 时）
    if (strategies.has('apyx-onchain-arb')) {
      collect('ethereum', async () => {
        const blockCache = new Map<number, number>();
        for (const addr of rotate('ethereum', targets.evm)) {
          if (signal.aborted || closed) return;
          await syncEthereumAddress({
            store: db,
            address: addr,
            dedupKeys,
            lookbackStartMs,
            blockCache,
            getEthPriceUsd: opts.getEthPriceUsd ?? undefined,
            etherscanApiKey,
            now,
            fetcher,
            spacingMs: opts.spacingMs,
            signal,
          });
          if (signal.aborted || closed) return;
          await syncVariationalSettlementPool({
            store: db,
            address: addr,
            now,
            fetcher,
            spacingMs: opts.spacingMs,
            signal,
          });
        }
      });
    }

    await Promise.all(tasks);
    if (!closed) recordStreamFailures(failed, db.listCursors(), started);
    return failed;
  };

  const launch = (scope: 'all' | ExternalArbStrategy, days: ExternalArbLookbackDays, due: ReadonlySet<SyncSource>) => {
    const started = now();
    lastRunAt = started;
    const done = new AbortController();
    const signal = anySignal([shutdownAbort.signal, done.signal], SYNC_DEADLINE_MS);
    const job = runSyncJob(scope, days, signal, due, started)
      .catch(() => new Map([...due].map(source => [source, 0] as const)))
      .finally(() => {
        done.abort();
        if (inFlight === job) inFlight = null;
      });
    inFlight = job;
    return job;
  };

  return {
    beginStop,
    async run(context) {
      if (!store || closed) return;
      await schedule.run(context, shutdownAbort.signal, now, () => globalCooldownUntil, async due => {
        if (inFlight) {
          await inFlight;
          return null;
        }
        return launch('all', 180, due);
      });
    },
    isAvailable: () => !closed && store !== null,
    isRunning: () => inFlight !== null,

    async readReport(range: ExternalArbRange, asOf = now()) {
      const dedupKeys = readDedupKeys();
      const { sources: assetSources, ok } = await readAssetSourcesSafe();
      const discoveredSources = buildDiscoveredViews(assetSources, dedupKeys.walletAddresses);
      const targets = collectTargetAddresses(assetSources, dedupKeys.walletAddresses);
      const toHashSet = (addrs: ReadonlySet<string>): Set<string> => {
        const out = new Set<string>();
        for (const a of addrs) out.add(addressHash(a));
        return out;
      };
      const activeScopeHashes = {
        evm: toHashSet(targets.evm),
        hyperliquid: toHashSet(targets.hyperliquid),
        lighter: toHashSet(targets.lighter),
      };
      const bn = assetSources.binance;
      const permission = bn ? store?.getCursor('bn:permissions:asset') : null;
      const denied = bn?.deniedAt?.() ?? 0;
      const binanceDenied = denied > 0 && (permission?.credentialRev !== bn?.revision
        || (permission?.cursorMs ?? 0) <= denied);
      let strcAuthorization: Partial<Record<'um' | 'pm-um', number>> | undefined;
      if (bn?.readStrcAuthorization) {
        try { strcAuthorization = bn.readStrcAuthorization(); } catch { strcAuthorization = {}; }
      }
      const result = buildExternalArbReport({
        store: closed ? null : store,
        storeError,
        range,
        nowMs: asOf,
        strcAuthorization,
        inProgress: inFlight !== null,
        lastRunAt,
        globalCooldownUntil,
        discoveredSources,
        dedupKeys,
        activeScopeHashes,
        activeBinanceRev: bn?.revision ?? null,
        binanceDenied,
        discoveryFailed: !ok,
      });
      result.report.syncState.auto = schedule.view();
      return result;
    },

    async triggerSync(req: TriggerSyncRequest = {}) {
      requireStore();
      const scope = req.scope ?? 'all';
      if (scope !== 'all' && scope !== 'ant-arb' && scope !== 'apyx-onchain-arb') {
        throw new ContractError(400, 'invalid_scope', 'scope 须为 all、ant-arb 或 apyx-onchain-arb');
      }
      const lookbackDays = req.lookbackDays ?? 180;
      if (!isExternalArbLookbackDays(lookbackDays)) {
        throw new ContractError(400, 'invalid_lookback', `lookbackDays 须为 ${EXTERNAL_ARB_LOOKBACK_OPTIONS.join(' / ')}`);
      }
      if (inFlight) {
        throw new ContractError(409, 'sync_in_progress', '外部与链上套利同步任务正在进行中，请稍候');
      }
      const currentMs = now();
      if (globalCooldownUntil > currentMs) {
        const waitSec = Math.max(1, Math.ceil((globalCooldownUntil - currentMs) / 1000));
        throw new ContractError(429, 'sync_cooldown', `同步冷却中，请在 ${waitSec} 秒后重试`);
      }

      globalCooldownUntil = currentMs + MANUAL_COOLDOWN_MS;
      void launch(scope, lookbackDays, ALL_SOURCES);

      return {
        started: true,
        scope,
        lookbackDays,
        startedAt: currentMs,
      };
    },

    async waitForIdle() {
      if (inFlight) await inFlight;
    },

    addWatchWallet(body: unknown): WatchWalletView {
      const db = requireStore();
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
      }
      const rec = body as Record<string, unknown>;
      const allowed = new Set(['address', 'label', 'scopes']);
      for (const k of Object.keys(rec)) {
        if (!allowed.has(k)) throw new ContractError(400, 'invalid_body', `不支持的字段：${k.slice(0, 32)}`);
      }
      const normalized = normalizeEvmAddress(rec.address);
      if (!normalized) {
        throw new ContractError(400, 'invalid_address', '请填写有效的 0x 开头 40 位十六进制非零 EVM 地址');
      }
      const dedup = readDedupKeys();
      if (dedup.walletAddresses.has(normalized)) {
        throw new ContractError(400, 'automated_wallet_conflict', '该地址属于平台自动化执行钱包/金库，已由专属策略独立记账，禁止加入外部观察列表');
      }
      const label = typeof rec.label === 'string' ? rec.label.trim() : '';
      if (!label || label.length > 40) {
        throw new ContractError(400, 'invalid_label', '备注名称须为 1–40 个字符');
      }
      if (!Array.isArray(rec.scopes) || rec.scopes.length === 0 || !rec.scopes.every(isExternalArbScope)) {
        throw new ContractError(400, 'invalid_scopes', 'scopes 须为 evm / hyperliquid / lighter 的非空子集');
      }
      try {
        return db.addWatchWallet({
          address: normalized,
          label,
          scopes: rec.scopes,
          nowMs: now(),
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : '';
        if (msg === 'wallet_limit_reached') {
          throw new ContractError(400, 'wallet_limit_reached', '只读观察地址最多支持 20 个');
        }
        if (msg === 'wallet_duplicate') {
          throw new ContractError(409, 'wallet_duplicate', '该观察地址已存在，请勿重复添加');
        }
        throw new ContractError(400, 'invalid_wallet', '添加只读观察地址失败');
      }
    },

    updateWatchWallet(body: unknown): WatchWalletView {
      const db = requireStore();
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
      }
      const rec = body as Record<string, unknown>;
      const allowed = new Set(['id', 'label', 'scopes', 'enabled']);
      for (const k of Object.keys(rec)) {
        if (!allowed.has(k)) throw new ContractError(400, 'invalid_body', `不支持的字段：${k.slice(0, 32)}`);
      }
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      if (!id || id.length > 80) throw new ContractError(400, 'invalid_id', '缺少有效的观察地址 id');

      let label: string | undefined;
      if (rec.label !== undefined) {
        if (typeof rec.label !== 'string' || !rec.label.trim() || rec.label.trim().length > 40) {
          throw new ContractError(400, 'invalid_label', '备注名称须为 1–40 个字符');
        }
        label = rec.label.trim();
      }
      let scopes: ExternalArbScope[] | undefined;
      if (rec.scopes !== undefined) {
        if (!Array.isArray(rec.scopes) || rec.scopes.length === 0 || !rec.scopes.every(isExternalArbScope)) {
          throw new ContractError(400, 'invalid_scopes', 'scopes 须为 evm / hyperliquid / lighter 的非空子集');
        }
        scopes = rec.scopes;
      }
      let enabled: boolean | undefined;
      if (rec.enabled !== undefined) {
        if (typeof rec.enabled !== 'boolean') {
          throw new ContractError(400, 'invalid_enabled', 'enabled 须为布尔值');
        }
        enabled = rec.enabled;
      }

      const existing = db.getWatchWalletById(id);
      if (!existing) throw new ContractError(404, 'wallet_not_found', '未找到指定的观察地址');
      if (inFlight) {
        const disabling = enabled === false;
        const shrinkingScopes = Boolean(scopes && existing.scopes.some(s => !scopes.includes(s)));
        if (disabling || shrinkingScopes) {
          throw new ContractError(409, 'sync_in_progress', '外部套利同步任务正在进行中，请等待完成后再停用或缩减观察地址范围');
        }
      }

      const updated = db.updateWatchWallet({ id, label, scopes, enabled, nowMs: now() });
      if (!updated) throw new ContractError(404, 'wallet_not_found', '未找到指定的观察地址');
      return updated;
    },

    async deleteWatchWallet(body: unknown): Promise<{ deleted: true; id: string }> {
      requireStore();
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
      }
      const rec = body as Record<string, unknown>;
      const allowed = new Set(['id']);
      for (const k of Object.keys(rec)) {
        if (!allowed.has(k)) throw new ContractError(400, 'invalid_body', `不支持的字段：${k.slice(0, 32)}`);
      }
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      if (!id || id.length > 80) throw new ContractError(400, 'invalid_id', '缺少有效的观察地址 id');
      if (inFlight) {
        throw new ContractError(409, 'sync_in_progress', '外部套利同步任务正在进行中，请等待完成后再删除观察地址');
      }

      // 若该地址同时属于自动发现源，按作用域独立判定，仅保留仍被自动发现源覆盖的作用域缓存
      const assetSources = await readAssetSourcesStrict();
      // 跨 await 后复检隔离库与单飞状态，消除与并发 POST /sync 或 drainClose() 的 TOCTOU 窗口
      const activeDb = requireStore();
      if (inFlight) {
        throw new ContractError(409, 'sync_in_progress', '外部套利同步任务正在进行中，请等待完成后再删除观察地址');
      }
      const evm = new Set<string>();
      const hyperliquid = new Set<string>();
      const lighter = new Set<string>();
      const addHash = (set: Set<string>, raw: string) => {
        const norm = normalizeEvmAddress(raw);
        if (norm) set.add(addressHash(norm));
      };
      for (const w of assetSources.evmWallets) addHash(evm, w.address);
      for (const w of assetSources.hyperliquidAddresses) addHash(hyperliquid, w.address);
      for (const w of assetSources.lighterAddresses) addHash(lighter, w.address);
      const configHlAddrs = typeof opts.configHyperliquidAddresses === 'function'
        ? opts.configHyperliquidAddresses()
        : (opts.configHyperliquidAddresses ?? []);
      for (const addr of configHlAddrs) addHash(hyperliquid, addr);

      const ok = activeDb.deleteWatchWallet(id, { evm, hyperliquid, lighter });
      if (!ok) throw new ContractError(404, 'wallet_not_found', '未找到指定的观察地址');
      return { deleted: true, id };
    },

    async drainClose(): Promise<void> {
      if (closingPromise) return closingPromise;
      if (closed) return;
      closed = true;
      beginStop();
      closingPromise = (async () => {
        const pending = inFlight;
        if (pending) {
          try { await pending; } catch { /* ignore */ }
        }
        store?.close();
        store = null;
      })();
      return closingPromise;
    },

    close(): void {
      if (closed) return;
      closed = true;
      beginStop();
      store?.close();
      store = null;
    },
  };
}
