// 币种阶段与见顶见底研判（tokenRegime）前端无 DOM 纯函数（docs/token-regime.md）。
// 供 TokenRegimePage、TokenRegimeAlertsPanel 与 Node 单测 web/test/token-regime-form.test.mjs 共用。
import {
  DEFAULT_TOKEN_REGIME_ALERT_CONFIG,
  parseTokenRegimeAlertConfig,
  TOKEN_REGIME_ALERT_BOUNDS,
  type TokenRegimeAlertConfig,
  type TokenRegimeAlertDelivered,
  type TokenRegimeAlertKind,
  type TokenRegimeAlertSeverity,
  type TokenRegimeAlertsView,
} from '../../../src/token-regime/alerts.ts';
import {
  ADDRESS_TAG_LABELS,
  isSupportedChainId,
  isValidAddressTagType,
  isValidEvmAddress,
  isValidSymbol,
  isValidUnlockCategory,
  normalizeEvmAddress,
  normalizeSymbol,
  TOKEN_REGIME_CHAIN_META,
  UNLOCK_CATEGORY_LABELS,
  validBlockscoutUrl,
  type AddressTagType,
  type TokenRegimeChainId,
  type UnlockCategory,
} from '../../../src/token-regime/contracts.ts';
import {
  REGIME_PHASE_META,
  type DetailTimeRange,
  type OnchainTransferRecord,
  type PerpHistoryInterval,
  type RadarRowView,
  type RadarTag,
  type TokenChainBinding,
  type TokenRegimeDetailView,
  type TokenRegimePhase,
  type TokenRegimeStateView,
} from '../../../src/token-regime/types.ts';

export const TOKEN_REGIME_STATE_PATH = '/api/token-regime/state';
export const TOKEN_REGIME_DETAIL_PATH = '/api/token-regime/detail';
export const TOKEN_REGIME_SEARCH_PATH = '/api/token-regime/search';
export const TOKEN_REGIME_REFRESH_PATH = '/api/token-regime/refresh';
export const TOKEN_REGIME_SAMPLING_PATH = '/api/token-regime/sampling';
export const TOKEN_REGIME_WATCHLIST_SAVE_PATH = '/api/token-regime/watchlist/save';
export const TOKEN_REGIME_WATCHLIST_DELETE_PATH = '/api/token-regime/watchlist/delete';
export const TOKEN_REGIME_TAGS_SAVE_PATH = '/api/token-regime/tags/save';
export const TOKEN_REGIME_TAGS_DELETE_PATH = '/api/token-regime/tags/delete';
export const TOKEN_REGIME_UNLOCKS_SAVE_PATH = '/api/token-regime/unlocks/save';
export const TOKEN_REGIME_UNLOCKS_DELETE_PATH = '/api/token-regime/unlocks/delete';
export const TOKEN_REGIME_ALERTS_PATH = '/api/token-regime/alerts';
export const TOKEN_REGIME_ALERTS_CONFIG_PATH = '/api/token-regime/alerts/config';
export const TOKEN_REGIME_ALERTS_TEST_PATH = '/api/token-regime/alerts/test';

export const TOKEN_REGIME_POLL_MS = 30_000;
export const TOKEN_REGIME_DETAIL_POLL_MS = 30_000;
export const TOKEN_REGIME_ALERTS_POLL_MS = 30_000;
export const TOKEN_REGIME_READ_TIMEOUT_MS = 12_000;
export const TOKEN_REGIME_WRITE_TIMEOUT_MS = 15_000;

export type RadarTagFilter = 'all' | RadarTag;
export type RadarAssetScope = 'crypto' | 'all';
export type RadarSortKey = 'intensity' | 'funding8h' | 'fundingSpread' | 'oi1h' | 'change1h' | 'change24h' | 'oiUsd';
export type OiChartMode = 'same_set' | 'per_venue';

export interface RadarFilterOptions {
  tag: RadarTagFilter;
  venue: string;
  query: string;
  assetScope: RadarAssetScope;
  sortBy: RadarSortKey;
}

const SYMBOL_COLLATOR = new Intl.Collator();
const LARGE_PRICE_FMT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

function equalsIgnoreCaseAscii(a: string, lowerTarget: string): boolean {
  if (a.length !== lowerTarget.length) return false;
  for (let i = 0; i < a.length; i++) {
    let ch = a.charCodeAt(i);
    if (ch >= 65 && ch <= 90) ch += 32;
    if (ch !== lowerTarget.charCodeAt(i)) return false;
  }
  return true;
}

