// 以太坊主网 MEV 套利引擎 V2（docs/mev.md）：
// - 一期：12s 主网节奏、全协议池目录（Uni v2/v3/v4、Curve、Balancer v2）、零费闪贷、PBS block.coinbase 贿赂与多 Builder 私有扇出；
// - 二期：WS/IPC newHeads+logs 增量状态更新、MEV-Share SSE 同块反跑、本地节点 Mempool 2-tx 反跑、长尾池防蜜罐发现；
// - 安全：冷启动强制观察模式、独立 Flashbots 身份密钥、L202 会话绑定、L206 无泄漏清理、L213/L220 规范链结清、可选控制面失联死手开关。
import { randomBytes, randomUUID } from 'node:crypto';
import { AbiReader, addressOf, callData, isAddress, lower, quantity, selector, signedByWallet, signTransaction, toQuantity } from './codec.ts';
import {
  APPROVED_POOLS,
  BALANCER_V2_VAULT,
  DEFAULT_MIDDLE_TOKENS,
  FACTORIES,
  KIND_BALANCER_V2,
  KIND_V2,
  KIND_V3,
  START_TOKENS,
  UNISWAP_V4_POOL_MANAGER,
  USDC,
  WETH,
  factoryLabel,
  kindLabel,
  type TokenInfo,
} from './chain.ts';
import { enumerateCycles, poolDepthUsd, rankCandidates, selectFlashSource, tokenPricesUsd, type Candidate, type Cycle } from './cycles.ts';
import { expectedRuntimeCode } from './deploy-data.ts';
import { discoverPools, readPoolSnapshot, readPoolStates, readToken, MAX_POOLS, MAX_TOKENS, type Pool, type PoolState } from './pools.ts';
import { beijingDayStart, freshHead, gate, parseSettings, planTransaction, storedSettings, utcDayStart, weiToEth, type Plan, type Settings, type TradingHead } from './risk.ts';
import type { RpcClient } from './rpc.ts';
import { MAX_OPEN_PER_NONCE, sendRecorded, settleOpen, type ChainAccount } from './sender.ts';
import { bestSize, COINBASE_BRIBE_GAS_OVERHEAD, estimateCosts, executeData } from './simulate.ts';
import type { MevStore, StoredOpportunity } from './store.ts';
import type { MevBuilderStatView, MevDailyLossView, MevStateView, MevWorkerView } from './views.ts';
import type { BuilderEndpointResult } from '../eth/builder-client.ts';
import { sanitizeEthError } from '../eth/endpoints.ts';
import type { EthFetchImpl } from '../eth/http-pool.ts';
import { ALL_DEX_SWAP_TOPIC_SET, createEthMevShareStream, type EthMevShareStream } from '../eth/mev-share.ts';
import { createEthNodeStream, type EthLogEvent, type EthNodeStream, type WebSocketConstructor } from '../eth/node-stream.ts';
import { createMevShareBackrunner } from './backrun.ts';
import { createMempoolBackrunner } from './mempool.ts';
import { createLongTailDiscovery, parsePoolCreationLog, POOL_CREATED_TOPICS } from './discovery.ts';

export { expectedRuntimeCode };

export class MevError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) { super(message); this.name = 'MevError'; this.status = status; this.code = code; }
}

export interface MevEngineOptions {
  store: MevStore;
  rpc: RpcClient;
  sendRpc: RpcClient;
  chainId: bigint;
  executor: string;
  owner: string;
  privateKey: string;
  /** 独立 Flashbots Builder 身份私钥（严禁与热钱包相同）；未传时自动生成内存临时密钥。 */
  identityPrivateKey?: string;
  /** 可选本机 Reth/Geth Unix IPC 路径（优先于 wsUrl）。 */
  ipcPath?: string;
  /** 可选 WebSocket RPC URL（用于 newHeads / logs / newPendingTransactions 订阅）。 */
  wsUrl?: string;
  /** 可选自定义 MEV-Share SSE / Relay 地址（测试注入用）。 */
  mevShareSseUrl?: string;
  mevShareRelayUrl?: string;
  fetchImpl?: EthFetchImpl;
  WebSocketImpl?: WebSocketConstructor;
  workerMode?: 'local' | 'remote';
  workerId?: string | null;
  instanceId?: string;
  sign?: typeof signTransaction;
  now?: () => number;
  log?: (line: string) => void;
  notify?: (key: string, text: string) => unknown;
  pollMs?: number;
}

export const DIRECTORY_REFRESH_MS = 10 * 60_000;
const DIRECTORY_RETRY_MS = 30_000;
export { MAX_HEAD_LAG_SEC } from './risk.ts';
export const RPC_DOWN_HALT_MS = 60_000;
/** 主网 12s 出块窗口内，读到块后 8 秒内仍视为有效报价窗口。 */
export const SEND_WINDOW_MS = 8_000;
const MAX_HASHES_PER_HEIGHT = 16;
export const DEADLINE_BLOCKS = 2;
export const SEND_REJECT_LIMIT = 3;
export const UNPROFITABLE_COOLDOWN_MS = 30_000;
export const FEE_FLOOR_WINDOW_MS = 10 * 60_000;
export const REVERIFY_MS = 10 * 60_000;
export const REVERIFY_FAILURE_LIMIT = 3;
export const DIRECTORY_DEPTH_RATIO = 0.25;
const RECORD_EVERY_MS = 30_000;

const formatUnits = (value: bigint, decimals: number): string => {
  const negative = value < 0n, digits = (negative ? -value : value).toString().padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals), fraction = decimals ? digits.slice(digits.length - decimals).replace(/0+$/, '') : '';
  return `${negative ? '-' : ''}${whole}${fraction ? '.' + fraction : ''}`;
};
const errorText = (error: unknown): string => sanitizeEthError(error).slice(0, 200);

function generateEphemeralIdentityKey(operator: string): string {
  for (let i = 0; i < 8; i++) {
    const key = '0x' + randomBytes(32).toString('hex');
    try { if (addressOf(key) !== operator) return key; } catch { /* retry */ }
  }
  throw new Error('生成临时 Flashbots 身份密钥失败');
}

export type MevEngine = ReturnType<typeof createMevEngine>;

