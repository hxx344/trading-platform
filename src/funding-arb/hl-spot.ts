// 策略 5A：HyperCore 原生现货腿（hl-spot，0% 资金费率）与 L1 节点质押腿（hl-staked，HYPE 叠加 ~2.25% 质押年化）适配器。
// 零 node:* 依赖：支持离线替身/单测直接注入，亦支持解析 Hyperliquid 公开 `spotMetaAndAssetCtxs` 与 `l2Book` 响应。
import { anySignal } from '../any-signal.mjs';
import { readJsonResponse } from '../vendor/response.mjs';
import { computeBookSpreadBps } from '../var-screener/external-funding.ts';
import type { FundingArbVenueLeg } from './types.ts';

export const HYPERCORE_INFO_URL = 'https://api.hyperliquid.xyz/info';
/** HyperCore Spot 普通账户公开 Tier-0 Taker 费率：0.07% = 7.0 bps（可通过 quote.takerFeeBps 覆盖）。 */
export const DEFAULT_HL_SPOT_TAKER_FEE_BPS = 7;
/** HYPE L1 节点质押默认年化收益率（2.25%）。 */
export const DEFAULT_STAKED_HYPE_APR_PCT = 2.25;

const MAX_HL_SPOT_BYTES = 4_000_000;
const HL_SPOT_TIMEOUT_MS = 10_000;
const HOUR_MS = 3_600_000;

/**
 * 已核实的 HyperCore 1:1 现货标的映射（严禁将未核实的同名长尾 Meme 现货与 CEX 永续盲配，遵守 D1 身份隔离）。
 * Unit 跨链原生包装现货（UBTC/UETH/USOL）与 HyperCore 原生现货（HYPE/PURR）严格按 1:1 映射。
 */
const VERIFIED_HYPERCORE_SPOT_MAP: Readonly<Record<string, {
  canonicalSymbol: string;
  spotToken: string;
  supportsStaking: boolean;
}>> = Object.freeze({
  HYPE: { canonicalSymbol: 'HYPE', spotToken: 'HYPE', supportsStaking: true },
  BTC: { canonicalSymbol: 'BTC', spotToken: 'UBTC', supportsStaking: false },
  UBTC: { canonicalSymbol: 'BTC', spotToken: 'UBTC', supportsStaking: false },
  ETH: { canonicalSymbol: 'ETH', spotToken: 'UETH', supportsStaking: false },
  UETH: { canonicalSymbol: 'ETH', spotToken: 'UETH', supportsStaking: false },
  SOL: { canonicalSymbol: 'SOL', spotToken: 'USOL', supportsStaking: false },
  USOL: { canonicalSymbol: 'SOL', spotToken: 'USOL', supportsStaking: false },
  PURR: { canonicalSymbol: 'PURR', spotToken: 'PURR', supportsStaking: false },
});

export const SUPPORTED_HL_SPOT_TOKENS = ['HYPE', 'UBTC', 'UETH', 'USOL', 'PURR'] as const;

export interface ResolvedHyperCoreSpotAsset {
  assetKey: string;
  symbol: string;
  spotToken: string;
  contractSymbol: string;
  supportsStaking: boolean;
}

export function resolveHyperCoreSpotAsset(rawSymbolOrPair: string): ResolvedHyperCoreSpotAsset | null {
  const cleaned = String(rawSymbolOrPair ?? '')
    .trim()
    .toUpperCase()
    .replace(/[-_/]USDC$/, '');
  if (!cleaned) return null;
  const hit = VERIFIED_HYPERCORE_SPOT_MAP[cleaned];
  if (!hit) return null;
  return {
    assetKey: `crypto:${hit.canonicalSymbol}`,
    symbol: hit.canonicalSymbol,
    spotToken: hit.spotToken,
    contractSymbol: `${hit.spotToken}/USDC`,
    supportsStaking: hit.supportsStaking,
  };
}

export interface HlSpotQuoteInput {
  /** 现货代币或基础币符号（如 `HYPE`、`UBTC`/`BTC`、`UETH`/`ETH`、`USOL`/`SOL`、`PURR`）。 */
  symbol: string;
  /** HyperCore 现货交易对标识（如 `HYPE/USDC`、`@107`）；缺省自动规范为 `<spotToken>/USDC`。 */
  pairSymbol?: string | null;
  bid?: number | null;
  ask?: number | null;
  mark?: number | null;
  updatedAt: number;
  bidAskAt?: number | null;
  takerFeeBps?: number | null;
  volume24hUsd?: number | null;
  /** 单条报价可选覆盖 HYPE 节点质押年化百分比（如 2.25 表示 2.25%）；未传时采用全局 `stakedHypeAprPct`。 */
  stakedAprPct?: number | null;
}