function containsUpperQuery(symbol: string, upperQuery: string): boolean {
  if (symbol.includes(upperQuery)) return true;
  const sLen = symbol.length;
  const qLen = upperQuery.length;
  if (qLen > sLen) return false;
  outer: for (let i = 0; i <= sLen - qLen; i++) {
    for (let j = 0; j < qLen; j++) {
      let ch = symbol.charCodeAt(i + j);
      if (ch >= 97 && ch <= 122) ch -= 32;
      if (ch !== upperQuery.charCodeAt(j)) continue outer;
    }
    return true;
  }
  return false;
}

function compareSymbolFast(a: string, b: string): number {
  if (a === b) return 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(i);
    if (ca > 127 || cb > 127) return SYMBOL_COLLATOR.compare(a, b);
    if (ca !== cb) {
      let la = ca;
      let lb = cb;
      if (la >= 65 && la <= 90) la += 32;
      if (lb >= 65 && lb <= 90) lb += 32;
      if (la !== lb) return la - lb;
      return ca - cb;
    }
  }
  return a.length - b.length;
}

export function filterAndSortRadar(rows: readonly RadarRowView[], opts: RadarFilterOptions): RadarRowView[] {
  const q = opts.query.trim().toUpperCase();
  const hasQ = q.length > 0;
  const venueFilter = opts.venue.trim().toLowerCase();
  const hasVenue = venueFilter.length > 0 && venueFilter !== 'all';
  const cryptoOnly = opts.assetScope === 'crypto';
  const tagFilter = opts.tag !== 'all' ? opts.tag : null;

  const filtered: RadarRowView[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (cryptoOnly && row.assetClass !== 'crypto') continue;
    if (tagFilter !== null && !row.tags.includes(tagFilter)) continue;
    if (hasVenue) {
      let matchedVenue = false;
      const venues = row.venues;
      for (let j = 0; j < venues.length; j++) {
        if (equalsIgnoreCaseAscii(venues[j]!, venueFilter)) {
          matchedVenue = true;
          break;
        }
      }
      if (!matchedVenue) continue;
    }
    if (hasQ && !containsUpperQuery(row.symbol, q)) continue;
    filtered.push(row);
  }

  const n = filtered.length;
  if (n <= 1) return filtered;

  const num = (v: number | null) => (v !== null && Number.isFinite(v) ? v : Number.NEGATIVE_INFINITY);
  const absNum = (v: number | null) => (v !== null && Number.isFinite(v) ? Math.abs(v) : Number.NEGATIVE_INFINITY);

  const sortBy = opts.sortBy;
  const primary = new Float64Array(n);
  const isIntensity = sortBy === 'intensity' || (
    sortBy !== 'funding8h'
    && sortBy !== 'fundingSpread'
    && sortBy !== 'oi1h'
    && sortBy !== 'change1h'
    && sortBy !== 'change24h'
    && sortBy !== 'oiUsd'
  );
  const secondary = isIntensity ? new Float64Array(n) : null;

  for (let i = 0; i < n; i++) {
    const row = filtered[i]!;
    switch (sortBy) {
      case 'funding8h': primary[i] = absNum(row.fundingRate8h); break;
      case 'fundingSpread': primary[i] = num(row.fundingSpreadAnnPct); break;
      case 'oi1h': primary[i] = absNum(row.oiChange1hPct); break;
      case 'change1h': primary[i] = absNum(row.change1hPct); break;
      case 'change24h': primary[i] = absNum(row.change24hPct); break;
      case 'oiUsd': primary[i] = num(row.oiUsd); break;
      case 'intensity':
      default:
        primary[i] = row.intensity;
        secondary![i] = num(row.oiUsd);
        break;
    }
  }

  const indices = new Array<number>(n);
  for (let i = 0; i < n; i++) indices[i] = i;

  if (isIntensity) {
    const sec = secondary!;
    indices.sort((ia, ib) => {
      const dp = primary[ib]! - primary[ia]!;
      if (dp !== 0) return dp;
      const ds = sec[ib]! - sec[ia]!;
      if (ds !== 0) return ds;
      return compareSymbolFast(filtered[ia]!.symbol, filtered[ib]!.symbol);
    });
  } else {
    indices.sort((ia, ib) => {
      const pa = primary[ia]!;
      const pb = primary[ib]!;
      if (pb !== pa) return pb > pa ? 1 : -1;
      return ia - ib;
    });
  }

  const sorted = new Array<RadarRowView>(n);
  for (let i = 0; i < n; i++) {
    sorted[i] = filtered[indices[i]!]!;
  }
  return sorted;
}

