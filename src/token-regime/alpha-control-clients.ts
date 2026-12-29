// Binance Alpha 新币高控盘追踪公开只读客户端（alpha-control-plan.md 第 2 节）。
// - 全部 HTTP/RPC 请求严格遵守 L206：使用 anySignal（严禁 AbortSignal.any）、createKeepAlivePool 与 readJsonResponse；
// - 严禁导入 src/monitor/perpetual-feed.ts、src/vendor/perpetual-exchanges.mjs、src/vendor/perpetual-price-reader.mjs；
// - 各公开数据源独立冷却、超时与脱敏错误摘要，可注入自定义 fetchImpl 或使用零外网静默替身进行 100% 离线测试。
import { anySignal } from '../any-signal.mjs';
import { createKeepAlivePool, type EthFetchImpl, type KeepAliveHttpPool } from '../eth/http-pool.ts';
import { readJsonResponse } from '../vendor/response.mjs';
import {
  CHAIN_RPC_URLS,
  isValidEvmAddress,
  normalizeEvmAddress,
  rpcEndpointLabel,
  sanitizeTokenRegimeError,
  type TokenRegimeChainId,
} from './contracts.ts';
import type { SourceHealthItem } from './types.ts';
import {
  analyzeDailyWashoutAndGraveyard,
  buildAlphaKey,
  createUnknownAlphaSecurity,
  normalizeAlphaChain,
  parseAlphaListingTime,
  resolveAlphaListingStatus,
  type AlphaControlCycle,
  type AlphaControlSecurity,
  type AlphaDailyCandle,
  type AlphaListingStatus,
  type AlphaRawHolderInput,
} from './alpha-control-rules.ts';

export interface RawAlphaTokenEntry {
  alphaKey: string;
  alphaId: string | null;
  tokenId: string | null;
  symbol: string;
  name: string;
  chainIdRaw: string;
  chainName: string;
  chainNorm: string;
  evmChainId: TokenRegimeChainId | null;
  contractAddress: string | null;
  decimals: number | null;
  listingTime: number | null;
  onlineTge: boolean;
  onlineAirdrop: boolean;
  listingCex: boolean;
  cexCoinName: string | null;
  offline: boolean;
  offsell: boolean;
  fullyDelisted: boolean;
  stockState: boolean;
  rwaInfo: unknown;
  alphaStatus: AlphaListingStatus;
  priceUsd: number | null;
  marketCapUsd: number | null;
  fdvUsd: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  holdersCount: number | null;
  totalSupply: number | null;
  circulatingSupply: number | null;
}

export interface AlphaBitgetPerpRow {
  symbol: string;
  base: string;
  priceUsd: number | null;
  oiCoin: number | null;
  oiUsd: number | null;
  volume24hUsd: number | null;
  fundingRateRaw: number | null;
  fundingIntervalHours: number;
  fundingRate8h: number | null;
}

export interface AlphaDiscoveryBatchResult {
  alphaTokens: RawAlphaTokenEntry[];
  bnSpotPriceByBase: Map<string, { priceUsd: number; quoteVolume24hUsd: number }>;
  bnMonitoringAssets: Set<string>;
  bnTagsByBase: Map<string, string[]>;
  bitgetPerpsByBase: Map<string, AlphaBitgetPerpRow>;
  bithumbKrwByBase: Map<string, { priceUsd: number | null; volume24hUsd: number }>;
  bithumbUsdtKrw: number | null;
  upbitKrwMetaByBase: Map<string, { market: string; warning: boolean }>;
  alphaListOk: boolean;
  bnSpotOk: boolean;
  bitgetOk?: boolean;
  bithumbOk?: boolean;
  upbitOk?: boolean;
  sources: SourceHealthItem[];
}

export interface AlphaGoPlusSecurityFetchResult {
  ok: boolean;
  security: AlphaControlSecurity;
  fallbackHolders: AlphaRawHolderInput[];
  error: string | null;
}

export interface AlphaOkxHoldersFetchResult {
  ok: boolean;
  supported: boolean;
  holderCount: number | null;
  holders: AlphaRawHolderInput[];
  error: string | null;
}

export interface AlphaEvmAddressProfile {
  isContract: boolean;
  nonce: number;
}

export interface AlphaEvmProfilesFetchResult {
  ok: boolean;
  profiles: Map<string, AlphaEvmAddressProfile>;
  endpointLabel: string | null;
  error: string | null;
}

export interface AlphaControlClients {
  fetchDiscoveryBulk(signal?: AbortSignal): Promise<AlphaDiscoveryBatchResult>;
  fetchUpbitTickers(
    bases: readonly string[],
    fallbackUsdtKrw?: number | null,
    signal?: AbortSignal,
  ): Promise<Map<string, { priceUsd: number | null; volume24hUsd: number }>>;
  fetchBinanceOpenInterest(symbol: string, signal?: AbortSignal): Promise<{ oiCoin: number; observedAt: number } | null>;
  fetchGoPlusSecurity(
    chainNorm: string,
    contractAddress: string,
    signal?: AbortSignal,
  ): Promise<AlphaGoPlusSecurityFetchResult>;
  fetchOkxWeb3Holders(
    chainNorm: string,
    contractAddress: string,
    signal?: AbortSignal,
  ): Promise<AlphaOkxHoldersFetchResult>;
  fetchEvmAddressProfiles(
    chainId: TokenRegimeChainId,
    addresses: readonly string[],
    signal?: AbortSignal,
  ): Promise<AlphaEvmProfilesFetchResult>;
  fetchDailyKlines(params: {
    symbol: string;
    hasBinancePerp?: boolean;
    hasBitget?: boolean;
    hasGate?: boolean;
    hasBybit?: boolean;
    preferFullHistory?: boolean;
    minExpectedDays?: number;
    signal?: AbortSignal;
  }): Promise<AlphaControlCycle | null>;
  getSourceStatuses(): SourceHealthItem[];
  getCooldownSnapshot(): Record<string, number>;
  close(): Promise<void>;
}

export interface AlphaControlClientOptions {
  fetchImpl?: EthFetchImpl;
  now?: () => number;
  rpcUrls?: Partial<Record<TokenRegimeChainId, readonly string[]>>;
  goplusMinIntervalMs?: number;
  defaultTimeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const RPC_NODE_TIMEOUT_MS = 7_000;
const RPC_TOTAL_BUDGET_MS = 16_000;
const RPC_NODE_COOLDOWN_MS = 45_000;
const MAX_JSON_BYTES = 16 * 1024 * 1024;

const ALPHA_LIST_COOLDOWN_MS = 15 * 60_000;
const BN_SPOT_COOLDOWN_MS = 15 * 60_000;
const BN_SPOT_TTL_MS = 30 * 60_000;
const BN_PRODUCTS_TTL_MS = 30 * 60_000;
const BITGET_COOLDOWN_MS = 5 * 60_000;
const KRW_COOLDOWN_MS = 5 * 60_000;
const GOPLUS_COOLDOWN_MS = 5 * 60_000;
const OKX_WEB3_COOLDOWN_MS = 10 * 60_000;
const KLINE_COOLDOWN_MS = 5 * 60_000;
const GOPLUS_DEFAULT_MIN_INTERVAL_MS = 600;
const MAX_RPC_ADDRESSES = 15;
const RPC_BATCH_CHUNK_SIZE = 8;

const GOPLUS_CHAIN_MAP: Readonly<Record<string, { kind: 'evm' | 'solana' | 'sui'; id: string }>> = Object.freeze({
  ethereum: { kind: 'evm', id: '1' },
  bsc: { kind: 'evm', id: '56' },
  base: { kind: 'evm', id: '8453' },
  arbitrum: { kind: 'evm', id: '42161' },
  optimism: { kind: 'evm', id: '10' },
  polygon: { kind: 'evm', id: '137' },
  avalanche: { kind: 'evm', id: '43114' },
  linea: { kind: 'evm', id: '59144' },
  sonic: { kind: 'evm', id: '146' },
  mantle: { kind: 'evm', id: '5000' },
  blast: { kind: 'evm', id: '81457' },
  scroll: { kind: 'evm', id: '534352' },
  solana: { kind: 'solana', id: 'solana' },
  sui: { kind: 'sui', id: 'sui' },
});

const OKX_WEB3_CHAIN_ID: Readonly<Record<string, string>> = Object.freeze({
  ethereum: '1',
  bsc: '56',
  base: '8453',
  arbitrum: '42161',
  optimism: '10',
  polygon: '137',
  avalanche: '43114',
  linea: '59144',
  sonic: '146',
  solana: '501',
  sui: '784',
  tron: '195',
});

const SOURCE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  alpha_list: 'Binance Alpha 列表',
  binance_spot: 'Binance 现货目录',
  binance_products: 'Binance 观察标签',
  bitget_perp: 'Bitget 永续行情',
  bithumb_krw: 'Bithumb KRW',
  upbit_krw: 'Upbit KRW',
  goplus: 'GoPlus 合约安全',
  okx_web3: 'OKX Web3 Top100',
  evm_rpc: 'EVM 公共 RPC',
  daily_klines: '500d 日线 K 线',
});

