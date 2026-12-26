// Ethereum 主网 apxUSD / apyUSD / sUSDat 链上协议流水只读同步器（docs/analytics.md）：
// - 固定后端白名单（Routescan / 可选 Etherscan V2 / Blockscout 故障转移），绝不接受用户自定义 URL（防 SSRF & 遵守 L218）
// - 通过 ERC-721 tokenId 联动与协议白名单保留单边存 USDC 的 Uniswap V4/V3 LP 建仓交易与 Morpho 借还流水，避免漏计本金
// - Chainlink CCIP 与单边跨链转出强制打 ccipFlagged=true 隔离，不与单链已实现利润混算
// - 严守 L093（满页超上限标 truncated）与 L206（anySignal）
import { anySignal } from '../../../any-signal.mjs';
import { APYX_CONTRACTS, COW_CONTRACTS, KYBER_DSLO_CONTRACTS } from '../../../apyx/contracts.ts';
import { readJsonResponse } from '../../../vendor/response.mjs';
import Decimal from '../../../vendor/decimal.mjs';
import { errorSummary, isObj, round4, strOrNull } from '../types.ts';
import { addressHash, type ExternalArbStore } from './store.ts';
import { queueHistoryStart, savePrefix } from './time-windows.ts';
import {
  maskEvmAddress,
  type ExternalArbDedupKeys,
  type OnchainProtocol,
  type OnchainTxRow,
} from './types.ts';

const ROUTESCAN_ETH_API = 'https://api.routescan.io/v2/network/mainnet/evm/1/etherscan/api';
const BLOCKSCOUT_ETH_API = 'https://eth.blockscout.com/api';
const ETHERSCAN_V2_ETH_API = 'https://api.etherscan.io/v2/api';

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_BYTES = 8 * 1024 * 1024;
const PAGE_SIZE = 1_000;
// 三类流水必须读到同一安全区块才能提交进度，分小批以便在整轮预算内落盘。
const MAX_PAGES = 2;
const REORG_OVERLAP_BLOCKS = 20;
const SPACING_MS = 400;
const RATE_LIMIT_COOLDOWN_MS = 60_000;
// ERC-20 原始值为 uint256。先以十进制合并同交易转账，落账时再转换。
export const TokenAmount = Decimal.clone({ precision: 100 });

export const ETH_ARB_CONTRACTS = {
  apxUsd: APYX_CONTRACTS.apxUsd.toLowerCase(),
  apyUsd: APYX_CONTRACTS.apyUsd.toLowerCase(),
  susdat: '0xd166337499e176bbc38a1fbd113ab144e5bd2df7',
  usdat: '0x23238f20b894f29041f48d88ee91131c395aaa71',
  usdc: APYX_CONTRACTS.usdc.toLowerCase(),
  usdt: '0xdac17f958d2ee523a2206206994597c13d831ec7',
  curveApxUsdcLp: '0xec19d5f427c56e5a2df1c620539ecd20a4d0a419',
  curveApxUsdcPool: APYX_CONTRACTS.curveApxUsdc.toLowerCase(),
  curveApyApxPool: APYX_CONTRACTS.curveApyApx.toLowerCase(),
  curveRouterNg: APYX_CONTRACTS.curveRouterNg.toLowerCase(),
  curveRouterAlt: '0x45312ea0eff7e09c83cbe249fa1d7598c4c8cd4e',
  uniV4PoolManager: '0x000000000004444c5dc75cb358380d2e3de08a90',
  uniV4PosManager: '0xbd216513d74c8cf14cf4747e6aaa6420ff64ee9e',
  uniV3PosManager: '0xc36442b4a4522e871399cd717abdd847ab11fe88',
  pancakeV3PosManager: '0x46a15b0b27311cedf172ab29e4f4766fbe7f4364',
  morphoBlue: APYX_CONTRACTS.morphoBlue.toLowerCase(),
  morphoBundler: '0x6566194141eefa99af43bb5aa71460ca2dc90245',
  morphoBundlerAlt: '0x4a6c312ec70e8747a587ee860a0353cd42be0ae0',
  pendleRouterV4: '0x888888888889758f76e7103c6cbf23abbf58f946',
  cowSettlement: COW_CONTRACTS.settlement.toLowerCase(),
  kyberRouter: KYBER_DSLO_CONTRACTS.router.toLowerCase(),
  kyberDslo: KYBER_DSLO_CONTRACTS.protocol.toLowerCase(),
  oneInchV6: '0x111111125421ca6dc452d289314280a0f8842a65',
  lifiDiamond: '0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae',
  diamondRouterAlt: '0x89c6340b1a1f4b25d36cd8b063d49045caf3f818',
  unlockReceipt: '0x9bf51f33955ec70f87c4b5c49441815589043237',
  merklDistributor: '0x3ef3d8ba38ebe18db133cec108f4d14ce00dd9ae',
  ccipRouter: '0x80226fc0ee2b096224eeac085bb9a8cba1146f7d',
  ccipApxPool: '0x0e9ca42bc60be25f9a67f52173067cc0bb405bb5',
  ccipApyPool: '0x0f1bac2ea0311130da778c1ca287204338739f73',
  ccipSusdatPool: '0xf3fc7fde5081192177f38895e57a1489e4bd56f2',
} as const;

const CORE_TOKEN_ADDRESSES = new Set<string>([
  ETH_ARB_CONTRACTS.apxUsd,
  ETH_ARB_CONTRACTS.apyUsd,
  ETH_ARB_CONTRACTS.susdat,
  ETH_ARB_CONTRACTS.usdat,
  ETH_ARB_CONTRACTS.curveApxUsdcLp,
]);

const STABLE_TOKEN_ADDRESSES = new Set<string>([
  ETH_ARB_CONTRACTS.usdc,
  ETH_ARB_CONTRACTS.usdt,
]);

const LP_NFT_CONTRACTS = new Set<string>([
  ETH_ARB_CONTRACTS.uniV4PosManager,
  ETH_ARB_CONTRACTS.uniV3PosManager,
  ETH_ARB_CONTRACTS.pancakeV3PosManager,
  ETH_ARB_CONTRACTS.unlockReceipt,
]);

const MORPHO_CONTRACTS = new Set<string>([
  ETH_ARB_CONTRACTS.morphoBlue,
  ETH_ARB_CONTRACTS.morphoBundler,
  ETH_ARB_CONTRACTS.morphoBundlerAlt,
]);

// IMorpho 的直接调用可以区分同方向的存取款和借还。旧缓存也保留了 toAddress 与 methodId。
// https://github.com/morpho-org/morpho-blue/blob/main/src/interfaces/IMorpho.sol
const MORPHO_NON_DEBT_METHODS = new Set([
  '0xa99aad89', '0x5c2bea49', // supply / withdraw
  '0x238d6579', '0x8720316d', // supplyCollateral / withdrawCollateral
  '0xd8eabcb8', // liquidate
]);

export function isMorphoNonDebtCall(to: string | null, methodId: string | null): boolean {
  return to?.toLowerCase() === ETH_ARB_CONTRACTS.morphoBlue
    && MORPHO_NON_DEBT_METHODS.has(methodId?.toLowerCase() ?? '');
}

const AGGREGATOR_CONTRACTS = new Set<string>([
  ETH_ARB_CONTRACTS.cowSettlement,
  ETH_ARB_CONTRACTS.kyberRouter,
  ETH_ARB_CONTRACTS.kyberDslo,
  ETH_ARB_CONTRACTS.oneInchV6,
  ETH_ARB_CONTRACTS.lifiDiamond,
  ETH_ARB_CONTRACTS.diamondRouterAlt,
  ETH_ARB_CONTRACTS.curveRouterNg,
  ETH_ARB_CONTRACTS.curveRouterAlt,
]);