export interface WatchlistDraft {
  id?: string;
  symbol: string;
  displayName: string;
  llamaSlug: string;
  totalSupply: string;
  notes: string;
  chainId: string;
  tokenAddress: string;
  decimals: string;
  blockscoutBaseUrl: string;
}

export const EMPTY_WATCHLIST_DRAFT: WatchlistDraft = {
  symbol: '',
  displayName: '',
  llamaSlug: '',
  totalSupply: '',
  notes: '',
  chainId: '1',
  tokenAddress: '',
  decimals: '18',
  blockscoutBaseUrl: '',
};

export function parseWatchlistDraft(
  draft: WatchlistDraft,
  extraChains: readonly TokenChainBinding[] = [],
): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  const sym = normalizeSymbol(draft.symbol);
  if (!isValidSymbol(sym)) {
    return { ok: false, error: '请输入有效的币种符号（1–24 位字母、数字、连字符或下划线）' };
  }
  const displayName = draft.displayName.trim() || sym;
  if (displayName.length > 48) {
    return { ok: false, error: '展示名称最长 48 字符' };
  }
  const llamaSlug = draft.llamaSlug.trim().toLowerCase() || null;
  if (llamaSlug && !/^[a-z0-9-]{1,80}$/.test(llamaSlug)) {
    return { ok: false, error: 'DefiLlama slug 仅支持小写字母、数字和连字符' };
  }
  let totalSupply: number | null = null;
  if (draft.totalSupply.trim() !== '') {
    const n = Number(draft.totalSupply.trim().replace(/,/g, ''));
    if (!Number.isFinite(n) || n <= 0 || n > 1e18) {
      return { ok: false, error: '总供应量须为正数或留空' };
    }
    totalSupply = n;
  }
  const notes = draft.notes.trim();
  if (notes.length > 200) {
    return { ok: false, error: '备注最长 200 字符' };
  }

  const chains: TokenChainBinding[] = [...extraChains];
  const rawAddr = draft.tokenAddress.trim();
  if (rawAddr !== '') {
    const cid = Number(draft.chainId);
    if (!isSupportedChainId(cid)) {
      return { ok: false, error: '链 ID 仅支持 ETH (1) / BSC (56) / Base (8453)' };
    }
    if (!isValidEvmAddress(rawAddr)) {
      return { ok: false, error: '合约地址须为 0x 开头的 42 位十六进制 EVM 地址' };
    }
    const dec = draft.decimals.trim() === '' ? 18 : Number(draft.decimals.trim());
    if (!Number.isInteger(dec) || dec < 0 || dec > 36) {
      return { ok: false, error: '代币小数位须为 0–36 的整数' };
    }
    const bs = draft.blockscoutBaseUrl.trim() || null;
    if (bs && !validBlockscoutUrl(bs)) {
      return { ok: false, error: '自定义 Blockscout 地址须为合法的 https:// URL' };
    }
    const norm = normalizeEvmAddress(rawAddr);
    if (!chains.some(c => c.chainId === cid && normalizeEvmAddress(c.tokenAddress) === norm)) {
      chains.push({ chainId: cid, tokenAddress: norm, decimals: dec, blockscoutBaseUrl: bs });
    }
  }

  return {
    ok: true,
    body: {
      ...(draft.id ? { id: draft.id } : {}),
      symbol: sym,
      displayName,
      llamaSlug,
      totalSupply,
      notes,
      chains,
    },
  };
}

export interface AddressTagDraft {
  chainId: string;
  address: string;
  scope: 'token' | 'global';
  tagType: AddressTagType;
  label: string;
  exchangeName: string;
}

export const EMPTY_ADDRESS_TAG_DRAFT: AddressTagDraft = {
  chainId: '1',
  address: '',
  scope: 'token',
  tagType: 'market_maker',
  label: '',
  exchangeName: '',
};

export function parseAddressTagDraft(
  draft: AddressTagDraft,
  tokenId: string,
): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  const cid = Number(draft.chainId);
  if (!isSupportedChainId(cid)) return { ok: false, error: '请选择有效的 EVM 链（ETH/BSC/Base）' };
  if (!isValidEvmAddress(draft.address.trim())) {
    return { ok: false, error: '地址须为 0x 开头的 42 位 EVM 地址' };
  }
  if (!isValidAddressTagType(draft.tagType)) {
    return { ok: false, error: '无效的标签类型' };
  }
  const label = draft.label.trim();
  if (!label || label.length > 60) {
    return { ok: false, error: '地址备注名称须为 1–60 字符' };
  }
  const exchangeName = draft.exchangeName.trim() || null;
  if (exchangeName && exchangeName.length > 32) {
    return { ok: false, error: '交易所名称最长 32 字符' };
  }
  return {
    ok: true,
    body: {
      chainId: cid,
      address: normalizeEvmAddress(draft.address.trim()),
      tokenId: draft.scope === 'global' ? null : tokenId,
      tagType: draft.tagType,
      label,
      exchangeName,
    },
  };
}