class AlphaHttpStatusError extends Error {
  status: number;
  retryAfterMs: number | null;
  constructor(status: number, message: string, retryAfterMs: number | null = null) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

function toNum(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parsePositiveNum(v: unknown): number | null {
  const n = toNum(v);
  return n !== null && n > 0 ? n : null;
}

function parseNonNegNum(v: unknown): number | null {
  const n = toNum(v);
  return n !== null && n >= 0 ? n : null;
}

function parseDecimals(v: unknown): number | null {
  const n = toNum(v);
  if (n === null || !Number.isInteger(n) || n < 0 || n > 36) return null;
  return n;
}

function parseBool(v: unknown): boolean {
  return v === true || v === 1 || v === '1' || v === 'true';
}

function parseTriBool(v: unknown): boolean | null {
  if (v === true || v === 1 || v === '1') return true;
  if (v === false || v === 0 || v === '0') return false;
  return null;
}

function parseRetryAfterMs(header: string | null, nowMs: number): number | null {
  const trimmed = header?.trim();
  if (!trimmed) return null;
  const sec = Number(trimmed);
  if (Number.isFinite(sec) && sec > 0) return Math.min(900_000, Math.max(5_000, Math.round(sec * 1_000)));
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diff = dateMs - nowMs;
    if (diff > 0) return Math.min(900_000, Math.max(5_000, Math.round(diff)));
  }
  return null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function extractBaseUsdt(symbol: string): string | null {
  const upper = symbol.trim().toUpperCase();
  if (!upper.endsWith('USDT') || upper.length <= 4) return null;
  const base = upper.slice(0, -4);
  return /^[A-Z0-9]{1,24}$/.test(base) ? base : null;
}

function parseTimestampMs(raw: unknown): number | null {
  const n = parsePositiveNum(raw);
  if (n === null) return null;
  return n < 1_000_000_000_000 ? Math.trunc(n * 1_000) : Math.trunc(n);
}

function extractOkxLabelAndTags(row: Record<string, unknown>): { label: string | null; tags: string[] } {
  const parts: string[] = [];
  for (const key of ['userAddressTagVO', 'holderTagVO']) {
    const val = row[key];
    if (isRecord(val)) {
      for (const sk of ['name', 'tagName', 'showName', 'label', 'projectName']) {
        const sv = val[sk];
        if (typeof sv === 'string' && sv.trim()) parts.push(sv.trim());
      }
      for (const arrKey of ['tags', 'tagList']) {
        const arr = val[arrKey];
        if (Array.isArray(arr)) {
          for (const item of arr) {
            if (typeof item === 'string' && item.trim()) parts.push(item.trim());
            else if (isRecord(item)) {
              const name = item.name ?? item.tagName ?? item.showName;
              if (typeof name === 'string' && name.trim()) parts.push(name.trim());
            }
          }
        }
      }
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim()) parts.push(item.trim());
        else if (isRecord(item)) {
          const name = item.name ?? item.tagName ?? item.showName;
          if (typeof name === 'string' && name.trim()) parts.push(name.trim());
        }
      }
    }
  }

  const flatTags: string[] = [];
  const rawTagList = row.tagList;
  if (Array.isArray(rawTagList)) {
    for (const item of rawTagList) {
      if (typeof item === 'string' && item.trim()) flatTags.push(item.trim());
      else if (Array.isArray(item)) {
        for (const sub of item) {
          if (typeof sub === 'string' && sub.trim()) flatTags.push(sub.trim());
        }
      }
    }
  }

  const dedupParts = [...new Set(parts)];
  return {
    label: dedupParts.length > 0 ? dedupParts.join(' | ') : null,
    tags: [...new Set(flatTags)],
  };
}

function parseGoPlusEvmPayload(raw: Record<string, unknown>, checkedAt: number): {
  security: AlphaControlSecurity;
  fallbackHolders: AlphaRawHolderInput[];
} {
  const isMintable = parseTriBool(raw.is_mintable);
  const hp = parseTriBool(raw.is_honeypot);
  const cannotSell = parseTriBool(raw.cannot_sell_all);
  const cannotBuy = parseTriBool(raw.cannot_buy);
  const isHoneypot = (hp === true || cannotSell === true || cannotBuy === true)
    ? true
    : hp === false
      ? false
      : null;
  const takeBack = parseTriBool(raw.can_take_back_ownership);
  const hiddenOwner = parseTriBool(raw.hidden_owner);
  const ownerBal = parseTriBool(raw.owner_change_balance);
  const canTakeBackOwnership = (takeBack === true || hiddenOwner === true || ownerBal === true)
    ? true
    : takeBack === false
      ? false
      : null;
  const transferPausable = parseTriBool(raw.transfer_pausable);
  const isBlacklisted = parseTriBool(raw.is_blacklisted);
  const selfdestruct = parseTriBool(raw.selfdestruct);
  const slip = parseTriBool(raw.slippage_modifiable);
  const pSlip = parseTriBool(raw.personal_slippage_modifiable);
  const slippageModifiable = (slip === true || pSlip === true) ? true : slip === false ? false : null;
  const isProxy = parseTriBool(raw.is_proxy);
  const isOpenSource = parseTriBool(raw.is_open_source);
  const buyTaxRaw = parseNonNegNum(raw.buy_tax);
  const sellTaxRaw = parseNonNegNum(raw.sell_tax);
  const transferTaxRaw = parseNonNegNum(raw.transfer_tax);
  const buyTaxPct = buyTaxRaw !== null ? Math.round(buyTaxRaw * 10_000) / 100 : null;
  const sellTaxPct = sellTaxRaw !== null ? Math.round(sellTaxRaw * 10_000) / 100 : null;
  const transferTaxPct = transferTaxRaw !== null ? Math.round(transferTaxRaw * 10_000) / 100 : null;
  const holderCount = parseNonNegNum(raw.holder_count);

  const criticalReasons: string[] = [];
  if (isHoneypot) criticalReasons.push('蜜罐/禁止卖出');
  if (isMintable) criticalReasons.push('可任意增发');
  if (canTakeBackOwnership) criticalReasons.push('可夺权/隐藏Owner/可改余额');
  if (transferPausable) criticalReasons.push('可暂停转账');
  if (isBlacklisted) criticalReasons.push('存在黑名单限制');
  if (selfdestruct) criticalReasons.push('含自毁逻辑');
  if (slippageModifiable) criticalReasons.push('可动态改税');
  if ((buyTaxPct !== null && buyTaxPct > 5) || (sellTaxPct !== null && sellTaxPct > 5)) {
    criticalReasons.push(`高税(${buyTaxPct?.toFixed(1) ?? '?'}%/${sellTaxPct?.toFixed(1) ?? '?'}%)`);
  }

  const cautionReasons: string[] = [];
  if (isProxy) cautionReasons.push('可升级代理合约(Proxy)');
  if (isOpenSource === false) cautionReasons.push('合约源码未开源验证');
  if (
    (buyTaxPct !== null && buyTaxPct > 0.5 && buyTaxPct <= 5)
    || (sellTaxPct !== null && sellTaxPct > 0.5 && sellTaxPct <= 5)
  ) {
    cautionReasons.push(`中等税率(${buyTaxPct?.toFixed(1) ?? '?'}%/${sellTaxPct?.toFixed(1) ?? '?'}%)`);
  }

  const verdict = criticalReasons.length > 0
    ? 'CRITICAL_TRAP'
    : cautionReasons.length > 0
      ? 'CAUTION'
      : 'CLEAN';

  const fallbackHolders: AlphaRawHolderInput[] = [];
  if (Array.isArray(raw.holders)) {
    for (const h of raw.holders.slice(0, 20)) {
      if (!isRecord(h)) continue;
      const addr = typeof h.address === 'string' ? h.address.trim() : '';
      const frac = parseNonNegNum(h.percent);
      if (!addr || frac === null) continue;
      fallbackHolders.push({
        address: addr,
        pct: frac * 100,
        amount: parseNonNegNum(h.balance),
        label: typeof h.tag === 'string' && h.tag.trim() ? h.tag.trim() : null,
        isContract: parseTriBool(h.is_contract),
      });
    }
  }

  return {
    security: {
      verdict,
      supported: true,
      source: 'goplus_evm',
      isMintable,
      isHoneypot,
      canTakeBackOwnership,
      transferPausable,
      isBlacklisted,
      selfdestruct,
      slippageModifiable,
      isProxy,
      isOpenSource,
      buyTaxPct,
      sellTaxPct,
      transferTaxPct,
      holderCount,
      criticalReasons,
      cautionReasons,
      checkedAt,
    },
    fallbackHolders,
  };
}