export function createMevEngine({
  store, rpc, sendRpc, chainId, executor: executorAddress, owner: ownerAddress, privateKey,
  identityPrivateKey: providedIdentityKey, ipcPath, wsUrl, mevShareSseUrl, mevShareRelayUrl,
  fetchImpl, WebSocketImpl, workerMode = 'local', workerId = null, instanceId = randomUUID(),
  sign = signTransaction, now = Date.now, log = () => undefined, notify = () => undefined, pollMs = 1_500,
}: MevEngineOptions) {
  if (!isAddress(executorAddress) || !isAddress(ownerAddress)) throw new TypeError('执行合约或 owner 地址无效');
  const executor = lower(executorAddress), owner = lower(ownerAddress), operator = addressOf(privateKey);
  const identityPrivateKey = providedIdentityKey && /^0x[0-9a-fA-F]{64}$/.test(providedIdentityKey) && addressOf(providedIdentityKey) !== operator
    ? providedIdentityKey
    : generateEphemeralIdentityKey(operator);

  let settings: Settings = storedSettings(store.readState('settings'));
  let fault = store.readState<string | null>('fault') ?? null;
  let verification: { ok: boolean; reason: string | null; checkedAt: number } = { ok: false, reason: '尚未核对合约', checkedAt: 0 };
  let liveSession: string | null = null;
  let live = false, liveSince: number | null = null, haltReason = store.readState<string>('revertHalt'), sendRejects = 0;
  let liveCommand = 0;
  let sessionStartRow = 0;
  let directoryGeneration = 0;
  let whitelistGeneration = 0;
  type ObservedHead = TradingHead & { requestedAt: number; receivedAt: number };
  let head: ObservedHead | null = null;
  // 同高度切叉后可能重见原哈希。超限时整个高度只做结算，不淘汰旧哈希后重新计时。
  let observations: Map<string, ObservedHead> | null = null;
  let latestTimestamp = 0;
  // RPC 成功仅说明节点可达。回退或尚未核对账户时，不向任何交易路径提供区块。
  let headReady = false;
  // 首次应答就来自未来的块不能在本机时钟追上后自动变成新块。
  const tradingHead = () => headReady && observations && head && head.timestamp === latestTimestamp
    && head.timestamp * 1000 <= head.receivedAt ? head : null;
  let account: ChainAccount | null = null;
  let lastError: string | null = null, lastOkAt = 0;
  let lastControlAt = now();
  let pools: Pool[] = store.pools(), cycles: Cycle[] = [], directoryAt = 0, directoryError: string | null = null, directoryStale = true;
  let states = new Map<string, PoolState>(), prices = new Map<string, number>(), usable = new Set<string>();
  let statesBlockKey: string | null = null;
  let cycleIds = new Set<string>();
  const recordedAt = new Map<string, number>(), cooldownUntil = new Map<string, number>();
  const counters = { blocks: 0, candidates: 0, simulated: 0 };

  // 各 Builder 投递统计（仅内存健康度展示）
  const builderStats = new Map<string, { accepted: number; rejected: number; unknown: number; latencySum: number; latencyCount: number; lastAt: number | null; lastError: string | null }>();
  function recordBuilderResults(results: readonly BuilderEndpointResult[], at: number): void {
    for (const r of results) {
      let entry = builderStats.get(r.endpointLabel);
      if (!entry) {
        entry = { accepted: 0, rejected: 0, unknown: 0, latencySum: 0, latencyCount: 0, lastAt: null, lastError: null };
        builderStats.set(r.endpointLabel, entry);
      }
      if (r.disposition === 'accepted') entry.accepted += 1;
      else if (r.disposition === 'rejected') entry.rejected += 1;
      else entry.unknown += 1;
      entry.latencySum += r.latencyMs;
      entry.latencyCount += 1;
      entry.lastAt = at;
      if (r.error) entry.lastError = r.error;
    }
  }
  function builderStatViews(): MevBuilderStatView[] {
    return [...builderStats.entries()].map(([endpoint, s]) => ({
      endpoint,
      accepted: s.accepted,
      rejected: s.rejected,
      unknown: s.unknown,
      avgLatencyMs: s.latencyCount ? Math.round(s.latencySum / s.latencyCount) : null,
      lastAt: s.lastAt,
      lastError: s.lastError,
    }));
  }

  if (!store.tokens().length) for (const token of START_TOKENS) store.putToken(token, now());
  const seeded = new Set(store.readState<string[]>('seededTokens') ?? []);
  const seedPending = (): string[] => DEFAULT_MIDDLE_TOKENS.filter(address => !seeded.has(address));
  const markSeeded = (addresses: readonly string[]): void => {
    for (const address of addresses) seeded.add(address);
    store.writeState('seededTokens', [...seeded], now());
    store.writeState('seeded', true, now());
  };

  const checkWalletHistory = () => store.checkWalletHistory((raw, hash, nonce) => signedByWallet(raw, hash, nonce, privateKey), now());
  let checkingWallet = false;
  {
    const bound = store.readState<string>('identity');
    const changedAt = store.readState<number>('identityAt'), walletAt = changedAt ?? 0;
    const scope = store.readState<{ owner: string; at: number; row: number; checking?: boolean }>('identityTxScope');
    if (bound !== null && bound !== operator) {
      const stale = store.openTxs();
      const at = now();
      store.transaction(() => {
        for (const tx of stale) store.settleTx(tx.hash, 'lost', now(), { error: '热钱包已更换，这笔交易不再核对' });
        store.writeState('consecutiveReverts', 0, now()); store.writeState('fault', null, now());
        store.writeState('identityAt', at, at);
        store.writeState('identity', operator, now());
      });
      fault = null; haltReason = null;
      log(`mev: 热钱包已更换，结清旧钱包留下的 ${stale.length} 笔未结清交易`);
    } else if (!scope || scope.owner !== operator || scope.at !== walletAt || !Number.isSafeInteger(scope.row)) {
      const row = changedAt !== null || bound === null ? store.lastTxRow() : 0;
      store.transaction(() => {
        if (bound === null) store.writeState('identity', operator, now());
        store.writeState('identityTxScope', { owner: operator, at: walletAt, row, checking: row > 0 }, now());
        store.writeState('revertResetNonce', -1, now()); store.writeState('revertHalt', null, now());
      });
      haltReason = null;
      if (row > 0) checkingWallet = checkWalletHistory();
    } else if (scope.checking) checkingWallet = checkWalletHistory();
  }
  store.recoverUnprovenLosses();
  let { tail: consecutiveReverts, peak: longestReverts } = store.revertRuns();
  let verifyFailures = 0;
  let pendingVerification: { command: number; result: Promise<boolean> } | null = null;
  let stopping = false;
  let sendLock = false;
  let runAbort = new AbortController();
  let loopWake: (() => void) | null = null;
  let headWakePending = false;
  function wakeLoop(): void {
    if (loopWake) {
      const resolve = loopWake;
      loopWake = null;
      resolve();
    } else {
      headWakePending = true;
    }
  }
  const tryAcquireSendLock = (): boolean => { if (sendLock) return false; sendLock = true; return true; };
  const releaseSendLock = (): void => { sendLock = false; };
  const resetLiveAbort = (): void => { runAbort.abort(); runAbort = new AbortController(); };

  const tokenMap = (): Map<string, TokenInfo> => new Map(store.tokens().map(token => [token.address, token]));
  let poolStateVer = 0;
  let sortedPoolViews: MevStateView['pools'] = [];
  let sortedPoolTokenVer = -1;
  let cachedTokensView: { tokenVer: number; poolStateVer: number; map: Map<string, TokenInfo>; rows: MevStateView['tokens'] } | null = null;
  let cachedTodayView: {
    dayStart: number; txVer: number; oppVer: number; tokenVer: number; poolStateVer: number; budgetEth: number;
    value: MevStateView['today'];
  } | null = null;
  let cachedOppsView: { oppVer: number; tokenVer: number; rows: MevStateView['opportunities'] } | null = null;
  let cachedTxsView: { txVer: number; tokenVer: number; poolStateVer: number; rows: MevStateView['transactions'] } | null = null;
  let cachedOverviewTxs: { txVer: number; transactions: { status: string }[]; reservedEth: number } | null = null;

  const getTokenView = (tokenVer: number) => {
    if (!cachedTokensView || cachedTokensView.tokenVer !== tokenVer || cachedTokensView.poolStateVer !== poolStateVer) {
      const map = tokenMap();
      const rows: MevStateView['tokens'] = [...map.values()].map(token => ({
        ...token,
        start: START_TOKENS.some(entry => entry.address === token.address),
        priceUsd: prices.has(token.address) ? prices.get(token.address)! * 10 ** token.decimals : null,
      }));
      cachedTokensView = { tokenVer, poolStateVer, map, rows };
    }
    return cachedTokensView;
  };

  function rebuildPoolViews(): void {
    poolStateVer++;
    const vers = store.versions();
    const { map: tokens } = getTokenView(vers.token);
    sortedPoolViews = pools.map(pool => ({
      id: pool.id,
      address: pool.address,
      kind: factoryLabel(pool.factory),
      poolKind: kindLabel(pool.kind),
      token0: tokens.get(pool.token0)?.symbol ?? pool.token0,
      token1: tokens.get(pool.token1)?.symbol ?? pool.token1,
      feePpm: pool.feePpm,
      depthUsd: poolDepthUsd(pool, states.get(pool.id), prices),
      usable: usable.has(pool.id),
      discovered: Boolean(pool.discovered),
    })).sort((left, right) => right.depthUsd - left.depthUsd);
    sortedPoolTokenVer = vers.token;
  }
  rebuildPoolViews();

  const persist = (key: string, value: unknown) => store.writeState(key, value, now());
  const say = (key: string, text: string) => { try { notify(key, text); } catch { /* 通知失败不影响引擎 */ } };

  function halt(reason: string): void {
    if (!live) return;
    live = false; liveSince = null; haltReason = reason;
    resetLiveAbort();
    log(`mev: 实盘已停止：${reason}`);
    say(`mev:halt:${now()}`, `【MEV 套利已停止实盘】${reason}。模块回到观察模式；未结清的交易继续核对。在「MEV 套利」页处理后可重新开始`);
  }

  function verify(tolerant = false): Promise<boolean> {
    const command = liveCommand;
    if (pendingVerification?.command === command) return pendingVerification.result;
    const result = checkContract(command, tolerant).finally(() => {
      if (pendingVerification?.result === result) pendingVerification = null;
    });
    pendingVerification = { command, result };
    return result;
  }

  async function checkContract(command: number, tolerant: boolean): Promise<boolean> {
    const at = now();
    try {
      const outcomes = await rpc.batch([
        { method: 'eth_chainId', params: [] },
        { method: 'eth_getCode', params: [executor, 'latest'] },
        { method: 'eth_call', params: [{ to: executor, data: selector('owner()') }, 'latest'] },
        { method: 'eth_call', params: [{ to: executor, data: selector('operator()') }, 'latest'] },
        ...FACTORIES.flatMap(factory => ['factoryKind(address)', 'factoryFee(address)'].map(signature => ({
          method: 'eth_call', params: [{ to: executor, data: callData(signature, ['address'], [factory.address]) }, 'latest'],
        }))),
        ...APPROVED_POOLS.map(pool => ({
          method: 'eth_call', params: [{ to: executor, data: callData('approvedPool(address)', ['address'], [pool.address]) }, 'latest'],
        })),
      ]);
      if (stopping || command !== liveCommand) return false;
      const value = (index: number): string => {
        const entry = outcomes[index]!;
        if (!entry.ok || typeof entry.result !== 'string') throw new MevError(502, 'verify', '读取执行合约失败（地址上可能不是执行合约）');
        return entry.result;
      };
      const fail = (reason: string) => { verification = { ok: false, reason, checkedAt: at }; halt(reason); return false; };
      if (quantity(value(0)) !== chainId) return fail(`节点的链号是 ${quantity(value(0))}，配置的是 ${chainId}`);
      if (value(1).toLowerCase() !== expectedRuntimeCode(owner)) return fail('执行合约的代码与本版本的以太坊 V2 产物不一致（或 owner / 协议不可变量不符）');
      if (new AbiReader(value(2)).address(0) !== owner) return fail('执行合约的 owner 不是配置的地址');
      if (new AbiReader(value(3)).address(0) !== operator) return fail('执行合约的 operator 不是配置的热钱包');
      for (const [index, factory] of FACTORIES.entries()) {
        if (new AbiReader(value(4 + index * 2)).uint(0) !== BigInt(factory.kind)) return fail(`执行合约没有登记 ${factory.label} 的工厂`);
        if (new AbiReader(value(5 + index * 2)).uint(0) !== BigInt(factory.kind === KIND_V2 ? factory.feeBps : 0)) return fail(`执行合约登记的 ${factory.label} 费率与本版本不一致`);
      }
      const approvedOffset = 4 + FACTORIES.length * 2;
      for (const [index, pool] of APPROVED_POOLS.entries()) {
        if (new AbiReader(value(approvedOffset + index)).uint(0) !== BigInt(pool.kind)) return fail(`执行合约没有登记经典白名单池 ${pool.label}`);
      }
      verification = { ok: true, reason: null, checkedAt: at };
      verifyFailures = 0;
    } catch (error) {
      if (stopping || command !== liveCommand) return false;
      if (tolerant && verification.ok && ++verifyFailures < REVERIFY_FAILURE_LIMIT) {
        log(`mev: 定期核对合约没有读到结果（第 ${verifyFailures} 次），下一轮重试`);
        return true;
      }
      verification = { ok: false, reason: `核对合约失败：${errorText(error)}`, checkedAt: at };
    }
    if (!verification.ok) halt(verification.reason ?? '合约核对未通过');
    return verification.ok;
  }

  const allowedPools = (list: readonly Pool[]): Pool[] => {
    const allowed = new Set(store.tokens().map(token => token.address));
    return list.filter(pool => allowed.has(pool.token0) && allowed.has(pool.token1));
  };

  let watchedAddressesCache: ReadonlySet<string> | null = null;
  let usableCyclesCache: readonly Cycle[] | null = null;

  function rebuildCycles(): void {
    cycles = enumerateCycles(pools, START_TOKENS.map(token => token.address));
    cycleIds = new Set(cycles.map(cycle => cycle.id));
    watchedAddressesCache = null;
    usableCyclesCache = null;
    for (const times of [cooldownUntil, recordedAt]) {
      for (const id of times.keys()) if (!cycleIds.has(id)) times.delete(id);
    }
    syncStreamFilters();
  }

  function setCycleTime(times: Map<string, number>, id: string, at: number): void {
    if (cycleIds.has(id)) times.set(id, at);
  }

  const directoryRpc: RpcClient = {
    request: async (method, params, timeout) => { const result = await rpc.request(method, params, timeout); lastOkAt = now(); return result; },
    batch: async (calls, timeout) => { const results = await rpc.batch(calls, timeout); lastOkAt = now(); return results; },
  };

  const discovery = createLongTailDiscovery({ rpc, executor, operator, now });

  async function deepestPools(found: readonly Pool[]): Promise<Pool[]> {
    if (!found.length) return [];
    const { states: snapshot, unread } = await readPoolSnapshot(directoryRpc, found, 'latest', 10_000);
    const unit = tokenPricesUsd(found, snapshot, USDC), floor = settings.minDepthUsd * DIRECTORY_DEPTH_RATIO;
    if (unread) throw new Error(`目录中有 ${unread}/${found.length} 个池子状态读取不完整${unit.has(WETH) ? '' : '，推不出 WETH 的美元价'}`);
    if (!unit.has(WETH)) throw new Error('目录筛选时推不出 WETH 的美元价');
    return found.map(pool => ({ pool, depth: poolDepthUsd(pool, snapshot.get(pool.id), unit) }))
      .filter(entry => entry.depth >= floor && entry.depth > 0)
      .sort((left, right) => right.depth - left.depth)
      .slice(0, MAX_POOLS)
      .map(entry => entry.pool);
  }

  async function refreshDirectory(): Promise<void> {
    const at = now();
    let generation = directoryGeneration;
    try {
      const pending = seedPending();
      if (pending.length) {
        const room = (address: string): boolean => {
          const listed = store.tokens();
          return !seeded.has(address) && listed.length < MAX_TOKENS && !listed.some(token => token.address === address);
        };
        for (const address of pending) {
          if (!room(address)) continue;
          const token = await readToken(directoryRpc, address);
          if (token && room(address)) store.putToken(token, at);
        }
        markSeeded(pending);
      }
      generation = directoryGeneration;
      const extraPools = settings.longTailDiscoveryEnabled ? discovery.pools() : [];
      const found = await discoverPools(directoryRpc, store.tokens().map(token => token.address), { extraPools });
      const kept = await deepestPools(found);
      if (generation === directoryGeneration) {
        store.replacePools(kept, at);
        pools = kept;
        statesBlockKey = null;
        directoryError = null;
      }
    } catch (error) {
      directoryError = errorText(error);
    }
    pools = allowedPools(pools);
    rebuildCycles();
    updatePoolStates(states);
    directoryAt = now();
    directoryStale = generation !== directoryGeneration;
  }

  function reservedWei(open: readonly { nonce: number; worstCostWei: bigint; feeWei?: bigint | null }[]): bigint {
    const byNonce = new Map<number, bigint>();
    for (const tx of open) {
      const cost = tx.feeWei != null && tx.feeWei > tx.worstCostWei ? tx.feeWei : tx.worstCostWei;
      if (cost > (byNonce.get(tx.nonce) ?? 0n)) byNonce.set(tx.nonce, cost);
    }
    let total = 0n;
    for (const value of byNonce.values()) total += value;
    return total;
  }

  const pathText = (cycle: Cycle, tokens: ReadonlyMap<string, TokenInfo>): string =>
    [cycle.hops[0]!.tokenIn, ...cycle.hops.map(hop => hop.tokenOut)].map(address => tokens.get(address)?.symbol ?? address.slice(0, 8)).join(' → ')
    + `（${cycle.hops.map(hop => factoryLabel(hop.pool.factory)).join('、')}）`;

  function checkCanSendNonce(requiredExtraWei: bigint, nonce: number): string | null {
    const current = account;
    if (!current) return '账户状态未就绪';
    const open = store.openTxs();
    const seenNonces = new Set<number>(), included = new Set<number>();
    for (const tx of open) {
      if (!tx.receiptStatus && !tx.missingChecks) continue;
      if (seenNonces.has(tx.nonce)) included.delete(tx.nonce);
      else if (tx.receiptStatus === 'success' && tx.feeWei !== null && !tx.missingChecks && tx.nonce < current.nonce) included.add(tx.nonce);
      seenNonces.add(tx.nonce);
    }
    const outstanding = open.filter(tx => !included.has(tx.nonce));
    if (outstanding.some(tx => tx.status !== 'expired')) return '上一笔交易还没有结论';
    if (outstanding.some(tx => tx.nonce < current.nonce)) return '有 nonce 对不上的未结清交易，等待核对';
    if (included.size >= 32) return '等待节点最终确认已上链的交易';
    const mined = store.maxMinedNonce();
    if (mined !== null && current.nonce <= mined) return '节点返回的 nonce 落后于已上链的交易，等待下一轮';
    const requiredWei = reservedWei([...open, { nonce, worstCostWei: requiredExtraWei }]);
    const { feeWei: spentTodayWei } = store.settledSince(utcDayStart(now()));
    const blocked = gate({ settings, spentTodayWei, requiredWei, walletWei: current.balance, consecutiveReverts });
    if (blocked) { if (blocked.halt) halt(blocked.reason); return blocked.reason; }
    return null;
  }

  // 二期：MEV-Share 同块反跑与本地 Mempool 反跑（与主引擎共享发送互斥锁、实盘会话、Builder 统计、熔断与中止信号）
  const allowedTokensSet = () => new Set(store.tokens().map(t => t.address));
  const activeSession = () => (live && !stopping ? liveSession : null);
  function recordSendOutcome(outcome: {
    session: string | null;
    accepted: boolean;
    rejected: boolean;
    error: string | null;
    builderResults?: readonly BuilderEndpointResult[];
  }): void {
    if (outcome.builderResults?.length) recordBuilderResults(outcome.builderResults, now());
    if (!live || outcome.session !== liveSession) return;
    if (outcome.accepted) {
      sendRejects = 0;
      return;
    }
    if (outcome.rejected && ++sendRejects >= SEND_REJECT_LIMIT) {
      halt(`连续 ${sendRejects} 次确定性拒收：${outcome.error ?? '发送被拒收'}`);
    }
  }
  const mevShareBackrunner = createMevShareBackrunner({
    rpc, store, chainId, executor, operator, privateKey, identityPrivateKey, sign,
    getHead: tradingHead, getAccount: () => account, getSettings: () => settings,
    getCycles: () => cycles, getTokens: tokenMap, getPrices: () => prices, getUsable: () => usable,
    isLive: () => live && !stopping, currentLiveSession: activeSession,
    getAllowedTokens: allowedTokensSet, tryAcquireSendLock, releaseSendLock,
    canSend: checkCanSendNonce, onSendOutcome: recordSendOutcome, pathText, getSignal: () => runAbort.signal,
    relayUrl: mevShareRelayUrl, fetchImpl, now, log,
  });
  const mempoolBackrunner = createMempoolBackrunner({
    rpc, sendRpc, store, chainId, executor, operator, privateKey, identityPrivateKey, sign,
    getHead: tradingHead, getAccount: () => account, getSettings: () => settings,
    getWatchedAddresses: () => {
      if (!watchedAddressesCache) watchedAddressesCache = new Set(pools.map(p => p.address));
      return watchedAddressesCache;
    },
    getTopCycles: () => {
      if (!usableCyclesCache) usableCyclesCache = cycles.filter(c => c.hops.every(h => usable.has(h.pool.id)));
      return usableCyclesCache;
    },
    getTokens: tokenMap, getPrices: () => prices,
    isLive: () => live && !stopping, currentLiveSession: activeSession,
    getAllowedTokens: allowedTokensSet, tryAcquireSendLock, releaseSendLock,
    canSend: checkCanSendNonce, onSendOutcome: recordSendOutcome, pathText, getSignal: () => runAbort.signal,
    fetchImpl, now, log,
  });

  let mevShareStream: EthMevShareStream | null = null;
  let nodeStream: EthNodeStream | null = null;
  let pendingLogPools = new Set<string>();

  function syncStreamFilters(): void {
    const poolAddrs = [...new Set(pools.map(p => p.address))];
    // MEV-Share 排除裸 V4 PoolManager 与 Balancer Vault 单例地址，只走 watchPoolIds 精确匹配
    const mevShareAddrs = poolAddrs.filter(a => a !== UNISWAP_V4_POOL_MANAGER && a !== BALANCER_V2_VAULT);
    const poolIds = pools.flatMap(p => p.poolId ? [p.poolId] : []);
    mevShareStream?.setWatchTargets(mevShareAddrs, poolIds);
    const logTopics = [...ALL_DEX_SWAP_TOPIC_SET];
    const hasBalancerPool = pools.some(p => p.kind === KIND_BALANCER_V2);
    const baseLogAddrs = hasBalancerPool && !poolAddrs.includes(BALANCER_V2_VAULT)
      ? [BALANCER_V2_VAULT, ...poolAddrs]
      : poolAddrs;
    let logAddrs = baseLogAddrs.slice(0, 112);
    if (settings.longTailDiscoveryEnabled) {
      logTopics.push(POOL_CREATED_TOPICS.v2PairCreated, POOL_CREATED_TOPICS.v3PoolCreated, POOL_CREATED_TOPICS.v4Initialize);
      const discoveryFactories = [
        ...FACTORIES.filter(f => f.kind === KIND_V2 || f.kind === KIND_V3).map(f => f.address),
        UNISWAP_V4_POOL_MANAGER,
      ];
      logAddrs = [...new Set([...discoveryFactories, ...logAddrs])].slice(0, 128);
    }
    nodeStream?.setLogFilter(logAddrs.length ? { address: logAddrs, topics: [logTopics] } : null);
  }

  function syncPhase2Streams(): void {
    if (stopping) return;
    if (settings.mevShareEnabled && !mevShareStream) {
      try {
        mevShareStream = createEthMevShareStream({
          sseUrl: mevShareSseUrl,
          watchAddresses: [...new Set(pools.map(p => p.address))].filter(a => a !== UNISWAP_V4_POOL_MANAGER && a !== BALANCER_V2_VAULT),
          watchPoolIds: pools.flatMap(p => p.poolId ? [p.poolId] : []),
          onHint: hint => mevShareBackrunner.handleHint(hint).then(
            () => undefined,
            err => { log(`mev: MEV-Share 反跑异步异常：${errorText(err)}`); },
          ),
          fetchImpl,
          now,
          log: (_lvl, msg) => log(`mev: ${msg}`),
        });
        mevShareStream.start();
      } catch (err) { log(`mev: 启动 MEV-Share SSE 失败：${errorText(err)}`); }
    } else if (!settings.mevShareEnabled && mevShareStream) {
      mevShareStream.stop();
      mevShareStream = null;
    }
    nodeStream?.setPendingTxEnabled(settings.mempoolBackrunEnabled);
    syncStreamFilters();
  }

  function handleNodeLog(ev: EthLogEvent): void {
    if (ev.removed || stopping) return;
    if (settings.longTailDiscoveryEnabled) {
      const candidate = parsePoolCreationLog(ev);
      if (candidate && head) {
        const capturedWhitelistGen = whitelistGeneration;
        void discovery.inspectCandidate(candidate, pools, BigInt(head.number + DEADLINE_BLOCKS)).then(res => {
          if (!res.admitted) return;
          const allowed = tokenMap();
          const stillAllowed = allowed.has(candidate.pool.token0) && allowed.has(candidate.pool.token1);
          if (stopping || !settings.longTailDiscoveryEnabled || whitelistGeneration !== capturedWhitelistGen || !stillAllowed) {
            discovery.forgetPool(candidate.pool.id);
            return;
          }
          directoryGeneration++; directoryStale = true;
        }).catch(() => undefined);
      }
    }
    if (head && ev.blockNumber !== null && ev.blockNumber > head.number) {
      wakeLoop();
    }
    const evBlockKey = ev.blockNumber !== null && ev.blockHash ? `${ev.blockNumber}:${ev.blockHash}` : null;
    if (!evBlockKey || evBlockKey !== statesBlockKey) {
      pendingLogPools.add(ev.address);
      if ((ev.address === BALANCER_V2_VAULT || ev.address === UNISWAP_V4_POOL_MANAGER) && typeof ev.topics[1] === 'string') {
        pendingLogPools.add(ev.topics[1]);
      }
    }
  }

  if (ipcPath || wsUrl) {
    try {
      nodeStream = createEthNodeStream({
        ipcPath, wsUrl,
        subscribePendingTx: settings.mempoolBackrunEnabled,
        onNewHead: () => { if (!stopping) wakeLoop(); },
        onLog: handleNodeLog,
        onPendingTx: tx => mempoolBackrunner.handlePendingTx(tx).then(
          () => undefined,
          err => { log(`mev: Mempool 反跑异步异常：${errorText(err)}`); },
        ),
        WebSocketImpl,
        now,
        log: (_lvl, msg) => log(`mev: ${msg}`),
      });
    } catch (err) { log(`mev: 初始化实时节点流失败（降级 HTTP 轮询）：${errorText(err)}`); }
  }

  async function settle(at: number): Promise<void> {
    if (checkingWallet) {
      checkingWallet = checkWalletHistory();
      store.recoverUnprovenLosses();
    }
    const result = await settleOpen(rpc, store, operator, at);
    account = result.account;
    if (result.checkedLegacy || result.settled.length) ({ tail: consecutiveReverts, peak: longestReverts } = store.revertRuns());
    if (result.fault) { fault = result.fault; halt(result.fault); }
    if (live && longestReverts >= settings.maxConsecutiveReverts) {
      const reason = `连续 ${longestReverts} 笔上链回滚`;
      persist('revertHalt', reason); halt(reason);
    }
    if (weiToEth(account.balance) < settings.minWalletEth) halt(`热钱包余额 ${weiToEth(account.balance).toFixed(6)} ETH 低于下限 ${settings.minWalletEth}`);
    headReady = head !== null && account.head === head.number;
  }

  async function consider(
    candidate: Candidate,
    block: TradingHead & { requestedAt: number },
    tokens: ReadonlyMap<string, TokenInfo>,
    sentThisBlock: { value: boolean },
    session: string | null,
    selectedSettings: Settings,
  ): Promise<void> {
    const { cycle } = candidate, start = tokens.get(cycle.start), unitUsd = prices.get(cycle.start), ethUnit = prices.get(WETH);
    if (!start || unitUsd === undefined || ethUnit === undefined || !account) return;
    const startUsd = unitUsd * 10 ** start.decimals, ethUsd = ethUnit * 1e18;
    const flashSource = selectFlashSource(cycle);
    const targetBlock = block.number + 1;
    const deadlineBlock = BigInt(block.number + Math.max(DEADLINE_BLOCKS, selectedSettings.bundleBlockSpan));
    const target = { executor, operator, cycle, deadlineBlock, block: toQuantity(block.number), flashSource };
    counters.simulated++;
    const { best } = await bestSize(rpc, target, startUsd, start.decimals, selectedSettings.maxNotionalUsd);
    if (selectedSettings !== settings) return;
    if (!best) { setCycleTime(cooldownUntil, cycle.id, now() + UNPROFITABLE_COOLDOWN_MS); return; }
    const useCoinbaseBribe = cycle.start === WETH && selectedSettings.submitMode !== 'public_rpc' && selectedSettings.bribeShare > 0;
    const probeBribeWei = useCoinbaseBribe && best.profit > 1n ? 1n : 0n;
    const probeBribeBps = useCoinbaseBribe && best.profit > 1n
      ? Math.min(9_500, Math.max(1, Math.floor(selectedSettings.bribeShare * 10_000)))
      : 0;
    const costs = await estimateCosts(rpc, target, best.amountIn, probeBribeWei, probeBribeBps);
    if (!costs || selectedSettings !== settings) return;
    const gasEstimate = useCoinbaseBribe && probeBribeWei === 0n
      ? costs.gas + COINBASE_BRIBE_GAS_OVERHEAD
      : costs.gas;

    const open = store.openTxs();
    const atNonce = open.filter(tx => tx.nonce === account!.nonce && tx.submitMode === 'public_rpc');
    const underpriced = atNonce.some(tx => /underpriced/i.test(tx.error ?? ''));
    const floorFrom = underpriced ? atNonce : atNonce.filter(tx => now() - tx.createdAt < FEE_FLOOR_WINDOW_MS);
    const feeFloor = floorFrom.length ? {
      maxFeePerGas: floorFrom.reduce((max, tx) => tx.maxFeePerGas > max ? tx.maxFeePerGas : max, 0n),
      maxPriorityFeePerGas: floorFrom.reduce((max, tx) => tx.maxPriorityFeePerGas > max ? tx.maxPriorityFeePerGas : max, 0n),
    } : undefined;

    const plan: Plan = planTransaction({
      profit: best.profit,
      startDecimals: start.decimals,
      startUsd,
      startIsWeth: cycle.start === WETH,
      ethUsd,
      gasEstimate,
      baseFee: block.baseFee,
      settings,
      ...(feeFloor ? { feeFloor } : {}),
    });

    const at = now();
    const entry: Omit<StoredOpportunity, 'id'> = {
      at, block: block.number, cycleId: cycle.id, path: pathText(cycle, tokens), start: cycle.start,
      edgeBps: candidate.edgeBps, amountIn: best.amountIn, profit: best.profit,
      profitUsd: plan.profitUsd, bribeUsd: plan.bribeUsd, costUsd: plan.costUsd, netUsd: plan.netUsd,
      outcome: 'observed', sourceKind: 'block_arb', reason: null,
    };
    const record = (outcome: StoredOpportunity['outcome'], reason: string | null): void => {
      if (at - (recordedAt.get(cycle.id) ?? 0) < RECORD_EVERY_MS) return;
      setCycleTime(recordedAt, cycle.id, at);
      store.addOpportunity({ ...entry, outcome, reason });
    };
    if (!plan.ok) return record('thin', plan.reason);
    if (!live || stopping || session !== liveSession) return record('observed', null);
    if (sentThisBlock.value) return record('blocked', '本区块已发送一笔');
    if (at - block.requestedAt > SEND_WINDOW_MS) return record('blocked', '模拟完成时区块状态已旧');

    const seenNonces = new Set<number>(), included = new Set<number>();
    for (const tx of open) {
      if (!tx.receiptStatus && !tx.missingChecks) continue;
      if (seenNonces.has(tx.nonce)) included.delete(tx.nonce);
      else if (tx.receiptStatus === 'success' && tx.feeWei !== null && !tx.missingChecks && tx.nonce < account.nonce) included.add(tx.nonce);
      seenNonces.add(tx.nonce);
    }
    const outstanding = open.filter(tx => !included.has(tx.nonce));
    if (outstanding.some(tx => tx.status !== 'expired')) return record('blocked', '上一笔交易还没有结论');
    if (outstanding.some(tx => tx.nonce < account!.nonce)) return record('blocked', '有 nonce 对不上的未结清交易，等待核对');
    if (included.size >= 32) return record('blocked', '等待节点最终确认已上链的交易');

    const allowedNow = new Set(store.tokens().map(token => token.address));
    if (!cycle.hops.every(hop => allowedNow.has(hop.tokenIn) && allowedNow.has(hop.tokenOut))) return record('blocked', '路径上的代币已移出白名单');
    const mined = store.maxMinedNonce();
    if (mined !== null && account.nonce <= mined) return record('blocked', '节点返回的 nonce 落后于已上链的交易，等待下一轮');

    if (selectedSettings.submitMode === 'public_rpc') {
      const expiredThisSession = store.expiredAfter(account.nonce, sessionStartRow);
      if (expiredThisSession >= MAX_OPEN_PER_NONCE) {
        halt(`同一个 nonce 上本次实盘已有 ${expiredThisSession} 笔公开交易过期未上链，费用或节点可能有问题`);
        return record('blocked', '同一 nonce 过期交易过多');
      }
    }

    const { feeWei: spentTodayWei } = store.settledSince(utcDayStart(at));
    const requiredWei = reservedWei([...open, { nonce: account.nonce, worstCostWei: plan.worstCostWei }]);
    const blocked = gate({ settings, spentTodayWei, requiredWei, walletWei: account.balance, consecutiveReverts });
    if (blocked) { if (blocked.halt) halt(blocked.reason); return record('blocked', blocked.reason); }

    if (!tryAcquireSendLock()) return record('blocked', '已有并发反跑任务占用发送锁');
    let sent: Awaited<ReturnType<typeof sendRecorded>>;
    let signed: { raw: string; hash: string };
    try {
      if (!live || stopping || session !== liveSession || settings !== selectedSettings) return record('observed', null);
      if (!freshHead(tradingHead(), now(), block)) return record('blocked', '模拟完成时区块已过期或变化');
      const data = executeData(cycle, {
        flashSource,
        amountIn: best.amountIn,
        minProfit: plan.minProfit,
        bribeWei: plan.bribeWei,
        bribeBps: plan.bribeBps,
        deadlineBlock,
      });
      signed = sign({
        chainId, nonce: BigInt(account.nonce), maxPriorityFeePerGas: plan.maxPriorityFeePerGas, maxFeePerGas: plan.maxFeePerGas,
        gasLimit: plan.gasLimit, to: executor, value: 0n, data,
      }, privateKey);

      store.transaction(() => {
        const opportunityId = store.addOpportunity({ ...entry, outcome: 'sent', reason: null });
        setCycleTime(recordedAt, cycle.id, at);
        store.recordTx({
          hash: signed.hash, nonce: account!.nonce, raw: signed.raw, createdAt: at, deadlineBlock: Number(deadlineBlock),
          submitMode: selectedSettings.submitMode, sourceKind: 'block_arb',
          maxFeePerGas: plan.maxFeePerGas, maxPriorityFeePerGas: plan.maxPriorityFeePerGas,
          worstCostWei: plan.worstCostWei, opportunityId, start: cycle.start, path: entry.path, expectedProfit: best.profit,
        });
      });
      sentThisBlock.value = true;

      sent = await sendRecorded(sendRpc, store, { hash: signed.hash, raw: signed.raw, nonce: account.nonce }, {
        submitMode: selectedSettings.submitMode,
        targetBlockNumber: targetBlock,
        blockSpan: selectedSettings.bundleBlockSpan,
        builderEndpoints: selectedSettings.builderEndpoints,
        identityPrivateKey,
        fetchImpl,
        signal: runAbort.signal,
      });
    } finally {
      releaseSendLock();
    }
    if (sent.builderResults.length) recordBuilderResults(sent.builderResults, now());
    if (!live || session !== liveSession) return;
    if (sent.accepted) {
      sendRejects = 0;
      log(`mev: [${selectedSettings.submitMode}] 已提交 ${signed.hash}，预期净利 ${plan.netUsd.toFixed(2)} 美元（贿赂 ${plan.bribeUsd.toFixed(2)} 美元）`);
      return;
    }
    log(`mev: 发送 ${signed.hash} 未获确认：${sent.error}`);
    if (sent.rejected && ++sendRejects >= SEND_REJECT_LIMIT) halt(`连续 ${sendRejects} 次确定性拒收：${sent.error}`);
  }

  function dailySummary(at: number): void {
    const due = store.dueReports(utcDayStart(at));
    if (!due.length || store.hasLegacyReceipts()) return;
    const tokens = tokenMap();
    for (const { day, revision, reported } of due) {
      const { success, reverted, feeWei, bribeWei, profits } = store.settledSince(day, day + 86_400_000);
      const amounts = [...profits].flatMap(([address, amount]) => {
        const token = tokens.get(address);
        return token && amount > 0n ? [`${formatUnits(amount, token.decimals)} ${token.symbol}`] : [];
      });
      const date = new Date(day).toISOString().slice(0, 10);
      try {
        notify(
          `mev:daily:${day}:${revision}`,
          `【ETH MEV 日汇总${reported ? '更新' : ''}】${date}（UTC）上链 ${success + reverted} 笔，成功 ${success}、回滚 ${reverted}。Gas ${weiToEth(feeWei).toFixed(6)} ETH，Builder 贿赂 ${weiToEth(bribeWei).toFixed(6)} ETH，归 owner 净利 ${amounts.join('、') || '无'}`,
        );
      } catch { return; }
      store.reportSent(day, revision);
    }
  }

  function updatePoolStates(snapshot: Map<string, PoolState>): void {
    states = snapshot;
    prices = tokenPricesUsd(pools, states, USDC);
    usable = new Set(pools.filter(pool => poolDepthUsd(pool, states.get(pool.id), prices) >= settings.minDepthUsd).map(pool => pool.id));
    usableCyclesCache = null;
    rebuildPoolViews();
  }

  async function tick(): Promise<boolean> {
    const at = now();
    const session = live ? liveSession : null;
    if (workerMode === 'remote' && live && settings.maxControlDisconnectSec > 0 && at - lastControlAt > settings.maxControlDisconnectSec * 1_000) {
      halt(`与主平台控制面失联超过 ${settings.maxControlDisconnectSec} 秒，已按死手开关退回观察模式`);
    }
    if (live && lastOkAt && at - lastOkAt > RPC_DOWN_HALT_MS) halt(`节点已 ${Math.round((at - lastOkAt) / 1000)} 秒没有成功应答`);
    if (!verification.ok && at - verification.checkedAt >= 60_000) await verify();
    const raw = await rpc.request('eth_getBlockByNumber', ['latest', false]) as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object') throw new TypeError('节点没有返回最新区块');
    if (typeof raw.hash !== 'string' || !/^0x[\da-f]{64}$/i.test(raw.hash)) throw new TypeError('最新区块缺少哈希');
    const block = {
      number: Number(quantity(raw.number)), hash: lower(raw.hash), timestamp: Number(quantity(raw.timestamp)),
      baseFee: quantity(raw.baseFeePerGas), requestedAt: at, receivedAt: now(),
    };
    lastOkAt = at; lastError = null;

    if (head && block.number < head.number) {
      headReady = false;
      return false;
    }
    latestTimestamp = block.timestamp;
    // 同哈希保留首次读取的时间。节点追平或上轮结算失败后，先重核账户再恢复交易。
    if (head && block.number === head.number && block.hash === head.hash) {
      if (!headReady) await settle(at);
      const currentBlockKey = `${block.number}:${block.hash}`;
      if (pendingLogPools.size) {
        if (statesBlockKey === currentBlockKey) {
          // 同一规范块号+哈希下的区块末状态不可变，本块全量 readPoolStates 已完成时直接丢弃重复日志，不再重复读状态。
          pendingLogPools.clear();
        } else if (verification.ok && freshHead(tradingHead(), now()) && pools.length) {
          const dirtyAddrs = pendingLogPools;
          pendingLogPools = new Set();
          if (statesBlockKey === null || states.size === 0) {
            updatePoolStates(await readPoolStates(rpc, pools, toQuantity(block.number)));
            statesBlockKey = currentBlockKey;
          } else {
            const subset = pools.filter(p => (dirtyAddrs.has(p.address) || (p.poolId !== undefined && dirtyAddrs.has(p.poolId))) && !states.has(p.id));
            if (subset.length) {
              const partial = await readPoolStates(rpc, subset, toQuantity(block.number));
              for (const [k, v] of partial) states.set(k, v);
              updatePoolStates(states);
            }
          }
        }
      }
      return false;
    }

    const reorg = head?.number === block.number;
    if (!reorg) observations = new Map();
    const first = observations?.get(block.hash);
    if (observations && !first) {
      if (observations.size >= MAX_HASHES_PER_HEIGHT) observations = null;
      else observations.set(block.hash, block);
    }
    head = first ?? block;
    headReady = false;
    pendingLogPools.clear();
    statesBlockKey = null;
    states.clear(); prices.clear(); usable.clear();
    usableCyclesCache = null;
    rebuildPoolViews();
    if (!reorg) counters.blocks++;
    await settle(at);
    if (reorg) return false;
    dailySummary(at);
    if (live && at - verification.checkedAt >= REVERIFY_MS) await verify(true);
    if (!verification.ok) return true;
    const directoryInterval = directoryError === null ? DIRECTORY_REFRESH_MS : DIRECTORY_RETRY_MS;
    if (directoryStale || at - directoryAt >= directoryInterval) { await refreshDirectory(); store.prune(at); return true; }
    if (!freshHead(tradingHead(), now(), block) || !pools.length) return true;
    const tag = toQuantity(block.number);
    updatePoolStates(await readPoolStates(rpc, pools, tag));
    statesBlockKey = `${block.number}:${block.hash}`;
    for (const [id, until] of cooldownUntil) if (until <= at) cooldownUntil.delete(id);
    const selectedSettings = settings;
    const candidates = rankCandidates(cycles, states, usable, selectedSettings.minEdgeBps, selectedSettings.maxSimulationsPerBlock + cooldownUntil.size)
      .filter(candidate => !cooldownUntil.has(candidate.cycle.id)).slice(0, selectedSettings.maxSimulationsPerBlock);
    counters.candidates += candidates.length;
    if (!candidates.length) return true;
    const tokens = tokenMap(), sentThisBlock = { value: false };
    for (const candidate of candidates) {
      if (selectedSettings !== settings || !freshHead(tradingHead(), now(), block)) break;
      await consider(candidate, block, tokens, sentThisBlock, session, selectedSettings);
    }
    return true;
  }

  const requireBody = (body: unknown): Record<string, unknown> => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new MevError(400, 'invalid_body', '请求体须为对象');
    return body as Record<string, unknown>;
  };

  function receiptReview(at: number): MevStateView['receiptReview'] {
    const open = store.openTxs();
    // Bound the extra remote snapshot payload. In an exceptional backlog every page will still appear,
    // including the oldest nonce and hashes outside recentTxs. The server rechecks the selected hash on export.
    const limit = 512;
    const offset = Math.floor(at / 60_000) % Math.max(1, Math.ceil(open.length / limit)) * limit;
    return { offset, total: open.length, rows: open.slice(offset, offset + limit).map(tx => ({
      hash: tx.hash, nonce: tx.nonce, createdAt: tx.createdAt, deadlineBlock: tx.deadlineBlock, status: tx.status,
      block: tx.block, blockHash: tx.blockHash, receiptStatus: tx.receiptStatus, feeWei: tx.feeWei?.toString() ?? null,
      missingChecks: tx.missingChecks, nextReceiptCheckAt: tx.nextReceiptCheckAt,
      missing: !tx.receiptStatus ? '缺原哈希的规范链回执或同钱包同 nonce 的最终占号证明'
        : tx.feeWei === null ? '回执费用尚未核齐，需复查原区块和最终性'
        : '已见回执，待核原区块与最终锚的祖先关系、同号候选及前序交易',
    })) };
  }

  function workerView(at: number): MevWorkerView {
    const ns = nodeStream?.getStatus();
    const ms = mevShareStream?.getStatus();
    const mp = mempoolBackrunner.stats();
    const disc = discovery.stats();
    return {
      mode: workerMode,
      workerId,
      status: lastError && (!lastOkAt || at - lastOkAt > RPC_DOWN_HALT_MS) ? 'degraded' : 'online',
      urlHost: null,
      protocolVersion: 1,
      instanceId,
      transport: ns?.transport ?? 'http',
      wsConnected: Boolean(ns?.connected),
      logsSubscribed: Boolean(ns?.logsSubscribed),
      pendingTxSubscribed: Boolean(ns?.pendingTxSubscribed),
      mevShare: {
        enabled: settings.mevShareEnabled,
        connected: Boolean(ms?.connected),
        hintsMatched: ms?.hintsMatched ?? 0,
        backrunsSubmitted: mevShareBackrunner.submittedCount(),
        lastError: ms?.lastError ?? null,
      },
      mempool: {
        enabled: settings.mempoolBackrunEnabled,
        active: Boolean(settings.mempoolBackrunEnabled && ns?.pendingTxSubscribed),
        seenTxs: mp.seenTxs,
        simulated: mp.simulated,
        submitted: mp.submitted,
      },
      discovery: {
        enabled: settings.longTailDiscoveryEnabled,
        discoveredPools: disc.discoveredPools,
        rejectedHoneypots: disc.rejectedHoneypots,
      },
      lastHeartbeatAt: at,
      stale: false,
      error: lastError,
    };
  }

  function dailyLossView(at: number, tokens: ReadonlyMap<string, TokenInfo>, usd: (value: bigint, address: string) => number | null): MevDailyLossView {
    const dayStartMs = beijingDayStart(at);
    const { feeWei, profits, incomplete } = store.settledSince(dayStartMs, dayStartMs + 86_400_000);
    const unknown = (note: string): MevDailyLossView => ({ dayStartMs, netUsd: null, complete: false, note });
    if (incomplete > 0) return unknown(`当日有 ${incomplete} 笔交易缺少利润或手续费，或回执尚未核对`);
    let netUsd = 0;
    for (const [address, value] of [...profits, [WETH, -feeWei] as const]) {
      if (value === 0n) continue;
      const part = usd(value, address);
      if (part === null || !Number.isFinite(part)) return unknown(`缺少 ${tokens.get(address)?.symbol ?? address} 的美元价格，当日净额无法折算`);
      netUsd += part;
    }
    const confirming = store.openTxs().filter(tx => tx.block !== null).length;
    if (confirming > 0) return { dayStartMs, netUsd, complete: false, note: `另有 ${confirming} 笔交易已上链，等待最终确认，利润与手续费未计入` };
    return { dayStartMs, netUsd, complete: true, note: null };
  }

  const views = {
    overviewStatus() {
      const at = now();
      const txVer = store.versions().tx;
      if (!cachedOverviewTxs || cachedOverviewTxs.txVer !== txVer) {
        const open = store.openTxs();
        cachedOverviewTxs = {
          txVer,
          transactions: open.map(tx => ({ status: tx.status })),
          reservedEth: weiToEth(reservedWei([...open, ...store.legacyReservations()])),
        };
      }
      return {
        mode: live ? 'live' as const : 'observe' as const,
        haltReason,
        fault,
        rpcError: lastError,
        lagging: head !== null && !freshHead(tradingHead(), at),
        worker: workerView(at),
        today: { reservedEth: cachedOverviewTxs.reservedEth },
        transactions: cachedOverviewTxs.transactions.map(tx => ({ ...tx })),
      };
    },
    state(): MevStateView {
      const at = now();
      const vers = store.versions();
      if (vers.token !== sortedPoolTokenVer) rebuildPoolViews();
      const { map: tokens, rows: tokenRows } = getTokenView(vers.token);
      const day = utcDayStart(at);
      const amount = (value: bigint | null, address: string): string | null => {
        const token = tokens.get(address);
        return value === null ? null : token ? formatUnits(value, token.decimals) : value.toString();
      };
      const usd = (value: bigint | null, address: string): number | null => {
        const token = tokens.get(address), unit = prices.get(address);
        return value === null || !token || unit === undefined ? null : Number(value) * unit;
      };
      if (!cachedTodayView || cachedTodayView.dayStart !== day || cachedTodayView.txVer !== vers.tx || cachedTodayView.oppVer !== vers.opp
        || cachedTodayView.tokenVer !== vers.token || cachedTodayView.poolStateVer !== poolStateVer || cachedTodayView.budgetEth !== settings.dailyGasBudgetEth) {
        const today = store.settledSince(day), open = store.openTxs();
        cachedTodayView = {
          dayStart: day, txVer: vers.tx, oppVer: vers.opp, tokenVer: vers.token, poolStateVer, budgetEth: settings.dailyGasBudgetEth,
          value: {
            gasSpentEth: weiToEth(today.feeWei),
            bribeEth: weiToEth(today.bribeWei),
            reservedEth: weiToEth(reservedWei([...open, ...store.legacyReservations()])),
            budgetEth: settings.dailyGasBudgetEth,
            success: today.success,
            reverted: today.reverted,
            profits: [...today.profits].map(([address, value]) => ({ symbol: tokens.get(address)?.symbol ?? address, amount: amount(value, address)!, usd: usd(value, address) })),
            observed: store.opportunityStats(day),
          },
        };
      }
      if (!cachedOppsView || cachedOppsView.oppVer !== vers.opp || cachedOppsView.tokenVer !== vers.token) {
        cachedOppsView = {
          oppVer: vers.opp, tokenVer: vers.token,
          rows: store.recentOpportunities(60).map(entry => ({
            id: entry.id, at: entry.at, block: entry.block, path: entry.path, edgeBps: entry.edgeBps,
            amountIn: amount(entry.amountIn, entry.start)!, symbol: tokens.get(entry.start)?.symbol ?? '',
            profit: amount(entry.profit, entry.start)!, profitUsd: entry.profitUsd, bribeUsd: entry.bribeUsd,
            costUsd: entry.costUsd, netUsd: entry.netUsd, outcome: entry.outcome, sourceKind: entry.sourceKind, reason: entry.reason,
          })),
        };
      }
      if (!cachedTxsView || cachedTxsView.txVer !== vers.tx || cachedTxsView.tokenVer !== vers.token || cachedTxsView.poolStateVer !== poolStateVer) {
        cachedTxsView = {
          txVer: vers.tx, tokenVer: vers.token, poolStateVer,
          rows: store.recentTxs(60).map(tx => ({
            hash: tx.hash, nonce: tx.nonce, createdAt: tx.createdAt, deadlineBlock: tx.deadlineBlock, status: tx.status,
            submitMode: tx.submitMode, bundleHash: tx.bundleHash, sourceKind: tx.sourceKind,
            path: tx.path, symbol: tokens.get(tx.start)?.symbol ?? '',
            expectedProfit: amount(tx.expectedProfit, tx.start)!, profit: amount(tx.profit, tx.start), profitUsd: usd(tx.profit, tx.start),
            bribeEth: tx.bribeWei === null ? null : weiToEth(tx.bribeWei),
            feeEth: tx.feeWei === null ? null : weiToEth(tx.feeWei), block: tx.block, settledAt: tx.settledAt, error: tx.error,
          })),
        };
      }
      return {
        checkedAt: at, network: 'ethereum', chainId: Number(chainId), executor, owner, operator,
        mode: live ? 'live' : 'observe', liveSession: live ? liveSession : null, liveSince, haltReason, fault, verification,
        head: head ? { number: head.number, ageSec: Math.max(0, Math.round(at / 1000 - head.timestamp)), baseFeeGwei: Number(head.baseFee) / 1e9 } : null,
        lagging: head !== null && !freshHead(tradingHead(), at), rpcError: lastError, lastOkAt: lastOkAt || null,
        wallet: account ? { eth: weiToEth(account.balance), nonce: account.nonce } : null,
        worker: workerView(at),
        builders: builderStatViews(),
        today: {
          ...cachedTodayView.value,
          profits: cachedTodayView.value.profits.map(p => ({ ...p })),
          observed: { ...cachedTodayView.value.observed },
        },
        dailyLoss: dailyLossView(at, tokens, usd),
        totals: store.txTotals(), consecutiveReverts, counters,
        settings: { ...settings, builderEndpoints: [...settings.builderEndpoints] },
        tokens: tokenRows.map(token => ({ ...token })),
        directory: { at: directoryAt || null, error: directoryError, pools: pools.length, usable: usable.size, cycles: cycles.length },
        pools: sortedPoolViews.map(pool => ({ ...pool })),
        opportunities: cachedOppsView.rows.map(entry => ({ ...entry })),
        transactions: cachedTxsView.rows.map(tx => ({ ...tx })),
        receiptReview: receiptReview(at),
      };
    },
    settings(body: unknown): unknown {
      const next = parseSettings(requireBody(body).settings);
      persist('settings', next);
      const changed = JSON.stringify(next) !== JSON.stringify(settings);
      if (changed) {
        if (next.minDepthUsd < settings.minDepthUsd || next.longTailDiscoveryEnabled !== settings.longTailDiscoveryEnabled) {
          directoryGeneration++; directoryStale = true;
        }
        settings = next;
        cooldownUntil.clear();
        updatePoolStates(states);
        syncPhase2Streams();
      }
      return { settings: { ...settings, builderEndpoints: [...settings.builderEndpoints] } };
    },
    async start(body: unknown, recordStart?: (session: string, at: number) => void): Promise<unknown> {
      const seen = requireBody(body);
      if (seen.confirm !== operator) throw new MevError(400, 'confirm_required', '须带上热钱包地址确认');
      if (stopping) throw new MevError(503, 'stopping', '服务正在停止');
      if (live) { recordStart?.(liveSession!, liveSince!); return { mode: 'live' }; }
      const command = ++liveCommand;
      const verified = await verify();
      if (stopping) throw new MevError(503, 'stopping', '服务正在停止');
      if (command !== liveCommand) throw new MevError(409, 'stale', '核对期间已有新的启停操作，请刷新后重新确认');
      if (!verified || !verification.ok) throw new MevError(409, 'not_verified', verification.reason ?? '合约核对未通过');
      if (!account || !head) throw new MevError(409, 'not_ready', '还没有读到链上状态，稍后再试');
      if (store.hasLegacyReceipts()) throw new MevError(409, 'not_ready', '正在逐批核对旧交易的规范链回执，完成后再启动实盘');
      if (!freshHead(tradingHead(), now())) throw new MevError(409, 'lagging', '节点的最新区块落后或尚未核对，暂不能开始');
      if (weiToEth(account.balance) < settings.minWalletEth) throw new MevError(409, 'low_balance', `热钱包余额低于下限 ${settings.minWalletEth} ETH`);
      if ((seen.fault ?? null) !== fault || (seen.haltReason ?? null) !== haltReason) {
        throw new MevError(409, 'stale', '页面上的故障记录或停止原因已不是最新的，请刷新后重新确认');
      }
      const session = randomUUID(), at = now(), lastRow = store.lastTxRow();
      store.transaction(() => {
        persist('revertResetNonce', store.maxMinedNonce() ?? -1); persist('consecutiveReverts', 0);
        persist('fault', null); persist('revertHalt', null);
        recordStart?.(session, at);
      });
      consecutiveReverts = 0; longestReverts = 0; sendRejects = 0; fault = null; haltReason = null;
      resetLiveAbort();
      liveSession = session; live = true; liveSince = at; sessionStartRow = lastRow; lastControlAt = at;
      log('mev: 实盘开始');
      say(`mev:start:${liveSince}`, `【ETH MEV 开始实盘】热钱包 ${operator}，余额 ${weiToEth(account.balance).toFixed(6)} ETH，提交通道 ${settings.submitMode}，每日 gas 预算 ${settings.dailyGasBudgetEth} ETH`);
      return { mode: 'live' };
    },
    stop(expected?: string): unknown {
      if (expected !== undefined && (!live || liveSession !== expected)) throw new MevError(409, 'stale', '实盘会话已经变化，请刷新后重新确认');
      liveCommand++;
      if (live) {
        live = false; liveSince = null; haltReason = '用户停止';
        resetLiveAbort();
        log('mev: 用户停止实盘');
        say(`mev:stop:${now()}`, '【ETH MEV 已停止实盘】用户在页面停止；未结清的交易继续核对');
      }
      return { mode: 'observe' };
    },
    async tokens(body: unknown): Promise<unknown> {
      const { action, address } = requireBody(body);
      if (!isAddress(address)) throw new MevError(400, 'invalid_address', '代币地址无效');
      const target = lower(address);
      if (START_TOKENS.some(token => token.address === target)) throw new MevError(400, 'start_token', '起始代币固定在白名单里');
      if (action === 'remove') {
        if (!store.removeToken(target)) throw new MevError(404, 'not_found', '白名单里没有这个代币');
        if (DEFAULT_MIDDLE_TOKENS.includes(target) && !seeded.has(target)) markSeeded([target]);
        discovery.removeTokenPools(target);
      } else if (action === 'add') {
        if (store.tokens().length >= MAX_TOKENS) throw new MevError(409, 'too_many', `白名单最多 ${MAX_TOKENS} 个代币`);
        let token: TokenInfo | null;
        try { token = await readToken(rpc, target); } catch (error) { throw new MevError(502, 'rpc', `读取代币失败：${errorText(error)}`); }
        if (!token) throw new MevError(400, 'not_token', '这个地址上读不到 ERC-20 的符号与精度');
        if (store.tokens().length >= MAX_TOKENS) throw new MevError(409, 'too_many', `白名单最多 ${MAX_TOKENS} 个代币`);
        store.putToken(token, now());
      } else throw new MevError(400, 'invalid_action', 'action 须为 add 或 remove');
      whitelistGeneration++;
      directoryGeneration++;
      directoryStale = true;
      if (action === 'remove') { pools = allowedPools(pools); rebuildCycles(); updatePoolStates(states); }
      return { tokens: store.tokens() };
    },
  };

  return {
    views, tick, verify, operator, requests: store.requests,
    touchControl(at = now()): void { lastControlAt = at; },
    quiesce(): void {
      stopping = true; live = false; liveSince = null;
      runAbort.abort();
      nodeStream?.stop();
      mevShareStream?.stop();
      mevShareStream = null;
      if (loopWake) { const resolve = loopWake; loopWake = null; resolve(); }
    },
    isLive: (): boolean => live,
    currentLiveSession: (): string | null => live ? liveSession : null,
    async loop(context: { stopped(): boolean; pause(ms: number): Promise<void> }): Promise<void> {
      nodeStream?.start();
      syncPhase2Streams();
      await verify();
      let failures = 0;
      while (!context.stopped()) {
        headWakePending = false;
        const started = now();
        try { await tick(); failures = 0; } catch (error) {
          lastError = errorText(error);
          if (++failures === 1 || failures % 60 === 0) log(`mev: 本轮失败（连续 ${failures} 次）：${lastError}`);
        }
        if (context.stopped()) break;
        if (headWakePending && failures === 0) continue;
        const interval = failures ? Math.min(5_000, pollMs * 2 ** Math.min(failures, 4)) : pollMs;
        const waitMs = Math.max(50, interval - (now() - started));
        await Promise.race([
          context.pause(waitMs),
          new Promise<void>(resolve => { loopWake = resolve; }),
        ]);
        loopWake = null;
      }
      nodeStream?.stop();
      mevShareStream?.stop();
      mevShareStream = null;
    },
    close(): void {
      nodeStream?.stop();
      mevShareStream?.stop();
      mevShareStream = null;
      store.close();
    },
  };
}