export interface HlSpotL2Level {
  px?: string | number;
  sz?: string | number;
}

export interface HlSpotL2BookPayload {
  coin?: string;
  time?: number;
  levels?: readonly [readonly HlSpotL2Level[], readonly HlSpotL2Level[]];
}

const asObj = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

function positiveNum(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

function nonNegNum(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

/**
 * 解析 Hyperliquid 公开 `{ type: "spotMetaAndAssetCtxs" }` 与可选 `l2Book` 盘口映射，
 * 提取已核实的 USDC 计价 HyperCore 现货腿报价。
 */
export function parseHlSpotMetaAndBooks(
  spotMetaAndCtxs: unknown,
  booksByCoin: ReadonlyMap<string, HlSpotL2BookPayload> | Readonly<Record<string, HlSpotL2BookPayload>> | null | undefined,
  receivedAt: number,
): HlSpotQuoteInput[] {
  if (!Array.isArray(spotMetaAndCtxs) || spotMetaAndCtxs.length < 2) {
    throw new Error('Hyperliquid spotMetaAndAssetCtxs 格式无效');
  }
  const meta = asObj(spotMetaAndCtxs[0]);
  const ctxs = Array.isArray(spotMetaAndCtxs[1]) ? spotMetaAndCtxs[1] : null;
  if (!meta || !Array.isArray(meta.tokens) || !Array.isArray(meta.universe) || !ctxs) {
    throw new Error('Hyperliquid spotMetaAndAssetCtxs 缺少 tokens 或 universe');
  }

  const tokenNameByIndex = new Map<number, string>();
  for (const rawTok of meta.tokens) {
    const tok = asObj(rawTok);
    if (!tok || typeof tok.index !== 'number' || !Number.isSafeInteger(tok.index) || typeof tok.name !== 'string') continue;
    tokenNameByIndex.set(tok.index, tok.name.trim().toUpperCase());
  }
  // 校验 token 0 为 USDC 计价抵押资产
  const quoteZero = tokenNameByIndex.get(0);
  if (quoteZero !== undefined && quoteZero !== 'USDC') {
    throw new Error(`Hyperliquid Spot token 0 不是 USDC（实为 ${quoteZero}）`);
  }

  const ctxByCoin = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < ctxs.length; i++) {
    const c = asObj(ctxs[i]);
    if (!c) continue;
    if (typeof c.coin === 'string' && c.coin.trim()) {
      ctxByCoin.set(c.coin.trim(), c);
    }
    const u = asObj(meta.universe[i]);
    if (u && typeof u.name === 'string' && !ctxByCoin.has(u.name)) {
      ctxByCoin.set(u.name, c);
    }
  }

  const lookupBook = (key: string): HlSpotL2BookPayload | undefined => {
    if (!booksByCoin) return undefined;
    if (booksByCoin instanceof Map) return booksByCoin.get(key);
    return (booksByCoin as Readonly<Record<string, HlSpotL2BookPayload>>)[key];
  };

  const bestByCanonical = new Map<string, { canonical: boolean; volume: number; quote: HlSpotQuoteInput }>();

  for (const rawPair of meta.universe) {
    const pair = asObj(rawPair);
    if (!pair || typeof pair.name !== 'string' || !Array.isArray(pair.tokens) || pair.tokens.length !== 2) continue;
    if (pair.tokens[1] !== 0) continue; // 仅接纳对 USDC (token 0) 的现货交易对
    const baseTokenIdx = pair.tokens[0];
    if (typeof baseTokenIdx !== 'number' || !Number.isSafeInteger(baseTokenIdx)) continue;
    const tokenName = tokenNameByIndex.get(baseTokenIdx);
    if (!tokenName) continue;
    const resolved = resolveHyperCoreSpotAsset(tokenName);
    if (!resolved) continue;

    const ctx = ctxByCoin.get(pair.name);
    const mark = positiveNum(ctx?.midPx) ?? positiveNum(ctx?.markPx);
    const volume24hUsd = nonNegNum(ctx?.dayNtlVlm);
    const book = lookupBook(pair.name) ?? lookupBook(resolved.contractSymbol) ?? lookupBook(resolved.spotToken);
    const topBid = Array.isArray(book?.levels?.[0]) && book!.levels![0].length > 0 && positiveNum(book!.levels![0][0]?.sz) !== null
      ? positiveNum(book!.levels![0][0]?.px)
      : null;
    const topAsk = Array.isArray(book?.levels?.[1]) && book!.levels![1].length > 0 && positiveNum(book!.levels![1][0]?.sz) !== null
      ? positiveNum(book!.levels![1][0]?.px)
      : null;
    const validBook = topBid !== null && topAsk !== null && topAsk >= topBid;
    const bookTime = typeof book?.time === 'number' && Number.isFinite(book.time) && book.time > 0 ? book.time : receivedAt;
    if (!validBook && mark === null) continue;

    const candidate: HlSpotQuoteInput = {
      symbol: resolved.spotToken,
      pairSymbol: resolved.contractSymbol,
      bid: validBook ? topBid : null,
      ask: validBook ? topAsk : null,
      mark: mark ?? (validBook ? (topBid! + topAsk!) / 2 : null),
      updatedAt: receivedAt,
      bidAskAt: validBook ? bookTime : null,
      takerFeeBps: DEFAULT_HL_SPOT_TAKER_FEE_BPS,
      volume24hUsd,
    };
    const isCanonical = pair.isCanonical === true;
    const vol = volume24hUsd ?? 0;
    const prev = bestByCanonical.get(resolved.symbol);
    if (!prev || (isCanonical && !prev.canonical) || (isCanonical === prev.canonical && vol > prev.volume)) {
      bestByCanonical.set(resolved.symbol, { canonical: isCanonical, volume: vol, quote: candidate });
    }
  }

  return [...bestByCanonical.values()].map(entry => entry.quote);
}

/**
 * 按需有界拉取 HyperCore Spot 公开 `spotMetaAndAssetCtxs` 与核心标的 `l2Book` 盘口（带显式超时与字节上限保护）。
 */
export async function fetchHlSpotQuotes(options: {
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  infoUrl?: string;
  now?: () => number;
  signal?: AbortSignal;
  includeBooks?: boolean;
} = {}): Promise<HlSpotQuoteInput[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const infoUrl = options.infoUrl ?? HYPERCORE_INFO_URL;
  const receivedAt = (options.now ?? Date.now)();
  const reqSignal = anySignal([options.signal], HL_SPOT_TIMEOUT_MS);

  const metaRes = await fetchImpl(infoUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'spotMetaAndAssetCtxs' }),
    signal: reqSignal,
  });
  if (!metaRes.ok) throw new Error(`Hyperliquid spotMetaAndAssetCtxs 请求失败 (${metaRes.status})`);
  const metaJson = await readJsonResponse(metaRes, { maxBytes: MAX_HL_SPOT_BYTES, signal: reqSignal });

  const books = new Map<string, HlSpotL2BookPayload>();
  if (options.includeBooks !== false && Array.isArray(metaJson) && Array.isArray(metaJson[0]?.universe) && Array.isArray(metaJson[0]?.tokens)) {
    const tokenMap = new Map<number, string>();
    for (const t of metaJson[0].tokens) {
      if (t && typeof t.index === 'number' && typeof t.name === 'string') {
        tokenMap.set(t.index, t.name.trim().toUpperCase());
      }
    }
    const coinNames: string[] = [];
    for (const u of metaJson[0].universe) {
      if (!u || typeof u.name !== 'string' || !Array.isArray(u.tokens) || u.tokens[1] !== 0) continue;
      const tokName = tokenMap.get(u.tokens[0]);
      if (tokName && resolveHyperCoreSpotAsset(tokName)) {
        coinNames.push(u.name);
      }
    }
    await Promise.all(coinNames.slice(0, 8).map(async coin => {
      try {
        const bSig = anySignal([options.signal], HL_SPOT_TIMEOUT_MS);
        const res = await fetchImpl(infoUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'l2Book', coin }),
          signal: bSig,
        });
        if (!res.ok) return;
        const bookData = await readJsonResponse(res, { maxBytes: 262_144, signal: bSig }) as HlSpotL2BookPayload;
        if (bookData && Array.isArray(bookData.levels)) {
          books.set(coin, bookData);
        }
      } catch {
        // 单币盘口超时不阻断其余现货报价（优雅降级保留 markPx）
      }
    }));
  }

  return parseHlSpotMetaAndBooks(metaJson, books, receivedAt);
}