function parseGoPlusSolanaPayload(raw: Record<string, unknown>, checkedAt: number): {
  security: AlphaControlSecurity;
  fallbackHolders: AlphaRawHolderInput[];
} {
  const statusOf = (obj: unknown): boolean | null => (isRecord(obj) ? parseTriBool(obj.status) : null);
  const isMintable = statusOf(raw.mintable);
  const transferPausable = statusOf(raw.freezable);
  const balMut = statusOf(raw.balance_mutable_authority);
  const closable = statusOf(raw.closable);
  const canTakeBackOwnership = (balMut === true || closable === true)
    ? true
    : (balMut === false && closable === false ? false : null);
  const hasTransferHook = Array.isArray(raw.transfer_hook) && raw.transfer_hook.length > 0;
  const nonTransferable = parseTriBool(raw.non_transferable);
  const isHoneypot = (nonTransferable === true || hasTransferHook) ? true : nonTransferable === false ? false : null;
  const feeObj = isRecord(raw.transfer_fee) ? raw.transfer_fee : null;
  const feeRate = parseNonNegNum(feeObj?.current_fee_rate);
  const transferTaxPct = feeRate !== null ? Math.round(feeRate * 10_000) / 100 : 0;
  const slippageModifiable = statusOf(raw.transfer_fee_upgradable);
  const holderCount = parseNonNegNum(raw.holder_count);

  const criticalReasons: string[] = [];
  if (isHoneypot) criticalReasons.push(hasTransferHook ? '含 TransferHook' : '不可转账');
  if (isMintable) criticalReasons.push('Mint 增发权限未放弃');
  if (transferPausable) criticalReasons.push('Freeze 冻结权限未放弃');
  if (canTakeBackOwnership) criticalReasons.push('余额可篡改或可关闭账户');
  if (transferTaxPct > 5) criticalReasons.push(`高转账税(${transferTaxPct.toFixed(1)}%)`);
  if (slippageModifiable) criticalReasons.push('税率权限可升级');

  const cautionReasons: string[] = [];
  if (statusOf(raw.metadata_mutable)) cautionReasons.push('元数据可修改');
  if (transferTaxPct > 0.5 && transferTaxPct <= 5) cautionReasons.push(`转账税(${transferTaxPct.toFixed(1)}%)`);

  const missingCritical = isMintable === null
    || transferPausable === null
    || canTakeBackOwnership === null
    || isHoneypot === null;
  const verdict = criticalReasons.length > 0
    ? 'CRITICAL_TRAP'
    : missingCritical
      ? 'UNKNOWN'
      : cautionReasons.length > 0
        ? 'CAUTION'
        : 'CLEAN';

  const fallbackHolders: AlphaRawHolderInput[] = [];
  if (Array.isArray(raw.holders)) {
    for (const h of raw.holders.slice(0, 20)) {
      if (!isRecord(h)) continue;
      const addr = typeof h.account === 'string'
        ? h.account.trim()
        : typeof h.address === 'string'
          ? h.address.trim()
          : '';
      const frac = parseNonNegNum(h.percent);
      if (!addr || frac === null) continue;
      fallbackHolders.push({
        address: addr,
        pct: frac * 100,
        amount: parseNonNegNum(h.balance),
        label: typeof h.tag === 'string' && h.tag.trim() ? h.tag.trim() : null,
        isContract: null,
      });
    }
  }

  return {
    security: {
      verdict,
      supported: true,
      source: 'goplus_solana',
      isMintable,
      isHoneypot,
      canTakeBackOwnership,
      transferPausable,
      isBlacklisted: transferPausable,
      selfdestruct: false,
      slippageModifiable,
      isProxy: false,
      isOpenSource: true,
      buyTaxPct: transferTaxPct,
      sellTaxPct: transferTaxPct,
      transferTaxPct,
      holderCount,
      criticalReasons,
      cautionReasons,
      checkedAt,
    },
    fallbackHolders,
  };
}

function parseGoPlusSuiPayload(raw: Record<string, unknown>, checkedAt: number): {
  security: AlphaControlSecurity;
  fallbackHolders: AlphaRawHolderInput[];
} {
  const boolVal = (obj: unknown): boolean | null => {
    if (!isRecord(obj)) return null;
    if (obj.value === true || obj.status === '1') return true;
    if (obj.value === false || obj.status === '0') return false;
    return null;
  };
  const isMintable = boolVal(raw.mintable);
  const isBlacklisted = boolVal(raw.blacklist);
  const criticalReasons: string[] = [];
  if (isMintable) criticalReasons.push('可增发(Sui)');
  if (isBlacklisted) criticalReasons.push('存在黑名单(Sui)');

  const missingCritical = isMintable === null || isBlacklisted === null;
  return {
    security: {
      verdict: criticalReasons.length > 0 ? 'CRITICAL_TRAP' : missingCritical ? 'UNKNOWN' : 'CLEAN',
      supported: true,
      source: 'goplus_sui',
      isMintable,
      isHoneypot: false,
      canTakeBackOwnership: false,
      transferPausable: isBlacklisted,
      isBlacklisted,
      selfdestruct: false,
      slippageModifiable: false,
      isProxy: false,
      isOpenSource: null,
      buyTaxPct: 0,
      sellTaxPct: 0,
      transferTaxPct: 0,
      holderCount: null,
      criticalReasons,
      cautionReasons: [],
      checkedAt,
    },
    fallbackHolders: [],
  };
}