const CCIP_POOLS = new Set<string>([
  ETH_ARB_CONTRACTS.ccipApxPool,
  ETH_ARB_CONTRACTS.ccipApyPool,
  ETH_ARB_CONTRACTS.ccipSusdatPool,
]);

const PENDLE_CORE_SYMBOL_RE = /^(?:PT|YT|SY)-(?:apxUSD|apyUSD|sUSDat|USDat)/i;
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';

export class ExplorerRateLimitError extends Error {
  constructor() { super('Ethereum 区块浏览器接口触发限流，已进入 60 秒冷却'); }
}

interface RawTokenTransfer {
  transactionIndex?: number;
  hash: string;
  blockNumber: number;
  timeStamp: number;
  from: string;
  to: string;
  contractAddress: string;
  tokenSymbol: string;
  tokenDecimal: number;
  value: number | Decimal;
}

interface RawNormalTx {
  transactionIndex?: number;
  hash: string;
  blockNumber: number;
  timeStamp: number;
  from: string;
  to: string;
  methodId: string | null;
  functionName: string;
  gasUsed: number;
  gasPrice: number;
  isError: number;
}

interface RawNftTransfer {
  transactionIndex?: number;
  timeStamp?: number;
  hash: string;
  blockNumber: number;
  contractAddress: string;
  tokenID: string;
  from: string;
  to: string;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error('aborted')); return; }
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? new Error('aborted')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseTokenAmount(rawValue: unknown, rawDecimals: unknown): Decimal {
  const dec = Number(rawDecimals);
  const safeDec = Number.isInteger(dec) && dec >= 0 && dec <= 36 ? dec : 18;
  if (typeof rawValue === 'string' && /^\d{1,78}$/.test(rawValue)) return new TokenAmount(rawValue + 'e-' + safeDec);
  const val = Number(rawValue);
  return new TokenAmount(Number.isFinite(val) ? val : 0).div(new TokenAmount(10).pow(safeDec));
}

function isCoreToken(contractAddress: string, tokenSymbol: string): boolean {
  if (CORE_TOKEN_ADDRESSES.has(contractAddress)) return true;
  return PENDLE_CORE_SYMBOL_RE.test(tokenSymbol);
}

async function withTimedSignal<T>(
  signal: AbortSignal | undefined,
  timeoutMs: number,
  fn: (limit: AbortSignal) => Promise<T>,
): Promise<T> {
  const done = new AbortController();
  const limit = anySignal([signal, done.signal], timeoutMs);
  try {
    return await fn(limit);
  } finally {
    done.abort();
  }
}

function explorerRowKey(action: 'tokentx' | 'txlist' | 'tokennfttx', raw: unknown): string | null {
  if (!isObj(raw)) return null;
  const hash = strOrNull(raw.hash)?.toLowerCase();
  if (!hash) return null;
  if (action === 'txlist') {
    const nonce = strOrNull(raw.nonce) ?? (typeof raw.nonce === 'number' ? String(raw.nonce) : '');
    return `tx:${hash}:${nonce}`;
  }
  const logIndex = strOrNull(raw.logIndex) ?? (typeof raw.logIndex === 'number' ? String(raw.logIndex) : null);
  if (logIndex !== null) return `${action}:${hash}:${logIndex}`;
  const contract = (strOrNull(raw.contractAddress) ?? '').toLowerCase();
  const from = (strOrNull(raw.from) ?? '').toLowerCase();
  const to = (strOrNull(raw.to) ?? '').toLowerCase();
  const extra = action === 'tokennfttx'
    ? (strOrNull(raw.tokenID) ?? String(raw.tokenID ?? ''))
    : (strOrNull(raw.value) ?? String(raw.value ?? ''));
  return `${action}:${hash}:${contract}:${from}:${to}:${extra}`;
}

export async function explorerResult(
  baseUrl: string,
  params: URLSearchParams,
  fetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<unknown> {
  return withTimedSignal(signal, REQUEST_TIMEOUT_MS, async limit => {
    const response = await fetcher(`${baseUrl}?${params.toString()}`, {
      method: 'GET',
      redirect: 'manual',
      cache: 'no-store',
      signal: limit,
    });
    if (response.status === 429) {
      void response.body?.cancel().catch(() => {});
      throw new ExplorerRateLimitError();
    }
    if (response.redirected || !response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`Explorer HTTP ${response.status}`);
    }
    const payload = await readJsonResponse(response, { maxBytes: MAX_BYTES, signal: limit });
    if (!isObj(payload)) throw new Error('Explorer 返回格式异常');
    const msg = String(payload.message ?? '').toLowerCase();
    const resText = typeof payload.result === 'string' ? payload.result.toLowerCase() : '';
    if (msg.includes('rate limit') || resText.includes('rate limit') || resText.includes('max calls per sec')) {
      throw new ExplorerRateLimitError();
    }
    if (payload.status === '1') return payload.result;
    if (payload.status === '0' && (msg.includes('no transactions') || msg.includes('no token') || msg.includes('no record') || msg.includes('no logs found'))) {
      return [];
    }
    throw new Error(`Explorer 错误：${String(payload.message ?? 'unknown').slice(0, 80)}`);
  });
}

export function explorerProviders(etherscanApiKey?: string) {
  const providers: Array<{ base: string; extra: Record<string, string> }> = [];
  if (etherscanApiKey?.trim()) {
    providers.push({ base: ETHERSCAN_V2_ETH_API, extra: { chainid: '1', apikey: etherscanApiKey.trim() } });
  }
  providers.push({ base: ROUTESCAN_ETH_API, extra: {} }, { base: BLOCKSCOUT_ETH_API, extra: {} });
  return providers;
}

// 用窗口起点之前的最近块覆盖时间边界。解析失败时保留缺口，避免退回创世块重扫。
export async function blockAt(ms: number, opts: EthereumSyncOptions): Promise<number> {
  let throttled = false;
  for (const provider of explorerProviders(opts.etherscanApiKey)) {
    opts.signal?.throwIfAborted();
    try {
      const value = await explorerResult(provider.base, new URLSearchParams({
        ...provider.extra, module: 'block', action: 'getblocknobytime',
        timestamp: String(Math.floor(ms / 1000)), closest: 'before',
      }), opts.fetcher, opts.signal);
      const block = isObj(value) ? value.blockNumber : value;
      if ((typeof block === 'string' || typeof block === 'number') && /^[1-9]\d{0,7}$/.test(String(block))) {
        return Number(block);
      }
    } catch (error) {
      if (error instanceof ExplorerRateLimitError) throttled = true;
    }
  }
  throw throttled ? new ExplorerRateLimitError() : new Error('Ethereum 回看起始区块暂不可用');
}

