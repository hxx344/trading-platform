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
import { addressOf, lower, type Hex } from '../mev/codec.ts';
import type { FetchLike, RpcClient } from '../mev/rpc.ts';
import { scaleBigInt } from './abi.ts';
import { APYX_CONTRACTS, APYX_DECIMALS, APYX_HEDGE_SYMBOL, COW_CONTRACTS } from './contracts.ts';
import { createCowClient, CowApiError, type CowClient, type CowRemoteOrder } from './cow-client.ts';
import { COW_INVALIDATED_FILLED_AMOUNT, signCowCancellations, signCowOrder } from './cow-eip712.ts';
import { ApyxExecStore } from './exec-store.ts';
import {
  computeBuyOrderAmounts,
  computeConservativeAnchor,
  computeSellOrderAmounts,
  computeStrcHedgeQty,
  sanitizeExecError,
  validateApyxExecConfig,
  type ApyxApproveTxRecord,
  type ApyxCommandRecord,
  type ApyxCowOrderRecord,
  type ApyxExecConfig,
  type ApyxExecMode,
  type ApyxExecStatus,
  type ApyxHedgeRecord,
  type ApyxPositionRecord,
  type ConservativeAnchorResult,
} from './exec-types.ts';
import { ApyxStrcHedger, type ApyxStrcRulesView } from './hedger.ts';
import type { ApyxSnapshotView } from './model.ts';
import {
  broadcastSignedTransaction,
  checkApproveReceipt,
  cleanApyxWalletTemps,
  createEthMainnetRpc,
  formatRawUnits,
  parseApyxWalletRpc,
  parseApyxWalletSetup,
  parseDecimalToRaw,
  planApproveTransaction,
  readApyxWallet,
  readOnchainCowFilledAmount,
  readOnchainWalletState,
  removeApyxWallet,
  resolveWalletRpcUrl,
  signApproveTransaction,
  tokenContractFor,
  walletRpcHost,
  writeApyxWallet,
  type ApyxApproveToken,
  type ApyxOnchainWalletState,
  type ApyxWalletFile,
} from './wallet.ts';