export interface UnlockEventDraft {
  id?: string;
  unlockDate: string;
  amountTokens: string;
  pctCirculating: string;
  category: UnlockCategory;
  recipientAddress: string;
  note: string;
}

export const EMPTY_UNLOCK_DRAFT: UnlockEventDraft = {
  unlockDate: '',
  amountTokens: '',
  pctCirculating: '',
  category: 'airdrop',
  recipientAddress: '',
  note: '',
};

export function parseUnlockDraft(
  draft: UnlockEventDraft,
  tokenId: string,
): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  const ts = Date.parse(draft.unlockDate.trim());
  if (!Number.isFinite(ts) || ts <= 0) {
    return { ok: false, error: '请填写有效的解锁日期时间（例如 2026-12-20 08:00）' };
  }
  const amount = Number(draft.amountTokens.trim().replace(/,/g, ''));
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1e18) {
    return { ok: false, error: '解锁数量须为大于 0 的数值' };
  }
  if (!isValidUnlockCategory(draft.category)) {
    return { ok: false, error: '无效的解锁类别' };
  }
  let pctCirculating: number | null = null;
  if (draft.pctCirculating.trim() !== '') {
    const pct = Number(draft.pctCirculating.trim());
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
      return { ok: false, error: '占流通比例须在 0–100 之间或留空' };
    }
    pctCirculating = Math.round(pct * 1000) / 1000;
  }
  const rawAddr = draft.recipientAddress.trim();
  let recipientAddress: string | null = null;
  if (rawAddr !== '') {
    if (!isValidEvmAddress(rawAddr)) {
      return { ok: false, error: '接收/监控地址须为有效的 42 位 EVM 地址' };
    }
    recipientAddress = normalizeEvmAddress(rawAddr);
  }
  const note = draft.note.trim();
  if (note.length > 160) return { ok: false, error: '备注最长 160 字符' };
  return {
    ok: true,
    body: {
      ...(draft.id ? { id: draft.id } : {}),
      tokenId,
      unlockAt: Math.trunc(ts),
      amountTokens: amount,
      pctCirculating,
      category: draft.category,
      recipientAddress,
      note,
    },
  };
}

export interface TokenRegimeAlertDraft {
  enabled: boolean;
  regimeSwitchEnabled: boolean;
  watchRegimes: TokenRegimePhase[];
  cexInflowSingleMinUsd: string;
  cexInflow1hNetMinUsd: string;
  oiDrop1hPct: string;
  oiDrop4hPct: string;
  fundingCollapseEnabled: boolean;
  fundingCollapseHigh8hPct: string;
  fundingCollapseDrop8hPct: string;
  cooldownMinutes: string;
}

export function alertConfigToDraft(config: TokenRegimeAlertConfig): TokenRegimeAlertDraft {
  return {
    enabled: config.enabled,
    regimeSwitchEnabled: config.regimeSwitchEnabled,
    watchRegimes: [...config.watchRegimes],
    cexInflowSingleMinUsd: config.cexInflowSingleMinUsd === null ? '' : String(config.cexInflowSingleMinUsd),
    cexInflow1hNetMinUsd: config.cexInflow1hNetMinUsd === null ? '' : String(config.cexInflow1hNetMinUsd),
    oiDrop1hPct: config.oiDrop1hPct === null ? '' : String(config.oiDrop1hPct),
    oiDrop4hPct: config.oiDrop4hPct === null ? '' : String(config.oiDrop4hPct),
    fundingCollapseEnabled: config.fundingCollapseEnabled,
    fundingCollapseHigh8hPct: String(config.fundingCollapseHigh8hPct),
    fundingCollapseDrop8hPct: String(config.fundingCollapseDrop8hPct),
    cooldownMinutes: String(config.cooldownMinutes),
  };
}

function parseNullableNum(raw: string, integer = false): number | null | 'invalid' {
  const t = raw.trim();
  if (t === '') return null;
  const n = Number(t);
  if (!Number.isFinite(n)) return 'invalid';
  if (integer && !Number.isInteger(n)) return 'invalid';
  return n;
}