async function fetchExplorerAction(
  action: 'tokentx' | 'txlist' | 'tokennfttx',
  address: string,
  startBlock: number,
  fetcher: typeof fetch,
  pacingMs: number,
  etherscanApiKey: string | undefined,
  signal?: AbortSignal,
  endBlock = 99_999_999,
  strict = false,
): Promise<{ rows: unknown[]; truncated: boolean; maxBlock: number; safeMaxBlock: number }> {
  const providers = explorerProviders(etherscanApiKey);

  let lastError: unknown = new Error('无可用 Ethereum 浏览器源');
  let rateLimitError: ExplorerRateLimitError | null = null;
  for (const provider of providers) {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    try {
      const all: unknown[] = [];
      let prevBoundaryCounts = new Map<string, number>();
      let truncated = false;
      let currentStartBlock = Math.max(0, startBlock);
      let maxBlock = currentStartBlock;
      let safeMaxBlock = currentStartBlock;

      // 通过滚动 startblock + page=1 分页，绕开 Etherscan V2 / Routescan 的 page*offset<=10,000 硬限制
      for (let iter = 0; iter < MAX_PAGES; iter++) {
        if (iter > 0) await sleep(pacingMs, signal);
        const params = new URLSearchParams({
          ...provider.extra,
          module: 'account',
          action,
          address,
          startblock: String(currentStartBlock),
          endblock: String(endBlock),
          page: '1',
          offset: String(PAGE_SIZE),
          sort: 'asc',
        });
        const batch = await explorerResult(provider.base, params, fetcher, signal);
        if (!Array.isArray(batch)) throw new Error('Explorer 流水格式异常');
        if (strict && iter && !batch.length) throw new Error('钱包满页后缺少边界记录');
        let pageMaxBlock = 0;
        for (const item of batch) {
          const bn = isObj(item) ? Number(item.blockNumber ?? 0) : 0;
          if (strict && (!isObj(item) || !Number.isSafeInteger(bn) || bn < currentStartBlock || bn > endBlock
            || bn < pageMaxBlock || !/^0x[\da-f]{64}$/i.test(String(item.hash)) || !(Number(item.timeStamp) > 0)
            || ![item.from, item.to].some(v => String(v).toLowerCase() === address.toLowerCase())
            || (action !== 'txlist' && !/^0x[\da-f]{40}$/i.test(String(item.contractAddress)))
            || (action === 'tokennfttx' && !/^\d+$/.test(String(item.tokenID)))
            || (action === 'tokentx' && !/^\d{1,78}$/.test(String(item.value))))) throw new Error('钱包流水块高、身份或金额无效');
          if (Number.isFinite(bn) && bn > pageMaxBlock) pageMaxBlock = Math.trunc(bn);
        }
        const nextBoundaryCounts = new Map<string, number>();
        for (const item of batch) {
          const rawBn = isObj(item) ? Number(item.blockNumber ?? 0) : 0;
          const bn = Number.isFinite(rawBn) ? Math.trunc(rawBn) : 0;
          const rk = explorerRowKey(action, item);
          if (iter > 0) {
            if (bn < currentStartBlock) continue;
            if (bn === currentStartBlock && rk) {
              const rem = prevBoundaryCounts.get(rk) ?? 0;
              if (rem > 0) {
                prevBoundaryCounts.set(rk, rem - 1);
                continue;
              }
            }
          }
          all.push(item);
          if (bn === pageMaxBlock && rk) {
            nextBoundaryCounts.set(rk, (nextBoundaryCounts.get(rk) ?? 0) + 1);
          }
        }
        if (strict && [...prevBoundaryCounts.values()].some(n => n > 0)) throw new Error('钱包分页边界缺失');
        if (pageMaxBlock > maxBlock) maxBlock = pageMaxBlock;
        if (batch.length < PAGE_SIZE) {
          safeMaxBlock = maxBlock;
          break;
        }
        if (iter === MAX_PAGES - 1 || pageMaxBlock <= currentStartBlock) {
          truncated = true;
          if (strict && pageMaxBlock <= currentStartBlock) throw new Error('钱包单块满页，无法确定完整边界');
          safeMaxBlock = Math.max(startBlock, pageMaxBlock > currentStartBlock ? pageMaxBlock - 1 : currentStartBlock);
          break;
        }
        // 下一轮从边界块 pageMaxBlock 开始，仅对边界块按多重集频次去重，既不丢同块后续日志也不误删同页无 logIndex 的同额拆单
        currentStartBlock = pageMaxBlock;
        prevBoundaryCounts = nextBoundaryCounts;
      }
      return { rows: all, truncated, maxBlock, safeMaxBlock };
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof ExplorerRateLimitError) {
        rateLimitError = error;
      } else {
        lastError = error;
      }
    }
  }
  throw rateLimitError ?? lastError;
}

function lpManagerOf(to: string, transfers: readonly RawTokenTransfer[]): string | null {
  if (to === ETH_ARB_CONTRACTS.uniV4PosManager || to === ETH_ARB_CONTRACTS.uniV4PoolManager
    || transfers.some(e => e.from === ETH_ARB_CONTRACTS.uniV4PoolManager || e.to === ETH_ARB_CONTRACTS.uniV4PoolManager)) {
    return ETH_ARB_CONTRACTS.uniV4PosManager;
  }
  return to === ETH_ARB_CONTRACTS.uniV3PosManager || to === ETH_ARB_CONTRACTS.pancakeV3PosManager ? to : null;
}

type LpHoldingEvent = { blockNumber: number; manager: string } & (
  | { direction: 1 | -1; tokenID: string }
  | { direction: 0; hash: string }
);

function includeLpChangesWhileHeld(events: LpHoldingEvent[], included: Set<string>): void {
  // Apply a whole block at once. An NFT sent out and received back in one block remains held
  // regardless of the explorer's ordering, and can affect adjustments within that block.
  events.sort((a, b) => a.manager.localeCompare(b.manager) || a.blockNumber - b.blockNumber);
  const held = new Set<string>();
  for (let i = 0; i < events.length;) {
    const { manager, blockNumber } = events[i]!;
    if (events[i - 1]?.manager !== manager) held.clear();
    const net = new Map<string, number>();
    const changes: string[] = [];
    do {
      const event = events[i++]!;
      if (event.direction === 0) changes.push(event.hash);
      else net.set(event.tokenID, (net.get(event.tokenID) ?? 0) + event.direction);
    } while (events[i]?.manager === manager && events[i]?.blockNumber === blockNumber);
    if (held.size || net.size) {
      for (const hash of changes) included.add(hash);
    }
    for (const [id, balance] of net) {
      if (balance > 0) held.add(id);
      if (balance < 0) held.delete(id);
    }
  }
}