export function createAlphaControlClients(options: AlphaControlClientOptions = {}): AlphaControlClients {
  const now = options.now ?? (() => Date.now());
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const goplusMinIntervalMs = options.goplusMinIntervalMs ?? GOPLUS_DEFAULT_MIN_INTERVAL_MS;
  const ownedPool: KeepAliveHttpPool | null = options.fetchImpl ? null : createKeepAlivePool();
  const rawFetch: EthFetchImpl = options.fetchImpl ?? ownedPool!.fetch;

  const rpcPools: Record<TokenRegimeChainId, readonly string[]> = {
    1: options.rpcUrls?.[1] ?? CHAIN_RPC_URLS[1],
    56: options.rpcUrls?.[56] ?? CHAIN_RPC_URLS[56],
    8453: options.rpcUrls?.[8453] ?? CHAIN_RPC_URLS[8453],
  };

  const cooldowns = new Map<string, number>();
  const rpcCursor = new Map<TokenRegimeChainId, number>();
  const sourceStates = new Map<string, SourceHealthItem>();

  let lastGoPlusRequestAt = 0;
  let bnSpotCache: {
    fetchedAt: number;
    byBase: Map<string, { priceUsd: number; quoteVolume24hUsd: number }>;
  } | null = null;
  let bnProductsCache: {
    fetchedAt: number;
    monitoringAssets: Set<string>;
    tagsByBase: Map<string, string[]>;
  } | null = null;

  function isCooling(key: string): boolean {
    return (cooldowns.get(key) ?? 0) > now();
  }

  function setCooldown(key: string, ms: number): number {
    const until = Math.max(cooldowns.get(key) ?? 0, now() + ms);
    cooldowns.set(key, until);
    return until;
  }

  function recordSource(key: string, ok: boolean, detail: string, error: string | null = null, cooldownUntil: number | null = null): void {
    const label = SOURCE_LABELS[key] ?? key;
    const prev = sourceStates.get(key);
    sourceStates.set(key, {
      key,
      label,
      ok,
      degraded: !ok,
      at: ok ? now() : (prev?.at ?? null),
      cooldownUntil,
      detail,
      error,
    });
  }

  async function fetchJson<T>(
    url: string,
    init: RequestInit = {},
    timeoutMs = defaultTimeoutMs,
    parentSignal?: AbortSignal,
  ): Promise<T> {
    parentSignal?.throwIfAborted();
    const signal = anySignal([parentSignal], timeoutMs);
    const response = await rawFetch(url, {
      ...init,
      redirect: 'error',
      signal,
      headers: {
        accept: 'application/json',
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    if (!response.ok) {
      const retryMs = parseRetryAfterMs(response.headers.get('retry-after'), now());
      try { void response.body?.cancel?.()?.catch?.(() => {}); } catch { /* ignore */ }
      throw new AlphaHttpStatusError(response.status, `HTTP ${response.status}`, retryMs);
    }
    return await readJsonResponse(response, { maxBytes: MAX_JSON_BYTES, signal }) as T;
  }

  function handleCooldownError(sourceKey: string, error: unknown, defaultCooldownMs: number): number {
    if (error instanceof AlphaHttpStatusError) {
      if (error.status === 429 || error.status === 418 || error.status === 451 || error.status === 403 || error.status >= 500) {
        return setCooldown(sourceKey, error.retryAfterMs ?? defaultCooldownMs);
      }
      return setCooldown(sourceKey, 30_000);
    }
    return setCooldown(sourceKey, 30_000);
  }

  async function fetchDiscoveryBulk(signal?: AbortSignal): Promise<AlphaDiscoveryBatchResult> {
    const at = now();
    let alphaTokens: RawAlphaTokenEntry[] = [];
    let alphaListOk = false;
    let bnSpotPriceByBase = new Map<string, { priceUsd: number; quoteVolume24hUsd: number }>();
    let bnSpotOk = false;
    let bitgetOk = false;
    let bithumbOk = false;
    let upbitOk = false;
    let bnMonitoringAssets = new Set<string>();
    let bnTagsByBase = new Map<string, string[]>();
    const bitgetPerpsByBase = new Map<string, AlphaBitgetPerpRow>();
    const bithumbKrwByBase = new Map<string, { priceUsd: number | null; volume24hUsd: number }>();
    let bithumbUsdtKrw: number | null = null;
    const upbitKrwMetaByBase = new Map<string, { market: string; warning: boolean }>();

    await Promise.all([
      // 1. Binance Alpha 全量公开列表
      (async () => {
        if (isCooling('alpha_list')) {
          recordSource('alpha_list', false, '冷却中', '冷却中', cooldowns.get('alpha_list') ?? null);
          return;
        }
        try {
          const payload = await fetchJson<{ data?: unknown[] }>(
            'https://www.binance.com/bapi/defi/v1/public/wallet-direct/buw/wallet/cex/alpha/all/token/list',
            {},
            defaultTimeoutMs,
            signal,
          );
          const list = Array.isArray(payload?.data) ? payload.data : [];
          const parsed: RawAlphaTokenEntry[] = [];
          for (const item of list) {
            if (!isRecord(item)) continue;
            const symbol = typeof item.symbol === 'string' ? item.symbol.trim().toUpperCase() : '';
            if (!symbol) continue;
            const alphaId = typeof item.alphaId === 'string' && item.alphaId.trim() ? item.alphaId.trim() : null;
            const tokenId = typeof item.tokenId === 'string' && item.tokenId.trim() ? item.tokenId.trim() : null;
            const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : symbol;
            const chainIdRaw = item.chainId !== undefined && item.chainId !== null ? String(item.chainId).trim() : '';
            const chainName = typeof item.chainName === 'string' ? item.chainName.trim() : '';
            const { chainNorm, evmChainId } = normalizeAlphaChain(chainIdRaw, chainName);
            const rawContract = typeof item.contractAddress === 'string' && item.contractAddress.trim()
              ? item.contractAddress.trim()
              : null;
            const contractAddress = rawContract && isValidEvmAddress(rawContract)
              ? normalizeEvmAddress(rawContract)
              : rawContract;
            const alphaKey = buildAlphaKey(chainNorm, contractAddress, alphaId ?? tokenId ?? symbol);
            const listingCex = parseBool(item.listingCex);
            const cexCoinName = typeof item.cexCoinName === 'string' && item.cexCoinName.trim()
              ? item.cexCoinName.trim().toUpperCase()
              : null;
            const offline = parseBool(item.offline);
            const offsell = parseBool(item.offsell);
            const fullyDelisted = parseBool(item.fullyDelisted);

            parsed.push({
              alphaKey,
              alphaId,
              tokenId,
              symbol,
              name,
              chainIdRaw,
              chainName,
              chainNorm,
              evmChainId,
              contractAddress,
              decimals: parseDecimals(item.decimals),
              listingTime: parseAlphaListingTime(item.listingTime, at),
              onlineTge: parseBool(item.onlineTge),
              onlineAirdrop: parseBool(item.onlineAirdrop),
              listingCex,
              cexCoinName,
              offline,
              offsell,
              fullyDelisted,
              stockState: parseBool(item.stockState),
              rwaInfo: item.rwaInfo ?? null,
              alphaStatus: resolveAlphaListingStatus({
                fullyDelisted,
                listingCex,
                cexCoinName,
                offline,
                offsell,
              }),
              priceUsd: parsePositiveNum(item.price),
              marketCapUsd: parsePositiveNum(item.marketCap),
              fdvUsd: parsePositiveNum(item.fdv),
              liquidityUsd: parseNonNegNum(item.liquidity),
              volume24hUsd: parseNonNegNum(item.volume24h),
              holdersCount: parseNonNegNum(item.holders),
              totalSupply: parsePositiveNum(item.totalSupply),
              circulatingSupply: parsePositiveNum(item.circulatingSupply),
            });
          }
          alphaTokens = parsed;
          alphaListOk = true;
          recordSource('alpha_list', true, `已拉取 ${parsed.length} 枚 Alpha 标的`);
        } catch (error) {
          if (signal?.aborted) return;
          const until = handleCooldownError('alpha_list', error, ALPHA_LIST_COOLDOWN_MS);
          recordSource('alpha_list', false, '获取失败', sanitizeTokenRegimeError(error), until);
        }
      })(),

      // 2. Binance 现货 24hr 目录（30m TTL，G1 现货排除第二道防线）
      (async () => {
        if (bnSpotCache && at - bnSpotCache.fetchedAt < BN_SPOT_TTL_MS) {
          bnSpotPriceByBase = new Map(bnSpotCache.byBase);
          bnSpotOk = true;
          return;
        }
        if (isCooling('binance_spot')) {
          if (bnSpotCache) bnSpotPriceByBase = new Map(bnSpotCache.byBase);
          recordSource('binance_spot', false, '冷却中（仅依赖 Alpha listingCex）', '冷却中', cooldowns.get('binance_spot') ?? null);
          return;
        }
        try {
          const rows = await fetchJson<Array<{ symbol?: string; lastPrice?: string; quoteVolume?: string }>>(
            'https://api.binance.com/api/v3/ticker/24hr',
            {},
            defaultTimeoutMs,
            signal,
          );
          const map = new Map<string, { priceUsd: number; quoteVolume24hUsd: number }>();
          for (const row of Array.isArray(rows) ? rows : []) {
            if (!row?.symbol) continue;
            const base = extractBaseUsdt(row.symbol);
            if (!base) continue;
            const priceUsd = parsePositiveNum(row.lastPrice);
            const quoteVolume24hUsd = parseNonNegNum(row.quoteVolume);
            if (priceUsd !== null && quoteVolume24hUsd !== null && quoteVolume24hUsd > 0) {
              map.set(base, { priceUsd, quoteVolume24hUsd });
            }
          }
          bnSpotCache = { fetchedAt: now(), byBase: map };
          bnSpotPriceByBase = new Map(map);
          bnSpotOk = true;
          recordSource('binance_spot', true, `${map.size} 个活跃 USDT 现货`);
        } catch (error) {
          if (signal?.aborted) return;
          const until = handleCooldownError('binance_spot', error, BN_SPOT_COOLDOWN_MS);
          if (bnSpotCache) bnSpotPriceByBase = new Map(bnSpotCache.byBase);
          recordSource('binance_spot', false, '降级仅依赖 Alpha listingCex', sanitizeTokenRegimeError(error), until);
        }
      })(),

      // 3. Binance 观察标签（Monitoring / Seed，30m TTL，可选非致命）
      (async () => {
        if (bnProductsCache && at - bnProductsCache.fetchedAt < BN_PRODUCTS_TTL_MS) {
          bnMonitoringAssets = new Set(bnProductsCache.monitoringAssets);
          bnTagsByBase = new Map(bnProductsCache.tagsByBase);
          return;
        }
        if (isCooling('binance_products')) {
          if (bnProductsCache) {
            bnMonitoringAssets = new Set(bnProductsCache.monitoringAssets);
            bnTagsByBase = new Map(bnProductsCache.tagsByBase);
          }
          recordSource('binance_products', false, '冷却中', '冷却中', cooldowns.get('binance_products') ?? null);
          return;
        }
        try {
          const payload = await fetchJson<{ data?: Array<{ b?: string; tags?: unknown[] }> }>(
            'https://www.binance.com/bapi/asset/v2/public/asset-service/product/get-products?includeEtf=false',
            {},
            defaultTimeoutMs,
            signal,
          );
          const monSet = new Set<string>();
          const tagsMap = new Map<string, Set<string>>();
          for (const row of Array.isArray(payload?.data) ? payload.data : []) {
            if (!row?.b || !Array.isArray(row.tags)) continue;
            const base = row.b.trim().toUpperCase();
            if (!base) continue;
            let set = tagsMap.get(base);
            if (!set) {
              set = new Set<string>();
              tagsMap.set(base, set);
            }
            for (const tag of row.tags) {
              if (typeof tag !== 'string') continue;
              const trimmed = tag.trim();
              if (trimmed === 'Monitoring' || trimmed === 'Seed') {
                set.add(trimmed);
                if (trimmed === 'Monitoring') monSet.add(base);
              }
            }
          }
          const tagsArrMap = new Map<string, string[]>();
          for (const [base, set] of tagsMap) {
            if (set.size > 0) tagsArrMap.set(base, [...set]);
          }
          bnProductsCache = { fetchedAt: now(), monitoringAssets: monSet, tagsByBase: tagsArrMap };
          bnMonitoringAssets = new Set(monSet);
          bnTagsByBase = new Map(tagsArrMap);
          recordSource('binance_products', true, `${monSet.size} 个 Monitoring 标签`);
        } catch (error) {
          if (signal?.aborted) return;
          const until = handleCooldownError('binance_products', error, BN_SPOT_COOLDOWN_MS);
          recordSource('binance_products', false, '观察标签暂不可用', sanitizeTokenRegimeError(error), until);
        }
      })(),

      // 4. Bitget USDT-FUTURES 批量行情与资金费率（补齐 6 所单边 OI）
      (async () => {
        if (isCooling('bitget_perp')) {
          recordSource('bitget_perp', false, '冷却中', '冷却中', cooldowns.get('bitget_perp') ?? null);
          return;
        }
        try {
          const [tickersResp, fundResp] = await Promise.all([
            fetchJson<{
              code?: string;
              data?: Array<{
                symbol?: string;
                markPrice?: string;
                lastPr?: string;
                holdingAmount?: string;
                usdtVolume?: string;
                quoteVolume?: string;
                fundingRate?: string;
              }>;
            }>('https://api.bitget.com/api/v2/mix/market/tickers?productType=USDT-FUTURES', {}, defaultTimeoutMs, signal),
            fetchJson<{
              code?: string;
              data?: Array<{ symbol?: string; fundingRate?: string; fundingRateInterval?: string }>;
            }>('https://api.bitget.com/api/v2/mix/market/current-fund-rate?productType=USDT-FUTURES', {}, defaultTimeoutMs, signal).catch(() => null),
          ]);
          if (tickersResp?.code !== undefined && tickersResp.code !== '00000') {
            throw new Error(`Bitget 永续返回状态 ${tickersResp.code}`);
          }
          const fundBySym = new Map<string, { rate: number | null; intervalHours: number }>();
          for (const f of Array.isArray(fundResp?.data) ? fundResp.data : []) {
            if (!f?.symbol) continue;
            const interval = parsePositiveNum(f.fundingRateInterval);
            fundBySym.set(f.symbol.trim().toUpperCase(), {
              rate: toNum(f.fundingRate),
              intervalHours: interval !== null && interval <= 168 ? interval : 8,
            });
          }
          for (const row of Array.isArray(tickersResp?.data) ? tickersResp.data : []) {
            if (!row?.symbol) continue;
            const sym = row.symbol.trim().toUpperCase();
            const base = extractBaseUsdt(sym);
            if (!base) continue;
            const priceUsd = parsePositiveNum(row.markPrice) ?? parsePositiveNum(row.lastPr);
            const oiCoin = parseNonNegNum(row.holdingAmount);
            const oiUsd = oiCoin !== null && priceUsd !== null ? oiCoin * priceUsd : null;
            const volume24hUsd = parseNonNegNum(row.usdtVolume) ?? parseNonNegNum(row.quoteVolume);
            const f = fundBySym.get(sym);
            const fundingRateRaw = f?.rate ?? toNum(row.fundingRate);
            const fundingIntervalHours = f?.intervalHours ?? 8;
            const fundingRate8h = fundingRateRaw !== null && Math.abs(fundingRateRaw) < 1
              ? fundingRateRaw * (8 / fundingIntervalHours)
              : null;
            bitgetPerpsByBase.set(base, {
              symbol: sym,
              base,
              priceUsd,
              oiCoin,
              oiUsd,
              volume24hUsd,
              fundingRateRaw,
              fundingIntervalHours,
              fundingRate8h,
            });
          }
          bitgetOk = true;
          recordSource('bitget_perp', true, `${bitgetPerpsByBase.size} 个 USDT 永续`);
        } catch (error) {
          if (signal?.aborted) return;
          const until = handleCooldownError('bitget_perp', error, BITGET_COOLDOWN_MS);
          recordSource('bitget_perp', false, 'Bitget 永续降级', sanitizeTokenRegimeError(error), until);
        }
      })(),

      // 5A. Bithumb ALL_KRW 批量现货
      (async () => {
        if (isCooling('bithumb_krw')) {
          recordSource('bithumb_krw', false, '冷却中', '冷却中', cooldowns.get('bithumb_krw') ?? null);
          return;
        }
        try {
          const payload = await fetchJson<{ status?: string; data?: Record<string, unknown> }>(
            'https://api.bithumb.com/public/ticker/ALL_KRW',
            {},
            defaultTimeoutMs,
            signal,
          );
          const data = isRecord(payload?.data) ? payload.data : null;
          if (!data || (payload.status !== undefined && payload.status !== '0000')) {
            throw new Error(`Bithumb 返回状态 ${payload?.status ?? 'unknown'}`);
          }
          const usdtObj = isRecord(data.USDT) ? data.USDT : null;
          bithumbUsdtKrw = parsePositiveNum(usdtObj?.closing_price);
          if (bithumbUsdtKrw === null) {
            throw new Error('Bithumb 缺少有效 USDT/KRW 汇率');
          }
          for (const [k, v] of Object.entries(data)) {
            if (k === 'date' || k === 'USDT' || !isRecord(v)) continue;
            const base = k.trim().toUpperCase();
            const closeKrw = parsePositiveNum(v.closing_price);
            const volKrw = parseNonNegNum(v.acc_trade_value_24H);
            if (volKrw === null && closeKrw === null) continue;
            bithumbKrwByBase.set(base, {
              priceUsd: closeKrw !== null ? closeKrw / bithumbUsdtKrw : null,
              volume24hUsd: volKrw !== null ? volKrw / bithumbUsdtKrw : 0,
            });
          }
          bithumbOk = true;
          recordSource('bithumb_krw', true, `${bithumbKrwByBase.size} 个 KRW 现货`);
        } catch (error) {
          if (signal?.aborted) return;
          const until = handleCooldownError('bithumb_krw', error, KRW_COOLDOWN_MS);
          recordSource('bithumb_krw', false, 'Bithumb 暂不可用', sanitizeTokenRegimeError(error), until);
        }
      })(),

      // 5B. Upbit KRW 市场列表 + DAXA 警示
      (async () => {
        if (isCooling('upbit_krw')) {
          recordSource('upbit_krw', false, '冷却中', '冷却中', cooldowns.get('upbit_krw') ?? null);
          return;
        }
        try {
          const list = await fetchJson<Array<{ market?: string; market_event?: { warning?: boolean } }>>(
            'https://api.upbit.com/v1/market/all?isDetails=true',
            {},
            defaultTimeoutMs,
            signal,
          );
          for (const row of Array.isArray(list) ? list : []) {
            if (typeof row?.market !== 'string' || !row.market.startsWith('KRW-')) continue;
            const base = row.market.slice(4).trim().toUpperCase();
            if (!base) continue;
            upbitKrwMetaByBase.set(base, {
              market: row.market,
              warning: Boolean(row.market_event?.warning),
            });
          }
          upbitOk = true;
          recordSource('upbit_krw', true, `${upbitKrwMetaByBase.size} 个 KRW 市场`);
        } catch (error) {
          if (signal?.aborted) return;
          const until = handleCooldownError('upbit_krw', error, KRW_COOLDOWN_MS);
          recordSource('upbit_krw', false, 'Upbit 暂不可用', sanitizeTokenRegimeError(error), until);
        }
      })(),
    ]);

    return {
      alphaTokens,
      bnSpotPriceByBase,
      bnMonitoringAssets,
      bnTagsByBase,
      bitgetPerpsByBase,
      bithumbKrwByBase,
      bithumbUsdtKrw,
      upbitKrwMetaByBase,
      alphaListOk,
      bnSpotOk,
      bitgetOk,
      bithumbOk,
      upbitOk,
      sources: getSourceStatuses(),
    };
  }

  async function fetchUpbitTickers(
    bases: readonly string[],
    fallbackUsdtKrw: number | null = null,
    signal?: AbortSignal,
  ): Promise<Map<string, { priceUsd: number | null; volume24hUsd: number }>> {
    const out = new Map<string, { priceUsd: number | null; volume24hUsd: number }>();
    const uniqueBases = [...new Set(bases.map(b => b.trim().toUpperCase()).filter(b => b && b !== 'USDT'))];
    if (uniqueBases.length === 0 || isCooling('upbit_krw')) return out;

    const rawRows = new Map<string, { tradePriceKrw: number | null; accVolKrw: number }>();
    let usdtKrw = fallbackUsdtKrw;

    // 每次最多 50 个市场（含 KRW-USDT）
    const markets = ['KRW-USDT', ...uniqueBases.map(b => `KRW-${b}`)];
    for (let i = 0; i < markets.length; i += 50) {
      if (signal?.aborted) break;
      const chunk = markets.slice(i, i + 50);
      try {
        const rows = await fetchJson<Array<{ market?: string; trade_price?: number; acc_trade_price_24h?: number }>>(
          `https://api.upbit.com/v1/ticker?markets=${encodeURIComponent(chunk.join(','))}`,
          {},
          defaultTimeoutMs,
          signal,
        );
        for (const r of Array.isArray(rows) ? rows : []) {
          if (typeof r?.market !== 'string' || !r.market.startsWith('KRW-')) continue;
          const base = r.market.slice(4).toUpperCase();
          const px = parsePositiveNum(r.trade_price);
          const vol = parseNonNegNum(r.acc_trade_price_24h) ?? 0;
          if (base === 'USDT' && px !== null) {
            usdtKrw = px;
          } else {
            rawRows.set(base, { tradePriceKrw: px, accVolKrw: vol });
          }
        }
      } catch (error) {
        if (signal?.aborted) break;
        const until = handleCooldownError('upbit_krw', error, KRW_COOLDOWN_MS);
        recordSource('upbit_krw', false, 'Upbit 行情拉取失败', sanitizeTokenRegimeError(error), until);
        break;
      }
    }

    if (usdtKrw !== null && usdtKrw > 0) {
      for (const [base, r] of rawRows) {
        out.set(base, {
          priceUsd: r.tradePriceKrw !== null ? r.tradePriceKrw / usdtKrw : null,
          volume24hUsd: r.accVolKrw / usdtKrw,
        });
      }
    }
    return out;
  }

  async function fetchBinanceOpenInterest(
    symbol: string,
    signal?: AbortSignal,
  ): Promise<{ oiCoin: number; observedAt: number } | null> {
    if (isCooling('binance_oi')) return null;
    const contract = `${symbol.trim().toUpperCase()}USDT`;
    try {
      const data = await fetchJson<{ symbol?: string; openInterest?: string; time?: number }>(
        `https://fapi.binance.com/fapi/v1/openInterest?symbol=${encodeURIComponent(contract)}`,
        {},
        6_000,
        signal,
      );
      const oiCoin = parseNonNegNum(data?.openInterest);
      const observedAt = parsePositiveNum(data?.time) ?? now();
      if (data?.symbol !== contract || oiCoin === null) return null;
      return { oiCoin, observedAt };
    } catch (error) {
      if (signal?.aborted) return null;
      if (error instanceof AlphaHttpStatusError && (error.status === 429 || error.status === 418 || error.status === 451)) {
        setCooldown('binance_oi', error.retryAfterMs ?? 60_000);
      }
      return null;
    }
  }

  async function fetchGoPlusSecurity(
    chainNorm: string,
    contractAddress: string,
    signal?: AbortSignal,
  ): Promise<AlphaGoPlusSecurityFetchResult> {
    const target = GOPLUS_CHAIN_MAP[chainNorm];
    if (!target || !contractAddress.trim()) {
      return { ok: false, security: createUnknownAlphaSecurity(), fallbackHolders: [], error: '该链暂不在 GoPlus 覆盖范围' };
    }
    if (isCooling('goplus')) {
      recordSource('goplus', false, '冷却中', '冷却中', cooldowns.get('goplus') ?? null);
      return { ok: false, security: createUnknownAlphaSecurity(), fallbackHolders: [], error: 'GoPlus 冷却中' };
    }

    // 请求间隔 >= 600ms
    const waitMs = goplusMinIntervalMs - (now() - lastGoPlusRequestAt);
    if (waitMs > 0) {
      await waitAbortable(waitMs, signal);
    }
    lastGoPlusRequestAt = now();

    try {
      let url: string;
      const addrClean = target.kind === 'evm' ? contractAddress.trim().toLowerCase() : contractAddress.trim();
      if (target.kind === 'solana') {
        url = `https://api.gopluslabs.io/api/v1/solana/token_security?contract_addresses=${encodeURIComponent(addrClean)}`;
      } else if (target.kind === 'sui') {
        url = `https://api.gopluslabs.io/api/v1/sui/token_security?contract_addresses=${encodeURIComponent(addrClean)}`;
      } else {
        url = `https://api.gopluslabs.io/api/v1/token_security/${encodeURIComponent(target.id)}?contract_addresses=${encodeURIComponent(addrClean)}`;
      }

      const payload = await fetchJson<{ code?: number; result?: Record<string, unknown> }>(url, {}, defaultTimeoutMs, signal);
      const resultObj = isRecord(payload?.result) ? payload.result : null;
      const entry = resultObj
        ? (resultObj[addrClean] ?? resultObj[contractAddress.trim()] ?? Object.values(resultObj)[0])
        : null;
      if (!isRecord(entry)) {
        recordSource('goplus', true, '响应无该合约记录');
        return { ok: false, security: createUnknownAlphaSecurity(), fallbackHolders: [], error: 'GoPlus 未收录该合约' };
      }
      const checkedAt = now();
      const parsed = target.kind === 'solana'
        ? parseGoPlusSolanaPayload(entry, checkedAt)
        : target.kind === 'sui'
          ? parseGoPlusSuiPayload(entry, checkedAt)
          : parseGoPlusEvmPayload(entry, checkedAt);
      recordSource('goplus', true, '合约安全核验正常');
      return { ok: true, security: parsed.security, fallbackHolders: parsed.fallbackHolders, error: null };
    } catch (error) {
      if (signal?.aborted) throw error;
      const until = handleCooldownError('goplus', error, GOPLUS_COOLDOWN_MS);
      const msg = sanitizeTokenRegimeError(error);
      recordSource('goplus', false, '合约安全查询异常', msg, until);
      return { ok: false, security: createUnknownAlphaSecurity(), fallbackHolders: [], error: msg };
    }
  }

  async function fetchOkxWeb3Holders(
    chainNorm: string,
    contractAddress: string,
    signal?: AbortSignal,
  ): Promise<AlphaOkxHoldersFetchResult> {
    const cid = OKX_WEB3_CHAIN_ID[chainNorm];
    if (!cid || !contractAddress.trim()) {
      return { ok: false, supported: false, holderCount: null, holders: [], error: '该链暂不支持 OKX Web3 Top100' };
    }
    if (isCooling('okx_web3')) {
      recordSource('okx_web3', false, '冷却中', '冷却中', cooldowns.get('okx_web3') ?? null);
      return { ok: false, supported: true, holderCount: null, holders: [], error: 'OKX Web3 冷却中' };
    }
    const addr = (chainNorm === 'solana' || chainNorm === 'sui' || chainNorm === 'tron')
      ? contractAddress.trim()
      : contractAddress.trim().toLowerCase();
    const url = `https://web3.okx.com/priapi/v1/dx/market/v2/holders/ranking-list?chainId=${encodeURIComponent(cid)}&tokenAddress=${encodeURIComponent(addr)}&t=${now()}`;

    try {
      const payload = await fetchJson<{ code?: number; data?: Record<string, unknown> }>(url, {}, defaultTimeoutMs, signal);
      if (payload?.code !== 0 || !isRecord(payload.data)) {
        throw new Error(`OKX Web3 返回 code=${payload?.code ?? 'unknown'}`);
      }
      const list = Array.isArray(payload.data.holderRankingList) ? payload.data.holderRankingList : [];
      const summary = isRecord(payload.data.summaryVO)
        ? payload.data.summaryVO
        : isRecord(payload.data.summary)
          ? payload.data.summary
          : null;
      const holderCount = parseNonNegNum(summary?.totalHolderAmount);

      const holders: AlphaRawHolderInput[] = [];
      for (const item of list) {
        if (!isRecord(item)) continue;
        const wa = typeof item.holderWalletAddress === 'string' ? item.holderWalletAddress.trim() : '';
        const pct = parseNonNegNum(item.holdAmountPercentage);
        if (!wa || pct === null) continue;
        const { label, tags } = extractOkxLabelAndTags(item);
        const fundingSource = typeof item.fundingSourceAddressShowName === 'string' && item.fundingSourceAddressShowName.trim()
          ? item.fundingSourceAddressShowName.trim()
          : null;
        const fundingSourceAddress = typeof item.fundingSourceAddress === 'string' && item.fundingSourceAddress.trim()
          ? item.fundingSourceAddress.trim()
          : typeof item.fundSourceAddress === 'string' && item.fundSourceAddress.trim()
            ? item.fundSourceAddress.trim()
            : null;
        const createTimeMs = parseTimestampMs(item.createTime ?? item.firstTxTime ?? item.holdStartTime);

        holders.push({
          address: wa,
          pct,
          amount: parseNonNegNum(item.holdAmount),
          label,
          tags,
          fundingSource,
          fundingSourceAddress,
          createTimeMs,
        });
      }
      recordSource('okx_web3', true, `返回 ${holders.length} 条持仓记录`);
      return { ok: true, supported: true, holderCount, holders, error: null };
    } catch (error) {
      if (signal?.aborted) throw error;
      const until = handleCooldownError('okx_web3', error, OKX_WEB3_COOLDOWN_MS);
      const msg = sanitizeTokenRegimeError(error);
      recordSource('okx_web3', false, 'OKX Web3 Top100 异常', msg, until);
      return { ok: false, supported: true, holderCount: null, holders: [], error: msg };
    }
  }

  async function rpcBatchPost(
    chainId: TokenRegimeChainId,
    batchPayload: ReadonlyArray<{ jsonrpc: '2.0'; id: number; method: string; params: unknown[] }>,
    budgetEnd: number,
    parentSignal?: AbortSignal,
  ): Promise<{ responses: Array<{ id?: number; result?: unknown; error?: { code?: number; message?: string } }>; endpointLabel: string }> {
    const urls = rpcPools[chainId];
    if (!urls || urls.length === 0) throw new Error(`链 ${chainId} 无可用 RPC 节点`);
    const startIdx = rpcCursor.get(chainId) ?? 0;
    let lastErr: unknown = null;

    for (let offset = 0; offset < urls.length; offset++) {
      parentSignal?.throwIfAborted();
      const remaining = budgetEnd - now();
      if (remaining <= 500) break;
      const idx = (startIdx + offset) % urls.length;
      const url = urls[idx]!;
      const cdKey = `rpc:${chainId}:${url}`;
      if (isCooling(cdKey)) continue;

      const label = rpcEndpointLabel(url);
      try {
        const res = await fetchJson<unknown>(
          url,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(batchPayload),
          },
          Math.min(RPC_NODE_TIMEOUT_MS, remaining),
          parentSignal,
        );
        if (!Array.isArray(res)) {
          throw new Error('RPC 批量响应非数组');
        }
        const parsed: Array<{ id?: number; result?: unknown; error?: { code?: number; message?: string } }> = [];
        for (const item of res) {
          if (isRecord(item)) {
            const errObj = isRecord(item.error)
              ? {
                  code: typeof item.error.code === 'number' ? item.error.code : undefined,
                  message: typeof item.error.message === 'string' ? item.error.message : undefined,
                }
              : undefined;
            parsed.push({
              id: typeof item.id === 'number' ? item.id : undefined,
              result: item.result,
              error: errObj,
            });
          }
        }
        if (parsed.length === 0 || parsed.every(p => p.error !== undefined || p.result === undefined)) {
          throw new Error(parsed[0]?.error?.message || 'RPC 批量返回全部异常');
        }
        rpcCursor.set(chainId, idx);
        return { responses: parsed, endpointLabel: label };
      } catch (error) {
        parentSignal?.throwIfAborted();
        lastErr = error;
        setCooldown(cdKey, RPC_NODE_COOLDOWN_MS);
      }
    }
    throw new Error(sanitizeTokenRegimeError(lastErr, `链 ${chainId} 公共 RPC 批量查询失败`));
  }

  async function fetchEvmAddressProfiles(
    chainId: TokenRegimeChainId,
    addresses: readonly string[],
    signal?: AbortSignal,
  ): Promise<AlphaEvmProfilesFetchResult> {
    const cleanAddrs: string[] = [];
    const seen = new Set<string>();
    for (const raw of addresses) {
      if (!isValidEvmAddress(raw)) continue;
      const norm = normalizeEvmAddress(raw);
      if (seen.has(norm)) continue;
      seen.add(norm);
      cleanAddrs.push(norm);
      if (cleanAddrs.length >= MAX_RPC_ADDRESSES) break;
    }

    const profiles = new Map<string, AlphaEvmAddressProfile>();
    if (cleanAddrs.length === 0) {
      return { ok: true, profiles, endpointLabel: null, error: null };
    }

    const budgetEnd = now() + RPC_TOTAL_BUDGET_MS;
    let endpointLabel: string | null = null;
    try {
      // 最多 15 个地址拆分为 <= 2 次 HTTP POST（8 + 7）
      for (let start = 0; start < cleanAddrs.length; start += RPC_BATCH_CHUNK_SIZE) {
        const chunk = cleanAddrs.slice(start, start + RPC_BATCH_CHUNK_SIZE);
        const batch: Array<{ jsonrpc: '2.0'; id: number; method: string; params: unknown[] }> = [];
        for (let i = 0; i < chunk.length; i++) {
          const addr = chunk[i]!;
          batch.push({ jsonrpc: '2.0', id: i * 2, method: 'eth_getCode', params: [addr, 'latest'] });
          batch.push({ jsonrpc: '2.0', id: i * 2 + 1, method: 'eth_getTransactionCount', params: [addr, 'latest'] });
        }
        const { responses, endpointLabel: label } = await rpcBatchPost(chainId, batch, budgetEnd, signal);
        endpointLabel = label;
        const byId = new Map<number, unknown>();
        for (const r of responses) {
          if (typeof r.id === 'number' && !r.error && r.result !== undefined) {
            byId.set(r.id, r.result);
          }
        }
        for (let i = 0; i < chunk.length; i++) {
          const addr = chunk[i]!;
          const codeRes = byId.get(i * 2);
          const nonceRes = byId.get(i * 2 + 1);
          if (typeof codeRes !== 'string' || typeof nonceRes !== 'string') continue;
          const codeHex = codeRes.trim().toLowerCase();
          if (!/^0x[0-9a-f]*$/.test(codeHex)) continue;
          const isContract = codeHex.length > 2 && codeHex.replace(/^0x0*/, '').length > 0;
          const nonce = Number.parseInt(nonceRes.trim(), 16);
          if (!Number.isSafeInteger(nonce) || nonce < 0) continue;
          profiles.set(addr, { isContract, nonce });
        }
      }
      const ok = profiles.size > 0;
      recordSource('evm_rpc', ok, ok ? `链 ${chainId} 已实证 ${profiles.size} 地址 (${endpointLabel ?? 'rpc'})` : 'RPC 未返回有效档案');
      return { ok, profiles, endpointLabel, error: ok ? null : 'RPC 未返回有效档案' };
    } catch (error) {
      if (signal?.aborted) throw error;
      const msg = sanitizeTokenRegimeError(error);
      recordSource('evm_rpc', false, `链 ${chainId} 批量 RPC 降级`, msg, now() + RPC_NODE_COOLDOWN_MS);
      return { ok: false, profiles, endpointLabel, error: msg };
    }
  }

  async function fetchSingleVenueDailyKline(
    venue: 'bn_fut' | 'bitget_spot' | 'gate_spot' | 'gate_fut' | 'bybit_lin',
    symbol: string,
    signal?: AbortSignal,
  ): Promise<AlphaControlCycle | null> {
    const cdKey = `kline:${venue}`;
    if (isCooling(cdKey)) return null;
    const sym = symbol.trim().toUpperCase();

    try {
      const candles: AlphaDailyCandle[] = [];
      let sourceLabel: string;

      if (venue === 'bn_fut') {
        sourceLabel = 'Binance-Perp';
        const rows = await fetchJson<unknown[]>(
          `https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(`${sym}USDT`)}&interval=1d&limit=500`,
          {},
          defaultTimeoutMs,
          signal,
        );
        for (const r of Array.isArray(rows) ? rows : []) {
          if (!Array.isArray(r) || r.length < 8) continue;
          const tsMs = parsePositiveNum(r[0]);
          const open = parsePositiveNum(r[1]);
          const high = parsePositiveNum(r[2]);
          const low = parsePositiveNum(r[3]);
          const close = parsePositiveNum(r[4]);
          const quoteVolume = parseNonNegNum(r[7]) ?? 0;
          if (tsMs && open && high && low && close) {
            candles.push({ tsMs, open, high, low, close, quoteVolume });
          }
        }
      } else if (venue === 'bitget_spot') {
        sourceLabel = 'Bitget-Spot';
        const resp = await fetchJson<{ data?: unknown[] }>(
          `https://api.bitget.com/api/v2/spot/market/candles?symbol=${encodeURIComponent(`${sym}USDT`)}&granularity=1day&limit=500`,
          {},
          defaultTimeoutMs,
          signal,
        );
        for (const r of Array.isArray(resp?.data) ? resp.data : []) {
          if (!Array.isArray(r) || r.length < 6) continue;
          const tsMs = parsePositiveNum(r[0]);
          const open = parsePositiveNum(r[1]);
          const high = parsePositiveNum(r[2]);
          const low = parsePositiveNum(r[3]);
          const close = parsePositiveNum(r[4]);
          const quoteVolume = parseNonNegNum(r[7]) ?? parseNonNegNum(r[6]) ?? 0;
          if (tsMs && open && high && low && close) {
            candles.push({ tsMs, open, high, low, close, quoteVolume });
          }
        }
      } else if (venue === 'gate_spot') {
        sourceLabel = 'Gate-Spot';
        const rows = await fetchJson<unknown[]>(
          `https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=${encodeURIComponent(`${sym}_USDT`)}&interval=1d&limit=500`,
          {},
          defaultTimeoutMs,
          signal,
        );
        for (const r of Array.isArray(rows) ? rows : []) {
          if (!Array.isArray(r) || r.length < 6) continue;
          const sec = parsePositiveNum(r[0]);
          const quoteVolume = parseNonNegNum(r[1]) ?? 0;
          const close = parsePositiveNum(r[2]);
          const high = parsePositiveNum(r[3]);
          const low = parsePositiveNum(r[4]);
          const open = parsePositiveNum(r[5]);
          if (sec && open && high && low && close) {
            candles.push({ tsMs: sec * 1_000, open, high, low, close, quoteVolume });
          }
        }
      } else if (venue === 'gate_fut') {
        sourceLabel = 'Gate-Perp';
        const rows = await fetchJson<Array<{ t?: number; o?: string; h?: string; l?: string; c?: string; sum?: string }>>(
          `https://api.gateio.ws/api/v4/futures/usdt/candlesticks?contract=${encodeURIComponent(`${sym}_USDT`)}&interval=1d&limit=500`,
          {},
          defaultTimeoutMs,
          signal,
        );
        for (const r of Array.isArray(rows) ? rows : []) {
          const sec = parsePositiveNum(r?.t);
          const open = parsePositiveNum(r?.o);
          const high = parsePositiveNum(r?.h);
          const low = parsePositiveNum(r?.l);
          const close = parsePositiveNum(r?.c);
          const quoteVolume = parseNonNegNum(r?.sum) ?? 0;
          if (sec && open && high && low && close) {
            candles.push({ tsMs: sec * 1_000, open, high, low, close, quoteVolume });
          }
        }
      } else {
        sourceLabel = 'Bybit-Perp';
        const resp = await fetchJson<{ result?: { list?: unknown[] } }>(
          `https://api.bybit.com/v5/market/kline?category=linear&symbol=${encodeURIComponent(`${sym}USDT`)}&interval=D&limit=500`,
          {},
          defaultTimeoutMs,
          signal,
        );
        for (const r of Array.isArray(resp?.result?.list) ? resp.result.list : []) {
          if (!Array.isArray(r) || r.length < 7) continue;
          const tsMs = parsePositiveNum(r[0]);
          const open = parsePositiveNum(r[1]);
          const high = parsePositiveNum(r[2]);
          const low = parsePositiveNum(r[3]);
          const close = parsePositiveNum(r[4]);
          const quoteVolume = parseNonNegNum(r[6]) ?? 0;
          if (tsMs && open && high && low && close) {
            candles.push({ tsMs, open, high, low, close, quoteVolume });
          }
        }
      }

      const analyzed = analyzeDailyWashoutAndGraveyard(candles, sourceLabel);
      if (analyzed) {
        recordSource('daily_klines', true, `${sourceLabel} ${analyzed.days}d 日线`);
      }
      return analyzed;
    } catch (error) {
      if (signal?.aborted) throw error;
      // 400/404 通常表示该所无此交易对，绝不触发整所冷却
      if (error instanceof AlphaHttpStatusError) {
        if (error.status === 429 || error.status === 418 || error.status === 451 || error.status >= 500) {
          const until = setCooldown(cdKey, error.retryAfterMs ?? KLINE_COOLDOWN_MS);
          recordSource('daily_klines', false, `${venue} 日线冷却`, sanitizeTokenRegimeError(error), until);
        }
      } else {
        const until = setCooldown(cdKey, 30_000);
        recordSource('daily_klines', false, `${venue} 日线网络异常`, sanitizeTokenRegimeError(error), until);
      }
      return null;
    }
  }

  async function fetchDailyKlines(params: {
    symbol: string;
    hasBinancePerp?: boolean;
    hasBitget?: boolean;
    hasGate?: boolean;
    hasBybit?: boolean;
    preferFullHistory?: boolean;
    minExpectedDays?: number;
    signal?: AbortSignal;
  }): Promise<AlphaControlCycle | null> {
    const sym = params.symbol.trim().toUpperCase();
    if (!sym) return null;

    // 严格有界：优先选择已知上线的交易所日线源，最多尝试 2 条非冷却来源；老币洗盘第 1 槽优先现货覆盖早期首浪，第 2 槽优先 BN 永续兜底避免两槽均耗在无现货对上
    const order: Array<'bn_fut' | 'bitget_spot' | 'gate_spot' | 'gate_fut' | 'bybit_lin'> = [];
    if (params.preferFullHistory) {
      if (params.hasBitget) order.push('bitget_spot');
      else if (params.hasGate) order.push('gate_spot');
      if (params.hasBinancePerp) order.push('bn_fut');
      if (params.hasGate) order.push('gate_spot');
      if (params.hasBybit) order.push('bybit_lin');
      if (params.hasGate) order.push('gate_fut');
    } else {
      if (params.hasBinancePerp) order.push('bn_fut');
      if (params.hasBitget) order.push('bitget_spot');
      if (params.hasGate) order.push('gate_spot', 'gate_fut');
      if (params.hasBybit) order.push('bybit_lin');
    }
    order.push('bitget_spot', 'gate_spot');

    const deduped = [...new Set(order)].filter(v => !isCooling(`kline:${v}`)).slice(0, 2);
    const minNeededDays = typeof params.minExpectedDays === 'number' && Number.isFinite(params.minExpectedDays)
      ? Math.min(params.minExpectedDays * 0.85, 360)
      : 0;
    let best: AlphaControlCycle | null = null;
    for (const venue of deduped) {
      if (params.signal?.aborted) return best;
      const res = await fetchSingleVenueDailyKline(venue, sym, params.signal);
      if (res) {
        if (!best || res.days > best.days) best = res;
        if (!params.preferFullHistory || minNeededDays <= 0 || res.days >= minNeededDays) {
          return best;
        }
      }
    }
    return best;
  }

  function getSourceStatuses(): SourceHealthItem[] {
    const at = now();
    const out: SourceHealthItem[] = [];
    for (const item of sourceStates.values()) {
      const cooling = item.cooldownUntil !== null && item.cooldownUntil > at;
      out.push({
        ...item,
        cooldownUntil: cooling ? item.cooldownUntil : null,
      });
    }
    return out.sort((a, b) => a.key.localeCompare(b.key));
  }

  function getCooldownSnapshot(): Record<string, number> {
    const at = now();
    const out: Record<string, number> = {};
    for (const [k, until] of cooldowns) {
      if (until > at) out[k] = until;
    }
    return out;
  }

  async function close(): Promise<void> {
    await ownedPool?.close();
  }

  return {
    fetchDiscoveryBulk,
    fetchUpbitTickers,
    fetchBinanceOpenInterest,
    fetchGoPlusSecurity,
    fetchOkxWeb3Holders,
    fetchEvmAddressProfiles,
    fetchDailyKlines,
    getSourceStatuses,
    getCooldownSnapshot,
    close,
  };
}

/** 零外网静默替身客户端：当单元测试向 feed 注入自定义 clients 未显式传 alphaClients 时启用，确保 0 外网请求。 */
export function createSilentAlphaControlClients(): AlphaControlClients {
  return {
    async fetchDiscoveryBulk() {
      return {
        alphaTokens: [],
        bnSpotPriceByBase: new Map(),
        bnMonitoringAssets: new Set(),
        bnTagsByBase: new Map(),
        bitgetPerpsByBase: new Map(),
        bithumbKrwByBase: new Map(),
        bithumbUsdtKrw: null,
        upbitKrwMetaByBase: new Map(),
        alphaListOk: false,
        bnSpotOk: false,
        bitgetOk: false,
        bithumbOk: false,
        upbitOk: false,
        sources: [],
      };
    },
    async fetchUpbitTickers() {
      return new Map();
    },
    async fetchBinanceOpenInterest() {
      return null;
    },
    async fetchGoPlusSecurity() {
      return { ok: false, security: createUnknownAlphaSecurity(), fallbackHolders: [], error: null };
    },
    async fetchOkxWeb3Holders() {
      return { ok: false, supported: false, holderCount: null, holders: [], error: null };
    },
    async fetchEvmAddressProfiles() {
      return { ok: false, profiles: new Map(), endpointLabel: null, error: null };
    },
    async fetchDailyKlines() {
      return null;
    },
    getSourceStatuses() {
      return [];
    },
    getCooldownSnapshot() {
      return {};
    },
    async close() { /* noop */ },
  };
}