export function alertDraftToConfig(
  draft: TokenRegimeAlertDraft,
): { config: TokenRegimeAlertConfig } | { error: string } {
  const sUsd = parseNullableNum(draft.cexInflowSingleMinUsd, true);
  const hUsd = parseNullableNum(draft.cexInflow1hNetMinUsd, true);
  const oi1 = parseNullableNum(draft.oiDrop1hPct);
  const oi4 = parseNullableNum(draft.oiDrop4hPct);
  const fh = parseNullableNum(draft.fundingCollapseHigh8hPct);
  const fd = parseNullableNum(draft.fundingCollapseDrop8hPct);
  const cd = parseNullableNum(draft.cooldownMinutes, true);
  if (sUsd === 'invalid' || hUsd === 'invalid' || oi1 === 'invalid' || oi4 === 'invalid' || fh === 'invalid' || fh === null || fd === 'invalid' || fd === null || cd === 'invalid' || cd === null) {
    return { error: '请检查数值门槛输入格式' };
  }
  try {
    const config = parseTokenRegimeAlertConfig({
      enabled: draft.enabled,
      regimeSwitchEnabled: draft.regimeSwitchEnabled,
      watchRegimes: draft.watchRegimes,
      cexInflowSingleMinUsd: sUsd,
      cexInflow1hNetMinUsd: hUsd,
      oiDrop1hPct: oi1,
      oiDrop4hPct: oi4,
      fundingCollapseEnabled: draft.fundingCollapseEnabled,
      fundingCollapseHigh8hPct: fh,
      fundingCollapseDrop8hPct: fd,
      cooldownMinutes: cd,
    });
    return { config };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export function alertDraftDirty(draft: TokenRegimeAlertDraft, base: TokenRegimeAlertConfig): boolean {
  const baseDraft = alertConfigToDraft(base);
  return JSON.stringify({ ...draft, watchRegimes: [...draft.watchRegimes].sort() })
    !== JSON.stringify({ ...baseDraft, watchRegimes: [...baseDraft.watchRegimes].sort() });
}

export function alertKindLabel(kind: TokenRegimeAlertKind): string {
  switch (kind) {
    case 'regime_switch': return '阶段切换';
    case 'cex_inflow_large': return '大额充所';
    case 'oi_sharp_drop': return 'OI 骤降';
    case 'funding_collapse': return '费率坍塌';
  }
}

export function alertSeverityLabel(severity: TokenRegimeAlertSeverity): string {
  switch (severity) {
    case 'critical': return '高危';
    case 'warning': return '警示';
    case 'opportunity': return '机会';
    case 'info': return '信息';
  }
}

export function alertDeliveredLabel(delivered: TokenRegimeAlertDelivered): string {
  switch (delivered) {
    case 'sent': return '已发飞书';
    case 'no_robot': return '仅本地记录';
    case 'failed': return '发送失败';
  }
}

export interface OverlayPlotRow {
  time: number;
  price: number | null;
  oiNormOnPrice: number | null;
  oiSameSet: number | null;
  funding8hPct: number | null;
  regime: TokenRegimePhase | null;
  [key: string]: number | string | null;
}

export interface RegimeBand {
  from: number;
  to: number;
  regime: TokenRegimePhase;
  fill: string;
}

export interface TransferOverlayMarker {
  time: number;
  flowType: 'cex_inflow' | 'cex_outflow';
  isMmOrTreasury: boolean;
  usdValue: number | null;
  amountTokens: number;
  label: string;
  txHash: string;
}

export interface TokenRegimeOverlayProjection {
  xDomain: readonly [number, number];
  rows: OverlayPlotRow[];
  priceDomain: readonly [number, number];
  priceTicks: number[];
  oiDomain: readonly [number, number];
  oiTicks: number[];
  oiVenueKeys: string[];
  fundingDomain: readonly [number, number];
  fundingTicks: number[];
  fundingVenueKeys: string[];
  regimeBands: RegimeBand[];
  transferMarkers: TransferOverlayMarker[];
}

function niceDomainFromBounds(rawMin: number, rawMax: number, hasValid: boolean, padRatio = 0.08, includeZero = false): [number, number] {
  if (!hasValid || !Number.isFinite(rawMin) || !Number.isFinite(rawMax)) return [0, 1];
  let min = rawMin;
  let max = rawMax;
  if (includeZero) {
    if (0 < min) min = 0;
    if (0 > max) max = 0;
  }
  if (min === max) {
    const delta = Math.abs(min) * 0.1 || 1;
    return [min - delta, max + delta];
  }
  const span = max - min;
  return [min - span * padRatio, max + span * padRatio];
}

function makeTicks(domain: readonly [number, number], count = 4): number[] {
  const [min, max] = domain;
  if (count <= 1 || max === min) return [min];
  return Array.from({ length: count }, (_, i) => min + ((max - min) * i) / (count - 1));
}

/**
 * 将单币四维详情投影为三联同步 SvgPlot 数据（价格主图 + 按币 OI 副图 + 资金费率副图）。
 * 同时生成历史阶段色带（underlay）与大额充所/提币锚点（overlay），已剔除 internal_cex_rebalance。
 * 单趟无展开（避免 50k+ 点时 Math.min(...valid) 调用栈溢出与多层中间数组分配）。
 */
export function buildTokenRegimeOverlayData(
  detail: TokenRegimeDetailView,
  oiMode: OiChartMode,
): TokenRegimeOverlayProjection | null {
  const src = detail.series;
  const n = src.length;
  if (n === 0) return null;

  let priceMin = Number.POSITIVE_INFINITY;
  let priceMax = Number.NEGATIVE_INFINITY;
  let hasPrice = false;
  let oiSameMin = Number.POSITIVE_INFINITY;
  let oiSameMax = Number.NEGATIVE_INFINITY;
  let oiSameCount = 0;
  const fundingVenueKeys: string[] = [];
  const seenFundingVenues = new Set<string>();

  for (let i = 0; i < n; i++) {
    const p = src[i]!;
    if (p.price !== null && Number.isFinite(p.price)) {
      hasPrice = true;
      if (p.price < priceMin) priceMin = p.price;
      if (p.price > priceMax) priceMax = p.price;
    }
    if (p.oiCoinSameSet !== null && Number.isFinite(p.oiCoinSameSet)) {
      oiSameCount++;
      if (p.oiCoinSameSet < oiSameMin) oiSameMin = p.oiCoinSameSet;
      if (p.oiCoinSameSet > oiSameMax) oiSameMax = p.oiCoinSameSet;
    }
    if (fundingVenueKeys.length < 4) {
      const fbv = p.fundingByVenue;
      for (const key in fbv) {
        if (Object.hasOwn(fbv, key) && !seenFundingVenues.has(key)) {
          seenFundingVenues.add(key);
          fundingVenueKeys.push(key);
          if (fundingVenueKeys.length >= 4) break;
        }
      }
    }
  }

  const priceDomain = niceDomainFromBounds(priceMin, priceMax, hasPrice, 0.1, false);
  const priceTicks = makeTicks(priceDomain, 4);
  const oiMin = oiSameCount > 0 ? oiSameMin : 0;
  const oiMax = oiSameCount > 0 ? oiSameMax : 1;
  const oiSpan = oiMax - oiMin;
  const priceSpan = priceDomain[1] - priceDomain[0];

  const oiVenueKeys = detail.oiVenues.slice(0, 4);
  const oiKeyNames = oiMode === 'per_venue' ? oiVenueKeys.map(v => `oi_${v}`) : [];
  const frKeyNames = fundingVenueKeys.map(v => `fr_${v}`);

  let oiAllMin = Number.POSITIVE_INFINITY;
  let oiAllMax = Number.NEGATIVE_INFINITY;
  let hasOiAll = false;
  let fundingAllMin = 0;
  let fundingAllMax = 0;

  const rows = new Array<OverlayPlotRow>(n);
  for (let i = 0; i < n; i++) {
    const p = src[i]!;
    let oiNormOnPrice: number | null = null;
    if (p.oiCoinSameSet !== null && Number.isFinite(p.oiCoinSameSet) && oiSameCount >= 2) {
      const ratio = oiSpan > 0 ? (p.oiCoinSameSet - oiMin) / oiSpan : 0.5;
      oiNormOnPrice = priceDomain[0] + ratio * priceSpan;
    }
    const funding8hPct = p.fundingRate8h !== null && Number.isFinite(p.fundingRate8h) ? p.fundingRate8h * 100 : null;
    const row: OverlayPlotRow = {
      time: p.time,
      price: p.price !== null && Number.isFinite(p.price) ? p.price : null,
      oiNormOnPrice,
      oiSameSet: p.oiCoinSameSet !== null && Number.isFinite(p.oiCoinSameSet) ? p.oiCoinSameSet : null,
      funding8hPct,
      regime: p.regime,
    };
    if (oiMode === 'same_set') {
      if (row.oiSameSet !== null) {
        hasOiAll = true;
        if (row.oiSameSet < oiAllMin) oiAllMin = row.oiSameSet;
        if (row.oiSameSet > oiAllMax) oiAllMax = row.oiSameSet;
      }
    } else {
      for (let k = 0; k < oiVenueKeys.length; k++) {
        const rawVal = p.oiByVenue[oiVenueKeys[k]!];
        const val = typeof rawVal === 'number' && Number.isFinite(rawVal) ? rawVal : null;
        row[oiKeyNames[k]!] = val;
        if (val !== null) {
          hasOiAll = true;
          if (val < oiAllMin) oiAllMin = val;
          if (val > oiAllMax) oiAllMax = val;
        }
      }
    }
    if (funding8hPct !== null) {
      if (funding8hPct < fundingAllMin) fundingAllMin = funding8hPct;
      if (funding8hPct > fundingAllMax) fundingAllMax = funding8hPct;
    }
    for (let k = 0; k < fundingVenueKeys.length; k++) {
      const f = p.fundingByVenue[fundingVenueKeys[k]!];
      const fPct = typeof f === 'number' && Number.isFinite(f) ? f * 100 : null;
      row[frKeyNames[k]!] = fPct;
      if (fPct !== null) {
        if (fPct < fundingAllMin) fundingAllMin = fPct;
        if (fPct > fundingAllMax) fundingAllMax = fPct;
      }
    }
    rows[i] = row;
  }

  const xStart = rows[0]!.time;
  const xEnd = rows[n - 1]!.time;
  const xDomain: [number, number] = xStart === xEnd ? [xStart - 3_600_000, xEnd + 3_600_000] : [xStart, xEnd];

  const oiDomain = niceDomainFromBounds(oiAllMin, oiAllMax, hasOiAll, 0.12, false);
  const oiTicks = makeTicks(oiDomain, 4);
  const fundingDomain = niceDomainFromBounds(fundingAllMin, fundingAllMax, true, 0.15, true);
  const fundingTicks = makeTicks(fundingDomain, 4);

  // 合并相邻同阶段点为背景色带（对未知或降级阶段做安全防御，避免 REGIME_PHASE_META[cur.regime] 空引用崩溃）
  const regimeBands: RegimeBand[] = [];
  for (let i = 0; i < n; i++) {
    const cur = rows[i]!;
    if (!cur.regime || !Object.hasOwn(REGIME_PHASE_META, cur.regime)) continue;
    const phaseMeta = REGIME_PHASE_META[cur.regime];
    const nextTime = i + 1 < n ? rows[i + 1]!.time : xDomain[1];
    const lastBand = regimeBands[regimeBands.length - 1];
    if (lastBand && lastBand.regime === cur.regime) {
      lastBand.to = nextTime;
    } else {
      regimeBands.push({
        from: cur.time,
        to: nextTime,
        regime: cur.regime,
        fill: phaseMeta.bandFill,
      });
    }
  }

  // 链上大额充所/提币事件锚点（剔除 CEX 内部归集；提币时以接收方标签判定做市商/金库归属）
  const transferMarkers: TransferOverlayMarker[] = [];
  const transfers = detail.onchain.transfers;
  for (let i = 0; i < transfers.length && transferMarkers.length < 40; i++) {
    const tx = transfers[i]!;
    if (tx.flowType !== 'cex_inflow' && tx.flowType !== 'cex_outflow') continue;
    if (tx.timestamp < xDomain[0] || tx.timestamp > xDomain[1]) continue;
    const actorTag = tx.flowType === 'cex_inflow' ? tx.fromTagType : tx.toTagType;
    transferMarkers.push({
      time: tx.timestamp,
      flowType: tx.flowType,
      isMmOrTreasury: actorTag === 'market_maker' || actorTag === 'treasury',
      usdValue: tx.usdValue,
      amountTokens: tx.amountTokens,
      label: tx.flowType === 'cex_inflow'
        ? `${tx.fromLabel ?? '外部地址'} → ${tx.exchangeName ?? tx.toLabel ?? 'CEX'}`
        : `${tx.exchangeName ?? tx.fromLabel ?? 'CEX'} → ${tx.toLabel ?? '外部地址'}`,
      txHash: tx.txHash,
    });
  }

  return {
    xDomain,
    rows,
    priceDomain,
    priceTicks,
    oiDomain,
    oiTicks,
    oiVenueKeys,
    fundingDomain,
    fundingTicks,
    fundingVenueKeys,
    regimeBands,
    transferMarkers,
  };
}

export function parseTokenRegimeState(raw: unknown): TokenRegimeStateView {
  if (!raw || typeof raw !== 'object') throw new Error('币种阶段研判状态响应无效');
  const obj = raw as Record<string, unknown>;
  if (typeof obj.samplingEnabled !== 'boolean') throw new Error('币种阶段研判响应缺少采样状态');
  if (!Array.isArray(obj.radar) || !Array.isArray(obj.watchlist)) {
    throw new Error('币种阶段研判响应缺少 radar 或 watchlist');
  }
  return raw as TokenRegimeStateView;
}

export function parseTokenRegimeDetail(raw: unknown): TokenRegimeDetailView {
  if (!raw || typeof raw !== 'object') throw new Error('单币详情响应无效');
  const obj = raw as Record<string, unknown>;
  if (!obj.token || !Array.isArray(obj.series)) {
    throw new Error('单币详情响应结构不完整');
  }
  return raw as TokenRegimeDetailView;
}

export function parseTokenRegimeAlerts(raw: unknown): TokenRegimeAlertsView {
  if (!raw || typeof raw !== 'object') throw new Error('告警设置响应无效');
  const obj = raw as Record<string, unknown>;
  if (!obj.config || !Array.isArray(obj.history)) {
    throw new Error('告警设置响应结构不完整');
  }
  return raw as TokenRegimeAlertsView;
}

export function fmtPrice(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (v >= 1000) return `$${LARGE_PRICE_FMT.format(v)}`;
  if (v >= 1) return `$${v.toFixed(4)}`;
  if (v >= 0.01) return `$${v.toFixed(5)}`;
  return `$${v.toPrecision(4)}`;
}

export function fmtCompactUsd(v: number | null | undefined, signed = false): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const sign = signed ? (v > 0 ? '+' : v < 0 ? '-' : '') : (v < 0 ? '-' : '');
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}k`;
  return `${sign}$${abs.toFixed(0)}`;
}

export function fmtCompactCoins(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
  return v.toFixed(1);
}

export function fmtSignedPct(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}%`;
}

