// Apyx 以太坊主网 CoW Swap 动态限价单 + Binance STRCUSDT 自动对冲核心引擎（docs/apyx.md 第 6 节，R3）。
// 核心设计：
// - 冷启动一律 stopped，先执行 boot 恢复（核对未结 approve / CoW 孤儿单 / Binance 未知对冲单），再由人工确认启动；
// - 实盘以保守实时锚 min(cappedCr, liveEstimatedCr) 挂出三档 >=8% 折价 Fill-or-Kill 短有效期 CoW 买单；
// - 撤单后保留 30 秒结算保护窗并重查确认零成交才释放额度重挂，防批拍卖竞态双成交；
// - 暂停/停机/熔断期间持续跟踪未到期 CoW 挂单，杜绝晚成交漏对冲；
// - 全部编号写操作串行队列执行、并发去重并持久保存 accepted / rejected 回执（L204）。
import { createHash, randomUUID } from 'node:crypto';
import { anySignal } from '../any-signal.mjs';
import { ContractError, type AccountBinding, type PageCursor } from '../contracts.ts';
import type { VenueConnector } from '../connector.ts';
import { add, cmp, floorToStep, isZero, mul, sub } from '../decimal.ts';
import { addressOf, isAddress, lower, type Hex } from '../mev/codec.ts';
import type { FetchLike, RpcClient } from '../mev/rpc.ts';
import { scaleBigInt } from './abi.ts';
import { APYX_CONTRACTS, APYX_DECIMALS, APYX_HEDGE_SYMBOL, COW_CONTRACTS } from './contracts.ts';
import { createCowClient, CowApiError, type CowClient, type CowRemoteOrder } from './cow-client.ts';
import { COW_INVALIDATED_FILLED_AMOUNT, signCowCancellations, signCowOrder, signVaultCowOrder, unpackCowOrderUid } from './cow-eip712.ts';
import { ApyxExecStore } from './exec-store.ts';
import {
  computeBuyOrderAmounts,
  computeConservativeAnchor,
  computeExitSellPricing,
  computeSellOrderAmounts,
  computeStrcHedgeQty,
  computeVaultEffectiveMaxBuy1e8,
  computeVaultEffectiveMinSell1e8,
  sanitizeExecError,
  validateApyxExecConfig,
  vaultBuyOrderSatisfiesGuard,
  vaultSellOrderSatisfiesGuard,
  type ApyxApproveTxRecord,
  type ApyxCommandRecord,
  type ApyxCowOrderRecord,
  type ApyxExecConfig,
  type ApyxExecMode,
  type ApyxExecStatus,
  type ApyxHedgeRecord,
  type ApyxPositionRecord,
  type ApyxVaultTxRecord,
  type ApyxWalletMode,
  type ConservativeAnchorResult,
} from './exec-types.ts';
import { ApyxStrcHedger, type ApyxStrcRulesView } from './hedger.ts';
import type { ApyxSnapshotView } from './model.ts';
import {
  VAULT_DEPLOY_MISSING_LIMIT,
  VAULT_DEPLOY_REDEPLOY_AFTER_MS,
  broadcastSignedTransaction,
  buildVaultOwnerCalldata,
  checkApproveReceipt,
  cleanApyxVaultSetupTemps,
  cleanApyxWalletTemps,
  createEthMainnetRpc,
  deserializeVaultGuardConfig,
  findExistingVaultContract,
  formatRawUnits,
  hasApyxVaultSetupFile,
  hasApyxWalletFile,
  inspectOnchainVaultSignature,
  parseApyxWalletRpc,
  parseApyxWalletSetup,
  parseDecimalToRaw,
  parseVaultStageSetup,
  planApproveTransaction,
  planVaultDeployment,
  planVaultOperatorTx,
  readApyxVaultSetup,
  readApyxWallet,
  readOnchainCowFilledAmount,
  readOnchainVaultWalletState,
  readOnchainWalletState,
  readVaultSetupOnchainStatus,
  removeApyxVaultSetup,
  removeApyxWallet,
  resolveWalletRpcUrl,
  signApproveTransaction,
  signVaultDeployment,
  signVaultOperatorTx,
  tokenContractFor,
  walletExpectedOwner,
  walletModeOf,
  walletOperatorAddress,
  walletOperatorPrivateKey,
  walletRpcHost,
  walletTradingAddress,
  walletVaultAddress,
  writeApyxVaultKnown,
  writeApyxVaultSetup,
  writeApyxWallet,
  type ApyxApproveToken,
  type ApyxOnchainVaultState,
  type ApyxOnchainWalletState,
  type ApyxPendingVaultDeploy,
  type ApyxPendingVaultDeployTx,
  type ApyxVaultSetupFile,
  type ApyxVaultSetupOnchainStatus,
  type ApyxWalletFile,
  type SerializedVaultGuardConfig,
  type VaultOperatorTxAction,
  type VaultOwnerCalldataReply,
} from './wallet.ts';
import { VAULT_MAX_INVALIDATE_BATCH } from './vault-deploy.ts';

const ACTIVE_TICK_MS = 5_000;
const IDLE_TICK_MS = 15_000;
const CANCEL_SETTLE_GRACE_MS = 30_000;
const COW_EXPIRE_CHAIN_GRACE_SEC = 60;
const MAX_CONSECUTIVE_COW_ERRORS = 3;
const DRAIN_WAIT_MS = 4_000;
const DRAIN_CANCEL_TIMEOUT_MS = 3_000;
const URGENT_STRC_BOOK_TIMEOUT_MS = 2_000;
const STRC_HISTORY_WINDOW_MS = 6 * 60_000;
const WALLET_STATE_POLL_MS = 15_000;
const L205_REFRESH_MS = 15_000;
const VAULT_CANCEL_FAIL_ALERT_MS = 60_000;
const COW_BOOT_PAGE_SIZE = 50;
const MAX_COW_BOOT_PAGES = 20;

const USDC_LOWER = lower(APYX_CONTRACTS.usdc);
const APX_LOWER = lower(APYX_CONTRACTS.apxUsd);

export interface ApyxExecLoopContext {
  stopped(): boolean;
  pause(ms: number): Promise<void>;
}

export interface ApyxExecEngineDeps {
  dataDir: string;
  getMonitorSnapshot: () => ApyxSnapshotView;
  binance?: VenueConnector;
  binanceBinding?: AccountBinding;
  otherWallets?: () => readonly string[];
  readLocalL205?: () => ReadonlyMap<string, string>;
  peerBusySymbols?: () => ReadonlySet<string>;
  cowClient?: CowClient;
  createRpcClient?: (url: string, signal: AbortSignal) => RpcClient;
  fetchImpl?: FetchLike;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onWakeFeed?: () => void;
  onAlert?: (category: 'apyx-fault' | 'apyx-progress', text: string) => void;
  log?: (line: string) => void;
  cancelGraceMs?: number;
  urgentStrcTimeoutMs?: number;
}

export interface ApyxTierPreview {
  tierIndex: number;
  discountPct: number;
  amountUsdc: number;
  enabled: boolean;
  limitPriceUsd: number | null;
  estApxQty: number | null;
  estStrcQty: string | null;
  estStrcNotionalUsd: number | null;
  hedgeable: boolean;
  hedgeBlockReason: string | null;
  vaultAllowed: boolean;
  vaultBlockReason: string | null;
  activeOrderUid: string | null;
  activeOrderStatus: string | null;
}

export interface ApyxVaultSetupView {
  stage: 'staged' | 'deploying';
  operatorAddress: string;
  expectedOwner: string;
  guardConfig: SerializedVaultGuardConfig;
  rpcHost: string;
  customRpc: boolean;
  ethWei: string | null;
  nonce: number | null;
  estDeployGas: string | null;
  estDeployFeeWei: string | null;
  gasEstimated: boolean;
  deploy: {
    hash: string;
    nonce: number;
    expectedVaultAddress: string;
    gasLimit: string;
    maxFeePerGas: string;
    maxPriorityFeePerGas: string;
    at: number;
  } | null;
  deployError: string | null;
  rpcError: string | null;
  checkedAt: number | null;
}

export interface ApyxExecStateView {
  available: boolean;
  mode: ApyxExecMode;
  status: ApyxExecStatus;
  sessionId: string | null;
  bootRecovered: boolean;
  bootRecoveryError: string | null;
  haltReason: string | null;
  cooldownUntil: number | null;
  cooldownReason: string | null;
  blockReason: string | null;
  config: ApyxExecConfig;
  configRevision: number;
  configUpdatedAt: number;
  anchor: ConservativeAnchorResult & {
    strcRefPrice: number | null;
    strcSource: string;
    strcDrop1mPct: number | null;
    strcDrop5mPct: number | null;
    curveApxSpotSell: number | null;
  };
  tierPreviews: ApyxTierPreview[];
  wallet: {
    configured: boolean;
    mode: ApyxWalletMode | null;
    address: string | null;
    tradingAddress: string | null;
    operatorAddress: string | null;
    vaultAddress: string | null;
    approveSupported: boolean;
    rpcHost: string;
    customRpc: boolean;
    error: string | null;
    onchain: ApyxOnchainWalletState | null;
    vault: ApyxOnchainVaultState | null;
    onchainError: string | null;
    pendingApproves: ApyxApproveTxRecord[];
    recentApproves: ApyxApproveTxRecord[];
    pendingVaultTxs: ApyxVaultTxRecord[];
    recentVaultTxs: ApyxVaultTxRecord[];
    vaultSetup?: ApyxVaultSetupView | null;
  };
  binance: {
    configured: boolean;
    accountId: string | null;
    accountMode: string | null;
    symbol: string;
    rules: ApyxStrcRulesView | null;
    book: { bid: string; ask: string; spreadBps: number; receivedAt: number } | null;
    l205BlockedReason: string | null;
  };
  summary: {
    activeOrderCount: number;
    activeBuyNotionalUsdc: number;
    openPositionCount: number;
    attentionPositionCount: number;
    heldApxUsd: number;
    heldCostUsdc: number;
    netShortStrcQty: string;
    todayRealizedPnlUsd: number;
    remainingBudgetUsdc: number;
  };
  liveReady: boolean;
  liveBlockers: string[];
  activeOrders: ApyxCowOrderRecord[];
  recentOrders: ApyxCowOrderRecord[];
  activePositions: ApyxPositionRecord[];
  recentHedges: ApyxHedgeRecord[];
  updatedAt: number;
}

function hashPayload(operation: string, payload: unknown): string {
  return createHash('sha256').update(`${operation}:${JSON.stringify(payload ?? null)}`).digest('hex');
}