const ACTIVE_TICK_MS = 5_000;
const IDLE_TICK_MS = 15_000;
const CANCEL_SETTLE_GRACE_MS = 30_000;
const COW_EXPIRE_CHAIN_GRACE_SEC = 60;
const MAX_CONSECUTIVE_COW_ERRORS = 3;
const DRAIN_WAIT_MS = 4_000;
const DRAIN_CANCEL_TIMEOUT_MS = 3_000;
const STRC_HISTORY_WINDOW_MS = 6 * 60_000;
const WALLET_STATE_POLL_MS = 15_000;
const L205_REFRESH_MS = 15_000;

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
  activeOrderUid: string | null;
  activeOrderStatus: string | null;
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
    address: string | null;
    rpcHost: string;
    customRpc: boolean;
    error: string | null;
    onchain: ApyxOnchainWalletState | null;
    onchainError: string | null;
    pendingApproves: ApyxApproveTxRecord[];
    recentApproves: ApyxApproveTxRecord[];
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
  private wallet: ApyxWalletFile | null = null;
  private walletError: string | null = null;
  private onchainWallet: ApyxOnchainWalletState | null = null;
  private onchainWalletError: string | null = null;
  private lastWalletPollAt = 0;

  // L205 缓存与 STRC 价格急跌跟踪
  private l205BlockedReason: string | null = null;
  private lastL205CheckAt = 0;
  private readonly strcSamples: { at: number; price: number }[] = [];
  private lastSeenCrRoundId: string | null = null;
  private lastSeenCrValue: number | null = null;

  // 串行控制队列、编号命令并发去重与在途下单/停机追踪
  private lifecycleQueue: Promise<unknown> = Promise.resolve();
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

  private reloadWalletFromDisk(): void {
    cleanApyxWalletTemps(this.dataDir);
    this.wallet = null;
    this.walletError = null;
    try {
      const loaded = readApyxWallet(this.dataDir);
      if (loaded) {
        const addr = lower(addressOf(loaded.privateKey));
        const others = this.otherWallets();
        if (others.some(o => lower(o) === addr)) {
          this.walletError = '已录入热钱包与 ASTER 或 MEV 共用地址，已拒绝采用，请更换专用热钱包';
          this.log(this.walletError);
        } else {
          this.wallet = loaded;
        }
      }
    } catch (error) {
      this.walletError = sanitizeExecError(error);
      this.log(`读取热钱包失败：${this.walletError}`);
    }
  }

  walletAddress(): string | null {
    return this.wallet ? lower(addressOf(this.wallet.privateKey)) : null;
  }

  isHighFreqNeeded(): boolean {
    if (this.status === 'running') return true;
    if (this.store.listTrackingCowOrders().length > 0) return true;
    if (this.store.listActivePositions().length > 0) return true;
    if (this.store.listPendingApproveTxs().length > 0) return true;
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
        const addr = this.walletAddress();
        if (!addr || !this.wallet) {
          throw new ContractError(409, 'wallet_missing', '请先在「热钱包与授权」页签录入专用以太坊主网热钱包');
        }
        if (!input.confirmWallet || lower(input.confirmWallet) !== addr) {
          throw new ContractError(409, 'wallet_mismatch', '二次确认的热钱包地址与当前服务端地址不一致，请刷新页面核对');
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
      if (this.walletAddress()) {
        this.store.setMeta('last_wallet_address', this.walletAddress());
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
        // 仅平清 Binance STRC 空单（例如用户已在链上自行卖出 apxUSD）
        const netShort = sub(pos.hedgedStrcQty, pos.unwoundStrcQty);
        if (cmp(netShort, '0') > 0) {
          if (pos.mode === 'live' && !this.hedger.configured()) {
            throw new ContractError(409, 'binance_missing', '未配置 Binance 执行账户，无法平清 STRC 空单');
          }
          // 一旦进入交易所下单阶段即标为已受理，即使减仓部分完成或转 attention 也绝不落盘 rejected（L204）
          markDispatched();
          await this.hedger.unwindShort(pos.id, netShort, this.configState.config, this.ioStopCtrl.signal);
        }
        this.tryFinalizePosition(pos.id, true);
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
      const parsed = parseApyxWalletSetup(body, this.otherWallets());
      writeApyxWallet(this.dataDir, parsed.wallet);
      this.wallet = parsed.wallet;
      this.walletError = null;
      this.onchainWallet = null;
      this.onchainWalletError = null;
      // 新录入热钱包必须强制经过远端 CoW 孤儿挂单核对后才可启动实盘
      this.bootRecovered = false;
      this.bootRecoveryError = null;
      await this.refreshWalletOnchainState(this.ioStopCtrl.signal, true).catch(() => undefined);
      this.onAlert?.('apyx-progress', `【Apyx 热钱包已录入】地址 ${parsed.address.slice(0, 6)}…${parsed.address.slice(-4)}，节点 ${walletRpcHost(parsed.wallet.rpcUrl)}`);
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
      const updated: ApyxWalletFile = { privateKey: this.wallet.privateKey, ...(nextRpc ? { rpcUrl: nextRpc } : {}) };
      writeApyxWallet(this.dataDir, updated);
      this.wallet = updated;
      this.onchainWallet = null;
      this.onchainWalletError = null;
      await this.refreshWalletOnchainState(this.ioStopCtrl.signal, true).catch(() => undefined);
      return this.stateView();
    });
  }

  async resetWallet(body: unknown): Promise<ApyxExecStateView> {
    return this.enqueueLifecycle(async () => {
      if (this.mode === 'live' && (this.status === 'running' || this.status === 'paused')) {
        throw new ContractError(409, 'live_running', '实盘运行或暂停中禁止移除热钱包，请先停止并结清在途订单');
      }
      const addr = this.walletAddress();
      if (!addr) throw new ContractError(409, 'wallet_missing', '当前未录入热钱包');
      const raw = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
      if (typeof raw.confirm !== 'string' || lower(raw.confirm.trim()) !== addr) {
        throw new ContractError(400, 'confirm_mismatch', '确认地址与当前热钱包地址不一致');
      }
      if (this.store.listTrackingCowOrders('live').length > 0) {
        throw new ContractError(409, 'open_orders', '仍有未结清的实盘 CoW 挂单，请等其撤销或过期结清后再移除热钱包');
      }
      if (this.store.listActivePositions('live').length > 0) {
        throw new ContractError(409, 'open_positions', '仍有未平仓实盘持仓，请平仓或核实归档后再移除热钱包');
      }
      if (this.store.listPendingApproveTxs(addr).length > 0) {
        throw new ContractError(409, 'approve_pending', '仍有在途主网授权交易等待确认，请等其终态后再移除热钱包');
      }
      removeApyxWallet(this.dataDir);
      this.wallet = null;
      this.walletError = null;
      this.onchainWallet = null;
      this.onchainWalletError = null;
      this.onAlert?.('apyx-progress', `【Apyx 热钱包已移除】原地址 ${addr.slice(0, 6)}…${addr.slice(-4)} 已从磁盘删除`);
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
      const addr = this.walletAddress();
      if (!addr || !this.wallet) {
        throw new ContractError(409, 'wallet_missing', '请先录入以太坊主网热钱包');
      }
      if (lower(confirmWallet) !== addr) {
        throw new ContractError(409, 'wallet_mismatch', '确认地址与当前热钱包不一致');
      }
      if (this.store.listPendingApproveTxs(addr).length > 0) {
        throw new ContractError(409, 'approve_pending', '已有在途授权交易正在等待主网确认，请稍后再试');
      }
      const meta = tokenContractFor(token);
      const amountRaw = parseDecimalToRaw(amount, meta.decimals);
      const rpc = this.makeRpc(resolveWalletRpcUrl(this.wallet), this.ioStopCtrl.signal);
      let plan;
      try {
        plan = await planApproveTransaction(rpc, addr, token, amountRaw);
      } catch (error) {
        if (error instanceof ContractError) throw error;
        throw new ContractError(502, 'rpc_failed', `估算主网授权交易失败：${sanitizeExecError(error)}`);
      }
      const signed = signApproveTransaction(plan, this.wallet.privateKey);
      const t = this.now();
      const rec: ApyxApproveTxRecord = {
        txHash: signed.hash,
        owner: addr,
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
    }

    // 2. 刷新热钱包主网状态与在途 approve 交易回执
    if (this.wallet) {
      await this.reconcilePendingApproves(signal);
      if (this.now() - this.lastWalletPollAt >= WALLET_STATE_POLL_MS || this.status === 'running') {
        await this.refreshWalletOnchainState(signal, false);
      }
    }

    // 3. 记录 STRC 样本与检查 CR 跳变
    const snap = this.getMonitorSnapshot();
    const strcLive = await this.sampleStrcPrice(snap, signal);
    const cfg = this.configState.config;

    // 4. 始终跟踪所有未终态 CoW 订单（即使处于 paused / stopped / halted 也防漏晚成交！）
    await this.reconcileTrackingCowOrders(snap, signal);

    // 5. 仅在 running / paused 状态自动推进待退出或超时持仓（stopped / halted 绝不自动发实盘卖单）
    if ((this.status === 'running' || this.status === 'paused') && !this.draining) {
      await this.evaluateExitPositions(snap, strcLive.price, signal);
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
    if (this.bootRecoveryPromise) return this.bootRecoveryPromise;
    const p = this.runRecoverOnBoot(signal).finally(() => {
      if (this.bootRecoveryPromise === p) this.bootRecoveryPromise = null;
    });
    this.bootRecoveryPromise = p;
    return p;
  }

  private async runRecoverOnBoot(signal: AbortSignal): Promise<void> {
    try {
      await this.reconcilePendingApproves(signal);
      const hedgeRec = await this.hedger.recoverUnsettledHedges(signal);
      if (hedgeRec.attentionIds.length > 0) {
        await this.triggerHalt(`重启恢复发现 ${hedgeRec.attentionIds.length} 笔未结实盘 STRC 对冲异常，已转人工`);
      }

      // 先抢救已落盘的 hedging / unwinding 实盘持仓，即使 CoW API 暂时不可达也不让裸仓滞留
      await this.recoverInterruptedPositions(signal);

      const addr = this.walletAddress();
      if (addr && this.wallet) {
        const lastWallet = this.store.getMeta('last_wallet_address');
        if (lastWallet && lastWallet !== addr) {
          this.log(`检测到热钱包更换（${lastWallet.slice(0, 8)} -> ${addr.slice(0, 8)}），保留旧钱包历史记录`);
        }
        // 拉取该热钱包在 CoW 上的近期订单，核对本地未结单并撤清远端孤儿 open 单；有热钱包时不可达一律 fail-closed 阻断 live 启动
        try {
          const remoteOrders = await this.cow.listAccountOrders(addr, { limit: 50, offset: 0 }, signal);
          const orphanUids: string[] = [];
          for (const remote of remoteOrders) {
            const isApxPair = (remote.sellToken === USDC_LOWER && remote.buyToken === APX_LOWER)
              || (remote.sellToken === APX_LOWER && remote.buyToken === USDC_LOWER);
            if (!isApxPair) continue;
            const local = this.store.getCowOrder(remote.uid);
            if (!local) {
              if (remote.status === 'open') orphanUids.push(remote.uid);
            } else if (['prepared', 'open', 'canceling', 'unknown'].includes(local.status)) {
              await this.applyRemoteCowOrderState(local, remote, signal);
            }
          }
          if (orphanUids.length > 0) {
            const signed = signCowCancellations(orphanUids, this.wallet.privateKey);
            await this.cow.cancelOrders(signed.payload, signal);
            this.log(`冷启动自动撤销 ${orphanUids.length} 笔远端孤儿 CoW 挂单`);
          }
        } catch (error) {
          const msg = `冷启动拉取 CoW 账户挂单失败，暂禁启动实盘（监控与观察模式不受影响）：${sanitizeExecError(error)}`;
          this.log(msg);
          this.bootRecoveryError = msg;
          this.bootRecovered = false;
          return;
        }
      }

      // 再次扫描，收尾由 CoW 核单新推进的持仓
      await this.recoverInterruptedPositions(signal);

      this.bootRecovered = true;
      this.bootRecoveryError = null;
    } catch (error) {
      this.bootRecoveryError = sanitizeExecError(error);
      this.bootRecovered = false;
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
    const addr = this.walletAddress();
    if (!addr || !this.wallet) return;
    const pending = this.store.listPendingApproveTxs(addr);
    if (pending.length === 0) return;
    const rpc = this.makeRpc(resolveWalletRpcUrl(this.wallet), signal);
    for (const tx of pending) {
      if (signal.aborted) break;
      try {
        const res = await checkApproveReceipt(rpc, addr, tx.txHash, tx.nonce, { submittedAt: tx.createdAt, now: this.now });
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

  private async refreshWalletOnchainState(signal: AbortSignal, force: boolean): Promise<void> {
    const addr = this.walletAddress();
    if (!addr || !this.wallet) return;
    if (!force && this.now() - this.lastWalletPollAt < WALLET_STATE_POLL_MS) return;
    this.lastWalletPollAt = this.now();
    const rpc = this.makeRpc(resolveWalletRpcUrl(this.wallet), signal);
    try {
      this.onchainWallet = await readOnchainWalletState(rpc, addr, this.now);
      this.onchainWalletError = null;
    } catch (error) {
      this.onchainWalletError = sanitizeExecError(error);
    }
  }

  private async sampleStrcPrice(
    snap: ApyxSnapshotView,
    signal: AbortSignal,
  ): Promise<{ price: number | null; source: string; fresh: boolean; ageMs: number | null }> {
    const t = this.now();
    const maxAgeMs = this.configState.config.maxStrcStaleSec * 1000;
    let price: number | null = null;
    let source = 'none';
    let updatedAt: number | null = null;

    // 实盘强制优先读 Binance 执行连接器自身新鲜盘口；观察模式无 Binance 时可复用监控对照报价
    if (this.hedger.configured()) {
      try {
        const book = await this.hedger.readBook(signal, maxAgeMs);
        price = (Number(book.bid) + Number(book.ask)) / 2;
        source = 'binance_connector';
        updatedAt = book.receivedAt;
      } catch {
        // 实盘模式下严禁拿 Hyperliquid 代替 Binance 对冲盘口新鲜度
        if (this.mode === 'observe' && snap.strc.markPrice !== null && snap.sources.strc.ok && snap.sources.strc.at !== null) {
          price = snap.strc.markPrice;
          source = snap.strc.source;
          updatedAt = snap.sources.strc.at;
        }
      }
    } else if (snap.strc.markPrice !== null && snap.sources.strc.ok && snap.sources.strc.at !== null) {
      price = snap.strc.markPrice;
      source = snap.strc.source;
      updatedAt = snap.sources.strc.at;
    }

    const ageMs = updatedAt !== null ? Math.max(0, t - updatedAt) : null;
    const fresh = price !== null && ageMs !== null && ageMs <= maxAgeMs;
    if (fresh && price !== null) {
      this.strcSamples.push({ at: t, price });
      const cutoff = t - STRC_HISTORY_WINDOW_MS;
      while (this.strcSamples.length > 0 && this.strcSamples[0]!.at < cutoff) {
        this.strcSamples.shift();
      }
    }
    return { price: fresh ? price : null, source, fresh, ageMs };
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
      const ethNum = scaleBigInt(BigInt(this.onchainWallet.ethWei), 18, 6);
      if (ethNum < cfg.minEthGas) {
        this.blockReason = `热钱包 ETH 余额（${ethNum.toFixed(4)}）低于警戒线 ${cfg.minEthGas} ETH`;
        return true;
      }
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
            // 先前撤单请求未成功送达，继续尝试发送撤单
            await this.cancelOrderBatch([order], order.error ?? '重试撤销 CoW 挂单', signal);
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
      // 严守 30s 结算保护窗：禁止用 nowSec >= validTo 缩短；若尚未记录撤单时间则从首次观测到 cancelled 起算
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
        // 先前撤单失败或未生效，远端仍处于 open 时立即持续重发链下撤单
        await this.cancelOrderBatch([local], local.error ?? '远端仍挂单，自动重发 CoW 撤单', signal);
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
  private async evaluateExitPositions(snap: ApyxSnapshotView, strcLivePrice: number | null, signal: AbortSignal): Promise<void> {
    const active = this.store.listActivePositions().filter(p => p.status === 'hedged' || p.status === 'unwinding');
    if (active.length === 0) return;
    const cfg = this.configState.config;
    const nowMs = this.now();
    const rpcAgeMs = snap.sources.rpc.at !== null ? nowMs - snap.sources.rpc.at : Infinity;
    const rpcFresh = snap.sources.rpc.ok && rpcAgeMs <= cfg.maxRpcStaleSec * 1000;
    const anchor = computeConservativeAnchor({
      cappedCr: snap.protocol.cappedCr,
      cappedCrOffHours: snap.protocol.cappedCrOffHours,
      strcOracleUsd: snap.protocol.strcOracleUsd,
      strcLiveUsd: strcLivePrice,
      minCappedCr: cfg.minCappedCr,
    });
    const curveSell = snap.curves.apxUsdc.spotSellPrice;

    for (const pos of active) {
      if (signal.aborted || this.draining) break;
      if (isPositionApxCleared(pos)) {
        // apxUSD 已卖清（含 >=99.5% 残尘口径）但上次平空中断留有净空单时，直接续平 STRC 空单而不被缺 Curve 现价阻断
        const netShort = sub(pos.hedgedStrcQty, pos.unwoundStrcQty);
        if (cmp(netShort, '0') > 0) {
          await this.hedger.unwindShort(pos.id, netShort, cfg, signal);
        }
        this.tryFinalizePosition(pos.id, true);
        continue;
      }
      if (!rpcFresh || curveSell === null || curveSell <= 0) continue;

      const existingSell = this.store.listTrackingCowOrders(pos.mode)
        .find(o => o.side === 'sell_apx' && o.positionId === pos.id);
      if (existingSell) continue;

      const timedOut = nowMs - pos.openedAt >= cfg.maxHoldHours * 3_600_000;
      const targetReached = anchor.ok && anchor.anchorCr !== null
        && (curveSell / anchor.anchorCr) >= cfg.exitTargetRatio;

      if (pos.status === 'unwinding' || targetReached || timedOut) {
        try {
          await this.submitExitSellOrderForPosition(pos.id, timedOut, signal);
        } catch (error) {
          this.log(`持仓 ${pos.id.slice(0, 8)} 自动挂退出卖单失败：${sanitizeExecError(error)}`);
        }
      }
    }
  }

  private async submitExitSellOrderForPosition(
    positionId: string,
    urgent: boolean,
    signal: AbortSignal,
    markDispatched?: () => void,
  ): Promise<void> {
    const pos = this.store.getPosition(positionId);
    if (!pos || pos.status === 'closed') return;
    const cfg = this.configState.config;
    const remainingApx = BigInt(pos.apxQtyRaw) - BigInt(pos.apxSoldRaw);
    if (isPositionApxCleared(pos) || remainingApx <= 0n) {
      const netShort = sub(pos.hedgedStrcQty, pos.unwoundStrcQty);
      if (cmp(netShort, '0') > 0) {
        markDispatched?.();
        await this.hedger.unwindShort(pos.id, netShort, cfg, signal);
      }
      this.tryFinalizePosition(pos.id, true);
      return;
    }
    const existingSell = this.store.listTrackingCowOrders(pos.mode)
      .find(o => o.side === 'sell_apx' && o.positionId === pos.id);
    if (existingSell) return;

    const snap = this.getMonitorSnapshot();
    const nowMs = this.now();
    const rpcAgeMs = snap.sources.rpc.at !== null ? nowMs - snap.sources.rpc.at : Infinity;
    if (!snap.sources.rpc.ok || rpcAgeMs > cfg.maxRpcStaleSec * 1000) {
      throw new ContractError(502, 'rpc_stale', '以太坊主网监控行情未就绪或已过期，拒绝盲目挂出退出卖单');
    }
    const curveSell = snap.curves.apxUsdc.spotSellPrice;
    if (curveSell === null || !Number.isFinite(curveSell) || curveSell <= 0) {
      throw new ContractError(502, 'spot_unavailable', '缺少新鲜 Curve apxUSD/USDC 卖出现价，拒绝回退低价挂单');
    }
    const discountBps = urgent ? Math.max(cfg.exitDiscountBps, 60) : cfg.exitDiscountBps;
    let sellLimitPrice = curveSell * (1 - discountBps / 10_000);
    if (!urgent && snap.protocol.cappedCr) {
      const floorTarget = snap.protocol.cappedCr * cfg.exitTargetRatio * (1 - cfg.exitDiscountBps / 10_000);
      sellLimitPrice = Math.max(sellLimitPrice, floorTarget);
    }
    sellLimitPrice = Math.round(Math.max(0.5, Math.min(1.05, sellLimitPrice)) * 1e6) / 1e6;

    const { sellAmountRaw, buyAmountRaw, effectiveLimitPrice } = computeSellOrderAmounts(remainingApx, sellLimitPrice);
    const nowSec = Math.floor(nowMs / 1000);
    const validTo = nowSec + cfg.orderTtlSec;

    if (pos.mode === 'observe') {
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
          owner: this.walletAddress() ?? '0x0000000000000000000000000000000000000000',
          sellToken: APX_LOWER,
          buyToken: USDC_LOWER,
          sellAmountRaw: sellAmountRaw.toString(),
          buyAmountRaw: buyAmountRaw.toString(),
          executedSellRaw: '0',
          executedBuyRaw: '0',
          accountedApxRaw: '0',
          limitPriceUsd: effectiveLimitPrice,
          anchorCrAtCreate: snap.protocol.cappedCr ?? pos.anchorCrAtEntry,
          discountPct: null,
          validTo,
          status: 'open',
          createdAt: nowMs,
          updatedAt: nowMs,
          cancelRequestedAt: null,
          error: null,
        });
      });
      return;
    }

    // 实盘退出卖单：核对 apxUSD 余额与授权额度
    const addr = this.walletAddress();
    if (!addr || !this.wallet) throw new ContractError(409, 'wallet_missing', '未配置热钱包，无法挂出退出卖单');
    await this.refreshWalletOnchainState(signal, true);
    if (!this.onchainWallet) throw new ContractError(502, 'rpc_unavailable', '无法读取热钱包 apxUSD 余额与授权');
    const apxBal = BigInt(this.onchainWallet.apxBalanceRaw);
    const apxAllow = BigInt(this.onchainWallet.apxAllowanceRaw);
    const actualSell = apxBal < sellAmountRaw ? apxBal : sellAmountRaw;
    if (actualSell <= 0n) {
      throw new ContractError(409, 'no_apx_balance', '热钱包 apxUSD 余额为 0，若已手动卖出请使用「仅平清 STRC 空单」');
    }
    if (apxAllow < actualSell) {
      throw new ContractError(409, 'apx_allowance_low', '热钱包 apxUSD 对 CoW VaultRelayer 授权不足，请先在「热钱包与授权」页签授权 apxUSD');
    }
    const recomputed = computeSellOrderAmounts(actualSell, sellLimitPrice);
    const signed = signCowOrder({
      sellToken: APYX_CONTRACTS.apxUsd,
      buyToken: APYX_CONTRACTS.usdc,
      receiver: addr,
      sellAmount: recomputed.sellAmountRaw,
      buyAmount: recomputed.buyAmountRaw,
      validTo,
    }, this.wallet.privateKey, nowSec);

    const prevStatus = pos.status;
    const rec: ApyxCowOrderRecord = {
      orderUid: signed.orderUid,
      mode: 'live',
      side: 'sell_apx',
      tierIndex: null,
      positionId: pos.id,
      owner: addr,
      sellToken: APX_LOWER,
      buyToken: USDC_LOWER,
      sellAmountRaw: recomputed.sellAmountRaw.toString(),
      buyAmountRaw: recomputed.buyAmountRaw.toString(),
      executedSellRaw: '0',
      executedBuyRaw: '0',
      accountedApxRaw: '0',
      limitPriceUsd: recomputed.effectiveLimitPrice,
      anchorCrAtCreate: snap.protocol.cappedCr ?? pos.anchorCrAtEntry,
      discountPct: null,
      validTo,
      status: 'prepared',
      createdAt: nowMs,
      updatedAt: nowMs,
      cancelRequestedAt: null,
      error: null,
    };
    this.store.tx(() => {
      this.store.updatePosition({ ...pos, status: 'unwinding', updatedAt: nowMs });
      this.store.insertCowOrder(rec);
    });
    try {
      await this.cow.postOrder(signed.payload, signed.orderUid, signal);
      markDispatched?.();
      this.store.updateCowOrder({ ...rec, status: 'open', updatedAt: this.now() });
    } catch (error) {
      const msg = sanitizeExecError(error);
      if (error instanceof CowApiError && error.kind === 'rejected') {
        this.store.tx(() => {
          this.store.updateCowOrder({ ...rec, status: 'rejected', updatedAt: this.now(), error: msg });
          const cur = this.store.getPosition(pos.id);
          if (cur && cur.status === 'unwinding' && prevStatus === 'hedged') {
            this.store.updatePosition({ ...cur, status: 'hedged', updatedAt: this.now() });
          }
        });
        throw new ContractError(502, 'cow_rejected', `CoW 拒绝退出卖单：${msg}`);
      }
      markDispatched?.();
      this.store.updateCowOrder({ ...rec, status: 'unknown', updatedAt: this.now(), error: msg });
    }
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

    // 先判断哪些现有买单需要撤销重挂（到期前、锚偏离、配置变更或档位被禁用）
    const toCancel: ApyxCowOrderRecord[] = [];
    for (const order of trackingBuys) {
      if (order.status !== 'open') continue;
      const tier = order.tierIndex !== null ? cfg.tiers[order.tierIndex] : undefined;
      const driftBps = order.anchorCrAtCreate > 0
        ? Math.abs((anchorCr - order.anchorCrAtCreate) / order.anchorCrAtCreate) * 10_000
        : Infinity;
      const nearExpiry = order.validTo - nowSec <= cfg.refreshLeadSec;
      const tierChanged = !tier || !tier.enabled
        || tier.discountPct !== order.discountPct
        || Math.abs(scaleBigInt(BigInt(order.sellAmountRaw), APYX_DECIMALS.usdc, 2) - tier.amountUsdc) > 0.01;
      if (nearExpiry || driftBps >= cfg.repriceThresholdBps || tierChanged) {
        toCancel.push(order);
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

    const walletAddr = this.walletAddress();
    const walletUsdcBal = this.onchainWallet ? scaleBigInt(BigInt(this.onchainWallet.usdcBalanceRaw), APYX_DECIMALS.usdc, 4) : 0;
    const walletUsdcAllow = this.onchainWallet ? scaleBigInt(BigInt(this.onchainWallet.usdcAllowanceRaw), APYX_DECIMALS.usdc, 4) : 0;

    for (let idx = 0; idx < cfg.tiers.length; idx++) {
      if (!this.isQuoteContextValid(tickEpoch, tickSessionId)) break;
      const tier = cfg.tiers[idx]!;
      if (!tier.enabled) continue;
      // 只要该档仍有任何未终态订单（含 canceling 30s 保护窗内），严禁补新单
      if (latestBuys.some(o => o.tierIndex === idx)) continue;
      if (heldUsdc + inflightBuyUsdc + tier.amountUsdc > cfg.maxTotalUsdc + 1e-6) continue;

      const limitPriceUsd = Math.round(anchorCr * (1 - tier.discountPct / 100) * 1e6) / 1e6;
      if (limitPriceUsd <= 0) continue;

      if (this.mode === 'live') {
        if (!walletAddr || !this.wallet) break;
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

      const { sellAmountRaw, buyAmountRaw, effectiveLimitPrice } = computeBuyOrderAmounts(tier.amountUsdc, limitPriceUsd);
      const validTo = nowSec + cfg.orderTtlSec;

      if (this.mode === 'observe') {
        if (!this.isQuoteContextValid(tickEpoch, tickSessionId)) break;
        const uid = `obs-buy-t${idx}-${nowMs}-${Math.floor(Math.random() * 1000)}`;
        this.store.insertCowOrder({
          orderUid: uid,
          mode: 'observe',
          side: 'buy_apx',
          tierIndex: idx,
          positionId: null,
          owner: walletAddr ?? '0x0000000000000000000000000000000000000000',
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
        });
        inflightBuyUsdc += tier.amountUsdc;
        continue;
      }

      // 实盘：再次复核控制代次 -> 签名 -> L095/L212 先落库 prepared -> POST /api/v1/orders（登记至 inFlightOrderSubmits 供急停/撤单同步等待）
      if (!this.isQuoteContextValid(tickEpoch, tickSessionId)) break;
      const signed = signCowOrder({
        sellToken: APYX_CONTRACTS.usdc,
        buyToken: APYX_CONTRACTS.apxUsd,
        receiver: walletAddr!,
        sellAmount: sellAmountRaw,
        buyAmount: buyAmountRaw,
        validTo,
      }, this.wallet!.privateKey, nowSec);

      const rec: ApyxCowOrderRecord = {
        orderUid: signed.orderUid,
        mode: 'live',
        side: 'buy_apx',
        tierIndex: idx,
        positionId: null,
        owner: walletAddr!,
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
          const msg = sanitizeExecError(error);
          if (error instanceof CowApiError && error.kind === 'rejected') {
            this.store.updateCowOrder({ ...rec, status: 'rejected', updatedAt: this.now(), error: msg });
            inflightBuyUsdc -= tier.amountUsdc;
          } else {
            this.consecutiveCowErrors++;
            this.store.updateCowOrder({ ...rec, status: 'unknown', updatedAt: this.now(), error: msg });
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

    // 先尽量落库为 canceling（暂不写入 cancelRequestedAt，待 CoW 撤单成功再刷新）；即便 SQLite 写失败也不阻断发出紧急链下撤单
    for (const o of live) {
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
      const signed = signCowCancellations(live.map(o => o.orderUid), this.wallet.privateKey);
      await this.cow.cancelOrders(signed.payload, signal);
      this.consecutiveCowErrors = 0;
      const ackMs = this.now();
      for (const o of live) {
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
    const addr = this.walletAddress();
    if (!addr || !this.wallet) blockers.push('尚未录入以太坊主网专用热钱包');
    if (this.walletError) blockers.push(this.walletError);
    if (!this.hedger.configured()) blockers.push('未配置 oil 的 Binance 执行账户（需先在配置启用 Binance 执行账户）');
    if (this.l205BlockedReason) blockers.push(this.l205BlockedReason);

    const attention = this.store.listActivePositions('live').filter(p => p.status === 'attention');
    if (attention.length > 0) blockers.push(`存在 ${attention.length} 笔待人工核对的异常持仓`);

    if (this.onchainWallet) {
      const cfg = this.configState.config;
      const eth = scaleBigInt(BigInt(this.onchainWallet.ethWei), 18, 6);
      const usdc = scaleBigInt(BigInt(this.onchainWallet.usdcBalanceRaw), APYX_DECIMALS.usdc, 2);
      const allowUsdc = scaleBigInt(BigInt(this.onchainWallet.usdcAllowanceRaw), APYX_DECIMALS.usdc, 2);
      const minTierUsdc = Math.min(...cfg.tiers.filter(t => t.enabled).map(t => t.amountUsdc));
      if (eth < cfg.minEthGas) blockers.push(`热钱包 ETH 余额（${eth.toFixed(4)}）低于警戒线 ${cfg.minEthGas} ETH`);
      if (usdc < minTierUsdc) blockers.push(`热钱包 USDC 余额（$${usdc.toFixed(2)}）低于最小单档金额 $${minTierUsdc}`);
      if (allowUsdc < minTierUsdc) blockers.push(`热钱包 USDC 对 CoW VaultRelayer 授权（$${allowUsdc.toFixed(2)}）低于最小单档金额 $${minTierUsdc}`);
    } else if (addr) {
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

    const tierPreviews: ApyxTierPreview[] = cfg.tiers.map((tier, idx) => {
      const limitPriceUsd = anchor.ok && anchor.anchorCr !== null
        ? Math.round(anchor.anchorCr * (1 - tier.discountPct / 100) * 1e6) / 1e6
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
    const addr = this.walletAddress();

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
        address: addr,
        rpcHost: walletRpcHost(this.wallet?.rpcUrl),
        customRpc: Boolean(this.wallet?.rpcUrl),
        error: this.walletError,
        onchain: this.onchainWallet,
        onchainError: this.onchainWalletError,
        pendingApproves: addr ? this.store.listPendingApproveTxs(addr) : [],
        recentApproves: this.store.listRecentApproveTxs(10),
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