export function nextHourlyBoundaryAfter(now: number): number {
  return (Math.floor(now / HOUR_MS) + 1) * HOUR_MS;
}

/**
 * 将 HL Spot 输入报价转换为 `hl-spot`（0% 费率）与 `hl-staked`（HYPE 叠加质押年化）合成多头腿。
 */
export function buildSyntheticHlSpotLegs(
  quotes: readonly HlSpotQuoteInput[],
  now: number,
  stakedHypeAprPct: number = DEFAULT_STAKED_HYPE_APR_PCT,
  isFresh: (ts: number | null | undefined, now: number, maxAgeMs: number) => boolean,
  fundingStaleMs: number,
  bookStaleMs: number,
): { spotLegs: Map<string, FundingArbVenueLeg>; stakedLegs: Map<string, FundingArbVenueLeg>; updatedAt: number | null } {
  const spotLegs = new Map<string, FundingArbVenueLeg>();
  const stakedLegs = new Map<string, FundingArbVenueLeg>();
  let updatedAt: number | null = null;

  for (const item of quotes) {
    const resolved = resolveHyperCoreSpotAsset(item.symbol);
    if (!resolved) continue;
    if (!isFresh(item.updatedAt, now, fundingStaleMs)) continue;
    const nextAt = Math.min(item.updatedAt, now) + HOUR_MS;

    const bookAtRaw = item.bidAskAt ?? item.updatedAt;
    const bookFresh = isFresh(bookAtRaw, now, bookStaleMs);
    const bid = bookFresh ? positiveNum(item.bid) : null;
    const ask = bookFresh ? positiveNum(item.ask) : null;
    const validBook = bid !== null && ask !== null && ask >= bid;
    const spreadBps = validBook ? computeBookSpreadBps(bid, ask) : null;
    const mark = positiveNum(item.mark) ?? (validBook ? (bid! + ask!) / 2 : null);
    const feeBps = typeof item.takerFeeBps === 'number' && Number.isFinite(item.takerFeeBps) && item.takerFeeBps >= 0
      ? Math.round(item.takerFeeBps * 100) / 100
      : DEFAULT_HL_SPOT_TAKER_FEE_BPS;
    const contractSymbol = item.pairSymbol?.trim() || resolved.contractSymbol;

    const spotLeg: FundingArbVenueLeg = {
      assetKey: resolved.assetKey,
      symbol: resolved.symbol,
      category: 'crypto',
      venue: 'hl-spot',
      contractSymbol,
      quoteCurrency: 'USDC',
      monitorBase: null,
      historyIdentity: `hl-spot:${contractSymbol}`,
      listedAt: null,
      annualized: 0,
      rate: 0,
      intervalHours: 1,
      nextFundingAt: nextAt,
      fundingAt: item.updatedAt,
      bid: validBook ? bid : null,
      ask: validBook ? ask : null,
      mark,
      bidAskAt: validBook ? bookAtRaw : null,
      spreadAt: validBook ? bookAtRaw : null,
      markAt: mark !== null ? item.updatedAt : null,
      spreadBps,
      spread1kBps: null,
      spread100kBps: null,
      varQuotes: null,
      takerFeeBps: feeBps,
      marketStatus: 'open',
      volume24hUsd: nonNegNum(item.volume24hUsd),
      openInterestUsd: null,
      scaled: false,
    };
    spotLegs.set(resolved.assetKey, spotLeg);
    if (updatedAt === null || item.updatedAt > updatedAt) updatedAt = item.updatedAt;

    if (resolved.supportsStaking) {
      const aprPct = typeof item.stakedAprPct === 'number' && Number.isFinite(item.stakedAprPct) && item.stakedAprPct >= 0
        ? item.stakedAprPct
        : stakedHypeAprPct;
      const clampedAprDec = Math.max(0, Math.min(0.5, aprPct / 100));
      // 负费率在 fundingArb 口径下代表多头收息：netAnn = shortAnn - (-stakedApr) = shortAnn + stakedApr
      const effectiveLongAnn = clampedAprDec === 0 ? 0 : -Math.round(clampedAprDec * 1_000_000) / 1_000_000;
      const stakedContract = `staked-${resolved.spotToken}/USDC`;
      const stakedLeg: FundingArbVenueLeg = {
        ...spotLeg,
        venue: 'hl-staked',
        contractSymbol: stakedContract,
        historyIdentity: `hl-staked:${stakedContract}`,
        annualized: effectiveLongAnn,
        rate: effectiveLongAnn / 8760,
      };
      stakedLegs.set(resolved.assetKey, stakedLeg);
    }
  }

  return { spotLegs, stakedLegs, updatedAt };
}