export function classifyAndBuildOnchainTxs(input: {
  walletAddress: string;
  tokenTransfers: readonly RawTokenTransfer[];
  normalTxs: readonly RawNormalTx[];
  nftTransfers: readonly RawNftTransfer[];
  ethPriceUsd: number | null;
  dedupKeys: ExternalArbDedupKeys;
  priorHasHistory?: boolean;
  replay?: boolean;
  priorLpNftKeys?: ReadonlySet<string>;
  outDiscoveredNfts?: Array<{ nftKey: string; protocol: string; blockNumber: number }>;
}): OnchainTxRow[] {
  const wallet = input.walletAddress.toLowerCase();
  const wHash = addressHash(wallet);
  const walletRef = maskEvmAddress(wallet);

  const tokensByHash = new Map<string, RawTokenTransfer[]>();
  for (const ev of input.tokenTransfers) {
    if (ev.from === wallet && ev.to === wallet) continue;
    const list = tokensByHash.get(ev.hash) ?? [];
    list.push(ev);
    tokensByHash.set(ev.hash, list);
  }
  const txByHash = new Map<string, RawNormalTx>();
  for (const tx of input.normalTxs) {
    txByHash.set(tx.hash, tx);
  }
  const nftsByHash = new Map<string, RawNftTransfer[]>();
  for (const nft of input.nftTransfers) {
    const list = nftsByHash.get(nft.hash) ?? [];
    list.push(nft);
    nftsByHash.set(nft.hash, list);
  }

  // 第一遍：找出直接触碰核心生态代币（apxUSD/apyUSD/sUSDat/PT/YT/Curve LP）的交易哈希及关联 LP NFT tokenId
  const coreHashes = new Set<string>();
  const coreNftKeys = new Set<string>(input.priorLpNftKeys ?? []);
  const discoveredNftBlocks = new Map<string, { protocol: string; blockNumber: number }>();
  let minCoreTs = Infinity;
  let maxCoreTs = 0;

  const nftProtocolOf = (contractAddress: string): string => {
    if (contractAddress === ETH_ARB_CONTRACTS.uniV4PosManager) return 'uniswap_v4';
    if (contractAddress === ETH_ARB_CONTRACTS.uniV3PosManager) return 'uniswap_v3';
    if (contractAddress === ETH_ARB_CONTRACTS.pancakeV3PosManager) return 'pancake_v3';
    if (contractAddress === ETH_ARB_CONTRACTS.unlockReceipt) return 'unlock_receipt';
    return 'other_apx';
  };

  for (const [hash, list] of tokensByHash.entries()) {
    const touchesCore = list.some(e => isCoreToken(e.contractAddress, e.tokenSymbol));
    if (!touchesCore) continue;
    coreHashes.add(hash);
    const ts = list[0]?.timeStamp ?? 0;
    if (ts > 0) {
      if (ts < minCoreTs) minCoreTs = ts;
      if (ts > maxCoreTs) maxCoreTs = ts;
    }
    const nfts = nftsByHash.get(hash) ?? [];
    for (const nft of nfts) {
      if (LP_NFT_CONTRACTS.has(nft.contractAddress)) {
        const key = `${nft.contractAddress}:${nft.tokenID}`;
        coreNftKeys.add(key);
        const prevDisc = discoveredNftBlocks.get(key);
        if (!prevDisc || nft.blockNumber < prevDisc.blockNumber) {
          discoveredNftBlocks.set(key, { protocol: nftProtocolOf(nft.contractAddress), blockNumber: nft.blockNumber });
        }
      }
    }
  }

  // 若该钱包历史从未涉足 apxUSD/apyUSD/sUSDat 且本批也无核心代币或已追踪 LP NFT，则跳过无关普通交易
  const hasPrior = Boolean(input.priorHasHistory);
  if (coreHashes.size === 0 && !hasPrior && coreNftKeys.size === 0) return [];

  // 第二遍：活跃期内还可能发现单边稳定币建仓。先收齐 NFT 编号，再关联同一批次的后续变动。
  const includedHashes = new Set<string>(coreHashes);
  const lpEvents: LpHoldingEvent[] = [];
  const marginSec = 3 * 86_400;
  const isOtherTrackedProtocolTx = (to: string, list: readonly RawTokenTransfer[]): boolean => (
    to === ETH_ARB_CONTRACTS.curveApxUsdcPool
    || to === ETH_ARB_CONTRACTS.curveApyApxPool
    || to === ETH_ARB_CONTRACTS.unlockReceipt
    || to === ETH_ARB_CONTRACTS.merklDistributor
    || to === ETH_ARB_CONTRACTS.ccipRouter
    || MORPHO_CONTRACTS.has(to)
    || to === ETH_ARB_CONTRACTS.pendleRouterV4
    || list.some(e => MORPHO_CONTRACTS.has(e.from) || MORPHO_CONTRACTS.has(e.to))
  );

  for (const [hash, list] of tokensByHash.entries()) {
    if (includedHashes.has(hash)) continue;
    const ts = list[0]?.timeStamp ?? 0;
    const inCoreWindow = coreHashes.size > 0 && ts >= minCoreTs - marginSec && ts <= maxCoreTs + marginSec;
    const tx = txByHash.get(hash);
    const to = tx?.to ?? '';
    const manager = lpManagerOf(to, list);
    if (!hasPrior && !inCoreWindow) {
      if (manager && !nftsByHash.get(hash)?.some(n => LP_NFT_CONTRACTS.has(n.contractAddress))) {
        lpEvents.push({ blockNumber: tx?.blockNumber ?? list[0]!.blockNumber, manager, direction: 0, hash });
      }
      continue;
    }
    if (manager || isOtherTrackedProtocolTx(to, list)) {
      includedHashes.add(hash);
      for (const nft of nftsByHash.get(hash) ?? []) {
        if (LP_NFT_CONTRACTS.has(nft.contractAddress)) {
          const key = `${nft.contractAddress}:${nft.tokenID}`;
          coreNftKeys.add(key);
          const prevDisc = discoveredNftBlocks.get(key);
          if (!prevDisc || nft.blockNumber < prevDisc.blockNumber) {
            discoveredNftBlocks.set(key, { protocol: nftProtocolOf(nft.contractAddress), blockNumber: nft.blockNumber });
          }
        }
      }
    }
  }
  for (const nft of input.nftTransfers) {
    const { contractAddress: manager, tokenID, blockNumber } = nft;
    if (!coreNftKeys.has(`${manager}:${tokenID}`) && !(input.replay && LP_NFT_CONTRACTS.has(manager))) continue;
    includedHashes.add(nft.hash);
    if (hasPrior || manager === ETH_ARB_CONTRACTS.unlockReceipt || nft.from === nft.to) continue;
    if (nft.to === wallet) lpEvents.push({ manager, tokenID, blockNumber, direction: 1 });
    else if (nft.from === wallet) lpEvents.push({ manager, tokenID, blockNumber, direction: -1 });
  }
  includeLpChangesWhileHeld(lpEvents, includedHashes);

  // 无代币转账的 CCIP 调用和协议失败调用也可能消耗 Gas，沿用相同的钱包历史和活跃期门槛。
  for (const tx of input.normalTxs) {
    if (includedHashes.has(tx.hash)) continue;
    if (tx.isError === 0 && (tx.to !== ETH_ARB_CONTRACTS.ccipRouter || tx.from !== wallet)) continue;
    const inCoreWindow = coreHashes.size > 0 && tx.timeStamp >= minCoreTs - marginSec && tx.timeStamp <= maxCoreTs + marginSec;
    if (!hasPrior && !inCoreWindow) continue;
    if (
      tx.to === ETH_ARB_CONTRACTS.uniV4PosManager
      || tx.to === ETH_ARB_CONTRACTS.uniV4PoolManager
      || tx.to === ETH_ARB_CONTRACTS.uniV3PosManager
      || tx.to === ETH_ARB_CONTRACTS.pancakeV3PosManager
      || tx.to === ETH_ARB_CONTRACTS.curveApxUsdcPool
      || tx.to === ETH_ARB_CONTRACTS.curveApyApxPool
      || MORPHO_CONTRACTS.has(tx.to)
      || tx.to === ETH_ARB_CONTRACTS.pendleRouterV4
      || tx.to === ETH_ARB_CONTRACTS.unlockReceipt
      || tx.to === ETH_ARB_CONTRACTS.ccipRouter
    ) {
      includedHashes.add(tx.hash);
    }
  }

  if (input.outDiscoveredNfts) {
    for (const [nftKey, info] of discoveredNftBlocks.entries()) {
      input.outDiscoveredNfts.push({ nftKey, protocol: info.protocol, blockNumber: info.blockNumber });
    }
  }

  const results: OnchainTxRow[] = [];
  for (const hash of includedHashes) {
    const list = tokensByHash.get(hash) ?? [];
    const tx = txByHash.get(hash);
    const nfts = nftsByHash.get(hash) ?? [];
    const lpTransfers = nfts.filter(n => LP_NFT_CONTRACTS.has(n.contractAddress) && n.contractAddress !== ETH_ARB_CONTRACTS.unlockReceipt);
    const to = tx?.to ?? '';
    const manager = lpManagerOf(to, list);
    const blockNumber = tx?.blockNumber ?? list[0]?.blockNumber ?? nfts[0]?.blockNumber ?? 0;
    const tsSec = tx?.timeStamp ?? list[0]?.timeStamp ?? nfts[0]?.timeStamp ?? 0;
    const tsMs = tsSec * 1000;
    if (!Number.isSafeInteger(tsMs) || tsMs <= 0) continue;

    let stable = new TokenAmount(0), apx = new TokenAmount(0), apy = new TokenAmount(0), susdat = new TokenAmount(0);
    const otherFlows: Record<string, number> = {};
    let hasOtherTransfer = false, hasStableFlow = false;

    for (const ev of list) {
      // 自转交易（from === to === wallet）净变化为 0，严禁错算为单边净流入
      if (ev.from === wallet && ev.to === wallet) continue;
      const sign = ev.to === wallet ? 1 : ev.from === wallet ? -1 : 0;
      if (sign === 0) continue;
      const signedVal = new TokenAmount(ev.value).times(sign);
      if (STABLE_TOKEN_ADDRESSES.has(ev.contractAddress)) {
        if (!signedVal.isZero()) hasStableFlow = true;
        stable = stable.plus(signedVal);
      } else if (ev.contractAddress === ETH_ARB_CONTRACTS.apxUsd) {
        apx = apx.plus(signedVal);
      } else if (ev.contractAddress === ETH_ARB_CONTRACTS.apyUsd) {
        apy = apy.plus(signedVal);
      } else if (ev.contractAddress === ETH_ARB_CONTRACTS.susdat) {
        susdat = susdat.plus(signedVal);
      } else {
        if (!signedVal.isZero()) hasOtherTransfer = true;
        const sym = ev.tokenSymbol || ev.contractAddress.slice(0, 10);
        if (sym !== 'sUSDat') otherFlows[sym] = (otherFlows[sym] ?? 0) + signedVal.toNumber();
      }
    }

    const usdcDelta = stable.toNumber(), apxDelta = apx.toNumber(), apyDelta = apy.toNumber();
    const susdatDelta = susdat.toNumber();
    if (susdatDelta) otherFlows.sUSDat = susdatDelta;
    const hasCoreDelta = Math.abs(apxDelta) > 1e-6 || Math.abs(apyDelta) > 1e-6 || Math.abs(susdatDelta) > 1e-6;
    const hasStableDelta = Math.abs(usdcDelta) > 1e-4;

    // 协议归类与 CCIP 跨链隔离判定（CCIP 优先级最高）
    const isCcipRouter = to === ETH_ARB_CONTRACTS.ccipRouter;
    const isCcipPool = list.some(e => CCIP_POOLS.has(e.from) || CCIP_POOLS.has(e.to));
    const isSingleSidedBridgeOut = (to === ETH_ARB_CONTRACTS.diamondRouterAlt || to === ETH_ARB_CONTRACTS.lifiDiamond)
      && hasCoreDelta && !hasStableDelta
      && Object.keys(otherFlows).every(k => k === 'sUSDat')
      && ((apxDelta < -1 && apyDelta === 0) || (apyDelta < -1 && apxDelta === 0) || (susdatDelta < -1 && apxDelta === 0 && apyDelta === 0));

    let protocol: OnchainProtocol = 'other_apx';
    let action = 'tx';
    let ccipFlagged = false;
    let lpPositionKey: string | null = null;

    if (isCcipRouter || isCcipPool || isSingleSidedBridgeOut) {
      protocol = 'ccip_bridge';
      ccipFlagged = true;
      const deltas = [apxDelta, apyDelta, susdatDelta, usdcDelta];
      const incoming = deltas.some(v => v > 0), outgoing = deltas.some(v => v < 0);
      action = incoming === outgoing ? 'bridge_call' : incoming ? 'bridge_in' : 'bridge_out';
    } else if (
      manager === ETH_ARB_CONTRACTS.uniV4PosManager
      || nfts.some(n => n.contractAddress === ETH_ARB_CONTRACTS.uniV4PosManager)
    ) {
      protocol = 'uniswap_v4';
      const lpNft = lpTransfers.length === 1 && lpTransfers[0]?.contractAddress === ETH_ARB_CONTRACTS.uniV4PosManager ? lpTransfers[0] : undefined;
      if (lpNft) lpPositionKey = `${lpNft.contractAddress}:${lpNft.tokenID}`;
      action = lpNft?.from === ZERO_ADDR && lpNft.to === wallet
        ? 'lp_add'
        : lpNft?.from === wallet && lpNft.to === ZERO_ADDR
          ? 'lp_remove'
          : (usdcDelta < 0 && apxDelta <= 0 && apyDelta <= 0 && susdatDelta <= 0)
            ? 'lp_add'
            : (usdcDelta > 0 && apxDelta >= 0 && apyDelta >= 0 && susdatDelta >= 0)
              ? 'lp_collect'
              : (hasCoreDelta && hasStableDelta && ((usdcDelta > 1e-4 && (apxDelta < -1e-6 || apyDelta < -1e-6 || susdatDelta < -1e-6)) || (usdcDelta < -1e-4 && (apxDelta > 1e-6 || apyDelta > 1e-6 || susdatDelta > 1e-6))))
                ? 'swap'
                : 'lp_modify';
    } else if (
      manager === ETH_ARB_CONTRACTS.uniV3PosManager
      || nfts.some(n => n.contractAddress === ETH_ARB_CONTRACTS.uniV3PosManager)
    ) {
      protocol = 'uniswap_v3';
      const lpNft = lpTransfers.length === 1 && lpTransfers[0]?.contractAddress === ETH_ARB_CONTRACTS.uniV3PosManager ? lpTransfers[0] : undefined;
      if (lpNft) lpPositionKey = `${lpNft.contractAddress}:${lpNft.tokenID}`;
      action = lpNft?.from === ZERO_ADDR && lpNft.to === wallet
        ? 'lp_add'
        : lpNft?.from === wallet && lpNft.to === ZERO_ADDR
          ? 'lp_remove'
          : 'lp_modify';
    } else if (
      manager === ETH_ARB_CONTRACTS.pancakeV3PosManager
      || nfts.some(n => n.contractAddress === ETH_ARB_CONTRACTS.pancakeV3PosManager)
    ) {
      protocol = 'pancake_v3';
      const lpNft = lpTransfers.length === 1 && lpTransfers[0]?.contractAddress === ETH_ARB_CONTRACTS.pancakeV3PosManager ? lpTransfers[0] : undefined;
      if (lpNft) lpPositionKey = `${lpNft.contractAddress}:${lpNft.tokenID}`;
      action = lpNft?.from === ZERO_ADDR && lpNft.to === wallet
        ? 'lp_add'
        : lpNft?.from === wallet && lpNft.to === ZERO_ADDR
          ? 'lp_remove'
          : 'lp_modify';
    } else if (
      to === ETH_ARB_CONTRACTS.curveApxUsdcPool
      || to === ETH_ARB_CONTRACTS.curveApyApxPool
      || list.some(e => e.contractAddress === ETH_ARB_CONTRACTS.curveApxUsdcLp
        || e.from === ETH_ARB_CONTRACTS.curveApxUsdcPool || e.to === ETH_ARB_CONTRACTS.curveApxUsdcPool
        || e.from === ETH_ARB_CONTRACTS.curveApyApxPool || e.to === ETH_ARB_CONTRACTS.curveApyApxPool)
    ) {
      protocol = 'curve_apx';
      const hasCurveLp = list.some(e => e.contractAddress === ETH_ARB_CONTRACTS.curveApxUsdcLp);
      action = hasCurveLp ? 'lp_modify' : 'swap';
      if (hasCurveLp) lpPositionKey = 'curve_apx';
    } else if (to === ETH_ARB_CONTRACTS.pendleRouterV4 || list.some(e => PENDLE_CORE_SYMBOL_RE.test(e.tokenSymbol))) {
      protocol = 'pendle_v4';
      const fn = (tx?.functionName ?? '').toLowerCase();
      action = fn.includes('redeem') ? 'redeem_pt_yt' : fn.includes('mint') ? 'mint_pt_yt' : fn.includes('claim') ? 'claim_yield' : 'swap';
    } else if (MORPHO_CONTRACTS.has(to) || list.some(e => MORPHO_CONTRACTS.has(e.from) || MORPHO_CONTRACTS.has(e.to))) {
      protocol = 'morpho_blue';
      const nonDebt = isMorphoNonDebtCall(to, tx?.methodId ?? null)
        || (to === ETH_ARB_CONTRACTS.morphoBlue && !tx?.methodId
          && /^(supply|withdraw|supplyCollateral|withdrawCollateral|liquidate)\s*\(/.test(tx?.functionName ?? ''));
      action = nonDebt ? 'non_debt' : usdcDelta > 0 ? 'borrow' : usdcDelta < 0 ? 'repay' : 'collateral';
      // usdcDelta 汇总两种稳定币，不能据此把另一市场的直接 USDT 借还当成缺失的 USDC 日志。
      if (input.replay && to === ETH_ARB_CONTRACTS.morphoBlue && hasStableFlow
        && list.every(e => e.contractAddress === ETH_ARB_CONTRACTS.usdt
          && (e.from === ETH_ARB_CONTRACTS.morphoBlue && e.to === wallet
            || e.from === wallet && e.to === ETH_ARB_CONTRACTS.morphoBlue))) action = 'other_market';
    } else if (
      to === ETH_ARB_CONTRACTS.unlockReceipt
      || list.some(e => e.from === ETH_ARB_CONTRACTS.unlockReceipt || e.to === ETH_ARB_CONTRACTS.unlockReceipt)
      || nfts.some(n => n.contractAddress === ETH_ARB_CONTRACTS.unlockReceipt)
      || (apyDelta < -1 && list.some(e => e.contractAddress === ETH_ARB_CONTRACTS.apyUsd && e.to === ZERO_ADDR))
    ) {
      protocol = 'unlock_receipt';
      action = apxDelta > 0 ? 'unlock_claim' : 'unlock_request';
    } else if (
      to === ETH_ARB_CONTRACTS.merklDistributor
      || list.some(e => e.from === ETH_ARB_CONTRACTS.merklDistributor)
    ) {
      protocol = 'merkl_reward';
      action = 'claim_reward';
    } else if (
      AGGREGATOR_CONTRACTS.has(to)
      || list.some(e => e.from === ETH_ARB_CONTRACTS.cowSettlement || e.to === ETH_ARB_CONTRACTS.cowSettlement)
      || (hasCoreDelta && hasStableDelta)
    ) {
      protocol = 'aggregator_swap';
      action = 'swap';
    } else {
      protocol = 'transfer';
      action = 'transfer';
    }

    const rawGas = tx && tx.from === wallet
      && Number.isFinite(tx.gasUsed) && Number.isFinite(tx.gasPrice)
      && tx.gasUsed >= 0 && tx.gasPrice >= 0
      ? (tx.gasUsed * tx.gasPrice) / 1e18
      : 0;
    const ethGasEth = Number.isFinite(rawGas) && rawGas >= 0 ? rawGas : 0;
    const ethPriceUsd = input.ethPriceUsd !== null && Number.isFinite(input.ethPriceUsd) && input.ethPriceUsd > 0
      ? input.ethPriceUsd
      : null;
    const gasUsd = ethPriceUsd !== null ? round4(ethGasEth * ethPriceUsd) : null;

    const automatedSource = input.dedupKeys.flashLoopTxHashes?.has(hash)
      ? 'apyx-flash-loop'
      : input.dedupKeys.txHashes.has(hash)
        ? 'apyx-exec'
        : null;
    const nftLp = protocol === 'uniswap_v4' || protocol === 'uniswap_v3' || protocol === 'pancake_v3';
    const cleanOtherFlows: Record<string, number> = {};
    for (const [k, v] of Object.entries(otherFlows)) {
      if (k === 'sUSDat' && (ccipFlagged || nftLp)) cleanOtherFlows[k] = v;
      else if (Math.abs(v) > 1e-8) cleanOtherFlows[k] = Number(v.toFixed(6));
    }

    // 不能用按符号合并、舍入后的附加流水证明只收付了稳定币。保留可定位的 NFT 编号供成本待核。
    if (ccipFlagged && (hasOtherTransfer || hasStableFlow)) action = 'ambiguous';
    if (input.replay && nftLp && lpTransfers.length === 1) {
      const nft = lpTransfers[0]!;
      if (nft.from === ZERO_ADDR && nft.to === wallet) action = 'lp_mint';
      else if (nft.from !== ZERO_ADDR && nft.to !== ZERO_ADDR) action = 'lp_ambiguous';
    }
    if (nftLp && (lpTransfers.length > 1 || (action !== 'swap' && hasOtherTransfer))) {
      action = 'lp_ambiguous';
    }
    results.push({
      walletHash: wHash,
      txHash: hash,
      ...(input.replay ? { chain: 'ethereum' as const } : {}),
      txIndex: tx?.transactionIndex ?? list[0]?.transactionIndex ?? nfts[0]?.transactionIndex,
      walletRef,
      blockNumber,
      tsMs,
      protocol,
      action,
      methodId: tx?.methodId ?? null,
      toAddress: to || null,
      usdcDelta,
      apxDelta,
      apyDelta,
      // SQLite REAL 不能保留全部代币小数位。跨笔净额使用同一行的十进制原值，旧版忽略嵌套对象。
      otherTokenFlowsJson: JSON.stringify(ccipFlagged ? {
        ...cleanOtherFlows,
        bridgeAmounts: { stable: stable.toFixed(), apx: apx.toFixed(), apy: apy.toFixed(), susdat: susdat.toFixed() },
      } : cleanOtherFlows),
      ethGasEth,
      ethPriceUsd,
      gasUsd,
      ccipFlagged,
      automatedSource,
      txStatus: tx?.isError === 1 ? 0 : 1,
      lpPositionKey,
    });
  }

  return results;
}

export {
  ARBITRUM_PUBLIC_RPC_URL,
  ARBITRUM_USDC_ADDRESS,
  ERC20_TRANSFER_TOPIC0,
  VARIATIONAL_CORE_OLP_VAULT,
  VARIATIONAL_DISTRIBUTOR,
  VARIATIONAL_FACTORY_ADDRESS,
  VARIATIONAL_IMPL_ADDRESS,
  VARIATIONAL_POOL_CREATED_TOPIC0,
  decodeStrictAbiEvmAddress,
  decodeVariationalPoolCreatedLog,
  decodeVariationalUsdcTransferLog,
  padEvmAddressTopic,
  syncVariationalSettlementPool,
  type DecodedVariationalPoolCreated,
  type VariationalPoolSyncOptions,
} from './variational-pool-sync.ts';

export interface EthereumSyncOptions {
  store: ExternalArbStore;
  address: string;
  dedupKeys: ExternalArbDedupKeys;
  getEthPriceUsd?: () => number | null;
  etherscanApiKey?: string;
  lookbackStartMs?: number;
  blockCache?: Map<number, number>;
  now: () => number;
  fetcher: typeof fetch;
  spacingMs?: number;
  signal?: AbortSignal;
}

export async function readWalletWindow(opts: EthereumSyncOptions, startBlock: number, endBlock?: number, strict = false) {
  const { address, fetcher, signal } = opts;
  const pacingMs = opts.spacingMs ?? SPACING_MS;
  const read = (action: 'tokentx' | 'txlist' | 'tokennfttx') =>
    fetchExplorerAction(action, address, startBlock, fetcher, pacingMs, opts.etherscanApiKey, signal, endBlock, strict);
  const tokenRes = await read('tokentx');
  signal?.throwIfAborted();
  await sleep(pacingMs, signal);
  const txRes = await read('txlist');
  signal?.throwIfAborted();
  await sleep(pacingMs, signal);
  let nftRes: { rows: unknown[]; truncated: boolean; maxBlock: number; safeMaxBlock: number } = {
    rows: [],
    truncated: false,
    maxBlock: startBlock,
    safeMaxBlock: startBlock,
  };
  let nftFailed = false;
  let nftErrorMsg: string | null = null;
  try {
    nftRes = await read('tokennfttx');
  } catch (nftErr) {
    signal?.throwIfAborted();
    if (nftErr instanceof ExplorerRateLimitError) throw nftErr;
    nftFailed = true;
    nftErrorMsg = errorSummary(nftErr);
  }
  signal?.throwIfAborted();
  // 三类接口的分页边界可能不同，只合并全部已读到的区块。
  if (strict) {
    const seenLogs = new Set<string>(), seenTx = new Set<string>();
    const identities = new Map<string, { block: number; ts: number; index?: number }>();
    const blocks = new Map<number, Map<string, number | undefined>>();
    for (const source of [tokenRes, txRes, nftRes]) for (const row of source.rows) {
      if (!isObj(row)) throw new Error('钱包流水格式有误');
      const hash = String(row.hash).toLowerCase(), block = Number(row.blockNumber), ts = Number(row.timeStamp);
      const index = row.transactionIndex == null ? undefined : Number(row.transactionIndex);
      const prev = identities.get(hash);
      if (!Number.isSafeInteger(ts) || (index !== undefined && (!Number.isSafeInteger(index) || index < 0))
        || (prev && (prev.block !== block || prev.ts !== ts
          || index !== undefined && prev.index !== undefined && prev.index !== index))) throw new Error('同一交易的区块或顺序不符');
      identities.set(hash, { block, ts, index: index ?? prev?.index });
      const orders = blocks.get(block) ?? new Map<string, number | undefined>();
      orders.set(hash, index ?? prev?.index);
      blocks.set(block, orders);
      if (source === txRes) {
        if (seenTx.has(hash)) throw new Error('重复普通交易');
        seenTx.add(hash);
      } else if (row.logIndex != null) {
        const n = Number(row.logIndex), key = block + ':' + n;
        if (!Number.isSafeInteger(n) || n < 0 || seenLogs.has(key)) throw new Error('重复或无效日志序号');
        seenLogs.add(key);
      }
    }
    for (const orders of blocks.values()) {
      if (orders.size > 1 && (new Set(orders.values()).size !== orders.size || [...orders.values()].includes(undefined))) {
        throw new Error('同块交易顺序不明');
      }
    }
    for (const source of [tokenRes, txRes, nftRes]) for (const row of source.rows) {
      if (isObj(row)) row.transactionIndex ??= identities.get(String(row.hash).toLowerCase())?.index;
    }
  }
  const incomplete = [tokenRes, txRes, nftRes].filter(result => result.truncated);
  const safeEnd = incomplete.length ? Math.min(...incomplete.map(result => result.safeMaxBlock)) : Infinity;
  const tokenTransfers: RawTokenTransfer[] = [];
  for (const r of tokenRes.rows) {
    if (!isObj(r) || Number(r.blockNumber) > safeEnd) continue;
    const hash = strOrNull(r.hash)?.toLowerCase();
    const contractAddress = strOrNull(r.contractAddress)?.toLowerCase();
    if (!hash || !contractAddress) continue;
    const blockNumber = Number(r.blockNumber ?? 0);
    const timeStamp = Number(r.timeStamp ?? 0);
    if (strict && (STABLE_TOKEN_ADDRESSES.has(contractAddress)
      || [ETH_ARB_CONTRACTS.apxUsd, ETH_ARB_CONTRACTS.apyUsd, ETH_ARB_CONTRACTS.susdat].includes(contractAddress))
      && Number(r.tokenDecimal) !== (STABLE_TOKEN_ADDRESSES.has(contractAddress) ? 6 : 18)) {
      throw new Error('核心代币精度不符');
    }
    tokenTransfers.push({
      hash,
      transactionIndex: r.transactionIndex == null ? undefined : Number(r.transactionIndex),
      blockNumber: Number.isFinite(blockNumber) ? blockNumber : 0,
      timeStamp: Number.isFinite(timeStamp) ? timeStamp : 0,
      from: (strOrNull(r.from) ?? '').toLowerCase(),
      to: (strOrNull(r.to) ?? '').toLowerCase(),
      contractAddress,
      tokenSymbol: strOrNull(r.tokenSymbol) ?? '',
      tokenDecimal: Number(r.tokenDecimal ?? 18),
      value: parseTokenAmount(r.value, r.tokenDecimal),
    });
  }
  const normalTxs: RawNormalTx[] = [];
  for (const r of txRes.rows) {
    if (!isObj(r) || Number(r.blockNumber) > safeEnd) continue;
    const hash = strOrNull(r.hash)?.toLowerCase();
    if (!hash) continue;
    const blockNumber = Number(r.blockNumber ?? 0);
    const timeStamp = Number(r.timeStamp ?? 0);
    const gasUsed = Number(r.gasUsed ?? 0);
    const gasPrice = Number(r.gasPrice ?? 0);
    normalTxs.push({
      hash,
      transactionIndex: r.transactionIndex == null ? undefined : Number(r.transactionIndex),
      blockNumber: Number.isFinite(blockNumber) ? blockNumber : 0,
      timeStamp: Number.isFinite(timeStamp) ? timeStamp : 0,
      from: (strOrNull(r.from) ?? '').toLowerCase(),
      to: (strOrNull(r.to) ?? '').toLowerCase(),
      methodId: (strOrNull(r.methodId)?.match(/^0x[\da-f]{8}$/i)
        ?? strOrNull(r.input)?.match(/^0x[\da-f]{8}/i))?.[0] ?? null,
      functionName: strOrNull(r.functionName) ?? '',
      gasUsed: Number.isFinite(gasUsed) && gasUsed >= 0 ? gasUsed : 0,
      gasPrice: Number.isFinite(gasPrice) && gasPrice >= 0 ? gasPrice : 0,
      isError: Number(r.isError ?? 0) !== 0 ? 1 : 0,
    });
  }
  const nftTransfers: RawNftTransfer[] = [];
  for (const r of nftRes.rows) {
    if (!isObj(r) || Number(r.blockNumber) > safeEnd) continue;
    const hash = strOrNull(r.hash)?.toLowerCase();
    const contractAddress = strOrNull(r.contractAddress)?.toLowerCase();
    const tokenID = strOrNull(r.tokenID) ?? (typeof r.tokenID === 'number' ? String(r.tokenID) : null);
    if (!hash || !contractAddress || !tokenID) continue;
    const blockNumber = Number(r.blockNumber ?? 0);
    nftTransfers.push({
      timeStamp: Number(r.timeStamp),
      hash,
      transactionIndex: r.transactionIndex == null ? undefined : Number(r.transactionIndex),
      blockNumber: Number.isFinite(blockNumber) ? blockNumber : 0,
      contractAddress,
      tokenID,
      from: (strOrNull(r.from) ?? '').toLowerCase(),
      to: (strOrNull(r.to) ?? '').toLowerCase(),
    });
  }
  const truncated = incomplete.length > 0 || nftFailed;
  const nextCursorBlock = nftFailed ? 0 : incomplete.length ? safeEnd
    : Math.max(tokenRes.maxBlock, txRes.maxBlock, nftRes.maxBlock);
  const evidence = () => {
    const keys: string[] = [];
    for (const [action, result] of [['tokentx', tokenRes], ['txlist', txRes], ['tokennfttx', nftRes]] as const) {
      for (const raw of result.rows) if (isObj(raw)) {
        const identity = [action, raw.hash, raw.from, raw.to, raw.contractAddress, raw.tokenID, raw.value,
          raw.timeStamp, raw.transactionIndex, raw.logIndex, raw.tokenDecimal];
        if (action === 'txlist') identity.push(raw.gasUsed, raw.gasPrice, raw.isError, raw.methodId ?? String(raw.input ?? '').slice(0, 10));
        keys.push(Number(raw.blockNumber) + ':' + addressHash(JSON.stringify(identity.map(v => String(v ?? '')))));
      }
    }
    return keys;
  };
  return { tokenTransfers, normalTxs, nftTransfers, nextCursorBlock, truncated, nftFailed, nftErrorMsg, evidence };
}

export async function syncEthereumAddress(opts: EthereumSyncOptions): Promise<void> {
  const { store, address, dedupKeys, now, signal } = opts;
  const wHash = addressHash(address);
  const accountRef = maskEvmAddress(address);
  const streamKey = `eth:mainnet:${wHash}`;
  const prev = store.getCursor(streamKey);
  const attemptAt = now();
  if (prev && prev.cooldownUntil > attemptAt) {
    return;
  }
  const resolveBlock = async (at: number) => {
    const cached = opts.blockCache?.get(at);
    if (cached) return cached;
    const block = await blockAt(at, opts);
    opts.blockCache?.set(at, block);
    return block;
  };

  const readWindow = (start: number, end?: number) => readWalletWindow(opts, start, end);

  // 近期的单边 USDC 流水、LP NFT 归属可能依赖本轮才发现的早期记录。抓取顺序不决定入账顺序。
  const saveWindow = (batch: Awaited<ReturnType<typeof readWindow>>) => {
    const { tokenTransfers, normalTxs, nftTransfers, nextCursorBlock, truncated, nftFailed, nftErrorMsg } = batch;
    const priorHasHistory = store.hasOnchainHistory(wHash);
    const priorLpNftKeys = store.listWalletLpNftKeys(wHash);
    const discoveredNfts: Array<{ nftKey: string; protocol: string; blockNumber: number }> = [];
    const ethPriceUsd = opts.getEthPriceUsd?.() ?? null;
    const built = classifyAndBuildOnchainTxs({
      walletAddress: address,
      tokenTransfers,
      normalTxs,
      nftTransfers,
      ethPriceUsd,
      dedupKeys,
      priorHasHistory,
      priorLpNftKeys,
      outDiscoveredNfts: discoveredNfts,
    });
    if (discoveredNfts.length > 0) {
      store.upsertWalletLpNfts(wHash, discoveredNfts);
    }
    if (built.length > 0) {
      store.upsertOnchainTxs(built);
    }

    return { nextCursorBlock, truncated, nftFailed, nftErrorMsg, count: built.length };
  };

  try {
    // 旧版从创世块开始，已有区块游标且没有时间下界时无需重新探测。
    const prevBlock = prev?.cursorBlock ?? 0;
    const resume = store.historyResume(streamKey);
    const requested = opts.lookbackStartMs ?? 0;
    const fromMs = Math.min(requested, resume?.fromMs ?? requested);
    let coveredFromMs = prevBlock ? prev?.coveredFromMs ?? 0 : fromMs;
    let count = 0;
    let pending = false;
    // 前缀未闭合时，近期批次连同重叠的 20 块都须重放。仅近期分页自身截断时从安全块续读。
    const needsPrefix = fromMs > 0 && fromMs < coveredFromMs;
    const startBlock = prevBlock ? Math.max(0, prevBlock - (prev?.truncated && !needsPrefix ? 0 : REORG_OVERLAP_BLOCKS))
      : fromMs ? await resolveBlock(fromMs) : 0;
    const endMs = requested ? Math.floor(attemptAt / 60_000) * 60_000 - 60_000 : attemptAt;
    const readHead = async () => {
      const endBlock = requested ? await resolveBlock(endMs) : undefined;
      if (endBlock !== undefined && endBlock < prevBlock) throw new Error('Ethereum 浏览器区块进度倒退');
      if (endBlock !== undefined && endBlock < startBlock) throw new Error('Ethereum 浏览器返回无效区块范围');
      return { endBlock, head: await readWindow(startBlock, endBlock) };
    };
    const retrying = fromMs < requested && (prev?.status === 'error' || prev?.status === 'rate_limited');
    const latest = retrying ? await readHead() : undefined;
    if (needsPrefix) {
      queueHistoryStart(store, streamKey, fromMs);
      const left = resume?.fromMs === fromMs && resume.untilMs === coveredFromMs
        ? resume.frontier : await resolveBlock(fromMs);
      const right = await resolveBlock(coveredFromMs);
      if (right < left) throw new Error('Ethereum 回补区块范围异常');
      const prefix = saveWindow(await readWindow(left, right));
      count += prefix.count;
      pending = prefix.truncated;
      if (pending) {
        store.saveHistoryResume(streamKey, {
          fromMs, untilMs: coveredFromMs, frontier: Math.max(left, prefix.nextCursorBlock), page: '',
        });
      } else {
        coveredFromMs = fromMs;
        // 此后若近期请求失败或进程退出，下次仍须重读重叠块，不能沿用前缀的截断标记。
        if (prev) savePrefix(store, { ...prev, truncated: false }, fromMs, null);
      }
    }
    // 固定一轮可验证的结束块。即使钱包没有交易，也能从本轮结束位置继续。
    const { endBlock, head: batch } = latest ?? await readHead();
    const head = saveWindow(batch);
    const { nftFailed, nftErrorMsg } = head;
    const truncated = pending || head.truncated;
    // 近期分页也可能在重叠区内截断，只推进到实际读完的安全块。
    const resumeBlock = head.truncated && prevBlock > 0 ? startBlock : prevBlock;
    const headBlock = !head.truncated && endBlock !== undefined ? endBlock : Math.max(resumeBlock, head.nextCursorBlock);
    store.upsertCursor({
      streamKey,
      strategy: 'apyx-onchain-arb',
      venue: 'ethereum',
      accountRef,
      walletHash: wHash,
      cursorMs: truncated ? prev?.cursorMs ?? 0 : endMs,
      coveredFromMs,
      // 早期分页未闭合时，后续轮次仍需按完整归属证据重读近期区块。
      cursorBlock: pending ? prevBlock : headBlock,
      lastAttemptAt: attemptAt,
      lastSuccessAt: now(),
      cooldownUntil: 0,
      status: truncated ? 'partial' : 'ok',
      truncated,
      recordCount: count + head.count,
      errorSummary: nftFailed
        ? `Ethereum ERC-721 NFT 查询失败，LP 关联可能不完整（${nftErrorMsg ?? 'error'}）`
        : truncated
          ? 'Ethereum 浏览器单轮拉取达到分页上限，历史可能截断（L093）'
          : null,
      credentialRev: null,
    });
    if (resume && !pending && (!head.truncated || prevBlock > 0 || head.nextCursorBlock > 0)) {
      store.saveHistoryResume(streamKey, null);
    }
  } catch (error) {
    if (signal?.aborted && signal.reason?.name !== 'TimeoutError') return;
    const rateLimited = error instanceof ExplorerRateLimitError;
    const saved = store.getCursor(streamKey);
    store.upsertCursor({
      streamKey,
      strategy: 'apyx-onchain-arb',
      venue: 'ethereum',
      accountRef,
      walletHash: wHash,
      cursorMs: prev?.cursorMs ?? 0,
      coveredFromMs: saved?.coveredFromMs ?? 0,
      cursorBlock: prev?.cursorBlock ?? 0,
      lastAttemptAt: attemptAt,
      lastSuccessAt: prev?.lastSuccessAt ?? null,
      cooldownUntil: rateLimited ? now() + RATE_LIMIT_COOLDOWN_MS : 0,
      status: rateLimited ? 'rate_limited' : 'error',
      truncated: saved?.truncated ?? false,
      recordCount: prev?.recordCount ?? 0,
      errorSummary: errorSummary(error),
      credentialRev: null,
    });
  }
}