export function fmtFunding8h(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—';
  const pct = rate * 100;
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(3)}%`;
}

export function fmtDateTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return '—';
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function fmtDurationSince(sinceMs: number | null, nowMs: number): string {
  if (sinceMs === null || !Number.isFinite(sinceMs)) return '首次研判';
  const diff = Math.max(0, nowMs - sinceMs);
  const mins = Math.round(diff / 60_000);
  if (mins < 60) return `驻留 ${mins} 分钟`;
  const hrs = mins / 60;
  if (hrs < 48) return `驻留 ${hrs.toFixed(1)} 小时`;
  return `驻留 ${(hrs / 24).toFixed(1)} 天`;
}

export function chartXTickForRange(range: DetailTimeRange): (ms: number) => string {
  return (ms: number) => {
    const d = new Date(ms);
    const p = (n: number) => String(n).padStart(2, '0');
    if (range === '24h') return `${p(d.getHours())}:${p(d.getMinutes())}`;
    return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}h`;
  };
}

export function chainShortName(chainId: TokenRegimeChainId): string {
  return TOKEN_REGIME_CHAIN_META[chainId]?.short ?? `Chain ${chainId}`;
}

export function transferFlowBadge(tx: OnchainTransferRecord): { text: string; tone: 'danger' | 'warning' | 'ok' | 'muted' } {
  if (tx.flowType === 'internal_cex_rebalance') return { text: 'CEX 内部归集(已剔除)', tone: 'muted' };
  if (tx.flowType === 'cex_inflow') {
    if (tx.fromTagType === 'market_maker') return { text: '做市商充所', tone: 'danger' };
    if (tx.fromTagType === 'treasury') return { text: '金库转所', tone: 'danger' };
    return { text: '充所流入', tone: 'warning' };
  }
  if (tx.flowType === 'cex_outflow') return { text: '提币流出', tone: 'ok' };
  return { text: '链上大额', tone: 'muted' };
}

export {
  ADDRESS_TAG_LABELS,
  DEFAULT_TOKEN_REGIME_ALERT_CONFIG,
  REGIME_PHASE_META,
  TOKEN_REGIME_ALERT_BOUNDS,
  UNLOCK_CATEGORY_LABELS,
  type DetailTimeRange,
  type PerpHistoryInterval,
};