function utcDayStart(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function rejectionCodeOf(error: ContractError): 'invalid_request' | 'precondition_failed' | 'not_permitted' {
  if (error.status === 400) return 'invalid_request';
  if (error.status === 403) return 'not_permitted';
  return 'precondition_failed';
}

function isPositionApxCleared(pos: ApyxPositionRecord): boolean {
  const totalApx = BigInt(pos.apxQtyRaw);
  const soldApx = BigInt(pos.apxSoldRaw);
  return totalApx <= soldApx || (totalApx > 0n && soldApx >= (totalApx * 995n) / 1000n);
}

function requireSessionIdToken(raw: unknown): string {
  if (typeof raw !== 'string' || !/^apx-s-[0-9-]+$/.test(raw) || raw.length > 64) {
    throw new ContractError(400, 'invalid_session_id', '缺少有效的 expectedSessionId');
  }
  return raw;
}

interface InFlightCommandEntry {
  subject: string;
  operation: string;
  payloadHash: string;
  promise: Promise<unknown>;
}

export class ApyxExecEngine {
  readonly store: ApyxExecStore;
  readonly hedger: ApyxStrcHedger;

  private readonly dataDir: string;
  private readonly getMonitorSnapshot: () => ApyxSnapshotView;
  private readonly binance?: VenueConnector;
  private readonly binanceBinding?: AccountBinding;
  private readonly otherWallets: () => readonly string[];
  private readonly readLocalL205?: () => ReadonlyMap<string, string>;
  private readonly peerBusySymbols?: () => ReadonlySet<string>;
  private readonly cow: CowClient;
  private readonly makeRpc: (url: string, signal: AbortSignal) => RpcClient;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onWakeFeed?: () => void;
  private readonly onAlert?: (category: 'apyx-fault' | 'apyx-progress', text: string) => void;
  private readonly log: (line: string) => void;
  private readonly cancelGraceMs: number;
  private readonly urgentStrcTimeoutMs: number;

  // loopStopCtrl 中止周期轮询；ioStopCtrl 保持存活至 drain 完成，防止停机瞬间打断在途对冲或撤单
  private readonly loopStopCtrl = new AbortController();
  private readonly ioStopCtrl = new AbortController();
  private draining = false;
  private closed = false;
  private drained = false;
  private drainPromise: Promise<void> | null = null;

  private configState: { config: ApyxExecConfig; revision: number; updatedAt: number };
  private mode: ApyxExecMode = 'observe';
  private status: ApyxExecStatus = 'stopped';
  private sessionId: string | null = null;
  private sessionSeq = 0;
  private controlEpoch = 0;

  private haltReason: string | null = null;
  private cooldownUntil: number | null = null;
  private cooldownReason: string | null = null;
  private blockReason: string | null = null;

  private bootRecovered = false;
  private bootRecoveryError: string | null = null;
  private bootRecoveryPromise: Promise<void> | null = null;
  private consecutiveCowErrors = 0;
  private lastTickAt = 0;

  // 钱包与主网状态
  private walletEpoch = 0;
  private lastAttemptedRecoveryEpoch = -1;
  private wallet: ApyxWalletFile | null = null;
  private walletError: string | null = null;
  private onchainWallet: ApyxOnchainWalletState | null = null;
  private onchainVault: ApyxOnchainVaultState | null = null;
  private onchainWalletError: string | null = null;
  private lastWalletPollAt = 0;
  private lastVaultCancelFailAt = 0;
  private lastVaultCancelFailEthWei: string | null = null;
  // 金库一键部署暂存状态（未上链转正前隔离在 apyx-vault-setup.json，不污染 apyx-wallet.json）
  private vaultSetup: ApyxVaultSetupFile | null = null;
  private vaultSetupStatus: ApyxVaultSetupOnchainStatus | null = null;
  private vaultSetupRpcError: string | null = null;
  private vaultSetupDeployError: string | null = null;
  private vaultSetupMissingCount = 0;
  private vaultSetupScannedNonce: number | null = null;

  // L205 缓存与 STRC 价格急跌跟踪
  private l205BlockedReason: string | null = null;
  private lastL205CheckAt = 0;
  private readonly strcSamples: { at: number; price: number }[] = [];
  private lastSeenCrRoundId: string | null = null;
  private lastSeenCrValue: number | null = null;

  // 串行控制队列、Vault 链上风控交易锁、编号命令并发去重与在途下单/停机追踪
  private lifecycleQueue: Promise<unknown> = Promise.resolve();
  private vaultTxQueue: Promise<unknown> = Promise.resolve();
  private readonly positionLocks = new Map<string, Promise<unknown>>();
  private readonly inFlightCommands = new Map<string, InFlightCommandEntry>();
  private readonly inFlightOrderSubmits = new Set<Promise<void>>();
  private readonly pendingHalts = new Set<Promise<void>>();
  private tickInflight: Promise<void> | null = null;

  constructor(deps: ApyxExecEngineDeps) {
    this.dataDir = deps.dataDir;
    this.getMonitorSnapshot = deps.getMonitorSnapshot;
    this.binance = deps.binance;
    this.binanceBinding = deps.binanceBinding;
    this.otherWallets = deps.otherWallets ?? (() => []);
    this.readLocalL205 = deps.readLocalL205;
    this.peerBusySymbols = deps.peerBusySymbols;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
    this.onWakeFeed = deps.onWakeFeed;
    this.onAlert = deps.onAlert;
    this.log = deps.log ?? (line => process.stderr.write(`[apyx-exec] ${line}\n`));
    this.cancelGraceMs = deps.cancelGraceMs ?? CANCEL_SETTLE_GRACE_MS;
    this.urgentStrcTimeoutMs = deps.urgentStrcTimeoutMs ?? URGENT_STRC_BOOK_TIMEOUT_MS;

    this.cow = deps.cowClient ?? createCowClient({ fetchImpl: deps.fetchImpl });
    this.makeRpc = deps.createRpcClient ?? ((url, signal) => createEthMainnetRpc(url, { fetchImpl: deps.fetchImpl, signal }));

    this.store = ApyxExecStore.openInDir(this.dataDir);
    this.configState = this.store.loadConfig(this.now);
    this.haltReason = this.store.getMeta('halt_reason');
    this.lastSeenCrRoundId = this.store.getMeta('last_cr_round_id');
    const savedCr = this.store.getMeta('last_cr_value');
    this.lastSeenCrValue = savedCr && Number.isFinite(Number(savedCr)) ? Number(savedCr) : null;

    this.hedger = new ApyxStrcHedger({
      store: this.store,
      binance: this.binance,
      binanceBinding: this.binanceBinding,
      now: this.now,
      sleep: this.sleep,
      onAlert: this.onAlert,
      onHaltNeeded: reason => { this.scheduleHalt(reason); },
      log: this.log,
    });

    this.reloadWalletFromDisk();
  }

  private scheduleHalt(reason: string): void {
    const p = this.triggerHalt(reason).catch(err => {
      this.log(`异步触发停机异常：${sanitizeExecError(err)}`);
    }).finally(() => {
      this.pendingHalts.delete(p);
    });
    this.pendingHalts.add(p);
  }

  private isQuoteContextValid(tickEpoch: number, tickSessionId: string | null): boolean {
    return !this.closed
      && !this.draining
      && !this.loopStopCtrl.signal.aborted
      && !this.ioStopCtrl.signal.aborted
      && this.status === 'running'
      && this.sessionId !== null
      && this.sessionId === tickSessionId
      && this.controlEpoch === tickEpoch;
  }

  private clearVaultSetupMemory(): void {
    this.vaultSetup = null;
    this.vaultSetupStatus = null;
    this.vaultSetupRpcError = null;
    this.vaultSetupDeployError = null;
    this.vaultSetupMissingCount = 0;
    this.vaultSetupScannedNonce = null;
  }

  private stagedOperatorAddress(): string | null {
    return this.vaultSetup ? lower(addressOf(this.vaultSetup.operatorPrivateKey)) : null;
  }

  /** L095 / L204：将已落盘至 apyx-vault-setup.json 的部署编号补录为 apyx_commands 的 accepted 回执，防止崩溃重启后丢失回执或误记 rejected。 */
  private syncStagedDeployCommands(setup: ApyxVaultSetupFile | null): void {
    if (!setup?.deploy) return;
    const entries: ApyxPendingVaultDeployTx[] = [];
    if (setup.deploy.previous) entries.push(setup.deploy.previous);
    entries.push(setup.deploy);
    for (const tx of entries) {
      if (!tx.requestId || !tx.subject || !tx.payloadHash) continue;
      if (this.inFlightCommands.has(tx.requestId)) continue;
      if (this.store.getCommandAnySubject(tx.requestId)) continue;
      let responseJson: string;
      try {
        responseJson = JSON.stringify(this.stateView());
      } catch {
        responseJson = JSON.stringify({ recovered: true, referenceId: tx.hash });
      }
      this.store.saveCommand({
        requestId: tx.requestId,
        subject: tx.subject,
        operation: 'vault-deploy',
        state: 'accepted',
        rejectionCode: null,
        referenceKind: 'apyx-vault-deploy',
        referenceId: tx.hash,
        payloadHash: tx.payloadHash,
        responseJson,
        acceptedAt: tx.at,
      });
    }
  }

  /** L207：每次读写或签名前核对磁盘上的 apyx-vault-setup.json 仍在且身份未变更，若已被人工删除吊销则立即清空内存并中止。 */
  private ensureStagedSetupOnDisk(expected: ApyxVaultSetupFile): ApyxVaultSetupFile | null {
    let disk: ApyxVaultSetupFile | null = null;
    try {
      disk = readApyxVaultSetup(this.dataDir);
    } catch {
      disk = null;
    }
    if (
      !disk
      || disk.operatorPrivateKey !== expected.operatorPrivateKey
      || lower(disk.expectedOwner) !== lower(expected.expectedOwner)
    ) {
      this.clearVaultSetupMemory();
      this.walletEpoch++;
      this.log('检测到磁盘 apyx-vault-setup.json 已被移除或更换，已清空内存暂存热私钥');
      return null;
    }
    return disk;
  }

  private reloadWalletFromDisk(): void {
    cleanApyxWalletTemps(this.dataDir);
    cleanApyxVaultSetupTemps(this.dataDir);
    this.wallet = null;
    this.walletError = null;
    this.onchainWallet = null;
    this.onchainVault = null;
    this.clearVaultSetupMemory();
    try {
      const loaded = readApyxWallet(this.dataDir);
      if (loaded) {
        const opAddr = walletOperatorAddress(loaded);
        const vaultAddr = walletVaultAddress(loaded);
        const others = this.otherWallets();
        if (others.some(o => lower(o) === opAddr || (vaultAddr !== null && lower(o) === vaultAddr))) {
          this.walletError = '已录入钱包与 ASTER 或 MEV 共用地址，已拒绝采用，请更换专用钱包';
          this.log(this.walletError);
        } else {
          this.wallet = loaded;
          // 若转正写完 apyx-wallet.json 后、删除 apyx-vault-setup.json 前发生崩溃，启动时先补录未入库部署编号再清理残留暂存
          try {
            const leftover = readApyxVaultSetup(this.dataDir);
            if (leftover) this.syncStagedDeployCommands(leftover);
          } catch { /* ignore corrupt leftover */ }
          removeApyxVaultSetup(this.dataDir);
        }
      }
    } catch (error) {
      this.walletError = sanitizeExecError(error);
      this.log(`读取热钱包失败：${this.walletError}`);
    }

    if (!this.wallet && !this.walletError) {
      try {
        const staged = readApyxVaultSetup(this.dataDir);
        if (staged) {
          const opAddr = lower(addressOf(staged.operatorPrivateKey));
          const others = this.otherWallets();
          if (others.some(o => lower(o) === opAddr)) {
            this.walletError = '待部署的金库 Operator 热钱包与 ASTER / MEV / Aster 接针共用地址，已拒绝采用，请移除或更换专用热钱包';
            this.log(this.walletError);
            this.syncStagedDeployCommands(staged);
          } else {
            this.vaultSetup = staged;
            this.syncStagedDeployCommands(staged);
          }
        }
      } catch (error) {
        this.walletError = sanitizeExecError(error);
        this.log(`读取金库部署暂存失败：${this.walletError}`);
      }
    }
  }

  walletMode(): ApyxWalletMode | null {
    return this.wallet ? walletModeOf(this.wallet) : null;
  }

  operatorAddress(): string | null {
    return this.wallet ? walletOperatorAddress(this.wallet) : null;
  }

  tradingAddress(): string | null {
    return this.wallet ? walletTradingAddress(this.wallet) : null;
  }

  vaultAddress(): string | null {
    return this.wallet ? walletVaultAddress(this.wallet) : null;
  }

  /** 返回服务器热私钥地址（含暂存待部署的 Operator 地址）供全平台跨模块互斥检查。 */
  walletAddress(): string | null {
    return this.operatorAddress() ?? this.stagedOperatorAddress();
  }

  isHighFreqNeeded(): boolean {
    if (this.status === 'running') return true;
    if (!this.wallet && this.vaultSetup) return true;
    if (this.store.listTrackingCowOrders().length > 0) return true;
    if (this.store.listActivePositions().length > 0) return true;
    if (this.store.listPendingApproveTxs().length > 0) return true;
    if (this.store.listPendingVaultTxs().length > 0) return true;
    return false;
  }

  /** 供 oilSwitchBlockers 使用：有实盘运行、未结持仓、未结 CoW 单、未结 STRC 对冲或未结授权时阻止关闭 oil。 */
  busy(): string[] {
    const reasons: string[] = [];
    if (this.mode === 'live' && (this.status === 'running' || this.status === 'paused')) {
      reasons.push('Apyx CoW 执行处于实盘运行/暂停态，请先在 Apyx 页面停止实盘');
    }
    const livePositions = this.store.listActivePositions('live');
    if (livePositions.length > 0) {
      reasons.push(`Apyx 仍有 ${livePositions.length} 笔未平仓实盘持仓（含 STRCUSDT 对冲仓）`);
    }
    const liveOrders = this.store.listTrackingCowOrders('live');
    if (liveOrders.length > 0) {
      reasons.push(`Apyx 仍有 ${liveOrders.length} 笔未结清实盘 CoW 挂单`);
    }
    const unsettledHedges = this.store.listUnsettledHedges().filter(h => h.mode === 'live');
    if (unsettledHedges.length > 0) {
      reasons.push(`Apyx 仍有 ${unsettledHedges.length} 笔未结清实盘 STRC 对冲单`);
    }
    return reasons;
  }

  /** 供 native-spread 与 aster-wick L205 双向隔离使用。 */
  busySymbols(): ReadonlySet<string> {
    if (this.busy().length > 0) return new Set([APYX_HEDGE_SYMBOL]);
    return new Set();
  }

  command(requestId: string, subject: string): ApyxCommandRecord | null {
    return this.store.getCommand(requestId, subject);
  }

  private enqueueLifecycle<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lifecycleQueue.then(fn, fn);
    this.lifecycleQueue = next.catch(() => undefined);
    return next;
  }

  private enqueueVaultTxWork<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.vaultTxQueue.then(fn, fn);
    this.vaultTxQueue = next.catch(() => undefined);
    return next;
  }

  private async runIdempotent<T>(
    operation: string,
    requestId: string,
    subject: string,
    payload: unknown,
    referenceKind: string,
    execute: (markDispatched: () => void) => Promise<{ referenceId: string; value: T }>,
  ): Promise<T> {
    const payloadHash = hashPayload(operation, payload);
    const existingAny = this.store.getCommandAnySubject(requestId);
    if (existingAny) {
      if (existingAny.subject !== subject || existingAny.operation !== operation || existingAny.payloadHash !== payloadHash) {
        throw new ContractError(409, 'request_reused', '该 requestId 已被用于不同操作或不同参数');
      }
      if (existingAny.state === 'rejected') {
        const errBody = (() => { try { return JSON.parse(existingAny.responseJson) as { code?: string; message?: string; status?: number }; } catch { return {}; } })();
        throw new ContractError(errBody.status ?? 409, errBody.code ?? 'rejected', errBody.message ?? '原请求已被拒绝');
      }
      return JSON.parse(existingAny.responseJson) as T;
    }

    const running = this.inFlightCommands.get(requestId);
    if (running) {
      if (running.subject !== subject || running.operation !== operation || running.payloadHash !== payloadHash) {
        throw new ContractError(409, 'request_reused', '该 requestId 正在用于不同操作或不同参数');
      }
      return running.promise as Promise<T>;
    }

    const task = this.enqueueLifecycle(async () => {
      const recheck = this.store.getCommandAnySubject(requestId);
      if (recheck) {
        if (recheck.subject !== subject || recheck.operation !== operation || recheck.payloadHash !== payloadHash) {
          throw new ContractError(409, 'request_reused', '该 requestId 已被用于不同操作或不同参数');
        }
        if (recheck.state === 'rejected') {
          const errBody = (() => { try { return JSON.parse(recheck.responseJson) as { code?: string; message?: string; status?: number }; } catch { return {}; } })();
          throw new ContractError(errBody.status ?? 409, errBody.code ?? 'rejected', errBody.message ?? '原请求已被拒绝');
        }
        return JSON.parse(recheck.responseJson) as T;
      }

      let dispatched = false;
      const markDispatched = () => { dispatched = true; };
      try {
        const { referenceId, value } = await execute(markDispatched);
        this.store.saveCommand({
          requestId,
          subject,
          operation,
          state: 'accepted',
          rejectionCode: null,
          referenceKind,
          referenceId,
          payloadHash,
          responseJson: JSON.stringify(value),
          acceptedAt: this.now(),
        });
        return value;
      } catch (error) {
        // L204：仅在任何外部委托/链上广播开始前被明确拒收时才落盘 rejected；一旦已发往场所，绝不落盘 rejected
        const isPreflightDefinitive = !dispatched
          && error instanceof ContractError
          && ((error.status >= 400 && error.status < 500) || error.status === 502 || error.status === 503);
        if (isPreflightDefinitive) {
          this.store.saveCommand({
            requestId,
            subject,
            operation,
            state: 'rejected',
            rejectionCode: rejectionCodeOf(error),
            referenceKind,
            referenceId: 'rejected',
            payloadHash,
            responseJson: JSON.stringify({ status: error.status, code: error.code, message: error.message }),
            acceptedAt: this.now(),
          });
        }
        throw error;
      }
    }).finally(() => {
      this.inFlightCommands.delete(requestId);
    });

    this.inFlightCommands.set(requestId, { subject, operation, payloadHash, promise: task });
    return task;
  }

  // ---- 写入控制接口 ----

  saveConfig(input: { requestId: string; expectedRevision: unknown; config: unknown }, subject: string): Promise<ApyxExecStateView> {
    return this.runIdempotent(
      'config',
      input.requestId,
      subject,
      { expectedRevision: input.expectedRevision, config: input.config },
      'apyx-config',
      async () => {
        if (typeof input.expectedRevision !== 'number' || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
          throw new ContractError(400, 'invalid_revision', 'expectedRevision 须为正整数');
        }
        const validated = validateApyxExecConfig(input.config);
        try {
          this.configState = this.store.saveConfig(validated, input.expectedRevision, this.now());
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('revision_mismatch:')) {
            throw new ContractError(409, 'config_changed', '参数已被其他页面修改，请先载入最新参数后再保存');
          }
          throw error;
        }
        return { referenceId: `rev-${this.configState.revision}`, value: this.stateView() };
      },
    );
  }

  start(input: {
    requestId: string;
    mode: unknown;
    expectedRevision: unknown;
    confirmWallet?: string | null;
    confirmBinanceAccount?: string | null;
  }, subject: string): Promise<ApyxExecStateView> {
    return this.runIdempotent('start', input.requestId, subject, input, 'apyx-session', async () => {
      if (this.closed || this.draining || this.loopStopCtrl.signal.aborted) {
        throw new ContractError(503, 'stopping', '服务正在停止，禁止启动');
      }
      if (input.mode !== 'observe' && input.mode !== 'live') {
        throw new ContractError(400, 'invalid_mode', 'mode 须为 observe 或 live');
      }
      if (typeof input.expectedRevision !== 'number' || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
        throw new ContractError(400, 'invalid_revision', 'expectedRevision 须为正整数');
      }
      if (input.expectedRevision !== this.configState.revision) {
        throw new ContractError(409, 'config_changed', '页面所见参数版本已过期，请刷新后重新确认');
      }
      if (this.status === 'running' && this.mode === input.mode) {
        return { referenceId: this.sessionId ?? 'running', value: this.stateView() };
      }
      if (this.status === 'running' && this.mode !== input.mode) {
        throw new ContractError(409, 'mode_conflict', '请先停止当前运行会话再切换观察/实盘模式');
      }

      if (input.mode === 'live') {
        if (!this.bootRecovered) {
          await this.recoverOnBoot(this.ioStopCtrl.signal);
        }
        if (!this.bootRecovered) {
          throw new ContractError(409, 'recovery_incomplete', `冷启动核对尚未完成，禁止启动实盘：${this.bootRecoveryError ?? '未知原因'}`);
        }
        const opAddr = this.operatorAddress();
        const tradeAddr = this.tradingAddress();
        if (!opAddr || !tradeAddr || !this.wallet) {
          throw new ContractError(409, 'wallet_missing', '请先在「热钱包与授权」页签录入专用以太坊主网热钱包');
        }
        if (!input.confirmWallet || lower(input.confirmWallet) !== tradeAddr) {
          throw new ContractError(
            409,
            'wallet_mismatch',
            this.walletMode() === 'vault'
              ? '二次确认的 Vault 金库地址与当前服务端地址不一致，请刷新页面核对'
              : '二次确认的热钱包地址与当前服务端地址不一致，请刷新页面核对',
          );
        }
        if (!this.hedger.configured() || !this.binanceBinding) {
          throw new ContractError(409, 'binance_missing', '未配置 oil 的 Binance 执行账户，无法启动实盘 STRCUSDT 对冲');
        }
        if (input.confirmBinanceAccount && input.confirmBinanceAccount !== this.binanceBinding.accountId) {
          throw new ContractError(409, 'binance_mismatch', '二次确认的 Binance 账户编号与当前配置不一致');
        }
        const attention = this.store.listActivePositions('live').filter(p => p.status === 'attention');
        if (attention.length > 0) {
          throw new ContractError(409, 'attention_pending', `仍有 ${attention.length} 笔待人工核对的异常持仓，请核实归档后再启动实盘`);
        }
        // 启动前强制刷新一次主网钱包状态、Binance 规则/盘口与 L205 检查
        await this.refreshWalletOnchainState(this.ioStopCtrl.signal, true);
        if (!this.onchainWallet) {
          throw new ContractError(502, 'rpc_unavailable', `无法核对以太坊主网钱包状态：${this.onchainWalletError ?? '节点不可用'}`);
        }
        try {
          await this.hedger.readRules(this.ioStopCtrl.signal, true);
          await this.hedger.readBook(this.ioStopCtrl.signal, this.configState.config.maxStrcStaleSec * 1000);
        } catch (error) {
          throw new ContractError(502, 'binance_unavailable', `Binance STRCUSDT 预检失败：${sanitizeExecError(error)}`);
        }
        await this.refreshL205Status(this.ioStopCtrl.signal, true);
        if (this.l205BlockedReason) {
          throw new ContractError(409, 'l205_blocked', this.l205BlockedReason);
        }
        const blockers = this.computeLiveBlockers();
        if (blockers.length > 0) {
          throw new ContractError(409, 'live_not_ready', blockers[0]!);
        }
      }

      this.mode = input.mode;
      this.status = 'running';
      this.sessionSeq++;
      this.sessionId = `apx-s-${this.now()}-${this.sessionSeq}`;
      this.controlEpoch++;
      this.haltReason = null;
      this.cooldownUntil = null;
      this.cooldownReason = null;
      this.blockReason = null;
      this.consecutiveCowErrors = 0;
      this.store.setMeta('halt_reason', null);
      const walletMode = this.walletMode();
      const opAddr = this.operatorAddress();
      const tradeAddr = this.tradingAddress();
      if (tradeAddr) {
        this.store.setMeta('last_wallet_address', tradeAddr);
        this.store.setMeta('last_trading_address', tradeAddr);
      }
      if (opAddr) {
        this.store.setMeta('last_operator_address', opAddr);
      }
      if (walletMode) {
        this.store.setMeta('last_wallet_mode', walletMode);
      }
      this.onWakeFeed?.();
      this.onAlert?.(
        'apyx-progress',
        `【Apyx 脱锚执行已启动】模式：${input.mode === 'live' ? '实盘' : '观察'}，档位 ${this.configState.config.tiers.filter(t => t.enabled).map(t => `-${t.discountPct}%/$${t.amountUsdc}`).join('、')}，总上限 $${this.configState.config.maxTotalUsdc}，对冲率 ${(this.configState.config.hedgeRatio * 100).toFixed(0)}%`,
      );
      return { referenceId: this.sessionId, value: this.stateView() };
    });
  }

  pause(input: { requestId: string; expectedSessionId: unknown }, subject: string): Promise<ApyxExecStateView> {
    return this.runIdempotent('pause', input.requestId, subject, input, 'apyx-session', async markDispatched => {
      const expectedSessionId = requireSessionIdToken(input.expectedSessionId);
      if (this.status === 'halted') {
        throw new ContractError(409, 'halted', '当前处于熔断停机状态，请排查原因后重新启动');
      }
      if (!this.sessionId || this.sessionId !== expectedSessionId) {
        throw new ContractError(409, 'session_mismatch', '会话编号已变更，请刷新页面核对当前状态');
      }
      if (this.status === 'running') {
        this.controlEpoch++;
        this.status = 'paused';
        markDispatched();
        await this.cancelAllActiveBuyOrders('手动暂停接新单', this.ioStopCtrl.signal);
      }
      return { referenceId: this.sessionId, value: this.stateView() };
    });
  }

  stop(input: { requestId: string; expectedSessionId: unknown }, subject: string): Promise<ApyxExecStateView> {
    return this.runIdempotent('stop', input.requestId, subject, input, 'apyx-session', async markDispatched => {
      const expectedSessionId = requireSessionIdToken(input.expectedSessionId);
      if (this.sessionId !== expectedSessionId) {
        throw new ContractError(409, 'session_mismatch', '会话编号已变更，请刷新页面核对当前状态');
      }
      this.controlEpoch++;
      if (this.status !== 'halted') {
        this.status = 'stopped';
        this.sessionId = null;
      }
      markDispatched();
      await this.cancelAllActiveBuyOrders('手动停止会话', this.ioStopCtrl.signal);
      return { referenceId: expectedSessionId, value: this.stateView() };
    });
  }

  emergencyCancel(input: { requestId: string; expectedSessionId?: unknown }, subject: string): Promise<ApyxExecStateView> {
    return this.runIdempotent('emergency-cancel', input.requestId, subject, input, 'apyx-emergency', async markDispatched => {
      const expectedSessionId = input.expectedSessionId === undefined || input.expectedSessionId === null
        ? null
        : requireSessionIdToken(input.expectedSessionId);
      if (expectedSessionId && this.sessionId && expectedSessionId !== this.sessionId) {
        throw new ContractError(409, 'session_mismatch', '会话编号已变更，请刷新后重试');
      }
      this.controlEpoch++;
      this.status = 'halted';
      this.haltReason = '人工触发一键急停全撤';
      this.store.setMeta('halt_reason', this.haltReason);
      markDispatched();
      await this.cancelAllActiveBuyOrders('手动一键急停全撤', this.ioStopCtrl.signal);
      this.onAlert?.('apyx-fault', '【Apyx 一键急停全撤】已撤销全部在途 CoW 买单并冻结新开仓，后台将继续追踪未到期订单与既有持仓');
      return { referenceId: this.sessionId ?? 'emergency', value: this.stateView() };
    });
  }

  unwindPosition(input: {
    requestId: string;
    positionId: string;
    expectedSessionId?: unknown;
    forceCloseShortOnly?: unknown;
  }, subject: string): Promise<ApyxExecStateView> {
    return this.runIdempotent('unwind', input.requestId, subject, input, 'apyx-position', async markDispatched => {
      if (input.expectedSessionId !== undefined && input.expectedSessionId !== null) {
        requireSessionIdToken(input.expectedSessionId);
      }
      if (input.forceCloseShortOnly !== undefined && typeof input.forceCloseShortOnly !== 'boolean') {
        throw new ContractError(400, 'invalid_field', 'forceCloseShortOnly 须为布尔值');
      }
      const pos = this.store.getPosition(input.positionId);
      if (!pos) throw new ContractError(404, 'not_found', '持仓记录不存在');
      if (pos.status === 'closed') throw new ContractError(409, 'already_closed', '该持仓已平仓结清');
      if (pos.status === 'hedging') throw new ContractError(409, 'hedging_in_progress', '该持仓正在执行 Binance 对冲，请稍后再操作');

      if (input.forceCloseShortOnly === true) {
        // 仅平清 Binance STRC 空单（例如用户已在链上自行卖出 apxUSD），与 tick 退出平仓按 positionId 串行互斥
        await this.enqueuePositionWork(pos.id, async () => {
          const latestPos = this.store.getPosition(pos.id);
          if (!latestPos) throw new ContractError(404, 'not_found', '持仓记录不存在');
          if (latestPos.status === 'closed') throw new ContractError(409, 'already_closed', '该持仓已平仓结清');
          if (latestPos.status === 'hedging') throw new ContractError(409, 'hedging_in_progress', '该持仓正在执行 Binance 对冲，请稍后再操作');
          const netShort = sub(latestPos.hedgedStrcQty, latestPos.unwoundStrcQty);
          if (cmp(netShort, '0') > 0) {
            if (latestPos.mode === 'live' && !this.hedger.configured()) {
              throw new ContractError(409, 'binance_missing', '未配置 Binance 执行账户，无法平清 STRC 空单');
            }
            // 一旦进入交易所下单阶段即标为已受理，即使减仓部分完成或转 attention 也绝不落盘 rejected（L204）
            markDispatched();
            await this.hedger.unwindShort(latestPos.id, netShort, this.configState.config, this.ioStopCtrl.signal);
          }
          this.tryFinalizePosition(latestPos.id, true);
        });
        return { referenceId: pos.id, value: this.stateView() };
      }

      await this.submitExitSellOrderForPosition(pos.id, true, this.ioStopCtrl.signal, markDispatched);
      return { referenceId: pos.id, value: this.stateView() };
    });
  }

  dismissPosition(input: { requestId: string; positionId: string; note?: unknown }, subject: string): Promise<ApyxExecStateView> {
    return this.runIdempotent('dismiss', input.requestId, subject, input, 'apyx-position', async () => {
      if (input.note !== undefined && (typeof input.note !== 'string' || input.note.length > 200)) {
        throw new ContractError(400, 'invalid_note', '备注须为不超过 200 字的字符串');
      }
      const pos = this.store.getPosition(input.positionId);
      if (!pos) throw new ContractError(404, 'not_found', '持仓记录不存在');
      if (pos.status !== 'attention') throw new ContractError(409, 'not_attention', '仅处于「待人工核对」状态的持仓可执行核实归档');
      const at = this.now();
      const note = typeof input.note === 'string' && input.note.trim() ? sanitizeExecError(input.note, 120) : null;
      this.store.updatePosition({
        ...pos,
        status: 'closed',
        closedAt: at,
        updatedAt: at,
        attentionReason: note ? `人工核实归档：${note}` : '人工核实归档',
      });
      return { referenceId: pos.id, value: this.stateView() };
    });
  }

  // ---- 热钱包与有界链上授权接口 ----

  async setupWallet(body: unknown): Promise<ApyxExecStateView> {
    return this.enqueueLifecycle(async () => {
      if (this.mode === 'live' && this.status === 'running') {
        throw new ContractError(409, 'live_running', '实盘运行中禁止更换热钱包，请先停止实盘');
      }
      if (this.wallet) {
        throw new ContractError(409, 'wallet_exists', '已录入热钱包，如需更换请先移除当前热钱包');
      }
      if (this.vaultSetup) this.ensureStagedSetupOnDisk(this.vaultSetup);
      if (this.vaultSetup?.deploy) {
        throw new ContractError(409, 'vault_deploy_pending', '当前有在途金库部署交易等待确认，请等待上链或先取消部署向导后再手动录入');
      }
      const parsed = parseApyxWalletSetup(body, this.otherWallets());

      // 先在内存中做主网链上核对（expectedOwner 与 ownerSeparationOk），核验通过后再落盘与切换引擎状态，防竞态与半落盘污染 bootRecovered
      const rpc = this.makeRpc(resolveWalletRpcUrl(parsed.wallet), this.ioStopCtrl.signal);
      let preOnchainWallet: ApyxOnchainWalletState | null = null;
      let preOnchainVault: ApyxOnchainVaultState | null = null;
      let preOnchainError: string | null = null;
      try {
        if (parsed.mode === 'vault') {
          const res = await readOnchainVaultWalletState(rpc, parsed.tradingAddress, parsed.operatorAddress, this.now);
          preOnchainWallet = res.onchain;
          preOnchainVault = res.vault;
        } else {
          preOnchainWallet = await readOnchainWalletState(rpc, parsed.operatorAddress, this.now);
        }
      } catch (error) {
        preOnchainError = sanitizeExecError(error);
      }

      if (parsed.mode === 'vault') {
        if (parsed.expectedOwner) {
          if (!preOnchainVault) {
            throw new ContractError(502, 'rpc_unavailable', `指定 expectedOwner 时必须成功核对链上 Vault Owner：${preOnchainError ?? 'RPC 读取金库链上状态失败'}`);
          }
          if (!preOnchainVault.codeVerified) {
            throw new ContractError(409, 'vault_code_mismatch', preOnchainVault.error ?? 'Vault 地址尚未部署标准 ApyxCowVault 代码，无法验证 expectedOwner');
          }
          if (!preOnchainVault.owner || preOnchainVault.owner !== parsed.expectedOwner) {
            throw new ContractError(409, 'owner_mismatch', `链上 Vault Owner（${preOnchainVault.owner ?? '未知'}）与期望冷钱包地址（${parsed.expectedOwner}）不一致，已拒绝录入`);
          }
        }
        if (preOnchainVault && preOnchainVault.codeVerified && !preOnchainVault.ownerSeparationOk) {
          throw new ContractError(409, 'wallet_confusion', '冷热分权拦截：链上 Vault Owner 与 Operator 热钱包或 Vault 地址重合，已拒绝录入');
        }
      }

      if (this.closed || (this.mode === 'live' && this.status === 'running')) {
        throw new ContractError(409, 'live_running', '实盘运行中禁止更换热钱包，请先停止实盘');
      }
      if (this.wallet) {
        throw new ContractError(409, 'wallet_exists', '已录入热钱包，如需更换请先移除当前热钱包');
      }
      if (this.vaultSetup) this.ensureStagedSetupOnDisk(this.vaultSetup);
      if (this.vaultSetup?.deploy) {
        throw new ContractError(409, 'vault_deploy_pending', '当前有在途金库部署交易等待确认，请等待上链或先取消部署向导后再手动录入');
      }

      writeApyxWallet(this.dataDir, parsed.wallet);
      removeApyxVaultSetup(this.dataDir);
      this.clearVaultSetupMemory();
      this.walletEpoch++;
      this.wallet = parsed.wallet;
      this.walletError = null;
      this.onchainWallet = preOnchainWallet;
      this.onchainVault = preOnchainVault;
      this.onchainWalletError = preOnchainError;
      this.lastWalletPollAt = this.now();
      this.lastVaultCancelFailAt = 0;
      this.lastVaultCancelFailEthWei = null;
      // 新录入热钱包/金库必须强制经过远端 CoW 孤儿挂单核对后才可启动实盘
      this.bootRecovered = false;
      this.bootRecoveryError = null;
      this.bootRecoveryPromise = null;

      if (parsed.mode === 'vault') {
        this.onAlert?.(
          'apyx-progress',
          `【Apyx Vault 冷热金库已录入】金库 ${parsed.tradingAddress.slice(0, 6)}…${parsed.tradingAddress.slice(-4)} / Operator ${parsed.operatorAddress.slice(0, 6)}…${parsed.operatorAddress.slice(-4)}，节点 ${walletRpcHost(parsed.wallet.rpcUrl)}`,
        );
      } else {
        this.onAlert?.('apyx-progress', `【Apyx 热钱包已录入】地址 ${parsed.address.slice(0, 6)}…${parsed.address.slice(-4)}，节点 ${walletRpcHost(parsed.wallet.rpcUrl)}`);
      }
      return this.stateView();
    });
  }

  async updateWalletRpc(body: unknown): Promise<ApyxExecStateView> {
    return this.enqueueLifecycle(async () => {
      if (this.mode === 'live' && this.status === 'running') {
        throw new ContractError(409, 'live_running', '实盘运行中禁止更换以太坊主网 RPC 节点');
      }
      if (!this.wallet) throw new ContractError(409, 'wallet_missing', '请先录入热钱包');
      const nextRpc = parseApyxWalletRpc(body);
      const updated: ApyxWalletFile = this.wallet.mode === 'vault'
        ? {
          mode: 'vault',
          operatorPrivateKey: walletOperatorPrivateKey(this.wallet),
          vaultAddress: this.wallet.vaultAddress,
          ...(this.wallet.expectedOwner ? { expectedOwner: this.wallet.expectedOwner } : {}),
          ...(nextRpc ? { rpcUrl: nextRpc } : {}),
        }
        : {
          ...(this.wallet.mode === 'eoa' ? { mode: 'eoa' } : {}),
          privateKey: walletOperatorPrivateKey(this.wallet),
          ...(nextRpc ? { rpcUrl: nextRpc } : {}),
        };
      writeApyxWallet(this.dataDir, updated);
      this.walletEpoch++;
      this.wallet = updated;
      this.onchainWallet = null;
      this.onchainVault = null;
      this.onchainWalletError = null;
      this.lastWalletPollAt = 0;
      this.lastVaultCancelFailAt = 0;
      this.lastVaultCancelFailEthWei = null;
      this.bootRecoveryPromise = null;
      await this.refreshWalletOnchainState(this.ioStopCtrl.signal, true).catch(() => undefined);
      return this.stateView();
    });
  }

  async resetWallet(body: unknown): Promise<ApyxExecStateView> {
    return this.enqueueLifecycle(async () => {
      if (this.mode === 'live' && (this.status === 'running' || this.status === 'paused')) {
        throw new ContractError(409, 'live_running', '实盘运行或暂停中禁止移除热钱包，请先停止并结清在途订单');
      }
      const tradeAddr = this.tradingAddress();
      if (!tradeAddr || !this.wallet) throw new ContractError(409, 'wallet_missing', '当前未录入热钱包');
      const raw = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
      if (typeof raw.confirm !== 'string' || lower(raw.confirm.trim()) !== tradeAddr) {
        throw new ContractError(400, 'confirm_mismatch', this.walletMode() === 'vault' ? '确认地址与当前 Vault 金库地址不一致' : '确认地址与当前热钱包地址不一致');
      }
      if (this.store.listTrackingCowOrders('live').length > 0) {
        throw new ContractError(409, 'open_orders', '仍有未结清的实盘 CoW 挂单，请等其撤销或过期结清后再移除热钱包');
      }
      if (this.store.listActivePositions('live').length > 0) {
        throw new ContractError(409, 'open_positions', '仍有未平仓实盘持仓，请平仓或核实归档后再移除热钱包');
      }
      if (this.store.listPendingApproveTxs().length > 0) {
        throw new ContractError(409, 'approve_pending', '仍有在途主网授权交易等待确认，请等其终态后再移除热钱包');
      }
      if (this.store.listPendingVaultTxs().length > 0) {
        throw new ContractError(409, 'vault_tx_pending', '仍有在途 Vault 链上风控交易等待确认，请等其终态后再移除热钱包');
      }
      if (this.wallet.mode === 'vault') {
        const knownOwner = this.onchainVault?.owner ?? walletExpectedOwner(this.wallet);
        if (knownOwner) {
          writeApyxVaultKnown(this.dataDir, {
            operator: walletOperatorAddress(this.wallet),
            owner: knownOwner,
            vaultAddress: lower(this.wallet.vaultAddress),
            updatedAt: this.now(),
          });
        }
      }
      removeApyxWallet(this.dataDir);
      this.walletEpoch++;
      this.wallet = null;
      this.walletError = null;
      this.onchainWallet = null;
      this.onchainVault = null;
      this.onchainWalletError = null;
      this.lastWalletPollAt = 0;
      this.lastVaultCancelFailAt = 0;
      this.lastVaultCancelFailEthWei = null;
      this.bootRecovered = false;
      this.bootRecoveryError = null;
      this.bootRecoveryPromise = null;
      this.onAlert?.('apyx-progress', `【Apyx 钱包配置已移除】原交易地址 ${tradeAddr.slice(0, 6)}…${tradeAddr.slice(-4)} 已从磁盘删除`);
      return this.stateView();
    });
  }

  approveToken(input: {
    requestId: string;
    token: unknown;
    amount: unknown;
    confirmWallet: unknown;
  }, subject: string): Promise<ApyxExecStateView> {
    return this.runIdempotent('approve', input.requestId, subject, input, 'apyx-approve', async markDispatched => {
      if (input.token !== 'USDC' && input.token !== 'apxUSD') {
        throw new ContractError(400, 'invalid_token', 'token 须为 USDC 或 apxUSD');
      }
      if (typeof input.amount !== 'string' || !input.amount.trim()) {
        throw new ContractError(400, 'invalid_amount', 'amount 须为非负数字字符串');
      }
      if (typeof input.confirmWallet !== 'string' || !input.confirmWallet.trim()) {
        throw new ContractError(400, 'invalid_confirm', '缺少热钱包确认地址');
      }
      const token = input.token as ApyxApproveToken;
      const amount = input.amount.trim();
      const confirmWallet = input.confirmWallet.trim();
      const mode = this.walletMode();
      const opAddr = this.operatorAddress();
      const tradeAddr = this.tradingAddress();
      if (!mode || !opAddr || !tradeAddr || !this.wallet) {
        throw new ContractError(409, 'wallet_missing', '请先录入以太坊主网热钱包');
      }
      if (mode === 'vault') {
        throw new ContractError(403, 'vault_owner_only', 'Vault 冷热分权模式下 GPv2VaultRelayer 授权仅允许冷钱包 Owner 在链上管理，禁止服务器热钱包代发 approve');
      }
      if (lower(confirmWallet) !== tradeAddr) {
        throw new ContractError(409, 'wallet_mismatch', '确认地址与当前热钱包不一致');
      }
      if (this.store.listPendingApproveTxs(opAddr).length > 0) {
        throw new ContractError(409, 'approve_pending', '已有在途授权交易正在等待主网确认，请稍后再试');
      }
      const meta = tokenContractFor(token);
      const amountRaw = parseDecimalToRaw(amount, meta.decimals);
      const rpc = this.makeRpc(resolveWalletRpcUrl(this.wallet), this.ioStopCtrl.signal);
      let plan;
      try {
        plan = await planApproveTransaction(rpc, opAddr, token, amountRaw);
      } catch (error) {
        if (error instanceof ContractError) throw error;
        throw new ContractError(502, 'rpc_failed', `估算主网授权交易失败：${sanitizeExecError(error)}`);
      }
      const signed = signApproveTransaction(plan, walletOperatorPrivateKey(this.wallet));
      const t = this.now();
      const rec: ApyxApproveTxRecord = {
        txHash: signed.hash,
        owner: opAddr,
        token,
        spender: COW_CONTRACTS.vaultRelayer.toLowerCase(),
        amountRaw: amountRaw.toString(),
        nonce: signed.nonce,
        gasLimit: signed.gasLimit,
        maxFeePerGas: signed.maxFeePerGas,
        maxPriorityFeePerGas: signed.maxPriorityFeePerGas,
        worstFeeWei: signed.worstFeeWei,
        status: 'prepared',
        blockNumber: null,
        blockHash: null,
        createdAt: t,
        updatedAt: t,
        error: null,
      };
      // L095 / L212：广播前先落盘
      this.store.tx(() => {
        this.store.insertApproveTx(rec);
      });
      try {
        const res = await broadcastSignedTransaction(rpc, signed.raw);
        if (res.outcome === 'rejected') {
          const cleanReason = sanitizeExecError(res.reason, 160);
          this.store.updateApproveTx({ ...rec, status: 'rejected', updatedAt: this.now(), error: cleanReason });
          throw new ContractError(502, 'tx_rejected', `以太坊节点拒绝授权交易：${cleanReason}`);
        }
        markDispatched();
        this.store.updateApproveTx({ ...rec, status: 'sent', updatedAt: this.now(), error: null });
      } catch (error) {
        if (error instanceof ContractError) throw error;
        // 超时或断连保持 sent 待后台按哈希核对，绝不换 nonce 重发，且标 dispatched 防误落 rejected
        markDispatched();
        this.store.updateApproveTx({ ...rec, status: 'sent', updatedAt: this.now(), error: `广播结果待核对：${sanitizeExecError(error)}` });
      }
      this.onAlert?.('apyx-progress', `【Apyx 链上授权已发出】${token} -> CoW VaultRelayer 额度 ${amount}，交易 ${signed.hash.slice(0, 12)}…`);
      return { referenceId: signed.hash, value: this.stateView() };
    });
  }

  ownerCalldata(body: unknown): VaultOwnerCalldataReply {
    return buildVaultOwnerCalldata(body, {
      vaultAddress: this.vaultAddress(),
      operatorAddress: this.operatorAddress() ?? this.stagedOperatorAddress(),
    });
  }

  /** 将已核验链上字节码与所有权的 ApyxCowVault 转正为标准 v0.194.0 兼容的 apyx-wallet.json，并清理暂存文件。 */
  private adoptDeployedVault(
    setup: ApyxVaultSetupFile,
    vaultAddress: string,
    preState: { onchain: ApyxOnchainWalletState; vault: ApyxOnchainVaultState },
    how: string,
  ): void {
    const opAddr = lower(addressOf(setup.operatorPrivateKey));
    const vaultLower = lower(vaultAddress);
    const nextWallet: ApyxWalletFile = {
      mode: 'vault',
      operatorPrivateKey: setup.operatorPrivateKey,
      vaultAddress: vaultLower,
      expectedOwner: lower(setup.expectedOwner),
      ...(setup.rpcUrl ? { rpcUrl: setup.rpcUrl } : {}),
    };
    // 严格落盘顺序（L095）：先补录在途部署编号、原子写标准钱包文件与历史线索，再删暂存文件，确保崩溃可无损恢复
    this.syncStagedDeployCommands(setup);
    writeApyxWallet(this.dataDir, nextWallet);
    writeApyxVaultKnown(this.dataDir, {
      operator: opAddr,
      owner: lower(setup.expectedOwner),
      vaultAddress: vaultLower,
      updatedAt: this.now(),
    });
    removeApyxVaultSetup(this.dataDir);
    this.clearVaultSetupMemory();
    this.walletEpoch++;
    this.wallet = nextWallet;
    this.walletError = null;
    this.onchainWallet = preState.onchain;
    this.onchainVault = preState.vault;
    this.onchainWalletError = null;
    this.lastWalletPollAt = this.now();
    this.lastVaultCancelFailAt = 0;
    this.lastVaultCancelFailEthWei = null;
    this.bootRecovered = false;
    this.bootRecoveryError = null;
    this.bootRecoveryPromise = null;
    this.log(`Vault 金库${how}：${vaultLower}（Owner ${setup.expectedOwner} / Operator ${opAddr}）`);
    this.onAlert?.(
      'apyx-progress',
      `【Apyx Vault 金库${how}】金库 ${vaultLower.slice(0, 6)}…${vaultLower.slice(-4)} / Owner ${setup.expectedOwner.slice(0, 6)}…${setup.expectedOwner.slice(-4)} / Operator ${opAddr.slice(0, 6)}…${opAddr.slice(-4)}，请向金库转入 USDC 并由冷钱包授权 GPv2VaultRelayer 后启动实盘`,
    );
  }

  /** 一键部署向导第 1 步：暂存 Operator 代理热私钥、冷钱包 Owner 地址与护栏参数，并即时读取余额/估算部署费或沿用历史金库。 */
  async stageVaultDeploy(body: unknown): Promise<ApyxExecStateView> {
    return this.enqueueLifecycle(async () => {
      if (this.closed || this.draining) throw new ContractError(503, 'stopping', '服务正在停止');
      if (this.wallet || hasApyxWalletFile(this.dataDir)) {
        throw new ContractError(409, 'wallet_exists', '数据目录已存在 apyx-wallet.json（已配置或配置文件异常），请先修复或移除旧钱包后再一键部署');
      }
      if (this.vaultSetup) this.ensureStagedSetupOnDisk(this.vaultSetup);
      if (this.vaultSetup || hasApyxVaultSetupFile(this.dataDir)) {
        throw new ContractError(409, 'vault_setup_exists', '已有待部署的金库暂存配置（apyx-vault-setup.json），如需更换请先取消当前向导或清理残留暂存文件');
      }
      const parsed = parseVaultStageSetup(body, this.otherWallets(), this.now);
      writeApyxVaultSetup(this.dataDir, parsed.setup);
      this.walletEpoch++;
      this.walletError = null;
      this.clearVaultSetupMemory();
      this.vaultSetup = parsed.setup;

      const rpc = this.makeRpc(resolveWalletRpcUrl(parsed.setup), this.ioStopCtrl.signal);
      try {
        const status = await readVaultSetupOnchainStatus(rpc, parsed.setup, this.now);
        if (this.closed || this.draining || !this.ensureStagedSetupOnDisk(parsed.setup)) {
          return this.stateView();
        }
        this.vaultSetupStatus = status;
        this.vaultSetupRpcError = null;
        const found = await findExistingVaultContract(
          rpc,
          this.dataDir,
          parsed.operatorAddress,
          parsed.setup.expectedOwner,
          status.nonce,
        );
        if (this.closed || this.draining || !this.ensureStagedSetupOnDisk(parsed.setup)) {
          return this.stateView();
        }
        if (typeof found === 'string') {
          const verified = await readOnchainVaultWalletState(rpc, found, parsed.operatorAddress, this.now);
          if (this.closed || this.draining || !this.ensureStagedSetupOnDisk(parsed.setup)) {
            return this.stateView();
          }
          if (
            verified.vault.codeVerified
            && verified.vault.owner === parsed.setup.expectedOwner
            && verified.vault.operatorMatches
            && verified.vault.ownerSeparationOk
          ) {
            this.adoptDeployedVault(parsed.setup, found, verified, '已自动沿用历史合约');
          }
        } else if (found === null) {
          this.vaultSetupScannedNonce = status.nonce;
        }
      } catch (error) {
        if (!this.closed && this.vaultSetup === parsed.setup) {
          this.vaultSetupRpcError = sanitizeExecError(error);
        }
      }
      this.onWakeFeed?.();
      return this.stateView();
    });
  }

  /** 一键部署向导第 2 步：由服务器 Operator 热钱包代发以太坊主网 ApyxCowVault 部署交易（支持历史沿用与 5 分钟同 Nonce 加价重发）。 */
  deployVault(input: { requestId: string; confirmOperator: unknown }, subject: string): Promise<ApyxExecStateView> {
    if (!this.closed && this.vaultSetup?.deploy) this.syncStagedDeployCommands(this.vaultSetup);
    const payloadHash = hashPayload('vault-deploy', input);
    return this.runIdempotent('vault-deploy', input.requestId, subject, input, 'apyx-vault-deploy', async markDispatched => {
      if (this.closed || this.draining) throw new ContractError(503, 'stopping', '服务正在停止，无法部署金库');
      if (this.wallet) throw new ContractError(409, 'wallet_exists', '金库或热钱包已完成配置，无需重复部署');
      const setup = this.vaultSetup;
      if (!setup) throw new ContractError(409, 'vault_setup_missing', '请先完成第 1 步录入冷钱包 Owner 地址与 Operator 热私钥');
      if (!this.ensureStagedSetupOnDisk(setup)) {
        throw new ContractError(409, 'vault_setup_missing', '磁盘上的 apyx-vault-setup.json 已被移除或变更，暂存部署已吊销，请重新开始向导');
      }
      const stagedOp = lower(addressOf(setup.operatorPrivateKey));
      if (typeof input.confirmOperator !== 'string' || lower(input.confirmOperator.trim()) !== stagedOp) {
        throw new ContractError(409, 'wallet_mismatch', '确认的 Operator 地址与当前待部署配置不一致');
      }
      if (setup.deploy && this.now() - setup.deploy.at < VAULT_DEPLOY_REDEPLOY_AFTER_MS) {
        throw new ContractError(409, 'deploy_pending', '部署交易已发出，正在等待以太坊主网确认（超过 5 分钟未上链后可同 Nonce 加价重发）');
      }

      const rpc = this.makeRpc(resolveWalletRpcUrl(setup), this.ioStopCtrl.signal);
      let plan;
      try {
        plan = await planVaultDeployment(rpc, setup, setup.deploy);
      } catch (error) {
        if (error instanceof ContractError) throw error;
        throw new ContractError(502, 'rpc_failed', `规划金库主网部署交易失败：${sanitizeExecError(error)}`);
      }

      // 首次部署前 fail-closed 扫描历史合约：读不全或二次核验失败绝不滑落发新部署，命中则零 Gas 直接沿用
      if (!setup.deploy) {
        let existing: string | null | undefined;
        try {
          existing = await findExistingVaultContract(rpc, this.dataDir, stagedOp, setup.expectedOwner, plan.nonce);
        } catch (error) {
          throw new ContractError(502, 'rpc_incomplete', `部署前扫描已有金库失败：${sanitizeExecError(error)}`);
        }
        if (existing === undefined) {
          throw new ContractError(502, 'rpc_incomplete', '核查该热钱包是否已部署过金库时节点读取不完整，为防重复花 Gas 已中止，请稍后重试');
        }
        if (typeof existing === 'string') {
          let verified;
          try {
            verified = await readOnchainVaultWalletState(rpc, existing, stagedOp, this.now);
          } catch (error) {
            throw new ContractError(502, 'rpc_failed', `核验已存在的金库合约失败：${sanitizeExecError(error)}`);
          }
          if (
            !verified.vault.codeVerified
            || verified.vault.owner !== setup.expectedOwner
            || !verified.vault.operatorMatches
            || !verified.vault.ownerSeparationOk
          ) {
            throw new ContractError(
              502,
              'rpc_incomplete',
              `已扫描到历史金库 ${existing} 但二次链上核验未通过（${verified.vault.error ?? '节点状态不一致'}），为防重复花 Gas 已中止，请稍后重试`,
            );
          }
          if (this.closed || this.draining) throw new ContractError(503, 'stopping', '服务正在停止，无法自动接入金库');
          if (!this.ensureStagedSetupOnDisk(setup)) {
            throw new ContractError(409, 'vault_setup_missing', '核验期间磁盘 apyx-vault-setup.json 已被移除，已中止自动接入');
          }
          this.adoptDeployedVault(setup, existing, verified, '已自动沿用历史合约');
          return { referenceId: existing, value: this.stateView() };
        }
      }

      // 签名前再核对停机状态与磁盘凭据仍在（L207）
      if (this.closed || this.draining) throw new ContractError(503, 'stopping', '服务正在停止，无法部署金库');
      if (!this.ensureStagedSetupOnDisk(setup)) {
        throw new ContractError(409, 'vault_setup_missing', '部署规划期间磁盘 apyx-vault-setup.json 已被移除，已中止签名与广播');
      }

      const signed = signVaultDeployment(plan, setup.operatorPrivateKey, setup.expectedOwner, deserializeVaultGuardConfig(setup.guardConfig));
      const prevTx: ApyxPendingVaultDeployTx | undefined = setup.deploy
        ? {
          nonce: setup.deploy.nonce,
          hash: setup.deploy.hash,
          expectedVaultAddress: setup.deploy.expectedVaultAddress,
          gasLimit: setup.deploy.gasLimit,
          maxFeePerGas: setup.deploy.maxFeePerGas,
          maxPriorityFeePerGas: setup.deploy.maxPriorityFeePerGas,
          at: setup.deploy.at,
          ...(setup.deploy.requestId ? { requestId: setup.deploy.requestId } : {}),
          ...(setup.deploy.subject ? { subject: setup.deploy.subject } : {}),
          ...(setup.deploy.payloadHash ? { payloadHash: setup.deploy.payloadHash } : {}),
        }
        : undefined;
      const nextDeploy: ApyxPendingVaultDeploy = {
        nonce: signed.nonce,
        hash: signed.hash,
        expectedVaultAddress: signed.expectedVaultAddress,
        gasLimit: signed.gasLimit,
        maxFeePerGas: signed.maxFeePerGas,
        maxPriorityFeePerGas: signed.maxPriorityFeePerGas,
        at: this.now(),
        requestId: input.requestId,
        subject,
        payloadHash,
        ...(prevTx ? { previous: prevTx } : {}),
      };
      const nextSetup: ApyxVaultSetupFile = { ...setup, deploy: nextDeploy };
      // L095：签名后、广播前先原子落盘，防止广播成功但进程中断后丢失预期地址、Nonce 与 requestId
      writeApyxVaultSetup(this.dataDir, nextSetup);
      this.vaultSetup = nextSetup;
      this.vaultSetupDeployError = null;
      this.vaultSetupMissingCount = 0;

      let rejectedReason: string | null = null;
      try {
        const res = await broadcastSignedTransaction(rpc, signed.raw);
        if (res.outcome === 'rejected') {
          rejectedReason = sanitizeExecError(res.reason, 160);
        } else {
          markDispatched();
        }
      } catch (error) {
        // L204：网络超时或断连时绝不落盘 rejected，保留已落盘的部署交易交由后台按预期地址追踪
        markDispatched();
        this.vaultSetupDeployError = `广播结果待核对：${sanitizeExecError(error)}`;
      }

      if (rejectedReason !== null) {
        // 节点明拒：移出广播 try/catch 单独回滚写盘；先核对 L207 磁盘文件仍在（防复活已删私钥），若磁盘回滚失败按 500 暴露
        if (!this.closed && this.ensureStagedSetupOnDisk(nextSetup)) {
          writeApyxVaultSetup(this.dataDir, setup);
          this.vaultSetup = setup;
        }
        throw new ContractError(502, 'tx_rejected', `以太坊节点拒绝金库部署交易：${rejectedReason}`);
      }

      this.onAlert?.(
        'apyx-progress',
        `【Apyx Vault 部署交易已发出】预计金库 ${signed.expectedVaultAddress.slice(0, 6)}…${signed.expectedVaultAddress.slice(-4)}，交易 ${signed.hash.slice(0, 12)}…（Nonce #${signed.nonce}）`,
      );
      this.onWakeFeed?.();
      return { referenceId: signed.hash, value: this.stateView() };
    });
  }

  /** 第 2 步备选通道：用户使用浏览器钱包直接部署 ApyxCowVault 后，提交新合约地址由服务端链上强核验并转正（无需重填私钥）。 */
  async adoptStagedVault(body: unknown): Promise<ApyxExecStateView> {
    return this.enqueueLifecycle(async () => {
      if (this.closed) throw new ContractError(503, 'stopping', '服务正在停止');
      if (this.wallet) throw new ContractError(409, 'wallet_exists', '金库或热钱包已完成配置');
      const setup = this.vaultSetup;
      if (!setup) throw new ContractError(409, 'vault_setup_missing', '当前无待部署的金库暂存配置');
      if (!this.ensureStagedSetupOnDisk(setup)) {
        throw new ContractError(409, 'vault_setup_missing', '磁盘上的 apyx-vault-setup.json 已被移除或变更，请重新开始向导');
      }
      if (setup.deploy) throw new ContractError(409, 'deploy_pending', '服务器已发出部署交易，请等待该交易确认或先取消向导');
      const raw = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
      const stagedOp = lower(addressOf(setup.operatorPrivateKey));
      if (typeof raw.confirmOperator !== 'string' || lower(raw.confirmOperator.trim()) !== stagedOp) {
        throw new ContractError(409, 'wallet_mismatch', '确认的 Operator 地址与当前暂存配置不一致');
      }
      const vaultAddrRaw = typeof raw.vaultAddress === 'string' ? raw.vaultAddress.trim() : '';
      if (!isAddress(vaultAddrRaw) || /^0x0{40}$/i.test(vaultAddrRaw)) {
        throw new ContractError(400, 'invalid_vault_address', '请输入有效的已部署 Vault 合约地址');
      }
      const vaultAddr = lower(vaultAddrRaw);
      if (vaultAddr === stagedOp || vaultAddr === setup.expectedOwner) {
        throw new ContractError(400, 'wallet_confusion', 'Vault 合约地址不能与冷钱包 Owner 或 Operator 相同');
      }
      if (this.otherWallets().some(o => lower(o) === vaultAddr)) {
        throw new ContractError(409, 'wallet_conflict', 'Vault 合约地址不能与本平台其他模块（ASTER / MEV / Aster 接针）地址相同');
      }

      const rpc = this.makeRpc(resolveWalletRpcUrl(setup), this.ioStopCtrl.signal);
      let verified;
      try {
        verified = await readOnchainVaultWalletState(rpc, vaultAddr, stagedOp, this.now);
      } catch (error) {
        throw new ContractError(502, 'rpc_failed', `链上核验金库合约失败：${sanitizeExecError(error)}`);
      }
      if (!verified.vault.codeVerified) {
        throw new ContractError(409, 'vault_code_mismatch', verified.vault.error ?? '目标地址尚未检测到标准 ApyxCowVault 字节码（交易可能仍在确认中，请稍候重试）');
      }
      if (!verified.vault.owner || verified.vault.owner !== setup.expectedOwner) {
        throw new ContractError(409, 'owner_mismatch', `链上金库 Owner（${verified.vault.owner ?? '未知'}）与预设冷钱包地址（${setup.expectedOwner}）不一致，已拒绝绑定`);
      }
      if (!verified.vault.operatorMatches) {
        throw new ContractError(409, 'operator_mismatch', '链上金库 Operator 与当前暂存的热钱包地址不一致，已拒绝绑定');
      }
      if (!verified.vault.ownerSeparationOk) {
        throw new ContractError(409, 'wallet_confusion', '冷热分权校验未通过，已拒绝绑定');
      }
      if (this.closed || this.draining) throw new ContractError(503, 'stopping', '服务正在停止');
      if (!this.ensureStagedSetupOnDisk(setup)) {
        throw new ContractError(409, 'vault_setup_missing', '核验期间磁盘 apyx-vault-setup.json 已被移除，已中止绑定');
      }

      this.adoptDeployedVault(setup, vaultAddr, verified, '已通过浏览器钱包部署并核验');
      return this.stateView();
    });
  }

  async updateVaultSetupRpc(body: unknown): Promise<ApyxExecStateView> {
    return this.enqueueLifecycle(async () => {
      if (this.closed) throw new ContractError(503, 'stopping', '服务正在停止');
      if (this.wallet) throw new ContractError(409, 'wallet_exists', '金库已配置完成，请改用更换钱包节点接口');
      const setup = this.vaultSetup;
      if (!setup) throw new ContractError(409, 'vault_setup_missing', '当前无待部署的金库暂存配置');
      if (!this.ensureStagedSetupOnDisk(setup)) {
        throw new ContractError(409, 'vault_setup_missing', '磁盘上的 apyx-vault-setup.json 已被移除或变更，请重新开始向导');
      }
      const nextRpc = parseApyxWalletRpc(body);
      const updated: ApyxVaultSetupFile = {
        operatorPrivateKey: setup.operatorPrivateKey,
        expectedOwner: setup.expectedOwner,
        guardConfig: setup.guardConfig,
        ...(setup.deploy ? { deploy: setup.deploy } : {}),
        ...(nextRpc ? { rpcUrl: nextRpc } : {}),
        createdAt: setup.createdAt,
      };
      writeApyxVaultSetup(this.dataDir, updated);
      this.walletEpoch++;
      this.vaultSetup = updated;
      this.vaultSetupStatus = null;
      this.vaultSetupRpcError = null;
      this.vaultSetupMissingCount = 0;
      this.vaultSetupScannedNonce = null;
      try {
        const rpc = this.makeRpc(resolveWalletRpcUrl(updated), this.ioStopCtrl.signal);
        this.vaultSetupStatus = await readVaultSetupOnchainStatus(rpc, updated, this.now);
      } catch (error) {
        this.vaultSetupRpcError = sanitizeExecError(error);
      }
      return this.stateView();
    });
  }

  async resetVaultSetup(body: unknown): Promise<ApyxExecStateView> {
    return this.enqueueLifecycle(async () => {
      if (this.wallet) throw new ContractError(409, 'wallet_exists', '金库已完成配置，请使用移除金库配置');
      const setup = this.vaultSetup;
      if (!setup) throw new ContractError(409, 'vault_setup_missing', '当前无待部署的金库暂存配置');
      const stagedOp = lower(addressOf(setup.operatorPrivateKey));
      const raw = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
      if (typeof raw.confirm !== 'string' || lower(raw.confirm.trim()) !== stagedOp) {
        throw new ContractError(400, 'confirm_mismatch', '确认地址与当前待部署 Operator 地址不一致');
      }
      this.syncStagedDeployCommands(setup);
      if (!this.ensureStagedSetupOnDisk(setup)) {
        return this.stateView();
      }
      if (setup.deploy) {
        writeApyxVaultKnown(this.dataDir, {
          operator: stagedOp,
          owner: setup.expectedOwner,
          vaultAddress: setup.deploy.expectedVaultAddress,
          updatedAt: this.now(),
        });
      }
      removeApyxVaultSetup(this.dataDir);
      this.walletEpoch++;
      this.clearVaultSetupMemory();
      return this.stateView();
    });
  }

  vaultEmergencyPause(input: { requestId: string; confirmWallet?: unknown }, subject: string): Promise<ApyxExecStateView> {
    return this.runIdempotent('vault-emergency-pause', input.requestId, subject, input, 'apyx-vault-tx', async markDispatched => {
      if (!this.wallet || this.walletMode() !== 'vault') {
        throw new ContractError(409, 'vault_mode_required', '仅 Vault 冷热分权模式支持触发 emergencyPause');
      }
      const vaultAddr = this.vaultAddress()!;
      if (typeof input.confirmWallet !== 'string' || !input.confirmWallet.trim()) {
        throw new ContractError(400, 'invalid_confirm', '缺少 Vault 金库确认地址');
      }
      if (lower(input.confirmWallet.trim()) !== vaultAddr) {
        throw new ContractError(409, 'wallet_mismatch', '确认地址与当前 Vault 金库地址不一致');
      }
      if (this.store.listPendingVaultTxs(vaultAddr).length > 0) {
        throw new ContractError(409, 'vault_tx_pending', '已有在途 Vault 链上交易正在等待确认，请稍后再试');
      }
      const res = await this.executeVaultOperatorTx({ kind: 'emergency_pause' }, {
        reason: '人工触发 Vault emergencyPause() 链上急停',
        signal: this.ioStopCtrl.signal,
        markDispatched,
        throwOnError: true,
      });
      if (!res.tx) {
        throw new ContractError(502, 'vault_tx_failed', res.error ?? '未能发出 Vault emergencyPause() 链上急停交易');
      }
      const tx = res.tx;
      this.controlEpoch++;
      this.status = 'halted';
      this.haltReason = '人工触发 Vault 链上 emergencyPause()';
      this.store.setMeta('halt_reason', this.haltReason);
      const nowMs = this.now();
      for (const order of this.store.listTrackingCowOrders('live')) {
        if (order.walletMode === 'vault' && lower(order.owner) === vaultAddr && ['prepared', 'open', 'canceling', 'unknown'].includes(order.status)) {
          this.store.updateCowOrder({
            ...order,
            status: 'canceling',
            cancelRequestedAt: order.cancelRequestedAt ?? nowMs,
            updatedAt: nowMs,
            error: 'Vault 已触发 emergencyPause()，等待链上确认与订单结清',
          });
        }
      }
      this.onAlert?.('apyx-fault', `【Apyx Vault 链上紧急熔断已发出】已调用 emergencyPause()，交易 ${tx.txHash.slice(0, 12)}…`);
      return { referenceId: tx.txHash, value: this.stateView() };
    });
  }

  vaultInvalidateOrders(input: {
    requestId: string;
    confirmWallet?: unknown;
    mode?: unknown;
    orderUids?: unknown;
  }, subject: string): Promise<ApyxExecStateView> {
    return this.runIdempotent('vault-invalidate', input.requestId, subject, input, 'apyx-vault-tx', async markDispatched => {
      if (!this.wallet || this.walletMode() !== 'vault') {
        throw new ContractError(409, 'vault_mode_required', '仅 Vault 冷热分权模式支持手动触发链上作废');
      }
      const vaultAddr = this.vaultAddress()!;
      if (typeof input.confirmWallet !== 'string' || !input.confirmWallet.trim()) {
        throw new ContractError(400, 'invalid_confirm', '缺少 Vault 金库确认地址');
      }
      if (lower(input.confirmWallet.trim()) !== vaultAddr) {
        throw new ContractError(409, 'wallet_mismatch', '确认地址与当前 Vault 金库地址不一致');
      }
      const modeVal = input.mode === undefined ? 'orders' : input.mode;
      if (modeVal !== 'orders' && modeVal !== 'bump_epoch') {
        throw new ContractError(400, 'invalid_mode', 'mode 须为 orders 或 bump_epoch');
      }
      let action: VaultOperatorTxAction;
      if (modeVal === 'bump_epoch') {
        if (input.orderUids !== undefined) {
          throw new ContractError(400, 'unexpected_order_uids', 'bump_epoch 模式无需传 orderUids');
        }
        action = { kind: 'bump_epoch' };
      } else {
        if (!Array.isArray(input.orderUids) || input.orderUids.length === 0) {
          throw new ContractError(400, 'empty_order_uids', '请提供至少一笔待作废的 orderUid');
        }
        if (input.orderUids.length > VAULT_MAX_INVALIDATE_BATCH) {
          throw new ContractError(400, 'invalid_order_uids', `单批链上作废订单数不能超过 ${VAULT_MAX_INVALIDATE_BATCH}`);
        }
        const normalizedUids: string[] = [];
        const seenUids = new Set<string>();
        for (const rawUid of input.orderUids) {
          if (typeof rawUid !== 'string' || !rawUid.trim()) {
            throw new ContractError(400, 'invalid_order_uids', 'orderUids 须为非空字符串数组');
          }
          const clean = rawUid.trim().toLowerCase();
          let unpacked;
          try {
            unpacked = unpackCowOrderUid(clean);
          } catch {
            throw new ContractError(400, 'invalid_order_uids', 'orderUid 格式无效，须为 56 字节十六进制');
          }
          if (unpacked.owner !== vaultAddr) {
            throw new ContractError(403, 'vault_uid_mismatch', '白名单拦截：链上作废列表包含不属于当前金库的 orderUid');
          }
          if (!seenUids.has(clean)) {
            seenUids.add(clean);
            normalizedUids.push(clean);
          }
        }
        action = { kind: 'invalidate_orders', orderUids: normalizedUids };
      }
      if (this.store.listPendingVaultTxs(vaultAddr).length > 0) {
        throw new ContractError(409, 'vault_tx_pending', '已有在途 Vault 链上交易正在等待确认，请稍后再试');
      }
      const res = await this.executeVaultOperatorTx(action, {
        reason: modeVal === 'bump_epoch' ? '手动递增 Vault orderEpoch 全撤' : '手动链上作废指定 Vault CoW 挂单',
        signal: this.ioStopCtrl.signal,
        markDispatched,
        throwOnError: true,
      });
      const tx = res.tx!;
      const nowMs = this.now();
      const targetSet = action.kind === 'invalidate_orders' ? new Set(action.orderUids.map(u => u.toLowerCase())) : null;
      for (const order of this.store.listTrackingCowOrders('live')) {
        if (order.walletMode !== 'vault' || lower(order.owner) !== vaultAddr) continue;
        if (!['prepared', 'open', 'canceling', 'unknown'].includes(order.status)) continue;
        if (targetSet === null || targetSet.has(order.orderUid.toLowerCase())) {
          this.store.updateCowOrder({
            ...order,
            status: 'canceling',
            cancelRequestedAt: order.cancelRequestedAt ?? nowMs,
            updatedAt: nowMs,
            error: tx.error ?? '已发送链上作废交易',
          });
        }
      }
      this.onAlert?.('apyx-progress', `【Apyx Vault 链上作废交易已发出】动作 ${tx.kind}，交易 ${tx.txHash.slice(0, 12)}…`);
      return { referenceId: tx.txHash, value: this.stateView() };
    });
  }

  private enqueuePositionWork<T>(positionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.positionLocks.get(positionId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const cleanup = run.then(() => undefined, () => undefined).finally(() => {
      if (this.positionLocks.get(positionId) === cleanup) {
        this.positionLocks.delete(positionId);
      }
    });
    this.positionLocks.set(positionId, cleanup);
    return run;
  }

  private handleVaultTxFailure(error: unknown, kind: ApyxVaultTxRecord['kind']): string {
    const msg = sanitizeExecError(error);
    const t = this.now();
    const isGasOrFee = (error instanceof ContractError && (
      error.code === 'low_eth_gas'
      || error.code === 'low_eth'
      || error.code === 'fee_too_high'
      || error.code === 'gas_too_high'
    )) || /insufficient funds|max fee per gas/i.test(msg);
    if (isGasOrFee) {
      const minFloorWei = BigInt(Math.max(1, Math.round(this.configState.config.minEthGas * 1e9))) * 10n ** 9n;
      const fallbackThreshold = minFloorWei > 1n ? minFloorWei - 1n : 1n;
      const observedWei = this.onchainWallet ? BigInt(this.onchainWallet.ethWei) : 0n;
      this.lastVaultCancelFailEthWei = (observedWei > 0n ? observedWei : fallbackThreshold).toString();
      this.blockReason = `Vault 链上风控交易（${kind}）因 Operator ETH Gas 不足或费用超限未能发出：${msg}`;
    }
    if (!this.lastVaultCancelFailAt || t - this.lastVaultCancelFailAt >= VAULT_CANCEL_FAIL_ALERT_MS) {
      this.lastVaultCancelFailAt = t;
      this.onAlert?.('apyx-fault', `【Apyx Vault 链上风控撤单失败】动作 ${kind} 失败（已按 fail-closed 冻结新开仓并保持跟踪在途订单）：${msg}`);
    } else {
      this.lastVaultCancelFailAt = t;
      this.log(`Vault 链上风控交易（${kind}）失败：${msg}`);
    }
    return msg;
  }

  private executeVaultOperatorTx(
    action: VaultOperatorTxAction,
    options: {
      reason: string;
      signal: AbortSignal;
      markDispatched?: () => void;
      throwOnError?: boolean;
    },
  ): Promise<{ tx: ApyxVaultTxRecord | null; error?: string }> {
    return this.enqueueVaultTxWork(async () => {
      if (!this.wallet || this.walletMode() !== 'vault') {
        const err = new ContractError(409, 'vault_mode_required', '当前非 Vault 模式，无法执行链上金库风控交易');
        if (options.throwOnError) throw err;
        return { tx: null, error: err.message };
      }
      const vaultAddr = this.vaultAddress()!;
      const opAddr = this.operatorAddress()!;
      const opKey = walletOperatorPrivateKey(this.wallet);
      if (this.store.listPendingVaultTxs(vaultAddr).length > 0) {
        const err = new ContractError(409, 'vault_tx_pending', '已有在途 Vault 链上交易等待确认');
        if (options.throwOnError) throw err;
        return { tx: null, error: err.message };
      }

      const rpc = this.makeRpc(resolveWalletRpcUrl(this.wallet), options.signal);
      let plan;
      try {
        plan = await planVaultOperatorTx(rpc, vaultAddr, opAddr, action);
      } catch (error) {
        if (options.throwOnError) {
          if (error instanceof ContractError) throw error;
          throw new ContractError(502, 'rpc_failed', `估算 Vault 链上交易失败：${sanitizeExecError(error)}`);
        }
        await this.refreshWalletOnchainState(options.signal, true).catch(() => undefined);
        return { tx: null, error: this.handleVaultTxFailure(error, action.kind) };
      }

      const signed = signVaultOperatorTx(plan, opKey);
      const t = this.now();
      const rec: ApyxVaultTxRecord = {
        txHash: signed.hash,
        vaultAddress: vaultAddr,
        operatorAddress: opAddr,
        kind: signed.kind,
        orderUids: signed.orderUids,
        nonce: signed.nonce,
        gasLimit: signed.gasLimit,
        maxFeePerGas: signed.maxFeePerGas,
        maxPriorityFeePerGas: signed.maxPriorityFeePerGas,
        worstFeeWei: signed.worstFeeWei,
        status: 'prepared',
        blockNumber: null,
        blockHash: null,
        createdAt: t,
        updatedAt: t,
        error: options.reason,
      };
      // L095 / L212：链上广播前先落盘 prepared
      this.store.tx(() => {
        this.store.insertVaultTx(rec);
      });

      try {
        const res = await broadcastSignedTransaction(rpc, signed.raw);
        if (res.outcome === 'rejected') {
          const cleanReason = sanitizeExecError(res.reason, 160);
          const rejectedRec: ApyxVaultTxRecord = { ...rec, status: 'rejected', updatedAt: this.now(), error: cleanReason };
          this.store.updateVaultTx(rejectedRec);
          if (options.throwOnError) {
            throw new ContractError(502, 'tx_rejected', `以太坊节点拒绝 Vault 链上交易：${cleanReason}`);
          }
          await this.refreshWalletOnchainState(options.signal, true).catch(() => undefined);
          return { tx: rejectedRec, error: this.handleVaultTxFailure(new ContractError(502, 'tx_rejected', cleanReason), signed.kind) };
        }
        options.markDispatched?.();
        const sentRec: ApyxVaultTxRecord = { ...rec, status: 'sent', updatedAt: this.now(), error: options.reason };
        this.store.updateVaultTx(sentRec);
        return { tx: sentRec };
      } catch (error) {
        if (error instanceof ContractError) throw error;
        options.markDispatched?.();
        const sentRec: ApyxVaultTxRecord = {
          ...rec,
          status: 'sent',
          updatedAt: this.now(),
          error: `广播结果待核对：${sanitizeExecError(error)}`,
        };
        this.store.updateVaultTx(sentRec);
        return { tx: sentRec };
      }
    });
  }

  // ---- 后台循环与单步执行 ----

  async loop(context: ApyxExecLoopContext): Promise<void> {
    while (!context.stopped() && !this.loopStopCtrl.signal.aborted && !this.closed) {
      const started = this.now();
      try {
        await this.tick(this.ioStopCtrl.signal);
      } catch (error) {
        if (!this.loopStopCtrl.signal.aborted && !this.ioStopCtrl.signal.aborted) {
          this.log(`执行轮次异常：${sanitizeExecError(error)}`);
        }
      }
      if (context.stopped() || this.loopStopCtrl.signal.aborted || this.closed) break;
      const interval = this.isHighFreqNeeded() ? ACTIVE_TICK_MS : IDLE_TICK_MS;
      const elapsed = Math.max(0, this.now() - started);
      const delay = Math.max(1_000, interval - elapsed);
      await this.sleep(delay, this.loopStopCtrl.signal);
    }
  }

  tick(signal: AbortSignal = this.ioStopCtrl.signal): Promise<void> {
    if (this.tickInflight) return this.tickInflight;
    const work = this.runTick(signal).finally(() => {
      if (this.tickInflight === work) this.tickInflight = null;
    });
    this.tickInflight = work;
    return work;
  }

  private async runTick(signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.closed || this.draining) return;
    this.lastTickAt = this.now();

    // 1. 首次冷启动恢复
    if (!this.bootRecovered) {
      await this.recoverOnBoot(signal);
      if (this.mode === 'live' && !this.bootRecovered) return;
    }

    // 2. 刷新热钱包/Vault 主网状态与在途链上交易回执
    if (this.wallet) {
      if (this.store.listPendingApproveTxs().length > 0) {
        await this.reconcilePendingApproves(signal);
      }
      if (this.store.listPendingVaultTxs().length > 0) {
        await this.reconcilePendingVaultTxs(signal);
      }
      const shouldForceWalletRefresh = this.status === 'running' || this.lastVaultCancelFailEthWei !== null;
      if (shouldForceWalletRefresh || this.now() - this.lastWalletPollAt >= WALLET_STATE_POLL_MS) {
        await this.refreshWalletOnchainState(signal, shouldForceWalletRefresh);
      }
    } else if (this.vaultSetup) {
      await this.pollVaultSetup(signal);
    }

    // 3. 记录 STRC 样本与检查 CR 跳变
    const snap = this.getMonitorSnapshot();
    const strcLive = await this.sampleStrcPrice(snap, signal);
    const cfg = this.configState.config;

    // 4. 始终跟踪所有未终态 CoW 订单（即使处于 paused / stopped / halted 也防漏晚成交！）
    await this.reconcileTrackingCowOrders(snap, signal);

    // 5. 仅在 running / paused 状态自动推进待退出或超时持仓（stopped / halted 绝不自动发实盘卖单）
    if ((this.status === 'running' || this.status === 'paused') && !this.draining) {
      await this.evaluateExitPositions(snap, strcLive.binanceBook, signal);
    }

    // 6. 若未处于 running，不挂新单；记录控制代次与会话编号防止与 pause/stop/emergencyCancel 竞态
    if (this.status !== 'running' || this.draining || this.loopStopCtrl.signal.aborted) return;
    const tickEpoch = this.controlEpoch;
    const tickSessionId = this.sessionId;

    // 7. 实盘风控检查与熔断
    if (await this.checkRiskAndMaybeHalt(snap, strcLive, cfg, signal)) {
      await this.cancelAllActiveBuyOrders(this.blockReason ?? this.haltReason ?? '风控拦截', signal);
      return;
    }
    if (!this.isQuoteContextValid(tickEpoch, tickSessionId)) return;

    // 8. 实盘 L205 同账户隔离实时核验
    if (this.mode === 'live') {
      await this.refreshL205Status(signal, false);
      if (!this.isQuoteContextValid(tickEpoch, tickSessionId)) return;
      if (this.l205BlockedReason) {
        this.blockReason = this.l205BlockedReason;
        await this.cancelAllActiveBuyOrders(this.l205BlockedReason, signal);
        return;
      }
    }

    // 9. 保守实时锚计算与梯度挂单同步
    const anchor = computeConservativeAnchor({
      cappedCr: snap.protocol.cappedCr,
      cappedCrOffHours: snap.protocol.cappedCrOffHours,
      strcOracleUsd: snap.protocol.strcOracleUsd,
      strcLiveUsd: strcLive.price,
      minCappedCr: cfg.minCappedCr,
    });
    if (!anchor.ok || anchor.anchorCr === null) {
      this.blockReason = anchor.reason ?? '定价锚不可用';
      await this.cancelAllActiveBuyOrders(this.blockReason, signal);
      return;
    }
    if (!this.isQuoteContextValid(tickEpoch, tickSessionId)) return;
    this.blockReason = null;
    await this.syncBuyLadder(anchor.anchorCr, strcLive.price, snap, signal, tickEpoch, tickSessionId);
  }

  /** 冷启动核对（单飞互斥）：恢复未结 approve、Binance STRC 委托、中断中的 hedging/unwinding 持仓与远端孤儿 CoW 单。 */
  recoverOnBoot(signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.closed) return Promise.resolve();
    if (this.bootRecoveryPromise) return this.bootRecoveryPromise;
    let p!: Promise<void>;
    p = (async () => {
      try {
        while (!signal.aborted && !this.closed) {
          const other = this.bootRecoveryPromise;
          if (other && other !== p) {
            const awaitedEpoch = this.walletEpoch;
            await other;
            if (this.bootRecovered || this.walletEpoch === awaitedEpoch || this.lastAttemptedRecoveryEpoch === this.walletEpoch) break;
            continue;
          }
          const epoch = this.walletEpoch;
          this.bootRecoveryPromise = p;
          await this.runRecoverOnBoot(signal, epoch);
          if (this.walletEpoch === epoch || this.bootRecovered || this.lastAttemptedRecoveryEpoch === this.walletEpoch) break;
        }
      } finally {
        if (this.bootRecoveryPromise === p) this.bootRecoveryPromise = null;
      }
    })();
    this.bootRecoveryPromise = p;
    return p;
  }

  private async runRecoverOnBoot(signal: AbortSignal, entryEpoch: number = this.walletEpoch): Promise<void> {
    const epoch = entryEpoch;
    try {
      await this.reconcilePendingApproves(signal);
      if (epoch !== this.walletEpoch) return;
      await this.reconcilePendingVaultTxs(signal);
      if (epoch !== this.walletEpoch) return;
      const hedgeRec = await this.hedger.recoverUnsettledHedges(signal);
      if (epoch !== this.walletEpoch) return;
      if (hedgeRec.attentionIds.length > 0) {
        await this.triggerHalt(`重启恢复发现 ${hedgeRec.attentionIds.length} 笔未结实盘 STRC 对冲异常，已转人工`);
        if (epoch !== this.walletEpoch) return;
      }

      // 先抢救已落盘的 hedging / unwinding 实盘持仓，即使 CoW API 暂时不可达也不让裸仓滞留
      await this.recoverInterruptedPositions(signal);
      if (epoch !== this.walletEpoch) return;

      const walletSnap = this.wallet;
      const mode = walletSnap ? walletModeOf(walletSnap) : null;
      const opAddr = walletSnap ? walletOperatorAddress(walletSnap) : null;
      const tradeAddr = walletSnap ? walletTradingAddress(walletSnap) : null;
      const vaultAddr = walletSnap ? walletVaultAddress(walletSnap) : null;
      if (tradeAddr && opAddr && mode && walletSnap) {
        const lastTrading = this.store.getMeta('last_trading_address') ?? this.store.getMeta('last_wallet_address');
        const lastOperator = this.store.getMeta('last_operator_address');
        const lastMode = this.store.getMeta('last_wallet_mode');
        if ((lastTrading && lastTrading !== tradeAddr) || (lastOperator && lastOperator !== opAddr) || (lastMode && lastMode !== mode)) {
          this.log(`检测到钱包配置变更（mode=${lastMode ?? '-'}->${mode}, trade=${lastTrading?.slice(0, 8) ?? '-'}->${tradeAddr.slice(0, 8)}, op=${lastOperator?.slice(0, 8) ?? '-'}->${opAddr.slice(0, 8)}），保留旧钱包历史记录`);
        }
        // 分页拉取当前交易钱包（EOA 或 Vault）在 CoW 上的全部历史订单，核对本地未结/终态冲突并撤清远端孤儿单；不可达、截尾未尽或 Vault 孤儿作废失败一律 fail-closed 阻断 live 启动
        try {
          if (mode === 'vault') {
            await this.refreshWalletOnchainState(signal, true).catch(() => undefined);
            if (epoch !== this.walletEpoch) return;
          }
          const remoteOrders: CowRemoteOrder[] = [];
          const seenRemoteUids = new Set<string>();
          let sawPaginationEnd = false;
          for (let page = 0; page < MAX_COW_BOOT_PAGES; page++) {
            const batch = await this.cow.listAccountOrders(
              tradeAddr,
              { limit: COW_BOOT_PAGE_SIZE, offset: page * COW_BOOT_PAGE_SIZE },
              signal,
            );
            if (epoch !== this.walletEpoch) return;
            for (const item of batch) {
              if (!seenRemoteUids.has(item.uid)) {
                seenRemoteUids.add(item.uid);
                remoteOrders.push(item);
              }
            }
            if (batch.length < COW_BOOT_PAGE_SIZE) {
              sawPaginationEnd = true;
              break;
            }
          }
          if (!sawPaginationEnd) {
            if (epoch !== this.walletEpoch) return;
            const msg = `冷启动翻页拉取 CoW 账户订单超过 ${MAX_COW_BOOT_PAGES * COW_BOOT_PAGE_SIZE} 条仍未见尾，按 fail-closed 阻断实盘启动（L093）`;
            this.log(msg);
            this.bootRecoveryError = msg;
            this.bootRecovered = false;
            return;
          }

          const orphanOrders: CowRemoteOrder[] = [];
          for (const remote of remoteOrders) {
            if (epoch !== this.walletEpoch) return;
            const isApxPair = (remote.sellToken === USDC_LOWER && remote.buyToken === APX_LOWER)
              || (remote.sellToken === APX_LOWER && remote.buyToken === USDC_LOWER);
            if (!isApxPair) continue;
            const local = this.store.getCowOrder(remote.uid);
            const execSell = BigInt(remote.executedSellAmount);
            const execBuy = BigInt(remote.executedBuyAmount);
            const hasFill = remote.status === 'fulfilled' || execSell > 0n || execBuy > 0n;
            if (!local) {
              if (hasFill) {
                const nowMs = this.now();
                const isBuy = remote.sellToken === USDC_LOWER;
                const effectiveSell = execSell > 0n ? execSell : BigInt(remote.sellAmount);
                const effectiveBuy = execBuy > 0n ? execBuy : BigInt(remote.buyAmount);
                const sellNum = scaleBigInt(effectiveSell, isBuy ? APYX_DECIMALS.usdc : APYX_DECIMALS.apxUsd, 6);
                const buyNum = scaleBigInt(effectiveBuy, isBuy ? APYX_DECIMALS.apxUsd : APYX_DECIMALS.usdc, 6);
                const limitPrice = isBuy
                  ? (buyNum > 0 ? sellNum / buyNum : 0)
                  : (sellNum > 0 ? buyNum / sellNum : 0);
                const uidLower = remote.uid.toLowerCase();
                this.store.insertCowOrder({
                  orderUid: uidLower,
                  mode: 'live',
                  side: isBuy ? 'buy_apx' : 'sell_apx',
                  tierIndex: null,
                  positionId: null,
                  owner: tradeAddr,
                  sellToken: remote.sellToken.toLowerCase(),
                  buyToken: remote.buyToken.toLowerCase(),
                  sellAmountRaw: effectiveSell.toString(),
                  buyAmountRaw: effectiveBuy.toString(),
                  executedSellRaw: execSell.toString(),
                  executedBuyRaw: execBuy.toString(),
                  accountedApxRaw: '0',
                  limitPriceUsd: Math.round(limitPrice * 1e6) / 1e6,
                  anchorCrAtCreate: 0,
                  discountPct: null,
                  validTo: remote.validTo,
                  status: 'unknown',
                  createdAt: nowMs,
                  updatedAt: nowMs,
                  cancelRequestedAt: null,
                  error: '冷启动发现本地无记录但远端已成交 CoW 孤儿单',
                  walletMode: mode,
                  vaultAddress: vaultAddr,
                  signingScheme: mode === 'vault' ? 'eip1271' : 'eip712',
                  operatorAddress: opAddr,
                  vaultEpoch: null,
                });
                const msg = `冷启动发现本地无记录且远端已成交的 CoW 孤儿单 ${uidLower.slice(0, 12)}（status=${remote.status}, executedSell=${remote.executedSellAmount}, executedBuy=${remote.executedBuyAmount}），可能缺失 STRC 对冲，已转人工核查并熔断停机`;
                this.store.recordOnchainLateFillAttention({
                  orderUid: uidLower,
                  filledAmountRaw: effectiveSell,
                  ...(execSell > 0n ? { executedSellRaw: execSell } : {}),
                  ...(execBuy > 0n ? { executedBuyRaw: execBuy } : {}),
                  positionId: randomUUID(),
                  hedgeRatio: this.configState.config.hedgeRatio,
                  reason: msg,
                  now: nowMs,
                });
                await this.triggerHalt(msg);
              } else if (remote.status === 'open') {
                orphanOrders.push(remote);
              }
            } else if (['prepared', 'open', 'canceling', 'unknown'].includes(local.status)) {
              await this.applyRemoteCowOrderState(local, remote, signal);
            } else if (hasFill) {
              const totalApx = local.side === 'buy_apx' ? execBuy : execSell;
              if (local.status !== 'filled' || totalApx > BigInt(local.accountedApxRaw)) {
                const nowMs = this.now();
                const msg = `冷启动检测到本地已终态（${local.status}）CoW 订单 ${local.orderUid.slice(0, 12)} 在远端存在未记账成交（executedSell=${remote.executedSellAmount}, executedBuy=${remote.executedBuyAmount}），已转人工核查并熔断停机`;
                this.store.recordOnchainLateFillAttention({
                  orderUid: local.orderUid,
                  filledAmountRaw: execSell > 0n ? execSell : BigInt(local.sellAmountRaw),
                  ...(execSell > 0n ? { executedSellRaw: execSell } : {}),
                  ...(execBuy > 0n ? { executedBuyRaw: execBuy } : {}),
                  positionId: randomUUID(),
                  hedgeRatio: this.configState.config.hedgeRatio,
                  reason: msg,
                  now: nowMs,
                });
                await this.triggerHalt(msg);
              }
            }
          }
          if (epoch !== this.walletEpoch) return;
          if (orphanOrders.length > 0) {
            const orphanUids = orphanOrders.map(o => o.uid);
            if (mode === 'vault') {
              const nowMs = this.now();
              for (const remote of orphanOrders) {
                const isBuy = remote.sellToken === USDC_LOWER;
                const sellNum = scaleBigInt(BigInt(remote.sellAmount), isBuy ? APYX_DECIMALS.usdc : APYX_DECIMALS.apxUsd, 6);
                const buyNum = scaleBigInt(BigInt(remote.buyAmount), isBuy ? APYX_DECIMALS.apxUsd : APYX_DECIMALS.usdc, 6);
                const limitPrice = isBuy
                  ? (buyNum > 0 ? sellNum / buyNum : 0)
                  : (sellNum > 0 ? buyNum / sellNum : 0);
                this.store.insertCowOrder({
                  orderUid: remote.uid.toLowerCase(),
                  mode: 'live',
                  side: isBuy ? 'buy_apx' : 'sell_apx',
                  tierIndex: null,
                  positionId: null,
                  owner: tradeAddr,
                  sellToken: remote.sellToken.toLowerCase(),
                  buyToken: remote.buyToken.toLowerCase(),
                  sellAmountRaw: remote.sellAmount,
                  buyAmountRaw: remote.buyAmount,
                  executedSellRaw: remote.executedSellAmount,
                  executedBuyRaw: remote.executedBuyAmount,
                  accountedApxRaw: '0',
                  limitPriceUsd: Math.round(limitPrice * 1e6) / 1e6,
                  anchorCrAtCreate: 0,
                  discountPct: null,
                  validTo: remote.validTo,
                  status: 'canceling',
                  createdAt: nowMs,
                  updatedAt: nowMs,
                  cancelRequestedAt: null,
                  error: '冷启动发现 Vault 远端孤儿 CoW 挂单，发起链上作废',
                  walletMode: 'vault',
                  vaultAddress: vaultAddr,
                  signingScheme: 'eip1271',
                  operatorAddress: opAddr,
                  vaultEpoch: null,
                });
              }
              const action: VaultOperatorTxAction = orphanUids.length <= VAULT_MAX_INVALIDATE_BATCH
                ? { kind: 'invalidate_orders', orderUids: orphanUids.map(u => u.toLowerCase()) }
                : { kind: 'bump_epoch' };
              const res = await this.executeVaultOperatorTx(action, {
                reason: `冷启动自动作废 ${orphanUids.length} 笔 Vault 远端孤儿 CoW 挂单`,
                signal,
                throwOnError: false,
              });
              if (epoch !== this.walletEpoch) return;
              if (!res.tx || res.tx.status === 'rejected') {
                const msg = `冷启动作废 Vault 远端孤儿挂单失败，已阻止启动实盘：${res.error ?? '未知错误'}`;
                this.log(msg);
                this.bootRecoveryError = msg;
                this.bootRecovered = false;
                return;
              }
              if (res.tx.status === 'sent') {
                const ackMs = this.now();
                for (const uid of orphanUids) {
                  const cur = this.store.getCowOrder(uid.toLowerCase());
                  if (cur && cur.status === 'canceling') {
                    this.store.updateCowOrder({ ...cur, cancelRequestedAt: ackMs, updatedAt: ackMs });
                  }
                }
              }
              this.log(`冷启动已发出 Vault 链上作废交易（${action.kind}），覆盖 ${orphanUids.length} 笔远端孤儿挂单`);
            } else {
              const signed = signCowCancellations(orphanUids, walletOperatorPrivateKey(walletSnap));
              await this.cow.cancelOrders(signed.payload, signal);
              if (epoch !== this.walletEpoch) return;
              this.log(`冷启动自动撤销 ${orphanUids.length} 笔远端孤儿 CoW 挂单`);
            }
          }
          if (epoch !== this.walletEpoch) return;
          if (mode === 'vault') {
            const unsubmitted = this.store.listTrackingCowOrders('live').filter(
              o => o.walletMode === 'vault' && lower(o.owner) === tradeAddr && o.status === 'canceling' && o.cancelRequestedAt === null && !this.hasPendingVaultCancelFor(o),
            );
            if (unsubmitted.length > 0) {
              const msg = `冷启动仍有 ${unsubmitted.length} 笔 Vault 待撤挂单尚未送达链上作废，已阻止启动实盘`;
              this.log(msg);
              this.bootRecoveryError = msg;
              this.bootRecovered = false;
              return;
            }
          }
        } catch (error) {
          if (epoch !== this.walletEpoch) return;
          const msg = `冷启动拉取 CoW 账户挂单失败，暂禁启动实盘（监控与观察模式不受影响）：${sanitizeExecError(error)}`;
          this.log(msg);
          this.bootRecoveryError = msg;
          this.bootRecovered = false;
          return;
        }
      }

      // 再次扫描，收尾由 CoW 核单新推进的持仓
      await this.recoverInterruptedPositions(signal);
      if (epoch !== this.walletEpoch) return;

      this.bootRecovered = true;
      this.bootRecoveryError = null;
    } catch (error) {
      if (epoch !== this.walletEpoch) return;
      this.bootRecoveryError = sanitizeExecError(error);
      this.bootRecovered = false;
    } finally {
      if (epoch === this.walletEpoch) {
        this.lastAttemptedRecoveryEpoch = epoch;
      }
    }
  }

  private async recoverInterruptedPositions(signal: AbortSignal): Promise<void> {
    const activeLive = this.store.listActivePositions('live');
    for (const pos of activeLive) {
      if (signal.aborted) break;
      if (pos.status === 'hedging') {
        if (!this.hedger.configured()) {
          const reason = `重启发现中断中的实盘对冲持仓 ${pos.id.slice(0, 8)}，但未配置 Binance 执行账户，已转人工核对`;
          this.store.updatePosition({ ...pos, status: 'attention', attentionReason: reason, updatedAt: this.now() });
          await this.triggerHalt(reason);
          continue;
        }
        const res = await this.hedger.hedgePosition(pos.id, this.configState.config, signal);
        const latest = this.store.getPosition(pos.id);
        if (res.ok && latest && latest.status === 'hedging') {
          this.store.updatePosition({ ...latest, status: 'hedged', updatedAt: this.now() });
          this.onAlert?.(
            'apyx-progress',
            `【Apyx 重启续对冲完成】持仓 ${pos.id.slice(0, 8)} 已补齐 STRCUSDT 对冲（累计空单 ${latest.hedgedStrcQty}）`,
          );
        }
      } else if (pos.status === 'unwinding') {
        if (isPositionApxCleared(pos)) {
          const netShort = sub(pos.hedgedStrcQty, pos.unwoundStrcQty);
          if (cmp(netShort, '0') > 0) {
            if (!this.hedger.configured()) {
              const reason = `重启发现已卖出 apxUSD 但仍有未平 STRC 空单（${netShort}）的持仓 ${pos.id.slice(0, 8)}，缺少 Binance 账户，已转人工`;
              this.store.updatePosition({ ...pos, status: 'attention', attentionReason: reason, updatedAt: this.now() });
              await this.triggerHalt(reason);
              continue;
            }
            await this.hedger.unwindShort(pos.id, netShort, this.configState.config, signal);
          }
          // 无论刚补平空单还是平空单已由 recoverUnsettledHedges 核清归零，均推进终结防止卡死在 unwinding
          this.tryFinalizePosition(pos.id, true);
        }
      }
    }
  }

  private async reconcilePendingApproves(signal: AbortSignal): Promise<void> {
    if (!this.wallet) return;
    const pending = this.store.listPendingApproveTxs();
    if (pending.length === 0) return;
    const rpc = this.makeRpc(resolveWalletRpcUrl(this.wallet), signal);
    for (const tx of pending) {
      if (signal.aborted) break;
      try {
        const res = await checkApproveReceipt(rpc, tx.owner, tx.txHash, tx.nonce, {
          submittedAt: tx.createdAt,
          status: tx.status === 'prepared' ? 'prepared' : 'sent',
          now: this.now,
        });
        if (res.state !== 'pending') {
          this.store.updateApproveTx({
            ...tx,
            status: res.state,
            blockNumber: res.blockNumber,
            blockHash: res.blockHash,
            updatedAt: this.now(),
            error: res.state === 'confirmed' ? null : (res.state === 'reverted' ? '授权交易链上回滚' : '同 nonce 已被其他交易替换'),
          });
          if (res.state === 'confirmed') {
            await this.refreshWalletOnchainState(signal, true).catch(() => undefined);
          }
        }
      } catch (error) {
        this.log(`核对授权回执失败：${sanitizeExecError(error)}`);
      }
    }
  }

  private async reconcilePendingVaultTxs(signal: AbortSignal): Promise<void> {
    if (!this.wallet) return;
    const pending = this.store.listPendingVaultTxs();
    if (pending.length === 0) return;
    const rpc = this.makeRpc(resolveWalletRpcUrl(this.wallet), signal);
    for (const tx of pending) {
      if (signal.aborted) break;
      try {
        const res = await checkApproveReceipt(rpc, tx.operatorAddress, tx.txHash, tx.nonce, {
          submittedAt: tx.createdAt,
          status: tx.status === 'prepared' ? 'prepared' : 'sent',
          now: this.now,
        });
        if (res.state === 'pending') continue;
        const nowMs = this.now();
        this.store.updateVaultTx({
          ...tx,
          status: res.state,
          blockNumber: res.blockNumber,
          blockHash: res.blockHash,
          updatedAt: nowMs,
          error: res.state === 'confirmed' ? null : (res.state === 'reverted' ? 'Vault 链上风控交易执行回滚' : '同 nonce 已被其他交易替换'),
        });

        const uids = tx.orderUids.map(x => x.toLowerCase());

        if (res.state === 'confirmed') {
          this.lastVaultCancelFailAt = 0;
          this.lastVaultCancelFailEthWei = null;
          await this.refreshWalletOnchainState(signal, true).catch(() => undefined);
          if (tx.kind === 'invalidate_orders') {
            for (const uid of uids) {
              if (signal.aborted) break;
              const local = this.store.getCowOrder(uid);
              if (!local || ['filled', 'canceled', 'expired', 'rejected'].includes(local.status)) continue;
              const filled = await readOnchainCowFilledAmount(rpc, uid);
              if (filled === COW_INVALIDATED_FILLED_AMOUNT) {
                this.store.updateCowOrder({
                  ...local,
                  status: 'canceled',
                  cancelRequestedAt: local.cancelRequestedAt ?? nowMs,
                  updatedAt: nowMs,
                  error: null,
                });
              } else if (filled > 0n) {
                const remote = await this.cow.getOrder(uid, signal).catch(() => null);
                if (remote && BigInt(remote.executedSellAmount) > 0n && BigInt(remote.executedBuyAmount) > 0n) {
                  await this.applyRemoteCowOrderState(local, remote, signal);
                } else {
                  const msg = `链上作废核查发现 CoW 单 ${uid.slice(0, 12)} 实际已先成交（filledAmount=${filled.toString()}），请人工核对钱包与对冲`;
                  const remoteSell = remote ? BigInt(remote.executedSellAmount) : 0n;
                  const remoteBuy = remote ? BigInt(remote.executedBuyAmount) : 0n;
                  this.store.recordOnchainLateFillAttention({
                    orderUid: uid,
                    filledAmountRaw: filled,
                    executedSellRaw: remoteSell > filled ? remoteSell : filled,
                    ...(remoteBuy > 0n ? { executedBuyRaw: remoteBuy } : {}),
                    positionId: randomUUID(),
                    hedgeRatio: this.configState.config.hedgeRatio,
                    reason: msg,
                    now: nowMs,
                  });
                  await this.triggerHalt(msg);
                }
              } else {
                this.store.updateCowOrder({
                  ...local,
                  status: 'canceling',
                  cancelRequestedAt: local.cancelRequestedAt ?? nowMs,
                  updatedAt: nowMs,
                  error: 'Vault 链上作废已确认，等待状态收敛',
                });
              }
            }
          } else {
            const txVault = lower(tx.vaultAddress);
            for (const order of this.store.listTrackingCowOrders('live')) {
              if (order.walletMode !== 'vault' || lower(order.owner) !== txVault) continue;
              if (order.status === 'canceling' || (tx.kind === 'emergency_pause' && ['prepared', 'open', 'unknown'].includes(order.status))) {
                this.store.updateCowOrder({
                  ...order,
                  status: 'canceling',
                  cancelRequestedAt: order.cancelRequestedAt ?? nowMs,
                  updatedAt: nowMs,
                  error: tx.kind === 'emergency_pause' ? 'Vault emergencyPause 已链上确认' : 'Vault orderEpoch 已递增，旧挂单已失效',
                });
              }
            }
          }
        } else {
          // reverted / replaced：解除已送达锁以便下拍重试或人工介入
          const resetUids = new Set(uids);
          for (const order of this.store.listTrackingCowOrders('live')) {
            if (order.status === 'canceling' && order.walletMode === 'vault' && lower(order.owner) === lower(tx.vaultAddress)) {
              if (tx.kind !== 'invalidate_orders' || resetUids.has(order.orderUid.toLowerCase())) {
                this.store.updateCowOrder({
                  ...order,
                  cancelRequestedAt: null,
                  updatedAt: nowMs,
                  error: `Vault 链上撤单交易（${tx.kind}）${res.state === 'reverted' ? '回滚' : '被替换'}，待重发`,
                });
              }
            }
          }
          this.onAlert?.('apyx-fault', `【Apyx Vault 链上风控交易异常】动作 ${tx.kind}（${tx.txHash.slice(0, 12)}…）${res.state === 'reverted' ? '链上回滚' : '同 nonce 被替换'}`);
        }
      } catch (error) {
        this.log(`核对 Vault 链上交易回执失败：${sanitizeExecError(error)}`);
      }
    }
  }

  private async refreshWalletOnchainState(signal: AbortSignal, force: boolean): Promise<void> {
    const epoch = this.walletEpoch;
    const walletSnap = this.wallet;
    const mode = walletSnap ? walletModeOf(walletSnap) : null;
    const opAddr = walletSnap ? walletOperatorAddress(walletSnap) : null;
    const tradeAddr = walletSnap ? walletTradingAddress(walletSnap) : null;
    const vaultAddr = walletSnap ? walletVaultAddress(walletSnap) : null;
    if (!walletSnap || !mode || !opAddr || !tradeAddr) return;
    if (!force && this.now() - this.lastWalletPollAt < WALLET_STATE_POLL_MS) return;
    this.lastWalletPollAt = this.now();
    const rpc = this.makeRpc(resolveWalletRpcUrl(walletSnap), signal);
    try {
      if (mode === 'vault' && vaultAddr) {
        const { onchain, vault } = await readOnchainVaultWalletState(rpc, vaultAddr, opAddr, this.now);
        if (epoch !== this.walletEpoch) return;
        this.onchainWallet = onchain;
        this.onchainVault = vault;
      } else {
        const onchain = await readOnchainWalletState(rpc, opAddr, this.now);
        if (epoch !== this.walletEpoch) return;
        this.onchainWallet = onchain;
        this.onchainVault = null;
      }
      if (this.lastVaultCancelFailEthWei !== null && BigInt(this.onchainWallet.ethWei) > BigInt(this.lastVaultCancelFailEthWei)) {
        this.lastVaultCancelFailEthWei = null;
        this.lastVaultCancelFailAt = 0;
      }
      this.onchainWalletError = null;
      this.lastWalletPollAt = this.now();
    } catch (error) {
      if (epoch !== this.walletEpoch) return;
      this.onchainWalletError = sanitizeExecError(error);
    }
  }

  /** 后台轮询待部署金库：刷新 Operator 余额/估算费，核对在途部署上链并自动转正，或检测 Nonce 已被消耗但部署失败。 */
  private async pollVaultSetup(signal: AbortSignal): Promise<void> {
    const epoch = this.walletEpoch;
    const setup = this.vaultSetup;
    if (!setup || this.wallet || signal.aborted || this.closed) return;
    if (!this.ensureStagedSetupOnDisk(setup)) return;
    const stagedOp = lower(addressOf(setup.operatorPrivateKey));
    const rpc = this.makeRpc(resolveWalletRpcUrl(setup), signal);

    let status: ApyxVaultSetupOnchainStatus;
    try {
      status = await readVaultSetupOnchainStatus(rpc, setup, this.now);
    } catch (error) {
      if (epoch === this.walletEpoch && this.vaultSetup === setup) {
        this.vaultSetupRpcError = sanitizeExecError(error);
        this.vaultSetupMissingCount = 0;
      }
      return;
    }
    if (epoch !== this.walletEpoch || this.vaultSetup !== setup || this.wallet || this.closed) return;
    this.vaultSetupStatus = status;
    this.vaultSetupRpcError = null;

    if (setup.deploy) {
      const targetAddr = setup.deploy.expectedVaultAddress;
      let checked: { onchain: ApyxOnchainWalletState; vault: ApyxOnchainVaultState } | null = null;
      try {
        checked = await readOnchainVaultWalletState(rpc, targetAddr, stagedOp, this.now);
      } catch (error) {
        if (epoch === this.walletEpoch && this.vaultSetup === setup) {
          this.vaultSetupRpcError = sanitizeExecError(error);
          this.vaultSetupMissingCount = 0;
        }
        return;
      }
      if (epoch !== this.walletEpoch || this.vaultSetup !== setup || this.wallet || this.closed) return;

      if (
        checked.vault.codeVerified
        && checked.vault.owner === setup.expectedOwner
        && checked.vault.operatorMatches
        && checked.vault.ownerSeparationOk
      ) {
        const verifiedState = checked;
        await this.enqueueLifecycle(async () => {
          if (this.closed || epoch !== this.walletEpoch || this.vaultSetup !== setup || this.wallet) return;
          if (!this.ensureStagedSetupOnDisk(setup)) return;
          this.adoptDeployedVault(setup, targetAddr, verifiedState, '已部署并核验');
        });
        return;
      }

      // L093：已读到标准合约字节码但 getVaultState() 瞬时读不到（owner === null）属于不完整读取，严禁累加缺码计数
      if (checked.vault.codeVerified && checked.vault.owner === null) {
        this.vaultSetupMissingCount = 0;
        return;
      }

      // 仅在同一 RPC 批次中确认 nonce 已前进、且明确读出无标准代码或确定参数不匹配时才允许累计缺码收敛
      const codeReadOk = checked.vault.codeVerified || !checked.vault.error?.startsWith('读取金库合约代码失败');
      if (codeReadOk && checked.onchain.nonce > setup.deploy.nonce) {
        this.vaultSetupMissingCount += 1;
        if (this.vaultSetupMissingCount >= VAULT_DEPLOY_MISSING_LIMIT) {
          const failedNonce = setup.deploy.nonce;
          await this.enqueueLifecycle(async () => {
            if (this.closed || epoch !== this.walletEpoch || this.vaultSetup !== setup || this.wallet) return;
            if (!this.ensureStagedSetupOnDisk(setup)) return;
            this.syncStagedDeployCommands(setup);
            const { deploy: _dropped, ...rest } = setup;
            writeApyxVaultSetup(this.dataDir, rest);
            this.vaultSetup = rest;
            this.vaultSetupMissingCount = 0;
            this.vaultSetupScannedNonce = null;
            this.vaultSetupDeployError = `部署交易未成功：Nonce #${failedNonce} 已被消耗，但预计地址上未检测到标准 ApyxCowVault 代码（可能已回滚或热钱包另发了交易），核对余额后可重新部署`;
            this.log(`Vault 部署未成功（Nonce #${failedNonce} 已消耗但目标地址无预期字节码）`);
          });
        }
      } else {
        this.vaultSetupMissingCount = 0;
      }
      return;
    }

    // 尚未发出部署交易时，随 Nonce 变化自动扫描是否已为同一 Owner 部署过标准合约
    if (this.vaultSetupScannedNonce !== status.nonce) {
      let found: string | null | undefined;
      try {
        found = await findExistingVaultContract(rpc, this.dataDir, stagedOp, setup.expectedOwner, status.nonce);
      } catch {
        found = undefined;
      }
      if (epoch !== this.walletEpoch || this.vaultSetup !== setup || this.wallet || this.closed) return;
      if (typeof found === 'string') {
        try {
          const verified = await readOnchainVaultWalletState(rpc, found, stagedOp, this.now);
          if (
            verified.vault.codeVerified
            && verified.vault.owner === setup.expectedOwner
            && verified.vault.operatorMatches
            && verified.vault.ownerSeparationOk
          ) {
            await this.enqueueLifecycle(async () => {
              if (this.closed || epoch !== this.walletEpoch || this.vaultSetup !== setup || this.wallet) return;
              if (!this.ensureStagedSetupOnDisk(setup)) return;
              this.adoptDeployedVault(setup, found, verified, '已自动沿用历史合约');
            });
          }
        } catch { /* retry next poll */ }
      } else if (found === null) {
        this.vaultSetupScannedNonce = status.nonce;
      }
    }
  }

  /**
   * 读取 Binance 执行连接器新鲜 STRCUSDT 盘口（不写入急跌历史样本，供单轮采样与退出定价复用）：
   * - 支持为 urgent 减险通道绑定短超时（使用 anySignal 遵守 L206，结束后同步清理定时器与转发链接，零泄漏）；
   * - 仅在 fallbackLastBook=true（urgent 审计回退）时允许超时/失败回落 hedger.lastBook()，
   *   仍由 resolveFreshStrcPrice 统一核验新鲜度；非紧急路径严禁使用缓存旧盘口。
   */
  private async readFreshStrcBook(
    maxAgeMs: number,
    signal: AbortSignal,
    options?: { timeoutMs?: number; fallbackLastBook?: boolean },
  ): Promise<{ bid: string; ask: string; receivedAt: number } | null> {
    if (!this.hedger.configured()) return null;
    const timeoutMs = options?.timeoutMs;
    const fallback = () => (options?.fallbackLastBook ? this.hedger.lastBook() : null);
    if (timeoutMs === undefined) {
      try {
        return await this.hedger.readBook(signal, maxAgeMs);
      } catch {
        return fallback();
      }
    }
    if (signal.aborted) return fallback();
    const localCtrl = new AbortController();
    const bookSignal = anySignal([signal, localCtrl.signal]);
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    try {
      const readPromise = this.hedger.readBook(bookSignal, maxAgeMs);
      readPromise.catch(() => undefined);
      const raceAbort = new Promise<null>(resolve => {
        if (bookSignal.aborted) {
          resolve(null);
          return;
        }
        onAbort = () => resolve(null);
        bookSignal.addEventListener('abort', onAbort, { once: true });
        timeoutTimer = setTimeout(() => {
          localCtrl.abort(new DOMException('urgent strc quote timeout', 'TimeoutError'));
          resolve(null);
        }, Math.max(0, timeoutMs));
        timeoutTimer.unref?.();
      });
      const book = await Promise.race([readPromise, raceAbort]);
      return book ?? fallback();
    } catch {
      return fallback();
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (onAbort) bookSignal.removeEventListener('abort', onAbort);
      if (!localCtrl.signal.aborted) localCtrl.abort();
    }
  }

  /**
   * 在给定时刻 nowMs 按运行模式解析同时间窗新鲜 STRC 现价（L100）：
   * - live 模式严守实盘铁律：仅采信 Binance 执行连接器新鲜盘口，绝不回落至监控公开报价（含 Hyperliquid）；
   * - observe 模式优先采信新鲜 Binance 连接器盘口，缺失/过期时可回落至新鲜监控对照报价。
   */
  private resolveFreshStrcPrice(
    mode: ApyxExecMode,
    snap: ApyxSnapshotView,
    binanceBook: { bid: string; ask: string; receivedAt: number } | null,
    nowMs: number,
    maxAgeMs: number,
  ): { price: number | null; source: string; fresh: boolean; ageMs: number | null } {
    let price: number | null = null;
    let source = 'none';
    let updatedAt: number | null = null;

    if (binanceBook) {
      const mid = (Number(binanceBook.bid) + Number(binanceBook.ask)) / 2;
      const bookAge = Math.max(0, nowMs - binanceBook.receivedAt);
      if (Number.isFinite(mid) && mid > 0 && bookAge <= maxAgeMs) {
        price = mid;
        source = 'binance_connector';
        updatedAt = binanceBook.receivedAt;
      }
    }
    if (
      price === null
      && mode === 'observe'
      && snap.strc.markPrice !== null
      && Number.isFinite(snap.strc.markPrice)
      && snap.strc.markPrice > 0
      && snap.sources.strc.ok
      && snap.sources.strc.at !== null
    ) {
      price = snap.strc.markPrice;
      source = snap.strc.source;
      updatedAt = snap.sources.strc.at;
    }

    const ageMs = updatedAt !== null ? Math.max(0, nowMs - updatedAt) : null;
    const fresh = price !== null && ageMs !== null && ageMs <= maxAgeMs;
    return { price: fresh ? price : null, source, fresh, ageMs };
  }

  private async sampleStrcPrice(
    snap: ApyxSnapshotView,
    signal: AbortSignal,
  ): Promise<{
    price: number | null;
    source: string;
    fresh: boolean;
    ageMs: number | null;
    binanceBook: { bid: string; ask: string; receivedAt: number } | null;
  }> {
    const maxAgeMs = this.configState.config.maxStrcStaleSec * 1000;
    const binanceBook = await this.readFreshStrcBook(maxAgeMs, signal);
    const t = this.now();
    const resolved = this.resolveFreshStrcPrice(this.mode, snap, binanceBook, t, maxAgeMs);
    if (resolved.fresh && resolved.price !== null) {
      this.strcSamples.push({ at: t, price: resolved.price });
      const cutoff = t - STRC_HISTORY_WINDOW_MS;
      while (this.strcSamples.length > 0 && this.strcSamples[0]!.at < cutoff) {
        this.strcSamples.shift();
      }
    }
    return { ...resolved, binanceBook };
  }

  private computeStrcDrops(): { drop1mPct: number | null; drop5mPct: number | null } {
    if (this.strcSamples.length < 2) return { drop1mPct: null, drop5mPct: null };
    const latest = this.strcSamples[this.strcSamples.length - 1]!;
    let high1m = latest.price;
    let high5m = latest.price;
    for (const s of this.strcSamples) {
      const dt = latest.at - s.at;
      if (dt <= 60_000 && s.price > high1m) high1m = s.price;
      if (dt <= 300_000 && s.price > high5m) high5m = s.price;
    }
    const drop1mPct = high1m > 0 ? Math.round(((high1m - latest.price) / high1m) * 10000) / 100 : null;
    const drop5mPct = high5m > 0 ? Math.round(((high5m - latest.price) / high5m) * 10000) / 100 : null;
    return { drop1mPct, drop5mPct };
  }

  private async checkRiskAndMaybeHalt(
    snap: ApyxSnapshotView,
    strcLive: { price: number | null; fresh: boolean; ageMs: number | null },
    cfg: ApyxExecConfig,
    _signal: AbortSignal,
  ): Promise<boolean> {
    const t = this.now();

    // 1) 检查链上 Capped CR 绝对下限与单轮骤降（触发 halted）
    const cr = snap.protocol.cappedCr;
    const crRound = snap.protocol.cappedCrRoundId;
    if (cr !== null) {
      if (cr < cfg.minCappedCr) {
        await this.triggerHalt(`链上 Capped CR（${cr.toFixed(4)}）跌破安全下限 ${cfg.minCappedCr.toFixed(4)}`);
        return true;
      }
      if (crRound && crRound !== this.lastSeenCrRoundId) {
        if (this.lastSeenCrValue !== null && this.lastSeenCrValue > 0) {
          const dropPct = ((this.lastSeenCrValue - cr) / this.lastSeenCrValue) * 100;
          if (dropPct >= cfg.crDropStepPct) {
            this.lastSeenCrRoundId = crRound;
            this.lastSeenCrValue = cr;
            this.store.setMeta('last_cr_round_id', crRound);
            this.store.setMeta('last_cr_value', String(cr));
            await this.triggerHalt(`链上 Capped CR 单轮骤降 ${dropPct.toFixed(2)}%（触发 >= ${cfg.crDropStepPct}% 熔断）`);
            return true;
          }
        }
        this.lastSeenCrRoundId = crRound;
        this.lastSeenCrValue = cr;
        this.store.setMeta('last_cr_round_id', crRound);
        this.store.setMeta('last_cr_value', String(cr));
      }
    }

    // 2) 检查当日已实现亏损硬熔断
    const todayPnl = this.store.sumTodayRealizedPnl(utcDayStart(t), this.mode);
    if (todayPnl <= -cfg.maxDailyLossUsd) {
      await this.triggerHalt(`当日已实现亏损 $${Math.abs(todayPnl).toFixed(2)} 达到上限 $${cfg.maxDailyLossUsd}`);
      return true;
    }

    // 3) 检查待人工核对异常仓位
    const attention = this.store.listActivePositions(this.mode).filter(p => p.status === 'attention');
    if (attention.length > 0) {
      await this.triggerHalt(`存在 ${attention.length} 笔待人工核对的异常持仓`);
      return true;
    }

    // 4) 检查 STRC 1m / 5m 急跌（触发买单全撤 + 冷却）
    const { drop1mPct, drop5mPct } = this.computeStrcDrops();
    if (drop1mPct !== null && drop1mPct >= cfg.strcDrop1mPct) {
      this.cooldownUntil = t + cfg.strcCooldownSec * 1000;
      this.cooldownReason = `STRC 1分钟急跌 ${drop1mPct.toFixed(2)}%（>= ${cfg.strcDrop1mPct}%），已撤买单并冷却 ${cfg.strcCooldownSec}s`;
      this.blockReason = this.cooldownReason;
      this.onAlert?.('apyx-fault', `【Apyx 急跌熔断撤单】${this.cooldownReason}`);
      return true;
    }
    if (drop5mPct !== null && drop5mPct >= cfg.strcDrop5mPct) {
      this.cooldownUntil = t + cfg.strcCooldownSec * 1000;
      this.cooldownReason = `STRC 5分钟急跌 ${drop5mPct.toFixed(2)}%（>= ${cfg.strcDrop5mPct}%），已撤买单并冷却 ${cfg.strcCooldownSec}s`;
      this.blockReason = this.cooldownReason;
      this.onAlert?.('apyx-fault', `【Apyx 急跌熔断撤单】${this.cooldownReason}`);
      return true;
    }
    if (this.cooldownUntil !== null && t < this.cooldownUntil) {
      this.blockReason = this.cooldownReason ?? '急跌冷却中';
      return true;
    }
    this.cooldownUntil = null;
    this.cooldownReason = null;

    // 5) 检查主网 RPC 与 STRC 行情新鲜度
    const rpcAgeMs = snap.sources.rpc.at !== null ? t - snap.sources.rpc.at : Infinity;
    if (!snap.sources.rpc.ok || rpcAgeMs > cfg.maxRpcStaleSec * 1000) {
      this.blockReason = `以太坊主网监控快照陈旧或不可用（${Number.isFinite(rpcAgeMs) ? `${Math.round(rpcAgeMs / 1000)}s` : '未采集'}）`;
      return true;
    }
    if (this.mode === 'live' && !strcLive.fresh) {
      this.blockReason = 'Binance STRCUSDT 实时盘口过期或不可用，暂停挂新买单';
      return true;
    }
    if (this.mode === 'live' && this.onchainWallet) {
      const mode = this.walletMode();
      const ethNum = scaleBigInt(BigInt(this.onchainWallet.ethWei), 18, 6);
      if (ethNum < cfg.minEthGas) {
        this.blockReason = `${mode === 'vault' ? 'Vault Operator' : '热钱包'} ETH 余额（${ethNum.toFixed(4)}）低于警戒线 ${cfg.minEthGas} ETH`;
        return true;
      }
      if (mode === 'vault') {
        if (this.lastVaultCancelFailEthWei !== null && BigInt(this.onchainWallet.ethWei) <= BigInt(this.lastVaultCancelFailEthWei)) {
          this.blockReason = 'Vault 上次链上撤单因 Operator ETH Gas 不足或费用超限失败，已 fail-closed 冻结新买单直至补充 ETH';
          return true;
        }
        const v = this.onchainVault;
        if (!v) {
          this.blockReason = this.onchainWalletError ?? '尚未读到 ApyxCowVault 链上状态，暂停挂新买单';
          return true;
        }
        if (v.error) {
          this.blockReason = `读取 ApyxCowVault 状态失败：${v.error}`;
          return true;
        }
        if (!v.codeVerified) {
          await this.triggerHalt(v.codeHashMismatch ? 'Vault 地址合约字节码与 ApyxCowVault 标准产物不一致' : 'Vault 地址未检测到 ApyxCowVault 合约代码');
          return true;
        }
        if (!v.operatorMatches) {
          await this.triggerHalt('ApyxCowVault 链上 operator 已变更，不再匹配当前服务器热钱包');
          return true;
        }
        if (!v.ownerSeparationOk) {
          await this.triggerHalt('ApyxCowVault 链上 owner 与 operator/vault 重合，违反冷热分权安全规则');
          return true;
        }
        const expectedOwner = this.wallet ? walletExpectedOwner(this.wallet) : null;
        if (expectedOwner && v.owner !== expectedOwner) {
          await this.triggerHalt(`ApyxCowVault 链上 Owner（${v.owner ?? '未知'}）与已配置的期望冷钱包（${expectedOwner}）不一致`);
          return true;
        }
        if (v.paused) {
          await this.triggerHalt('ApyxCowVault 当前处于链上暂停状态（paused=true）');
          return true;
        }
        if (v.oracleValid !== true) {
          this.blockReason = 'Chainlink CR 预言机在 Vault 视角下无效、越界或超期，暂停挂新买单';
          return true;
        }
        if (v.maxOrderDuration !== null && v.maxOrderDuration < 60) {
          this.blockReason = `ApyxCowVault GuardConfig.maxOrderDuration（${v.maxOrderDuration}s）低于 60s 最低要求`;
          return true;
        }
        if (v.maxOrderDuration !== null && cfg.orderTtlSec > v.maxOrderDuration) {
          this.blockReason = `配置 orderTtlSec（${cfg.orderTtlSec}s）超出 Vault GuardConfig.maxOrderDuration（${v.maxOrderDuration}s）`;
          return true;
        }
      }
    } else if (this.mode === 'live' && this.walletMode() === 'vault') {
      this.blockReason = this.onchainWalletError ?? '尚未读到 ApyxCowVault 链上状态，暂停挂新买单';
      return true;
    }
    return false;
  }

  private async refreshL205Status(signal: AbortSignal, force: boolean): Promise<void> {
    if (!this.binance || !this.binanceBinding) {
      this.l205BlockedReason = '未配置 Binance 执行账户';
      return;
    }
    const t = this.now();
    if (!force && t - this.lastL205CheckAt < L205_REFRESH_MS) return;
    this.lastL205CheckAt = t;

    try {
      // 1) 同进程本地锁与原生跨所规则（fail-closed）
      if (this.readLocalL205) {
        const local = this.readLocalL205();
        const hit = local.get(APYX_HEDGE_SYMBOL);
        if (hit) {
          this.l205BlockedReason = `L205 本地冲突：${hit}`;
          return;
        }
      }
      // 2) Aster 接针等兄弟模块忙碌校验
      if (this.peerBusySymbols?.().has(APYX_HEDGE_SYMBOL)) {
        this.l205BlockedReason = `L205 冲突：${APYX_HEDGE_SYMBOL} 正在被其他模块使用`;
        return;
      }
      // 3) 交易所外部持仓与挂单核对（允许本模块自己已登记的净空仓）
      const activeLive = this.store.listActivePositions('live');
      let ownNetShort = '0';
      for (const p of activeLive) {
        const net = sub(p.hedgedStrcQty, p.unwoundStrcQty);
        if (cmp(net, '0') > 0) ownNetShort = add(ownNetShort, net);
      }
      if (this.binance.nativePositions) {
        const posSnap = await this.binance.nativePositions(this.binanceBinding, { symbols: [APYX_HEDGE_SYMBOL], signal });
        let remoteShort = '0';
        for (const row of posSnap.positions) {
          if (row.symbol.toUpperCase() !== APYX_HEDGE_SYMBOL) continue;
          if (row.side === 'long' && !isZero(row.quantity)) {
            this.l205BlockedReason = `L205 冲突：Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 多头 ${row.quantity}`;
            return;
          }
          if (row.side === 'short') {
            remoteShort = add(remoteShort, row.quantity);
          }
        }
        // 无条件核对交易所空仓与本地账本净空仓一致（包含交易所空仓被 ADL/强平/外部平清归零的情况）
        if (this.hedger.activeInFlightCount() === 0 && cmp(remoteShort, ownNetShort) !== 0) {
          this.l205BlockedReason = `L205 冲突：Binance 账户 ${APYX_HEDGE_SYMBOL} 空仓（${remoteShort}）与本模块账本（${ownNetShort}）不一致`;
          return;
        }
      }
      if (this.binance.allOpenOrderSymbols && this.hedger.activeInFlightCount() === 0) {
        const openSyms = await this.binance.allOpenOrderSymbols(this.binanceBinding, { signal });
        if (openSyms.some(s => s.toUpperCase() === APYX_HEDGE_SYMBOL)) {
          this.l205BlockedReason = `L205 冲突：Binance 账户存在未成交的 ${APYX_HEDGE_SYMBOL} 挂单或条件单`;
          return;
        }
      }
      this.l205BlockedReason = null;
    } catch (error) {
      // fail-closed：读取 L205 状态失败时拒绝开新单
      this.l205BlockedReason = `L205 隔离核验读取失败（fail-closed）：${sanitizeExecError(error)}`;
    }
  }

  /** 持续跟踪所有未终态 CoW 订单：处理模拟成交、实盘 API 查单、30s 撤单保护窗及超时链上兜底核查。 */
  private async reconcileTrackingCowOrders(snap: ApyxSnapshotView, signal: AbortSignal): Promise<void> {
    const tracking = this.store.listTrackingCowOrders();
    const nowMs = this.now();
    const nowSec = Math.floor(nowMs / 1000);

    for (const order of tracking) {
      if (signal.aborted) break;

      if (order.mode === 'observe') {
        await this.reconcileObserveCowOrder(order, snap, nowMs, nowSec, signal);
        continue;
      }

      // 实盘 CoW 订单查单
      try {
        const remote = await this.cow.getOrder(order.orderUid, signal);
        this.consecutiveCowErrors = 0;
        if (remote) {
          await this.applyRemoteCowOrderState(order, remote, signal);
        } else {
          // 404 查无：仅在已过 validTo + 60s 宽限且链上 GPv2Settlement.filledAmount === 0 或 INVALIDATED 才判过期
          if (nowSec >= order.validTo + COW_EXPIRE_CHAIN_GRACE_SEC) {
            await this.reconcileUnknownExpiredOnchain(order, signal);
          } else if (order.status === 'canceling' && order.cancelRequestedAt === null) {
            if (order.walletMode !== 'vault' || !this.hasPendingVaultCancelFor(order)) {
              // 先前撤单请求未成功送达，继续尝试发送撤单
              await this.cancelOrderBatch([order], order.error ?? '重试撤销 CoW 挂单', signal);
            }
          } else if (order.status === 'canceling' && order.cancelRequestedAt !== null && nowMs - order.cancelRequestedAt >= this.cancelGraceMs) {
            // 未查到且已过撤单宽限，但尚未过 validTo，保持 unknown 等待到期后链上确认
            this.store.updateCowOrder({ ...order, status: 'unknown', updatedAt: nowMs, error: 'CoW API 查无此单，等待过期后链上复核' });
          }
        }
      } catch (error) {
        if (signal.aborted) break;
        this.consecutiveCowErrors++;
        this.log(`查询 CoW 订单 ${order.orderUid.slice(0, 12)} 失败：${sanitizeExecError(error)}`);
        if (this.consecutiveCowErrors >= MAX_CONSECUTIVE_COW_ERRORS && this.status === 'running' && this.mode === 'live') {
          await this.triggerHalt(`CoW OrderBook API 连续异常 ${this.consecutiveCowErrors} 次：${sanitizeExecError(error)}`);
        }
        // 已过期超 60s 时，即使 CoW API 挂掉也走主网 RPC 链上核查
        if (nowSec >= order.validTo + COW_EXPIRE_CHAIN_GRACE_SEC) {
          await this.reconcileUnknownExpiredOnchain(order, signal);
        }
      }
    }
  }

  private async reconcileObserveCowOrder(
    order: ApyxCowOrderRecord,
    snap: ApyxSnapshotView,
    nowMs: number,
    nowSec: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (order.status === 'canceling') {
      this.store.updateCowOrder({ ...order, status: 'canceled', updatedAt: nowMs });
      return;
    }
    if (nowSec >= order.validTo) {
      this.store.updateCowOrder({ ...order, status: 'expired', updatedAt: nowMs });
      return;
    }
    const curveSell = snap.curves.apxUsdc.spotSellPrice;
    const curveBuy = snap.curves.apxUsdc.spotBuyPrice;
    if (order.side === 'buy_apx' && curveSell !== null && curveSell <= order.limitPriceUsd) {
      const claim = this.store.claimBuyFillAndOpenPosition({
        orderUid: order.orderUid,
        executedSellRaw: order.sellAmountRaw,
        executedBuyRaw: order.buyAmountRaw,
        nextStatus: 'filled',
        updatedAt: nowMs,
        positionId: randomUUID(),
        hedgeRatio: this.configState.config.hedgeRatio,
      });
      if (claim && claim.newlyFilled && claim.position) {
        await this.hedgeOpenedPosition(claim.order, claim.position, claim.deltaApxRaw, claim.deltaUsdcRaw, signal);
      }
    } else if (order.side === 'sell_apx' && curveBuy !== null && curveBuy >= order.limitPriceUsd) {
      const claim = this.store.claimSellFillAndRecordExit({
        orderUid: order.orderUid,
        executedSellRaw: order.sellAmountRaw,
        executedBuyRaw: order.buyAmountRaw,
        nextStatus: 'filled',
        updatedAt: nowMs,
      });
      if (claim && claim.newlyFilled && claim.position) {
        await this.unwindAfterSellFill(claim.position, claim.deltaApxRaw, signal);
      }
    }
  }

  private async applyRemoteCowOrderState(
    local: ApyxCowOrderRecord,
    remote: CowRemoteOrder,
    signal: AbortSignal,
  ): Promise<void> {
    const nowMs = this.now();
    const nowSec = Math.floor(nowMs / 1000);
    const execSell = BigInt(remote.executedSellAmount);
    const execBuy = BigInt(remote.executedBuyAmount);

    // 防止异常 CoW API 响应返回 status='fulfilled' 却给 0 成交量导致静默放弃追踪
    if (remote.status === 'fulfilled' && (execSell <= 0n || execBuy <= 0n)) {
      this.log(`CoW 订单 ${local.orderUid.slice(0, 12)} 远端状态 fulfilled 但成交量为 0，按读异常处理并保持追踪`);
      return;
    }

    if (remote.status === 'fulfilled' || (execSell > 0n && execBuy > 0n)) {
      if (local.side === 'buy_apx') {
        const claim = this.store.claimBuyFillAndOpenPosition({
          orderUid: local.orderUid,
          executedSellRaw: remote.executedSellAmount,
          executedBuyRaw: remote.executedBuyAmount,
          nextStatus: 'filled',
          updatedAt: nowMs,
          positionId: randomUUID(),
          hedgeRatio: this.configState.config.hedgeRatio,
        });
        if (claim && claim.newlyFilled && claim.position) {
          await this.hedgeOpenedPosition(claim.order, claim.position, claim.deltaApxRaw, claim.deltaUsdcRaw, signal);
        }
      } else {
        const claim = this.store.claimSellFillAndRecordExit({
          orderUid: local.orderUid,
          executedSellRaw: remote.executedSellAmount,
          executedBuyRaw: remote.executedBuyAmount,
          nextStatus: 'filled',
          updatedAt: nowMs,
        });
        if (claim && claim.newlyFilled && claim.position) {
          await this.unwindAfterSellFill(claim.position, claim.deltaApxRaw, signal);
        }
      }
      return;
    }

    // 到期未报成交：必须熬过 validTo + 60s 链上宽限再以 GPv2Settlement.filledAmount 权威结清，防晚成交漏对冲
    if (remote.status === 'expired' || nowSec >= local.validTo) {
      if (nowSec >= local.validTo + COW_EXPIRE_CHAIN_GRACE_SEC) {
        await this.reconcileUnknownExpiredOnchain(local, signal);
      } else {
        this.store.updateCowOrder({
          ...local,
          status: local.status === 'canceling' ? 'canceling' : 'unknown',
          updatedAt: nowMs,
          error: '订单已到有效期，等待 60s 链上结算宽限后核验 filledAmount',
        });
      }
      return;
    }

    if (remote.status === 'cancelled') {
      if (local.walletMode === 'vault') {
        // Vault eip1271 订单严禁仅凭 CoW API cancelled + 30s 宽限直接释放档位，必须核实链上 filledAmount === 2^256-1 或等待 validTo+60s 结清
        if (this.wallet) {
          try {
            const rpc = this.makeRpc(resolveWalletRpcUrl(this.wallet), signal);
            const filled = await readOnchainCowFilledAmount(rpc, local.orderUid);
            if (filled === COW_INVALIDATED_FILLED_AMOUNT) {
              this.store.updateCowOrder({
                ...local,
                status: 'canceled',
                cancelRequestedAt: local.cancelRequestedAt ?? nowMs,
                updatedAt: nowMs,
                error: null,
              });
              return;
            }
            if (filled > 0n) {
              const msg = `CoW API 返回 cancelled 但链上 GPv2Settlement.filledAmount 证实 Vault 订单 ${local.orderUid.slice(0, 12)} 实际已成交（filledAmount=${filled.toString()}），请人工核对钱包与对冲`;
              this.store.recordOnchainLateFillAttention({
                orderUid: local.orderUid,
                filledAmountRaw: filled,
                executedSellRaw: execSell > filled ? execSell : filled,
                ...(execBuy > 0n ? { executedBuyRaw: execBuy } : {}),
                positionId: randomUUID(),
                hedgeRatio: this.configState.config.hedgeRatio,
                reason: msg,
                now: nowMs,
              });
              await this.triggerHalt(msg);
              return;
            }
          } catch (err) {
            this.log(`核验 Vault cancelled 订单 ${local.orderUid.slice(0, 12)} 链上 filledAmount 失败：${sanitizeExecError(err)}`);
          }
        }
        this.store.updateCowOrder({
          ...local,
          status: 'canceling',
          cancelRequestedAt: local.cancelRequestedAt,
          updatedAt: nowMs,
          error: local.error ?? 'CoW 返回 cancelled，等待链上 invalidate 或 validTo+60s 核清',
        });
        return;
      }

      // EOA 模式严守 30s 结算保护窗：禁止用 nowSec >= validTo 缩短；若尚未记录撤单时间则从首次观测到 cancelled 起算
      const cancelAt = local.cancelRequestedAt ?? nowMs;
      const graceElapsed = local.cancelRequestedAt !== null && (nowMs - cancelAt >= this.cancelGraceMs);
      this.store.updateCowOrder({
        ...local,
        status: graceElapsed ? 'canceled' : 'canceling',
        cancelRequestedAt: cancelAt,
        updatedAt: nowMs,
      });
      return;
    }

    if (remote.status === 'open') {
      if (local.status === 'canceling') {
        if (local.walletMode === 'vault') {
          // Vault 模式下若链上作废/递增代次/emergencyPause 已发出（cancelRequestedAt !== null）或在途，绝不因 CoW API 索引延迟重复打链上交易
          if (local.cancelRequestedAt === null && !this.hasPendingVaultCancelFor(local)) {
            await this.cancelOrderBatch([local], local.error ?? '远端仍挂单，自动重发 Vault 链上撤单', signal);
          }
        } else {
          // EOA 模式下先前撤单失败或未生效，远端仍处于 open 时立即持续重发链下撤单
          await this.cancelOrderBatch([local], local.error ?? '远端仍挂单，自动重发 CoW 撤单', signal);
        }
      } else if (local.status !== 'open') {
        this.store.updateCowOrder({ ...local, status: 'open', updatedAt: nowMs });
      }
    }
  }

  private async reconcileUnknownExpiredOnchain(order: ApyxCowOrderRecord, signal: AbortSignal): Promise<void> {
    if (!this.wallet) return;
    const rpc = this.makeRpc(resolveWalletRpcUrl(this.wallet), signal);
    try {
      const filled = await readOnchainCowFilledAmount(rpc, order.orderUid);
      if (filled === 0n || filled === COW_INVALIDATED_FILLED_AMOUNT) {
        this.store.updateCowOrder({
          ...order,
          status: filled === COW_INVALIDATED_FILLED_AMOUNT ? 'canceled' : 'expired',
          updatedAt: this.now(),
          error: null,
        });
      } else {
        // 链上证实有成交但 CoW API 未回报明细：单事务落盘 filled + attention 持仓，强制人工核实归档前禁重启实盘
        const msg = `链上核查证实已过期 CoW 单 ${order.orderUid.slice(0, 12)} 实际已成交（filledAmount=${filled.toString()}），但 CoW API 未返回明细，请人工核对钱包与对冲`;
        this.store.recordOnchainLateFillAttention({
          orderUid: order.orderUid,
          filledAmountRaw: filled,
          executedSellRaw: filled,
          positionId: randomUUID(),
          hedgeRatio: this.configState.config.hedgeRatio,
          reason: msg,
          now: this.now(),
        });
        await this.triggerHalt(msg);
      }
    } catch (error) {
      this.log(`链上核查已过期 CoW 单 ${order.orderUid.slice(0, 12)} 失败：${sanitizeExecError(error)}`);
    }
  }

  private async hedgeOpenedPosition(
    order: ApyxCowOrderRecord,
    pos: ApyxPositionRecord,
    deltaApxRaw: bigint,
    deltaUsdcRaw: bigint,
    signal: AbortSignal,
  ): Promise<void> {
    const cfg = this.configState.config;
    const apxNum = scaleBigInt(deltaApxRaw, APYX_DECIMALS.apxUsd, 6);
    const usdcNum = scaleBigInt(deltaUsdcRaw, APYX_DECIMALS.usdc, 6);
    const avgPrice = pos.entryAvgPriceUsd;

    const hedgeRes = await this.hedger.hedgePosition(pos.id, cfg, signal);
    const updated = this.store.getPosition(pos.id);
    if (hedgeRes.ok && updated && updated.status !== 'attention') {
      this.store.updatePosition({ ...updated, status: 'hedged', updatedAt: this.now() });
      this.onAlert?.(
        'apyx-progress',
        `【Apyx 接针成交并完成对冲】${order.mode === 'live' ? '实盘' : '观察'}买入 ${apxNum.toFixed(2)} apxUSD（均价 $${avgPrice.toFixed(4)}，花 $${usdcNum.toFixed(2)} USDC），同步做空 STRCUSDT ${hedgeRes.filledQty}（均价 $${hedgeRes.avgPrice ?? '-'}）`,
      );
    }
  }

  private async unwindAfterSellFill(
    pos: ApyxPositionRecord,
    deltaApxRaw: bigint,
    signal: AbortSignal,
  ): Promise<void> {
    const totalApx = BigInt(pos.apxQtyRaw);
    const netOpenShort = sub(pos.hedgedStrcQty, pos.unwoundStrcQty);
    if (cmp(netOpenShort, '0') > 0 && totalApx > 0n) {
      const fullySold = isPositionApxCleared(pos);
      let targetClose = netOpenShort;
      if (!fullySold) {
        const ratio = Number((deltaApxRaw * 10_000n) / totalApx) / 10_000;
        const step = this.hedger.lastRules()?.qtyStep ?? '0.01';
        targetClose = floorToStep(mul(pos.hedgedStrcQty, ratio.toFixed(4)), step);
      }
      if (!isZero(targetClose)) {
        const unwindRes = await this.hedger.unwindShort(pos.id, targetClose, this.configState.config, signal);
        if (!unwindRes.ok) return;
      }
    }
    this.tryFinalizePosition(pos.id, false);
  }

  private tryFinalizePosition(positionId: string, forceClose: boolean): void {
    const pos = this.store.getPosition(positionId);
    if (!pos || pos.status === 'closed' || pos.status === 'attention') return;
    const soldApx = BigInt(pos.apxSoldRaw);
    const netShort = sub(pos.hedgedStrcQty, pos.unwoundStrcQty);
    const minStep = this.hedger.lastRules()?.minQty ?? '0.01';
    const shortCleared = isZero(netShort) || cmp(netShort, minStep) < 0;
    const apxCleared = forceClose || isPositionApxCleared(pos);
    if (!shortCleared || !apxCleared) return;

    const entryUsdc = scaleBigInt(BigInt(pos.entryUsdcRaw), APYX_DECIMALS.usdc, 6);
    const exitUsdc = scaleBigInt(BigInt(pos.exitUsdcRaw), APYX_DECIMALS.usdc, 6);
    const spotPnl = forceClose && soldApx === 0n ? 0 : exitUsdc - entryUsdc;
    let hedgePnl = 0;
    if (pos.hedgeAvgPrice && pos.unwindAvgPrice && !isZero(pos.unwoundStrcQty)) {
      hedgePnl = (Number(pos.hedgeAvgPrice) - Number(pos.unwindAvgPrice)) * Number(pos.unwoundStrcQty);
    }
    const realizedPnl = Math.round((spotPnl + hedgePnl - pos.hedgeFeeUsd) * 100) / 100;
    const at = this.now();
    this.store.updatePosition({
      ...pos,
      status: 'closed',
      realizedPnlUsd: realizedPnl,
      closedAt: at,
      updatedAt: at,
    });
    this.onAlert?.(
      'apyx-progress',
      `【Apyx 回归平仓完成】持仓 ${pos.id.slice(0, 8)}（${pos.mode === 'live' ? '实盘' : '观察'}）已结清，实现净盈亏 ${realizedPnl >= 0 ? '+' : ''}$${realizedPnl.toFixed(2)}`,
    );
  }

  /** 评估已对冲持仓是否达到回归目标或最大持仓时长，自动挂出 CoW 卖单退出（仅 running/paused 且主网行情新鲜）。 */
  private async evaluateExitPositions(
    snap: ApyxSnapshotView,
    strcBinanceBook: { bid: string; ask: string; receivedAt: number } | null,
    signal: AbortSignal,
  ): Promise<void> {
    const active = this.store.listActivePositions().filter(p => p.status === 'hedged' || p.status === 'unwinding');
    if (active.length === 0) return;
    const cfg = this.configState.config;
    const nowMs = this.now();
    const maxStrcAgeMs = cfg.maxStrcStaleSec * 1000;
    const rpcAgeMs = snap.sources.rpc.at !== null ? nowMs - snap.sources.rpc.at : Infinity;
    const rpcFresh = snap.sources.rpc.ok && rpcAgeMs <= cfg.maxRpcStaleSec * 1000;
    const curveSell = snap.curves.apxUsdc.spotSellPrice;

    for (const pos of active) {
      if (signal.aborted || this.draining) break;
      if (isPositionApxCleared(pos)) {
        // apxUSD 已卖清（含 >=99.5% 残尘口径）但上次平空中断留有净空单时，按 positionId 串行互斥续平 STRC 空单
        await this.enqueuePositionWork(pos.id, async () => {
          const latest = this.store.getPosition(pos.id);
          if (!latest || latest.status === 'closed' || latest.status === 'hedging' || !isPositionApxCleared(latest)) return;
          const netShort = sub(latest.hedgedStrcQty, latest.unwoundStrcQty);
          if (cmp(netShort, '0') > 0) {
            await this.hedger.unwindShort(latest.id, netShort, cfg, signal);
          }
          this.tryFinalizePosition(latest.id, true);
        });
        continue;
      }
      if (!rpcFresh || curveSell === null || curveSell <= 0) continue;

      const existingSell = this.store.listTrackingCowOrders(pos.mode)
        .find(o => o.side === 'sell_apx' && o.positionId === pos.id);
      if (existingSell) continue;

      const strcLive = this.resolveFreshStrcPrice(pos.mode, snap, strcBinanceBook, nowMs, maxStrcAgeMs);
      const anchor = computeConservativeAnchor({
        cappedCr: snap.protocol.cappedCr,
        cappedCrOffHours: snap.protocol.cappedCrOffHours,
        strcOracleUsd: snap.protocol.strcOracleUsd,
        strcLiveUsd: strcLive.price,
        minCappedCr: cfg.minCappedCr,
      });

      const timedOut = nowMs - pos.openedAt >= cfg.maxHoldHours * 3_600_000;
      const anchorReady = anchor.ok && anchor.anchorCr !== null;
      // 实盘非紧急退场（无论美股盘中或休市）均须具备新鲜 Binance STRC 盘口，避免对冲端不可用时盲卖或盘中滞后退回高 cappedCr
      const liveStrcReady = pos.mode !== 'live' || strcLive.fresh;
      const targetReached = anchorReady && liveStrcReady && (curveSell / anchor.anchorCr!) >= cfg.exitTargetRatio;

      // 非紧急退场（含 unwinding 续挂）严格要求保守锚与实盘 Binance 盘口均就绪，否则 fail-closed 等待恢复；超时强平不受此限（L084）
      if (timedOut || (anchorReady && liveStrcReady && (pos.status === 'unwinding' || targetReached))) {
        try {
          await this.submitExitSellOrderForPosition(pos.id, timedOut, signal);
        } catch (error) {
          this.log(`持仓 ${pos.id.slice(0, 8)} 自动挂退出卖单失败：${sanitizeExecError(error)}`);
        }
      }
    }
  }

  private submitExitSellOrderForPosition(
    positionId: string,
    urgent: boolean,
    signal: AbortSignal,
    markDispatched?: () => void,
  ): Promise<void> {
    return this.enqueuePositionWork(positionId, async () => {
      const initialPos = this.store.getPosition(positionId);
      if (!initialPos || initialPos.status === 'closed') {
        if (markDispatched && initialPos?.status === 'closed') {
          throw new ContractError(409, 'already_closed', '该持仓已平仓结清');
        }
        return;
      }
      if (initialPos.status === 'hedging') {
        if (markDispatched) throw new ContractError(409, 'hedging_in_progress', '该持仓正在执行 Binance 对冲，请稍后再操作');
        return;
      }
      if (initialPos.status === 'attention') {
        if (markDispatched) throw new ContractError(409, 'invalid_status', `持仓当前状态（${initialPos.status}）不可发退出卖单`);
        return;
      }
      const cfg = this.configState.config;
      const remainingApx = BigInt(initialPos.apxQtyRaw) - BigInt(initialPos.apxSoldRaw);
      if (isPositionApxCleared(initialPos) || remainingApx <= 0n) {
        const netShort = sub(initialPos.hedgedStrcQty, initialPos.unwoundStrcQty);
        if (cmp(netShort, '0') > 0) {
          markDispatched?.();
          await this.hedger.unwindShort(initialPos.id, netShort, cfg, signal);
        }
        this.tryFinalizePosition(initialPos.id, true);
        return;
      }
      const existingSell = this.store.listTrackingCowOrders(initialPos.mode)
        .find(o => o.side === 'sell_apx' && o.positionId === initialPos.id);
      if (existingSell) return;

      const maxStrcAgeMs = cfg.maxStrcStaleSec * 1000;

      if (initialPos.mode === 'observe') {
        // L100/L091：先读取最新 STRC 盘口，再同步获取监控快照与时间戳并在同一时间窗计算保守锚与底线；urgent 绑定短超时防阻塞减险（L084/L206）
        const binanceBook = await this.readFreshStrcBook(
          maxStrcAgeMs,
          signal,
          urgent ? { timeoutMs: this.urgentStrcTimeoutMs, fallbackLastBook: true } : undefined,
        );
        if (!markDispatched && (this.draining || this.closed || (this.status !== 'running' && this.status !== 'paused'))) {
          return;
        }
        const pos = this.store.getPosition(positionId);
        if (!pos || pos.status === 'closed') {
          if (markDispatched && pos?.status === 'closed') throw new ContractError(409, 'already_closed', '该持仓在挂单前已平仓结清');
          return;
        }
        if (pos.status === 'hedging' || pos.status === 'attention') {
          if (markDispatched) throw new ContractError(409, 'invalid_status', `持仓当前状态（${pos.status}）不可发退出卖单`);
          return;
        }
        const remApx = BigInt(pos.apxQtyRaw) - BigInt(pos.apxSoldRaw);
        if (isPositionApxCleared(pos) || remApx <= 0n) return;
        if (this.store.listTrackingCowOrders(pos.mode).some(o => o.side === 'sell_apx' && o.positionId === pos.id)) {
          return;
        }

        const latestCfg = this.configState.config;
        const latestMaxStrcAgeMs = latestCfg.maxStrcStaleSec * 1000;
        const snap = this.getMonitorSnapshot();
        const nowMs = this.now();
        const rpcAgeMs = snap.sources.rpc.at !== null ? nowMs - snap.sources.rpc.at : Infinity;
        if (!snap.sources.rpc.ok || rpcAgeMs > latestCfg.maxRpcStaleSec * 1000) {
          throw new ContractError(502, 'rpc_stale', '以太坊主网监控行情未就绪或已过期，拒绝盲目挂出退出卖单');
        }
        const strcLive = this.resolveFreshStrcPrice('observe', snap, binanceBook, nowMs, latestMaxStrcAgeMs);
        const anchor = computeConservativeAnchor({
          cappedCr: snap.protocol.cappedCr,
          cappedCrOffHours: snap.protocol.cappedCrOffHours,
          strcOracleUsd: snap.protocol.strcOracleUsd,
          strcLiveUsd: strcLive.price,
          minCappedCr: latestCfg.minCappedCr,
        });
        const pricing = computeExitSellPricing({
          curveSellPrice: snap.curves.apxUsdc.spotSellPrice,
          urgent,
          exitTargetRatio: latestCfg.exitTargetRatio,
          exitDiscountBps: latestCfg.exitDiscountBps,
          anchor,
          fallbackAnchorCr: pos.anchorCrAtEntry,
        });
        if (!pricing.ok) {
          throw new ContractError(502, pricing.code, pricing.reason);
        }
        if (!urgent && pos.status === 'hedged' && (snap.curves.apxUsdc.spotSellPrice! / anchor.anchorCr!) < latestCfg.exitTargetRatio) {
          return;
        }

        const { sellAmountRaw, buyAmountRaw, effectiveLimitPrice } = computeSellOrderAmounts(remApx, pricing.sellLimitPrice);
        const nowSec = Math.floor(nowMs / 1000);
        const validTo = nowSec + latestCfg.orderTtlSec;
        markDispatched?.();
        const uid = `obs-sell-${pos.id.slice(0, 8)}-${nowMs}`;
        this.store.tx(() => {
          this.store.updatePosition({ ...pos, status: 'unwinding', updatedAt: nowMs });
          this.store.insertCowOrder({
            orderUid: uid,
            mode: 'observe',
            side: 'sell_apx',
            tierIndex: null,
            positionId: pos.id,
            owner: this.tradingAddress() ?? '0x0000000000000000000000000000000000000000',
            sellToken: APX_LOWER,
            buyToken: USDC_LOWER,
            sellAmountRaw: sellAmountRaw.toString(),
            buyAmountRaw: buyAmountRaw.toString(),
            executedSellRaw: '0',
            executedBuyRaw: '0',
            accountedApxRaw: '0',
            limitPriceUsd: effectiveLimitPrice,
            anchorCrAtCreate: pricing.anchorCrAtCreate,
            discountPct: null,
            validTo,
            status: 'open',
            createdAt: nowMs,
            updatedAt: nowMs,
            cancelRequestedAt: null,
            error: null,
            walletMode: 'eoa',
            vaultAddress: null,
            signingScheme: 'eip712',
            operatorAddress: null,
            vaultEpoch: null,
          });
        });
        return;
      }

      // 实盘退出卖单：核对钱包匹配、Vault 安全开关与最低卖价保护、apxUSD 余额与授权额度
      const curMode = this.walletMode();
      const opAddr = this.operatorAddress();
      const tradeAddr = this.tradingAddress();
      const vaultAddr = this.vaultAddress();
      if (!curMode || !opAddr || !tradeAddr || !this.wallet) {
        throw new ContractError(409, 'wallet_missing', '未配置热钱包，无法挂出退出卖单');
      }
      if (initialPos.walletMode !== curMode || (initialPos.tradingAddress !== null && lower(initialPos.tradingAddress) !== tradeAddr)) {
        throw new ContractError(409, 'position_wallet_mismatch', '该持仓所属交易钱包与当前已配置钱包不一致，请切回原钱包或改用「仅平清 STRC 空单」');
      }
      // 并行刷新链上钱包/Vault 状态与 Binance STRC 盘口缩短观测时间差；urgent 绑定短超时并允许审计回落 lastBook（L084/L100/L206）
      const [, binanceBook] = await Promise.all([
        this.refreshWalletOnchainState(signal, true),
        this.readFreshStrcBook(
          maxStrcAgeMs,
          signal,
          urgent ? { timeoutMs: this.urgentStrcTimeoutMs, fallbackLastBook: true } : undefined,
        ),
      ]);

      // L091：异步刷新链上状态与 Binance STRC 盘口后二次复核运行状态、持仓、钱包配置与在途卖单状态
      if (!markDispatched && (this.draining || this.closed || (this.status !== 'running' && this.status !== 'paused'))) {
        return;
      }
      const pos = this.store.getPosition(positionId);
      if (!pos || pos.status === 'closed') {
        if (markDispatched) throw new ContractError(409, 'already_closed', '该持仓在挂单前已平仓结清');
        return;
      }
      if (pos.status === 'hedging' || pos.status === 'attention') {
        if (markDispatched) throw new ContractError(409, 'invalid_status', `持仓当前状态（${pos.status}）不可发退出卖单`);
        return;
      }
      if (isPositionApxCleared(pos)) return;
      if (this.store.listTrackingCowOrders(pos.mode).some(o => o.side === 'sell_apx' && o.positionId === pos.id)) {
        return;
      }
      if (
        !this.wallet
        || this.walletMode() !== curMode
        || this.operatorAddress() !== opAddr
        || this.tradingAddress() !== tradeAddr
        || this.vaultAddress() !== vaultAddr
      ) {
        throw new ContractError(409, 'wallet_changed', '挂单前热钱包/金库配置已变更，已中止本次退出卖单');
      }

      if (!this.onchainWallet) throw new ContractError(502, 'rpc_unavailable', '无法读取热钱包/金库 apxUSD 余额与授权');

      if (curMode === 'vault') {
        const v = this.onchainVault;
        if (!v || v.error || !v.codeVerified || !v.operatorMatches || !v.ownerSeparationOk) {
          throw new ContractError(409, 'vault_not_ready', `Vault 链上状态未就绪：${v?.error ?? '合约或分权校验未通过'}`);
        }
        const expOwner = walletExpectedOwner(this.wallet);
        if (expOwner && v.owner !== expOwner) {
          throw new ContractError(409, 'owner_mismatch', `Vault 链上 Owner（${v.owner ?? '未知'}）与期望冷钱包（${expOwner}）不一致`);
        }
        if (v.paused) {
          throw new ContractError(409, 'vault_paused', 'ApyxCowVault 当前处于链上暂停状态，无法签发退出卖单');
        }
        if (!v.allowSellOrders) {
          throw new ContractError(409, 'vault_sell_disabled', 'Vault GuardConfig 当前禁止平仓卖出 apxUSD（allowSellOrders=false），请改用「仅平清 STRC 空单」或由冷钱包 Owner 开启允许卖出');
        }
        if (v.oracleValid !== true || v.orderEpoch === null || v.oracleCrRaw === null || v.ownerMinSellPriceRaw === null || v.minSellCrRatioBps === null) {
          throw new ContractError(409, 'vault_oracle_invalid', 'ApyxCowVault CR 预言机当前无效、越界或超期，无法签发退出卖单');
        }
      }

      // L100：在同一时间窗校验主网监控快照与 Binance STRC 盘口，计算与触发判定同源的保守定价锚与卖单底线
      const latestCfg = this.configState.config;
      const latestMaxStrcAgeMs = latestCfg.maxStrcStaleSec * 1000;
      const snap = this.getMonitorSnapshot();
      const nowMs = this.now();
      const rpcAgeMs = snap.sources.rpc.at !== null ? nowMs - snap.sources.rpc.at : Infinity;
      if (!snap.sources.rpc.ok || rpcAgeMs > latestCfg.maxRpcStaleSec * 1000) {
        throw new ContractError(502, 'rpc_stale', '以太坊主网监控行情未就绪或已过期，拒绝盲目挂出退出卖单');
      }
      const strcLive = this.resolveFreshStrcPrice('live', snap, binanceBook, nowMs, latestMaxStrcAgeMs);
      // 实盘非紧急退场无论是否休市均强制要求 Binance STRC 盘口新鲜，与买单门禁一致（L100）；urgent 强平跳过此限（L084）
      if (!urgent && !strcLive.fresh) {
        throw new ContractError(
          502,
          'anchor_unavailable',
          'Binance STRCUSDT 实时盘口过期或不可用，按 fail-closed 暂停挂出非紧急退出卖单',
        );
      }
      const anchor = computeConservativeAnchor({
        cappedCr: snap.protocol.cappedCr,
        cappedCrOffHours: snap.protocol.cappedCrOffHours,
        strcOracleUsd: snap.protocol.strcOracleUsd,
        strcLiveUsd: strcLive.price,
        minCappedCr: latestCfg.minCappedCr,
      });
      const pricing = computeExitSellPricing({
        curveSellPrice: snap.curves.apxUsdc.spotSellPrice,
        urgent,
        exitTargetRatio: latestCfg.exitTargetRatio,
        exitDiscountBps: latestCfg.exitDiscountBps,
        anchor,
        fallbackAnchorCr: pos.anchorCrAtEntry,
      });
      if (!pricing.ok) {
        throw new ContractError(502, pricing.code, pricing.reason);
      }
      if (!urgent && pos.status === 'hedged' && (snap.curves.apxUsdc.spotSellPrice! / anchor.anchorCr!) < latestCfg.exitTargetRatio) {
        return;
      }

      const apxBal = BigInt(this.onchainWallet.apxBalanceRaw);
      const apxAllow = BigInt(this.onchainWallet.apxAllowanceRaw);
      const remainingAfterRecheck = BigInt(pos.apxQtyRaw) - BigInt(pos.apxSoldRaw);
      const actualSell = apxBal < remainingAfterRecheck ? apxBal : remainingAfterRecheck;
      if (actualSell <= 0n) {
        throw new ContractError(
          409,
          'no_apx_balance',
          curMode === 'vault'
            ? 'Vault 金库 apxUSD 余额为 0，若已手动卖出请使用「仅平清 STRC 空单」'
            : '热钱包 apxUSD 余额为 0，若已手动卖出请使用「仅平清 STRC 空单」',
        );
      }
      if (actualSell < 1_000_000_000_000_000n) {
        throw new ContractError(409, 'apx_dust_too_small', '待卖出 apxUSD 余额不足 0.001（微尘量），请改用「仅平清 STRC 空单」');
      }
      if (apxAllow < actualSell) {
        throw new ContractError(
          409,
          'apx_allowance_low',
          curMode === 'vault'
            ? 'Vault 金库 apxUSD 对 CoW VaultRelayer 授权不足，请由冷钱包 Owner 在链上授权 apxUSD'
            : '热钱包 apxUSD 对 CoW VaultRelayer 授权不足，请先在「热钱包与授权」页签授权 apxUSD',
        );
      }
      let recomputed = computeSellOrderAmounts(actualSell, pricing.sellLimitPrice);
      if (recomputed.sellAmountRaw <= 0n || recomputed.buyAmountRaw <= 0n) {
        throw new ContractError(409, 'apx_dust_too_small', '待卖出 apxUSD 金额过小无法构成有效 CoW 卖单，请改用「仅平清 STRC 空单」');
      }
      if (curMode === 'vault') {
        const v = this.onchainVault!;
        const effectiveMinSell1e8 = computeVaultEffectiveMinSell1e8(
          BigInt(v.oracleCrRaw!),
          v.minSellCrRatioBps!,
          BigInt(v.ownerMinSellPriceRaw!),
        );
        if (effectiveMinSell1e8 > 0n && !vaultSellOrderSatisfiesGuard(recomputed.sellAmountRaw, recomputed.buyAmountRaw, effectiveMinSell1e8)) {
          const minBuy = (recomputed.sellAmountRaw * effectiveMinSell1e8 + 10n ** 20n - 1n) / (10n ** 20n);
          if (minBuy > recomputed.buyAmountRaw && minBuy - recomputed.buyAmountRaw <= (recomputed.buyAmountRaw / 10_000n) + 1n) {
            recomputed = {
              sellAmountRaw: recomputed.sellAmountRaw,
              buyAmountRaw: minBuy,
              effectiveLimitPrice: Number((minBuy * 10n ** 20n) / recomputed.sellAmountRaw) / 1e8,
            };
          } else {
            throw new ContractError(
              409,
              'vault_min_sell_blocked',
              `退出卖价 $${recomputed.effectiveLimitPrice.toFixed(6)} 低于 Vault 最低卖价保护线 $${(Number(effectiveMinSell1e8) / 1e8).toFixed(4)}，请等待价差修复或改用「仅平清 STRC 空单」`,
            );
          }
        }
      }

      const nowSec = Math.floor(nowMs / 1000);
      const liveValidTo = this.computeValidToSec(
        nowSec,
        latestCfg,
        curMode === 'vault' ? this.onchainVault : null,
        this.onchainWallet.blockTimestamp,
      );
      const opKey = walletOperatorPrivateKey(this.wallet);
      const signed = curMode === 'vault'
        ? signVaultCowOrder({
          sellToken: APYX_CONTRACTS.apxUsd,
          buyToken: APYX_CONTRACTS.usdc,
          receiver: tradeAddr,
          sellAmount: recomputed.sellAmountRaw,
          buyAmount: recomputed.buyAmountRaw,
          validTo: liveValidTo,
        }, {
          vaultAddress: vaultAddr!,
          operatorPrivateKey: opKey,
          orderEpoch: BigInt(this.onchainVault!.orderEpoch!),
          nowSec,
        })
        : signCowOrder({
          sellToken: APYX_CONTRACTS.apxUsd,
          buyToken: APYX_CONTRACTS.usdc,
          receiver: tradeAddr,
          sellAmount: recomputed.sellAmountRaw,
          buyAmount: recomputed.buyAmountRaw,
          validTo: liveValidTo,
        }, opKey, nowSec);

      const prevStatus = pos.status;
      const rec: ApyxCowOrderRecord = {
        orderUid: signed.orderUid,
        mode: 'live',
        side: 'sell_apx',
        tierIndex: null,
        positionId: pos.id,
        owner: tradeAddr,
        sellToken: APX_LOWER,
        buyToken: USDC_LOWER,
        sellAmountRaw: recomputed.sellAmountRaw.toString(),
        buyAmountRaw: recomputed.buyAmountRaw.toString(),
        executedSellRaw: '0',
        executedBuyRaw: '0',
        accountedApxRaw: '0',
        limitPriceUsd: recomputed.effectiveLimitPrice,
        anchorCrAtCreate: pricing.anchorCrAtCreate,
        discountPct: null,
        validTo: liveValidTo,
        status: 'prepared',
        createdAt: nowMs,
        updatedAt: nowMs,
        cancelRequestedAt: null,
        error: null,
        walletMode: curMode,
        vaultAddress: vaultAddr,
        signingScheme: signed.signingScheme,
        operatorAddress: opAddr,
        vaultEpoch: signed.vaultEpoch !== null ? signed.vaultEpoch.toString() : null,
      };
      this.store.tx(() => {
        this.store.updatePosition({ ...pos!, status: 'unwinding', updatedAt: nowMs });
        this.store.insertCowOrder(rec);
      });
      try {
        await this.cow.postOrder(signed.payload, signed.orderUid, signal);
        markDispatched?.();
        const curOrder = this.store.getCowOrder(rec.orderUid);
        if (curOrder && curOrder.status === 'prepared') {
          this.store.updateCowOrder({ ...curOrder, status: 'open', updatedAt: this.now() });
        }
      } catch (error) {
        let msg = sanitizeExecError(error);
        if (error instanceof CowApiError && error.kind === 'rejected') {
          if (curMode === 'vault' && vaultAddr) {
            const rpc = this.makeRpc(resolveWalletRpcUrl(this.wallet), signal);
            const diag = await inspectOnchainVaultSignature(rpc, vaultAddr, signed.orderDigest, signed.signature);
            if (diag && !diag.valid) {
              msg = `${msg} [Vault=${diag.reasonLabel}]`;
            }
          }
          this.store.tx(() => {
            const curOrder = this.store.getCowOrder(rec.orderUid);
            if (curOrder && curOrder.status === 'prepared') {
              this.store.updateCowOrder({ ...curOrder, status: 'rejected', updatedAt: this.now(), error: msg });
              const cur = this.store.getPosition(pos!.id);
              if (cur && cur.status === 'unwinding' && prevStatus === 'hedged') {
                this.store.updatePosition({ ...cur, status: 'hedged', updatedAt: this.now() });
              }
            }
          });
          throw new ContractError(502, 'cow_rejected', `CoW 拒绝退出卖单：${msg}`);
        }
        markDispatched?.();
        const curOrder = this.store.getCowOrder(rec.orderUid);
        if (curOrder && curOrder.status === 'prepared') {
          this.store.updateCowOrder({ ...curOrder, status: 'unknown', updatedAt: this.now(), error: msg });
        }
      }
    });
  }

  /** 按三档梯度与总上限同步 CoW 买单网（含滚动重挂、30s 撤单保护窗与控制代次并发护栏）。 */
  private async syncBuyLadder(
    anchorCr: number,
    strcLivePrice: number | null,
    snap: ApyxSnapshotView,
    signal: AbortSignal,
    tickEpoch: number,
    tickSessionId: string | null,
  ): Promise<void> {
    const cfg = this.configState.config;
    const nowMs = this.now();
    const nowSec = Math.floor(nowMs / 1000);
    const trackingBuys = this.store.listTrackingCowOrders(this.mode).filter(o => o.side === 'buy_apx');

    // 先判断哪些现有买单需要撤销重挂（EOA：到期前、双向锚偏离或改档；Vault 省 Gas：仅锚价下行或改档，到期/上行绝不发链上作废）
    const curMode = this.walletMode();
    const curTradingAddr = this.tradingAddress();
    const isVaultLive = this.mode === 'live' && curMode === 'vault';
    const toCancel: ApyxCowOrderRecord[] = [];
    for (const order of trackingBuys) {
      if (order.status !== 'open') continue;
      if (this.mode === 'live' && (!curMode || !curTradingAddr || order.walletMode !== curMode || lower(order.owner) !== curTradingAddr)) {
        continue;
      }
      const tier = order.tierIndex !== null ? cfg.tiers[order.tierIndex] : undefined;
      const tierChanged = !tier || !tier.enabled
        || tier.discountPct !== order.discountPct
        || Math.abs(scaleBigInt(BigInt(order.sellAmountRaw), APYX_DECIMALS.usdc, 2) - tier.amountUsdc) > 0.01;
      if (isVaultLive) {
        const downwardDriftBps = order.anchorCrAtCreate > 0 && anchorCr < order.anchorCrAtCreate
          ? ((order.anchorCrAtCreate - anchorCr) / order.anchorCrAtCreate) * 10_000
          : (order.anchorCrAtCreate <= 0 ? Infinity : 0);
        if (downwardDriftBps >= cfg.repriceThresholdBps || tierChanged) {
          toCancel.push(order);
        }
      } else {
        const driftBps = order.anchorCrAtCreate > 0
          ? Math.abs((anchorCr - order.anchorCrAtCreate) / order.anchorCrAtCreate) * 10_000
          : Infinity;
        const nearExpiry = order.validTo - nowSec <= cfg.refreshLeadSec;
        if (nearExpiry || driftBps >= cfg.repriceThresholdBps || tierChanged) {
          toCancel.push(order);
        }
      }
    }
    if (toCancel.length > 0) {
      await this.cancelOrderBatch(toCancel, '滚动重挂/锚价更新', signal);
    }
    if (!this.isQuoteContextValid(tickEpoch, tickSessionId)) return;

    // 计算当前总已占预算（含活跃仓位成本 + 所有 prepared/open/canceling/unknown 买单）
    const activePositions = this.store.listActivePositions(this.mode);
    const heldUsdc = activePositions.reduce((sum, p) => sum + scaleBigInt(BigInt(p.entryUsdcRaw), APYX_DECIMALS.usdc, 4), 0);
    const latestBuys = this.store.listTrackingCowOrders(this.mode).filter(o => o.side === 'buy_apx');
    let inflightBuyUsdc = latestBuys.reduce((sum, o) => sum + scaleBigInt(BigInt(o.sellAmountRaw), APYX_DECIMALS.usdc, 4), 0);

    // 实盘加载 Binance 规则用于每档最小对冲量硬预检
    let strcRules: ApyxStrcRulesView | null = this.hedger.lastRules();
    if (this.mode === 'live' && !strcRules) {
      try { strcRules = await this.hedger.readRules(signal); } catch { strcRules = null; }
    }
    if (!this.isQuoteContextValid(tickEpoch, tickSessionId)) return;

    const opAddr = this.operatorAddress();
    const tradeAddr = this.tradingAddress();
    const vaultAddr = this.vaultAddress();
    const walletUsdcBal = this.onchainWallet ? scaleBigInt(BigInt(this.onchainWallet.usdcBalanceRaw), APYX_DECIMALS.usdc, 4) : 0;
    const walletUsdcAllow = this.onchainWallet ? scaleBigInt(BigInt(this.onchainWallet.usdcAllowanceRaw), APYX_DECIMALS.usdc, 4) : 0;

    let effectiveMaxBuy1e8: bigint | null = null;
    if (isVaultLive) {
      const v = this.onchainVault;
      if (!v || !v.codeVerified || !v.operatorMatches || !v.ownerSeparationOk || v.paused || !v.oracleValid || v.orderEpoch === null || v.oracleCrRaw === null || v.minBuyDiscountBps === null || v.ownerMaxBuyPriceRaw === null) {
        return;
      }
      effectiveMaxBuy1e8 = computeVaultEffectiveMaxBuy1e8(
        BigInt(v.oracleCrRaw),
        v.minBuyDiscountBps,
        BigInt(v.ownerMaxBuyPriceRaw),
      );
      if (effectiveMaxBuy1e8 <= 0n) return;
    }

    for (let idx = 0; idx < cfg.tiers.length; idx++) {
      if (!this.isQuoteContextValid(tickEpoch, tickSessionId)) break;
      const tier = cfg.tiers[idx]!;
      if (!tier.enabled) continue;
      // 只要该档仍有任何未终态订单（含 canceling 30s 保护窗内），严禁补新单
      if (latestBuys.some(o => o.tierIndex === idx)) continue;
      if (heldUsdc + inflightBuyUsdc + tier.amountUsdc > cfg.maxTotalUsdc + 1e-6) continue;

      const rawLimit = anchorCr * (1 - tier.discountPct / 100);
      const limitPriceUsd = isVaultLive
        ? Math.floor(rawLimit * 1e8) / 1e8
        : Math.round(rawLimit * 1e6) / 1e6;
      if (limitPriceUsd <= 0) continue;

      if (this.mode === 'live') {
        if (!tradeAddr || !opAddr || !this.wallet) break;
        if (inflightBuyUsdc + tier.amountUsdc > walletUsdcBal + 1e-6) continue;
        if (inflightBuyUsdc + tier.amountUsdc > walletUsdcAllow + 1e-6) continue;
        if (!strcRules || strcLivePrice === null) continue;
        const hedgeCheck = this.hedger.checkTierHedgeable({
          amountUsdc: tier.amountUsdc,
          limitPriceUsd,
          anchorCr,
          hedgeRatio: cfg.hedgeRatio,
          strcRefPrice: strcLivePrice.toFixed(4),
          rules: strcRules,
        });
        if (!hedgeCheck.ok) continue;
      }

      const buyAmounts = computeBuyOrderAmounts(tier.amountUsdc, limitPriceUsd);
      const sellAmountRaw = buyAmounts.sellAmountRaw;
      let buyAmountRaw = buyAmounts.buyAmountRaw;
      let effectiveLimitPrice = buyAmounts.effectiveLimitPrice;
      if (isVaultLive && effectiveMaxBuy1e8 !== null) {
        if (!vaultBuyOrderSatisfiesGuard(sellAmountRaw, buyAmountRaw, effectiveMaxBuy1e8)) {
          const minBuy = (sellAmountRaw * 10n ** 20n + effectiveMaxBuy1e8 - 1n) / effectiveMaxBuy1e8;
          if (minBuy > buyAmountRaw && minBuy - buyAmountRaw <= (buyAmountRaw / 100_000n) + 1n) {
            buyAmountRaw = minBuy;
            effectiveLimitPrice = (Number(sellAmountRaw) / 1e6) / (Number(buyAmountRaw) / 1e18);
          } else {
            continue;
          }
        }
      }
      const validTo = this.computeValidToSec(
        nowSec,
        cfg,
        isVaultLive ? this.onchainVault : null,
        this.onchainWallet?.blockTimestamp ?? null,
      );

      if (this.mode === 'observe') {
        if (!this.isQuoteContextValid(tickEpoch, tickSessionId)) break;
        const uid = `obs-buy-t${idx}-${nowMs}-${Math.floor(Math.random() * 1000)}`;
        this.store.insertCowOrder({
          orderUid: uid,
          mode: 'observe',
          side: 'buy_apx',
          tierIndex: idx,
          positionId: null,
          owner: tradeAddr ?? '0x0000000000000000000000000000000000000000',
          sellToken: USDC_LOWER,
          buyToken: APX_LOWER,
          sellAmountRaw: sellAmountRaw.toString(),
          buyAmountRaw: buyAmountRaw.toString(),
          executedSellRaw: '0',
          executedBuyRaw: '0',
          accountedApxRaw: '0',
          limitPriceUsd: effectiveLimitPrice,
          anchorCrAtCreate: anchorCr,
          discountPct: tier.discountPct,
          validTo,
          status: 'open',
          createdAt: nowMs,
          updatedAt: nowMs,
          cancelRequestedAt: null,
          error: null,
          walletMode: 'eoa',
          vaultAddress: null,
          signingScheme: 'eip712',
          operatorAddress: null,
          vaultEpoch: null,
        });
        inflightBuyUsdc += tier.amountUsdc;
        continue;
      }

      // 实盘：再次复核控制代次 -> 签名 -> L095/L212 先落库 prepared -> POST /api/v1/orders（登记至 inFlightOrderSubmits 供急停/撤单同步等待）
      if (!this.isQuoteContextValid(tickEpoch, tickSessionId)) break;
      const opKey = walletOperatorPrivateKey(this.wallet!);
      const signed = isVaultLive
        ? signVaultCowOrder({
          sellToken: APYX_CONTRACTS.usdc,
          buyToken: APYX_CONTRACTS.apxUsd,
          receiver: tradeAddr!,
          sellAmount: sellAmountRaw,
          buyAmount: buyAmountRaw,
          validTo,
        }, {
          vaultAddress: vaultAddr!,
          operatorPrivateKey: opKey,
          orderEpoch: BigInt(this.onchainVault!.orderEpoch!),
          nowSec,
        })
        : signCowOrder({
          sellToken: APYX_CONTRACTS.usdc,
          buyToken: APYX_CONTRACTS.apxUsd,
          receiver: tradeAddr!,
          sellAmount: sellAmountRaw,
          buyAmount: buyAmountRaw,
          validTo,
        }, opKey, nowSec);

      const rec: ApyxCowOrderRecord = {
        orderUid: signed.orderUid,
        mode: 'live',
        side: 'buy_apx',
        tierIndex: idx,
        positionId: null,
        owner: tradeAddr!,
        sellToken: USDC_LOWER,
        buyToken: APX_LOWER,
        sellAmountRaw: sellAmountRaw.toString(),
        buyAmountRaw: buyAmountRaw.toString(),
        executedSellRaw: '0',
        executedBuyRaw: '0',
        accountedApxRaw: '0',
        limitPriceUsd: effectiveLimitPrice,
        anchorCrAtCreate: anchorCr,
        discountPct: tier.discountPct,
        validTo,
        status: 'prepared',
        createdAt: nowMs,
        updatedAt: nowMs,
        cancelRequestedAt: null,
        error: null,
        walletMode: curMode!,
        vaultAddress: vaultAddr,
        signingScheme: signed.signingScheme,
        operatorAddress: opAddr!,
        vaultEpoch: signed.vaultEpoch !== null ? signed.vaultEpoch.toString() : null,
      };
      this.store.insertCowOrder(rec);
      inflightBuyUsdc += tier.amountUsdc;

      let haltReason: string | null = null;
      const submitWork = (async () => {
        try {
          await this.cow.postOrder(signed.payload, signed.orderUid, signal);
          if (this.closed) return;
          this.consecutiveCowErrors = 0;
          // 若发送期间已被急停/暂停/停止，保持 prepared/canceling 交由紧随其后的 cancelAllActiveBuyOrders 撤销
          const current = this.store.getCowOrder(rec.orderUid);
          if (current && current.status === 'prepared') {
            this.store.updateCowOrder({ ...current, status: 'open', updatedAt: this.now() });
          }
        } catch (error) {
          if (this.closed) return;
          let msg = sanitizeExecError(error);
          if (error instanceof CowApiError && error.kind === 'rejected') {
            if (isVaultLive && vaultAddr && this.wallet) {
              const rpc = this.makeRpc(resolveWalletRpcUrl(this.wallet), signal);
              const diag = await inspectOnchainVaultSignature(rpc, vaultAddr, signed.orderDigest, signed.signature);
              if (diag && !diag.valid) {
                msg = `${msg} [Vault=${diag.reasonLabel}]`;
              }
            }
            const current = this.store.getCowOrder(rec.orderUid);
            if (current && current.status === 'prepared') {
              this.store.updateCowOrder({ ...current, status: 'rejected', updatedAt: this.now(), error: msg });
              inflightBuyUsdc -= tier.amountUsdc;
            }
          } else {
            this.consecutiveCowErrors++;
            const current = this.store.getCowOrder(rec.orderUid);
            if (current && current.status === 'prepared') {
              this.store.updateCowOrder({ ...current, status: 'unknown', updatedAt: this.now(), error: msg });
            }
            if (this.consecutiveCowErrors >= MAX_CONSECUTIVE_COW_ERRORS) {
              // 严禁在 submitWork 内部 await triggerHalt，否则 cancelAllActiveBuyOrders 等待 inFlightOrderSubmits 会造成自等待死锁
              haltReason = `CoW 挂单连续异常 ${this.consecutiveCowErrors} 次：${msg}`;
            }
          }
        }
      })().finally(() => {
        this.inFlightOrderSubmits.delete(submitWork);
      });
      this.inFlightOrderSubmits.add(submitWork);
      await submitWork;
      if (haltReason) {
        await this.triggerHalt(haltReason);
        break;
      }
    }
    void snap;
  }

  private async cancelAllActiveBuyOrders(reason: string, signal: AbortSignal, waitInFlightMs = 2_000): Promise<void> {
    // 有界等待已进入 postOrder 的在途发单落定（响应 signal 并在上限退出），防止单笔挂起拖垮急停或 drain 撤单
    if (waitInFlightMs > 0 && this.inFlightOrderSubmits.size > 0 && !signal.aborted) {
      await new Promise<void>(resolve => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', finish);
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, waitInFlightMs);
        timer.unref?.();
        signal.addEventListener('abort', finish, { once: true });
        void Promise.allSettled([...this.inFlightOrderSubmits]).then(finish);
      });
    }
    if (this.closed) return;
    // 覆盖 prepared / open / canceling / unknown 全部未终态买单，防止先前的撤单失败被跳过
    const active = this.store.listTrackingCowOrders().filter(
      o => o.side === 'buy_apx' && (o.status === 'prepared' || o.status === 'open' || o.status === 'canceling' || o.status === 'unknown'),
    );
    if (active.length === 0) return;
    await this.cancelOrderBatch(active, reason, signal);
  }

  private hasPendingVaultCancelFor(order: ApyxCowOrderRecord): boolean {
    const owner = lower(order.vaultAddress ?? order.owner);
    for (const tx of this.store.listPendingVaultTxs(owner)) {
      if (tx.kind === 'bump_epoch' || tx.kind === 'emergency_pause') return true;
      if (tx.kind === 'invalidate_orders') {
        if (tx.orderUids.some(u => u.toLowerCase() === order.orderUid.toLowerCase())) {
          return true;
        }
      }
    }
    return false;
  }

  private computeValidToSec(
    nowSec: number,
    cfg: ApyxExecConfig,
    vault: ApyxOnchainVaultState | null,
    blockTimestampMs: number | null,
  ): number {
    let validTo = nowSec + cfg.orderTtlSec;
    if (vault && vault.maxOrderDuration !== null && blockTimestampMs !== null) {
      const blockSec = Math.floor(blockTimestampMs / 1000);
      if (Math.abs(nowSec - blockSec) <= 60 && vault.maxOrderDuration > 10) {
        const clamped = blockSec + vault.maxOrderDuration - 10;
        if (clamped > blockSec && clamped > nowSec) {
          validTo = Math.min(validTo, clamped);
        }
      }
    }
    return validTo;
  }

  private async cancelOrderBatch(orders: readonly ApyxCowOrderRecord[], reason: string, signal: AbortSignal): Promise<void> {
    const nowMs = this.now();
    const obs = orders.filter(o => o.mode === 'observe');
    for (const o of obs) {
      try {
        this.store.updateCowOrder({ ...o, status: 'canceled', cancelRequestedAt: nowMs, updatedAt: nowMs, error: reason });
      } catch (err) {
        this.log(`更新观察撤单状态失败：${sanitizeExecError(err)}`);
      }
    }
    const live = orders.filter(o => o.mode === 'live');
    if (live.length === 0 || !this.wallet) return;

    const curMode = this.walletMode()!;
    const tradeAddr = this.tradingAddress()!;
    const matched = live.filter(o => o.walletMode === curMode && lower(o.owner) === tradeAddr);
    const mismatched = live.filter(o => o.walletMode !== curMode || lower(o.owner) !== tradeAddr);
    for (const o of mismatched) {
      this.log(`跳过非当前钱包挂单 ${o.orderUid.slice(0, 12)}（owner=${o.owner.slice(0, 8)}, mode=${o.walletMode}），保持只读追踪至到期`);
    }
    if (matched.length === 0) return;

    if (curMode === 'eoa') {
      // EOA 模式先尽量落库为 canceling（暂不写入 cancelRequestedAt，待 CoW 撤单成功再刷新）；即便 SQLite 写失败也不阻断发出紧急链下撤单
      for (const o of matched) {
        try {
          this.store.updateCowOrder({
            ...o,
            status: 'canceling',
            cancelRequestedAt: o.cancelRequestedAt,
            updatedAt: nowMs,
            error: reason,
          });
        } catch (err) {
          this.log(`落盘 canceling 失败（仍继续发送 CoW 链下撤单）：${sanitizeExecError(err)}`);
        }
      }
      try {
        const signed = signCowCancellations(matched.map(o => o.orderUid), walletOperatorPrivateKey(this.wallet));
        await this.cow.cancelOrders(signed.payload, signal);
        this.consecutiveCowErrors = 0;
        const ackMs = this.now();
        for (const o of matched) {
          try {
            const cur = this.store.getCowOrder(o.orderUid) ?? o;
            if (cur.status === 'canceling' || cur.status === 'open' || cur.status === 'prepared' || cur.status === 'unknown') {
              this.store.updateCowOrder({
                ...cur,
                status: 'canceling',
                cancelRequestedAt: ackMs,
                updatedAt: ackMs,
                error: reason,
              });
            }
          } catch (err) {
            this.log(`回写撤单确认时间失败：${sanitizeExecError(err)}`);
          }
        }
      } catch (error) {
        this.log(`批量撤单 CoW 请求失败（保持 canceling 将在下一拍继续重撤）：${sanitizeExecError(error)}`);
      }
      return;
    }

    // Vault 模式：走链上白名单 invalidateCowOrders / bumpOrderEpoch，按 pendingVaultTxs 去重；缺 Gas 时 fail-closed 不崩溃
    for (const o of matched) {
      try {
        this.store.updateCowOrder({
          ...o,
          status: 'canceling',
          cancelRequestedAt: o.cancelRequestedAt,
          updatedAt: nowMs,
          error: reason,
        });
      } catch (err) {
        this.log(`落盘 Vault canceling 失败：${sanitizeExecError(err)}`);
      }
    }
    const toCancelNow = matched.filter(o => o.cancelRequestedAt === null && !this.hasPendingVaultCancelFor(o));
    if (toCancelNow.length === 0) return;
    if (this.store.listPendingVaultTxs(tradeAddr).length > 0) return;
    if (
      this.onchainWallet
      && this.lastVaultCancelFailEthWei !== null
      && BigInt(this.onchainWallet.ethWei) <= BigInt(this.lastVaultCancelFailEthWei)
      && nowMs - this.lastVaultCancelFailAt < VAULT_CANCEL_FAIL_ALERT_MS
    ) {
      return;
    }

    const action: VaultOperatorTxAction = toCancelNow.length <= VAULT_MAX_INVALIDATE_BATCH
      ? { kind: 'invalidate_orders', orderUids: toCancelNow.map(o => o.orderUid.toLowerCase()) }
      : { kind: 'bump_epoch' };
    const res = await this.executeVaultOperatorTx(action, { reason, signal, throwOnError: false });
    if (res.tx && res.tx.status === 'sent') {
      const ackMs = this.now();
      for (const o of toCancelNow) {
        try {
          const cur = this.store.getCowOrder(o.orderUid) ?? o;
          if (cur.status === 'canceling' || cur.status === 'open' || cur.status === 'prepared' || cur.status === 'unknown') {
            this.store.updateCowOrder({
              ...cur,
              status: 'canceling',
              cancelRequestedAt: ackMs,
              updatedAt: ackMs,
              error: reason,
            });
          }
        } catch (err) {
          this.log(`回写 Vault 链上撤单时间失败：${sanitizeExecError(err)}`);
        }
      }
    }
  }

  private async triggerHalt(reason: string): Promise<void> {
    this.controlEpoch++;
    if (this.status === 'halted' && this.haltReason === reason) return;
    this.status = 'halted';
    this.haltReason = reason;
    try {
      this.store.setMeta('halt_reason', reason);
    } catch (err) {
      this.log(`落盘 halt_reason 失败：${sanitizeExecError(err)}`);
    }
    await this.cancelAllActiveBuyOrders(`熔断停机：${reason}`, this.ioStopCtrl.signal).catch(() => undefined);
    this.onAlert?.('apyx-fault', `【Apyx 脱锚执行熔断停机】${reason}`);
  }

  // ---- 状态视图与历史查询 ----

  private computeLiveBlockers(): string[] {
    const blockers: string[] = [];
    if (!this.bootRecovered) blockers.push(this.bootRecoveryError ?? '冷启动恢复尚未完成');
    const mode = this.walletMode();
    const opAddr = this.operatorAddress();
    const tradeAddr = this.tradingAddress();
    if (!mode || !opAddr || !tradeAddr || !this.wallet) blockers.push('尚未录入以太坊主网专用热钱包');
    if (this.walletError) blockers.push(this.walletError);
    if (!this.hedger.configured()) blockers.push('未配置 oil 的 Binance 执行账户（需先在配置启用 Binance 执行账户）');
    if (this.l205BlockedReason) blockers.push(this.l205BlockedReason);

    const activeLivePos = this.store.listActivePositions('live');
    const attention = activeLivePos.filter(p => p.status === 'attention');
    if (attention.length > 0) blockers.push(`存在 ${attention.length} 笔待人工核对的异常持仓`);
    if (mode && tradeAddr) {
      const foreignPos = activeLivePos.filter(p => p.walletMode !== mode || (p.tradingAddress !== null && lower(p.tradingAddress) !== tradeAddr));
      if (foreignPos.length > 0) blockers.push(`存在 ${foreignPos.length} 笔属于其他交易钱包的未平仓实盘持仓，请先结清或切回原钱包`);
      const foreignOrders = this.store.listTrackingCowOrders('live').filter(o => o.walletMode !== mode || lower(o.owner) !== tradeAddr);
      if (foreignOrders.length > 0) blockers.push(`存在 ${foreignOrders.length} 笔属于其他交易钱包的未结实盘 CoW 挂单，请等其到期结清后再启动`);
    }

    const cfg = this.configState.config;
    if (this.onchainWallet) {
      const eth = scaleBigInt(BigInt(this.onchainWallet.ethWei), 18, 6);
      const usdc = scaleBigInt(BigInt(this.onchainWallet.usdcBalanceRaw), APYX_DECIMALS.usdc, 2);
      const allowUsdc = scaleBigInt(BigInt(this.onchainWallet.usdcAllowanceRaw), APYX_DECIMALS.usdc, 2);
      const minTierUsdc = Math.min(...cfg.tiers.filter(t => t.enabled).map(t => t.amountUsdc));
      const gasPrefix = mode === 'vault' ? 'Vault Operator' : '热钱包';
      const fundPrefix = mode === 'vault' ? 'Vault 金库' : '热钱包';
      if (eth < cfg.minEthGas) blockers.push(`${gasPrefix} ETH 余额（${eth.toFixed(4)}）低于警戒线 ${cfg.minEthGas} ETH`);
      if (mode === 'vault' && this.lastVaultCancelFailEthWei !== null && BigInt(this.onchainWallet.ethWei) <= BigInt(this.lastVaultCancelFailEthWei)) {
        blockers.push('Vault 上次链上撤单因 Operator ETH Gas 不足或费用超限失败，请补充 ETH 后恢复');
      }
      if (usdc < minTierUsdc) blockers.push(`${fundPrefix} USDC 余额（$${usdc.toFixed(2)}）低于最小单档金额 $${minTierUsdc}`);
      if (allowUsdc < minTierUsdc) {
        blockers.push(`${fundPrefix} USDC 对 CoW VaultRelayer 授权（$${allowUsdc.toFixed(2)}）低于最小单档金额 $${minTierUsdc}${mode === 'vault' ? '（请由冷钱包 Owner 在链上授权）' : ''}`);
      }
      if (mode === 'vault') {
        const v = this.onchainVault;
        if (!v) {
          blockers.push('尚未读到 ApyxCowVault 合约链上状态');
        } else {
          if (v.error) blockers.push(`读取 ApyxCowVault 状态失败：${v.error}`);
          if (!v.codeVerified) {
            blockers.push(v.codeHashMismatch ? 'Vault 地址合约字节码与 ApyxCowVault 标准产物不一致' : 'Vault 地址未检测到 ApyxCowVault 合约代码');
          }
          if (!v.operatorMatches) blockers.push('ApyxCowVault 链上 operator 与当前 Operator 热钱包不一致');
          if (!v.ownerSeparationOk) blockers.push('ApyxCowVault 链上 owner 与 operator/vault 地址重合（违反冷热分权）');
          const expectedOwner = this.wallet ? walletExpectedOwner(this.wallet) : null;
          if (expectedOwner && v.owner !== expectedOwner) {
            blockers.push(`ApyxCowVault 链上 Owner（${v.owner ?? '未知'}）与已配置的期望冷钱包（${expectedOwner}）不一致`);
          }
          if (v.paused) blockers.push('ApyxCowVault 当前处于链上暂停状态（paused=true），需冷钱包 Owner 执行 unpause');
          if (v.oracleValid !== true) blockers.push('Chainlink CR 预言机当前无效、越界或超期，Vault 合约将拒签 CoW 订单');
          if (v.maxOrderDuration !== null && v.maxOrderDuration < 60) {
            blockers.push(`Vault GuardConfig.maxOrderDuration（${v.maxOrderDuration}s）低于 60s 最低要求`);
          }
          if (v.maxOrderDuration !== null && cfg.orderTtlSec > v.maxOrderDuration) {
            blockers.push(`配置 orderTtlSec（${cfg.orderTtlSec}s）超出 Vault GuardConfig.maxOrderDuration（${v.maxOrderDuration}s）`);
          }
        }
      }
    } else if (opAddr) {
      blockers.push(this.onchainWalletError ?? '尚未读到热钱包主网链上状态');
    }
    return blockers;
  }

  stateView(): ApyxExecStateView {
    const snap = this.getMonitorSnapshot();
    const cfg = this.configState.config;
    const t = this.now();
    const rawBook = this.hedger.lastBook();
    // L049：禁止在 stateView() 静默展示已超期的 Binance 盘口与陈旧锚价；实盘运行/暂停态禁止回退监控公开报价
    const book = rawBook && t - rawBook.receivedAt <= cfg.maxStrcStaleSec * 1000 ? rawBook : null;
    const isLiveActive = this.mode === 'live' && (this.status === 'running' || this.status === 'paused');
    const strcRefPrice = book
      ? (Number(book.bid) + Number(book.ask)) / 2
      : (isLiveActive ? null : (snap.sources.strc.ok ? snap.strc.markPrice : null));
    const strcSource = book
      ? 'binance_connector'
      : (isLiveActive ? (rawBook ? 'stale' : 'none') : (snap.sources.strc.ok ? snap.strc.source : 'none'));
    const anchor = computeConservativeAnchor({
      cappedCr: snap.protocol.cappedCr,
      cappedCrOffHours: snap.protocol.cappedCrOffHours,
      strcOracleUsd: snap.protocol.strcOracleUsd,
      strcLiveUsd: strcRefPrice,
      minCappedCr: cfg.minCappedCr,
    });
    const drops = this.computeStrcDrops();
    const activeOrders = this.store.listTrackingCowOrders();
    const activePositions = this.store.listActivePositions();
    const rules = this.hedger.lastRules();

    const walletMode = this.walletMode();
    const opAddr = this.operatorAddress();
    const tradeAddr = this.tradingAddress();
    const vaultAddr = this.vaultAddress();
    const effectiveMaxBuy1e8 = walletMode === 'vault'
      && this.onchainVault
      && this.onchainVault.oracleValid
      && this.onchainVault.oracleCrRaw !== null
      && this.onchainVault.minBuyDiscountBps !== null
      && this.onchainVault.ownerMaxBuyPriceRaw !== null
      ? computeVaultEffectiveMaxBuy1e8(
        BigInt(this.onchainVault.oracleCrRaw),
        this.onchainVault.minBuyDiscountBps,
        BigInt(this.onchainVault.ownerMaxBuyPriceRaw),
      )
      : null;

    const tierPreviews: ApyxTierPreview[] = cfg.tiers.map((tier, idx) => {
      const rawLimit = anchor.ok && anchor.anchorCr !== null
        ? anchor.anchorCr * (1 - tier.discountPct / 100)
        : null;
      const limitPriceUsd = rawLimit !== null
        ? (walletMode === 'vault' ? Math.floor(rawLimit * 1e8) / 1e8 : Math.round(rawLimit * 1e6) / 1e6)
        : null;
      const estApxQty = limitPriceUsd && limitPriceUsd > 0 ? Math.round((tier.amountUsdc / limitPriceUsd) * 100) / 100 : null;
      let estStrcQty: string | null = null;
      let estStrcNotionalUsd: number | null = null;
      let hedgeable = true;
      let hedgeBlockReason: string | null = null;
      if (limitPriceUsd && anchor.anchorCr && strcRefPrice && strcRefPrice > 0) {
        if (rules) {
          const chk = this.hedger.checkTierHedgeable({
            amountUsdc: tier.amountUsdc,
            limitPriceUsd,
            anchorCr: anchor.anchorCr,
            hedgeRatio: cfg.hedgeRatio,
            strcRefPrice: strcRefPrice.toFixed(4),
            rules,
          });
          estStrcQty = chk.qty;
          estStrcNotionalUsd = Math.round(chk.notionalUsd * 100) / 100;
          hedgeable = chk.ok;
          hedgeBlockReason = chk.reason;
        } else {
          const estApxRaw = BigInt(Math.round((tier.amountUsdc / limitPriceUsd) * 1e6)) * 10n ** 12n;
          const comp = computeStrcHedgeQty({
            filledApxRaw: estApxRaw,
            anchorCr: anchor.anchorCr,
            hedgeRatio: cfg.hedgeRatio,
            strcRefPrice: strcRefPrice.toFixed(4),
            qtyStep: '0.01',
          });
          estStrcQty = comp.qty;
          estStrcNotionalUsd = Math.round(comp.targetNotionalUsd * 100) / 100;
        }
      }
      let vaultAllowed = true;
      let vaultBlockReason: string | null = null;
      if (walletMode === 'vault') {
        const v = this.onchainVault;
        if (!v) {
          vaultAllowed = false;
          vaultBlockReason = '尚未读到 Vault 链上状态';
        } else if (!v.codeVerified || !v.operatorMatches || !v.ownerSeparationOk) {
          vaultAllowed = false;
          vaultBlockReason = 'Vault 合约或冷热分权校验未通过';
        } else if (v.paused) {
          vaultAllowed = false;
          vaultBlockReason = 'Vault 当前处于链上暂停状态';
        } else if (effectiveMaxBuy1e8 === null) {
          vaultAllowed = false;
          vaultBlockReason = 'Vault CR 预言机当前无效或未就绪';
        } else if (effectiveMaxBuy1e8 <= 0n) {
          vaultAllowed = false;
          vaultBlockReason = 'Vault 有效买价上限为 0（CR 低于 minOracleCr）';
        } else if (limitPriceUsd && limitPriceUsd > 0) {
          const amounts = computeBuyOrderAmounts(tier.amountUsdc, limitPriceUsd);
          let ok = vaultBuyOrderSatisfiesGuard(amounts.sellAmountRaw, amounts.buyAmountRaw, effectiveMaxBuy1e8);
          if (!ok) {
            const minBuy = (amounts.sellAmountRaw * 10n ** 20n + effectiveMaxBuy1e8 - 1n) / effectiveMaxBuy1e8;
            ok = minBuy > amounts.buyAmountRaw && minBuy - amounts.buyAmountRaw <= (amounts.buyAmountRaw / 100_000n) + 1n;
          }
          if (!ok) {
            vaultAllowed = false;
            vaultBlockReason = `买单限价 $${limitPriceUsd.toFixed(4)} 高于 Vault 链上上限 $${(Number(effectiveMaxBuy1e8) / 1e8).toFixed(4)}`;
          }
        }
      }
      const matchedOrder = activeOrders.find(o => o.side === 'buy_apx' && o.tierIndex === idx);
      return {
        tierIndex: idx,
        discountPct: tier.discountPct,
        amountUsdc: tier.amountUsdc,
        enabled: tier.enabled,
        limitPriceUsd,
        estApxQty,
        estStrcQty,
        estStrcNotionalUsd,
        hedgeable,
        hedgeBlockReason,
        vaultAllowed,
        vaultBlockReason,
        activeOrderUid: matchedOrder?.orderUid ?? null,
        activeOrderStatus: matchedOrder?.status ?? null,
      };
    });

    const activeBuyNotionalUsdc = Math.round(
      activeOrders.filter(o => o.side === 'buy_apx').reduce((s, o) => s + scaleBigInt(BigInt(o.sellAmountRaw), APYX_DECIMALS.usdc, 4), 0) * 100,
    ) / 100;
    const heldApxRaw = activePositions.reduce((s, p) => s + (BigInt(p.apxQtyRaw) - BigInt(p.apxSoldRaw)), 0n);
    const heldCostUsdc = Math.round(
      activePositions.reduce((s, p) => s + scaleBigInt(BigInt(p.entryUsdcRaw), APYX_DECIMALS.usdc, 4), 0) * 100,
    ) / 100;
    let netShortStrcQty = '0';
    for (const p of activePositions) {
      const net = sub(p.hedgedStrcQty, p.unwoundStrcQty);
      if (cmp(net, '0') > 0) netShortStrcQty = add(netShortStrcQty, net);
    }
    const todayRealizedPnlUsd = Math.round(this.store.sumTodayRealizedPnl(utcDayStart(t), this.mode) * 100) / 100;
    const liveBlockers = this.computeLiveBlockers();

    return {
      available: !this.closed,
      mode: this.mode,
      status: this.status,
      sessionId: this.sessionId,
      bootRecovered: this.bootRecovered,
      bootRecoveryError: this.bootRecoveryError,
      haltReason: this.haltReason,
      cooldownUntil: this.cooldownUntil,
      cooldownReason: this.cooldownReason,
      blockReason: this.blockReason,
      config: cfg,
      configRevision: this.configState.revision,
      configUpdatedAt: this.configState.updatedAt,
      anchor: {
        ...anchor,
        strcRefPrice,
        strcSource,
        strcDrop1mPct: drops.drop1mPct,
        strcDrop5mPct: drops.drop5mPct,
        curveApxSpotSell: snap.curves.apxUsdc.spotSellPrice,
      },
      tierPreviews,
      wallet: {
        configured: Boolean(this.wallet),
        mode: walletMode,
        address: tradeAddr,
        tradingAddress: tradeAddr,
        operatorAddress: opAddr,
        vaultAddress: vaultAddr,
        approveSupported: walletMode === 'eoa',
        rpcHost: walletRpcHost(this.wallet?.rpcUrl),
        customRpc: Boolean(this.wallet?.rpcUrl),
        error: this.walletError,
        onchain: this.onchainWallet,
        vault: this.onchainVault,
        onchainError: this.onchainWalletError,
        pendingApproves: this.store.listPendingApproveTxs(),
        recentApproves: this.store.listRecentApproveTxs(10),
        pendingVaultTxs: this.store.listPendingVaultTxs(),
        recentVaultTxs: this.store.listRecentVaultTxs(10, vaultAddr ?? undefined),
        vaultSetup: !this.wallet && this.vaultSetup
          ? {
            stage: this.vaultSetup.deploy ? 'deploying' : 'staged',
            operatorAddress: lower(addressOf(this.vaultSetup.operatorPrivateKey)),
            expectedOwner: this.vaultSetup.expectedOwner,
            guardConfig: this.vaultSetup.guardConfig,
            rpcHost: walletRpcHost(this.vaultSetup.rpcUrl),
            customRpc: Boolean(this.vaultSetup.rpcUrl),
            ethWei: this.vaultSetupStatus?.ethWei ?? null,
            nonce: this.vaultSetupStatus?.nonce ?? null,
            estDeployGas: this.vaultSetupStatus?.estDeployGas ?? null,
            estDeployFeeWei: this.vaultSetupStatus?.estDeployFeeWei ?? null,
            gasEstimated: this.vaultSetupStatus?.gasEstimated ?? false,
            deploy: this.vaultSetup.deploy
              ? {
                hash: this.vaultSetup.deploy.hash,
                nonce: this.vaultSetup.deploy.nonce,
                expectedVaultAddress: this.vaultSetup.deploy.expectedVaultAddress,
                gasLimit: this.vaultSetup.deploy.gasLimit,
                maxFeePerGas: this.vaultSetup.deploy.maxFeePerGas,
                maxPriorityFeePerGas: this.vaultSetup.deploy.maxPriorityFeePerGas,
                at: this.vaultSetup.deploy.at,
              }
              : null,
            deployError: this.vaultSetupDeployError,
            rpcError: this.vaultSetupRpcError,
            checkedAt: this.vaultSetupStatus?.checkedAt ?? null,
          }
          : null,
      },
      binance: {
        configured: this.hedger.configured(),
        accountId: this.hedger.accountId(),
        accountMode: this.hedger.accountMode(),
        symbol: APYX_HEDGE_SYMBOL,
        rules,
        book,
        l205BlockedReason: this.l205BlockedReason,
      },
      summary: {
        activeOrderCount: activeOrders.length,
        activeBuyNotionalUsdc,
        openPositionCount: activePositions.length,
        attentionPositionCount: activePositions.filter(p => p.status === 'attention').length,
        heldApxUsd: Math.round(scaleBigInt(heldApxRaw, APYX_DECIMALS.apxUsd, 4) * 100) / 100,
        heldCostUsdc,
        netShortStrcQty,
        todayRealizedPnlUsd,
        remainingBudgetUsdc: Math.max(0, Math.round((cfg.maxTotalUsdc - heldCostUsdc - activeBuyNotionalUsdc) * 100) / 100),
      },
      liveReady: liveBlockers.length === 0,
      liveBlockers,
      activeOrders,
      recentOrders: this.store.listRecentCowOrders(30),
      activePositions,
      recentHedges: this.store.listRecentHedges(30),
      updatedAt: this.lastTickAt || t,
    };
  }

  historyView(options: { before: PageCursor | null; limit: number; mode: ApyxExecMode | 'all' }): {
    items: (ApyxPositionRecord & { hedges: ApyxHedgeRecord[] })[];
    nextCursor: PageCursor | null;
  } {
    const page = this.store.listClosedPositions(options);
    return {
      items: page.items.map(pos => ({
        ...pos,
        hedges: this.store.listHedgesByPosition(pos.id),
      })),
      nextCursor: page.nextCursor,
    };
  }

  shutdown(): void {
    this.draining = true;
    this.controlEpoch++;
    if (!this.loopStopCtrl.signal.aborted) {
      this.loopStopCtrl.abort(new DOMException('Apyx 执行循环正在停止', 'AbortError'));
    }
  }

  /** 优雅停机（幂等）：停接新单 -> 有界等待在途 tick/控制命令/Binance 对冲完成 -> 独立撤单时窗撤清全部活动 CoW 买单 -> 关闭数据库。 */
  drain(): Promise<void> {
    if (this.drainPromise) return this.drainPromise;
    this.drainPromise = (async () => {
      if (this.drained) return;
      this.drained = true;
      this.shutdown();
      const drainCtrl = new AbortController();
      try {
        await Promise.race([
          Promise.allSettled([
            this.tickInflight ?? Promise.resolve(),
            this.lifecycleQueue,
            this.vaultTxQueue,
            ...this.positionLocks.values(),
            ...this.pendingHalts,
            ...this.inFlightOrderSubmits,
            this.hedger.waitIdle(DRAIN_WAIT_MS),
          ]),
          this.sleep(DRAIN_WAIT_MS),
        ]);
        if (!this.closed) {
          // 撤单窗口独立在等待阶段之后创建，且 waitInFlightMs=0（上方已等满 DRAIN_WAIT_MS），确保单笔挂起绝不耗尽撤单超时
          const cancelSignal = anySignal([drainCtrl.signal], DRAIN_CANCEL_TIMEOUT_MS);
          await this.cancelAllActiveBuyOrders('服务停止撤单', cancelSignal, 0).catch(() => undefined);
        }
      } finally {
        drainCtrl.abort();
        if (!this.ioStopCtrl.signal.aborted) {
          this.ioStopCtrl.abort(new DOMException('Apyx 执行服务已停机', 'AbortError'));
        }
        this.close();
      }
    })();
    return this.drainPromise;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.shutdown();
    if (!this.ioStopCtrl.signal.aborted) {
      this.ioStopCtrl.abort(new DOMException('Apyx 执行服务已关闭', 'AbortError'));
    }
    this.store.close();
  }
}

export { formatRawUnits };
export type { Hex };
