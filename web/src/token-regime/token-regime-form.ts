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
  ALPHA_CONTROL_DEFAULT_MAX_AGE_DAYS,
  ALPHA_CONTROL_DEFAULT_MIN_AGE_DAYS,
  ALPHA_CONTROL_PENETRATION_STATUSES,
  ALPHA_CONTROL_TRACK_MAX_AGE_DAYS,
  ALPHA_CONTROL_TRACK_POOLS,
  ALPHA_CONTROL_VERDICTS,
  ALPHA_CONTROL_WINDOW_STAGES,
  ALPHA_LISTING_STATUSES,
  compareAlphaControlRecords,
  createEmptyAlphaBuckets,
  createUnknownAlphaSecurity,
  isOldWashoutAlphaRecord,
  type AlphaControlBuckets,
  type AlphaControlCycle,
  type AlphaControlEvidence,
  type AlphaControlKrwSummary,
  type AlphaControlMetaRecord,
  type AlphaControlPerpSummary,
  type AlphaControlRecord,
  type AlphaControlRefreshResult,
  type AlphaControlSecurity,
  type AlphaControlStateView,
  type AlphaControlTier,
  type AlphaControlUnlockLinkage,
  type AlphaControlVerdict,
  type AlphaHolderBucket,
  type AlphaHolderPreviewItem,
  type AlphaListingStatus,
  type AlphaPenetrationStatus,
  type AlphaSecurityVerdict,
  type AlphaTrackPool,
  type AlphaWindowStage,
} from '../../../src/token-regime/alpha-control-types.ts';
import {
  ADDRESS_TAG_LABELS,
  isSupportedChainId,
  isValidAddressTagType,
  isValidEvmAddress,
  isValidSymbol,
  isValidUnlockCategory,
  normalizeEvmAddress,
  normalizeSymbol,
  shortHex,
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
  type SourceHealthItem,
  type TokenChainBinding,
  type TokenRegimeDetailView,
  type TokenRegimePhase,
  type TokenRegimeStateView,
} from '../../../src/token-regime/types.ts';

export const TOKEN_REGIME_STATE_PATH = '/api/token-regime/state';
export const TOKEN_REGIME_DETAIL_PATH = '/api/token-regime/detail';
export const TOKEN_REGIME_ALPHA_CONTROL_PATH = '/api/token-regime/alpha-control';
export const TOKEN_REGIME_ALPHA_CONTROL_REFRESH_PATH = '/api/token-regime/alpha-control/refresh';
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
export const TOKEN_REGIME_ALPHA_CONTROL_POLL_MS = 60_000;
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

export type TokenRegimeAlertConfigCompat = TokenRegimeAlertConfig & {
  alphaControlCandidateEnabled?: boolean;
  alphaControlOldWashoutEnabled?: boolean;
};

export type TokenRegimeAlertConfigWithAlpha = TokenRegimeAlertConfig & {
  alphaControlCandidateEnabled: boolean;
  alphaControlOldWashoutEnabled: boolean;
};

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
  alphaControlCandidateEnabled: boolean;
  alphaControlOldWashoutEnabled: boolean;
}

export function alertConfigToDraft(config: TokenRegimeAlertConfigCompat): TokenRegimeAlertDraft {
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
    alphaControlCandidateEnabled: config.alphaControlCandidateEnabled === true,
    alphaControlOldWashoutEnabled: config.alphaControlOldWashoutEnabled === true,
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
): { config: TokenRegimeAlertConfigWithAlpha } | { error: string } {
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
  const alphaEnabled = draft.alphaControlCandidateEnabled === true;
  const oldWashoutEnabled = draft.alphaControlOldWashoutEnabled === true;
  try {
    const parsed = parseTokenRegimeAlertConfig({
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
      alphaControlCandidateEnabled: alphaEnabled,
      alphaControlOldWashoutEnabled: oldWashoutEnabled,
    }, { allowUnknown: true });
    return {
      config: {
        ...parsed,
        alphaControlCandidateEnabled: alphaEnabled,
        alphaControlOldWashoutEnabled: oldWashoutEnabled,
      },
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export function alertDraftDirty(draft: TokenRegimeAlertDraft, base: TokenRegimeAlertConfigCompat): boolean {
  const baseDraft = alertConfigToDraft(base);
  return JSON.stringify({ ...draft, watchRegimes: [...draft.watchRegimes].sort() })
    !== JSON.stringify({ ...baseDraft, watchRegimes: [...baseDraft.watchRegimes].sort() });
}

export function alertKindLabel(kind: TokenRegimeAlertKind | string): string {
  switch (kind) {
    case 'regime_switch': return '阶段切换';
    case 'cex_inflow_large': return '大额充所';
    case 'oi_sharp_drop': return 'OI 骤降';
    case 'funding_collapse': return '费率坍塌';
    case 'alpha_control_candidate': return 'Alpha 高控盘候选';
    case 'alpha_control_old_washout': return '老币二次洗盘候选';
    default: return kind;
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

// ==================== Binance Alpha 45–90 天高控盘追踪纯函数 ====================

export const ALPHA_AGE_PRESETS = ['45_90', '30_120', '0_45', '90_180', 'old_washout', 'all', 'custom'] as const;
export type AlphaAgePreset = (typeof ALPHA_AGE_PRESETS)[number];

export const ALPHA_AGE_PRESET_SPECS: ReadonlyArray<{
  key: Exclude<AlphaAgePreset, 'custom'>;
  label: string;
  minAgeDays: number | null;
  maxAgeDays: number | null;
}> = [
  { key: '45_90', label: '45–90天 (默认)', minAgeDays: ALPHA_CONTROL_DEFAULT_MIN_AGE_DAYS, maxAgeDays: ALPHA_CONTROL_DEFAULT_MAX_AGE_DAYS },
  { key: '30_120', label: '30–120天', minAgeDays: 30, maxAgeDays: 120 },
  { key: '0_45', label: '0–45天', minAgeDays: 0, maxAgeDays: 45 },
  { key: '90_180', label: '90–180天', minAgeDays: 90, maxAgeDays: 180 },
  { key: 'old_washout', label: '老币洗盘 (>180天)', minAgeDays: ALPHA_CONTROL_TRACK_MAX_AGE_DAYS, maxAgeDays: null },
  { key: 'all', label: '全部追踪', minAgeDays: null, maxAgeDays: null },
];

export const ALPHA_VERDICT_FILTERS = ['candidate', 'watch', 'rejected', 'all'] as const;
export type AlphaVerdictFilter = (typeof ALPHA_VERDICT_FILTERS)[number];

export const ALPHA_WINDOW_STAGE_FILTERS = ['all', 'window_b', 'window_a_perp', 'window_a_alpha_only'] as const;
export type AlphaWindowStageFilter = (typeof ALPHA_WINDOW_STAGE_FILTERS)[number];

export interface AlphaControlFilterOptions {
  agePreset: AlphaAgePreset;
  minAgeDays: string;
  maxAgeDays: string;
  verdict: AlphaVerdictFilter;
  windowStage: AlphaWindowStageFilter;
  preTgeOnly: boolean;
  query: string;
}

export interface AlphaControlFilterResult {
  windowItems: AlphaControlRecord[];
  items: AlphaControlRecord[];
  counts: {
    candidate: number;
    watch: number;
    rejected: number;
    all: number;
  };
  effectiveMinAgeDays: number | null;
  effectiveMaxAgeDays: number | null;
  rangeInvalid: boolean;
}

const ALPHA_HOLDER_BUCKETS: ReadonlySet<string> = new Set<AlphaHolderBucket>([
  'burn',
  'hard_lock_contract',
  'controlled_eoa',
  'korean_cex',
  'bridge_suspected',
  'global_cex_custody',
  'dex_lp',
  'unclassified',
]);

const ALPHA_SECURITY_VERDICTS: ReadonlySet<string> = new Set<AlphaSecurityVerdict>([
  'CLEAN',
  'CAUTION',
  'CRITICAL_TRAP',
  'UNKNOWN',
]);

const ALPHA_VERDICT_SET: ReadonlySet<string> = new Set(ALPHA_CONTROL_VERDICTS);
const ALPHA_WINDOW_STAGE_SET: ReadonlySet<string> = new Set(ALPHA_CONTROL_WINDOW_STAGES);
const ALPHA_PENETRATION_SET: ReadonlySet<string> = new Set(ALPHA_CONTROL_PENETRATION_STATUSES);
const ALPHA_TRACK_POOL_SET: ReadonlySet<string> = new Set(ALPHA_CONTROL_TRACK_POOLS);
const ALPHA_LISTING_STATUS_SET: ReadonlySet<string> = new Set(ALPHA_LISTING_STATUSES);

function asRecordObj(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
}

function finiteOrNull(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

function finiteOr(raw: unknown, fallback: number): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback;
}

function boolOrNull(raw: unknown): boolean | null {
  return typeof raw === 'boolean' ? raw : null;
}

function strOrNull(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function strArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === 'string');
}

function normalizeHolderPreview(raw: unknown): AlphaHolderPreviewItem[] {
  if (!Array.isArray(raw)) return [];
  const out: AlphaHolderPreviewItem[] = [];
  for (const item of raw) {
    const obj = asRecordObj(item);
    if (!obj) continue;
    const address = typeof obj.address === 'string' ? obj.address.trim() : '';
    const shortAddress = strOrNull(obj.shortAddress)
      ?? strOrNull(obj.holderShort)
      ?? (address ? shortHex(address) : '—');
    const pct = finiteOr(obj.pct, 0);
    const rawPct = finiteOr(obj.rawPct, pct);
    const bucket = typeof obj.bucket === 'string' && ALPHA_HOLDER_BUCKETS.has(obj.bucket)
      ? obj.bucket as AlphaHolderBucket
      : 'unclassified';
    out.push({
      address,
      shortAddress,
      pct,
      rawPct,
      bucket,
      isContract: boolOrNull(obj.isContract),
      nonce: finiteOrNull(obj.nonce),
      label: strOrNull(obj.label),
      fundingSource: strOrNull(obj.fundingSource),
      ...(obj.isSyncRoundZeroNonceCluster === true ? { isSyncRoundZeroNonceCluster: true } : {}),
    });
  }
  return out;
}

function normalizeAlphaBuckets(raw: unknown, fallbackStatus: AlphaPenetrationStatus): AlphaControlBuckets {
  const base = createEmptyAlphaBuckets(fallbackStatus, 'none', null);
  const obj = asRecordObj(raw);
  if (!obj) return base;
  const status = typeof obj.penetrationStatus === 'string' && ALPHA_PENETRATION_SET.has(obj.penetrationStatus)
    ? obj.penetrationStatus as AlphaPenetrationStatus
    : fallbackStatus;
  const source = obj.source === 'okx_web3_rpc' || obj.source === 'okx_web3' || obj.source === 'goplus_fallback' || obj.source === 'none'
    ? obj.source
    : base.source;
  return {
    penetrationStatus: status,
    source,
    holderCount: finiteOrNull(obj.holderCount),
    rowsAnalyzed: finiteOr(obj.rowsAnalyzed, 0),
    rpcVerifiedCount: finiteOr(obj.rpcVerifiedCount, 0),
    burnPct: finiteOr(obj.burnPct, 0),
    dataAnomalous: obj.dataAnomalous === true,
    top10LivePct: finiteOrNull(obj.top10LivePct),
    top20LivePct: finiteOrNull(obj.top20LivePct),
    top50LivePct: finiteOrNull(obj.top50LivePct),
    top100LivePct: finiteOrNull(obj.top100LivePct),
    hardLockContractPct: finiteOrNull(obj.hardLockContractPct),
    controlledEoaPct: finiteOrNull(obj.controlledEoaPct),
    zeroNonceEoaPct: finiteOrNull(obj.zeroNonceEoaPct),
    syncRoundZeroNonceClusterPct: finiteOrNull(obj.syncRoundZeroNonceClusterPct),
    syncRoundZeroNonceClusterCount: finiteOr(obj.syncRoundZeroNonceClusterCount, 0),
    koreanCexPct: finiteOrNull(obj.koreanCexPct),
    bridgeSuspectedPct: finiteOrNull(obj.bridgeSuspectedPct),
    globalCexCustodyPct: finiteOrNull(obj.globalCexCustodyPct),
    retailGlobalCexPct: finiteOrNull(obj.retailGlobalCexPct),
    nonRetailGlobalCexPct: finiteOrNull(obj.nonRetailGlobalCexPct),
    dexLpPct: finiteOrNull(obj.dexLpPct),
    tailOutsideTop50Pct: finiteOrNull(obj.tailOutsideTop50Pct),
    retailOnchainAndDexPct: finiteOrNull(obj.retailOnchainAndDexPct),
    unclassifiedTop50Pct: finiteOrNull(obj.unclassifiedTop50Pct),
    effectiveControlMinPct: finiteOrNull(obj.effectiveControlMinPct),
    effectiveControlMaxPct: finiteOrNull(obj.effectiveControlMaxPct),
    trueFloatMinPct: finiteOrNull(obj.trueFloatMinPct),
    trueFloatMaxPct: finiteOrNull(obj.trueFloatMaxPct),
    trueFloatMinUsd: finiteOrNull(obj.trueFloatMinUsd),
    trueFloatMaxUsd: finiteOrNull(obj.trueFloatMaxUsd),
    top100CoverageComplete: obj.top100CoverageComplete === true,
    estimatedExternalFloatMaxPct: finiteOrNull(obj.estimatedExternalFloatMaxPct),
    estimatedExternalFloatMaxUsd: finiteOrNull(obj.estimatedExternalFloatMaxUsd),
    hiddenKoreanColdWalletSuspected: obj.hiddenKoreanColdWalletSuspected === true,
    t2BareEoaRisk: obj.t2BareEoaRisk === true,
  };
}

function normalizeAlphaSecurity(raw: unknown): AlphaControlSecurity {
  const base = createUnknownAlphaSecurity();
  const obj = asRecordObj(raw);
  if (!obj) return base;
  const verdict = typeof obj.verdict === 'string' && ALPHA_SECURITY_VERDICTS.has(obj.verdict)
    ? obj.verdict as AlphaSecurityVerdict
    : 'UNKNOWN';
  const source = obj.source === 'goplus_evm' || obj.source === 'goplus_solana' || obj.source === 'goplus_sui' || obj.source === 'none'
    ? obj.source
    : 'none';
  return {
    verdict,
    supported: obj.supported === true,
    source,
    isMintable: boolOrNull(obj.isMintable),
    isHoneypot: boolOrNull(obj.isHoneypot),
    canTakeBackOwnership: boolOrNull(obj.canTakeBackOwnership),
    transferPausable: boolOrNull(obj.transferPausable),
    isBlacklisted: boolOrNull(obj.isBlacklisted),
    selfdestruct: boolOrNull(obj.selfdestruct),
    slippageModifiable: boolOrNull(obj.slippageModifiable),
    isProxy: boolOrNull(obj.isProxy),
    isOpenSource: boolOrNull(obj.isOpenSource),
    buyTaxPct: finiteOrNull(obj.buyTaxPct),
    sellTaxPct: finiteOrNull(obj.sellTaxPct),
    transferTaxPct: finiteOrNull(obj.transferTaxPct),
    holderCount: finiteOrNull(obj.holderCount),
    criticalReasons: strArray(obj.criticalReasons),
    cautionReasons: strArray(obj.cautionReasons),
    checkedAt: finiteOrNull(obj.checkedAt),
  };
}

function normalizeAlphaPerp(raw: unknown, fallbackStage: AlphaWindowStage): AlphaControlPerpSummary {
  const obj = asRecordObj(raw);
  const windowStage = obj && typeof obj.windowStage === 'string' && ALPHA_WINDOW_STAGE_SET.has(obj.windowStage)
    ? obj.windowStage as AlphaWindowStage
    : fallbackStage;
  const venueQuotes = Array.isArray(obj?.venueQuotes)
    ? obj.venueQuotes
        .map(v => asRecordObj(v))
        .filter((v): v is Record<string, unknown> => v !== null)
        .map(v => ({
          venue: strOrNull(v.venue) ?? 'unknown',
          symbol: strOrNull(v.symbol) ?? '',
          price: finiteOrNull(v.price),
          oiUsd: finiteOrNull(v.oiUsd),
          volume24hUsd: finiteOrNull(v.volume24hUsd),
          fundingRate8h: finiteOrNull(v.fundingRate8h),
          fundingIntervalHours: finiteOrNull(v.fundingIntervalHours),
          compressed1h: v.compressed1h === true,
        }))
    : [];
  return {
    windowStage,
    hasBinancePerp: obj?.hasBinancePerp === true || windowStage === 'window_b',
    perpVenues: strArray(obj?.perpVenues),
    totalOiUsd: finiteOr(obj?.totalOiUsd, 0),
    totalPerpVol24hUsd: finiteOr(obj?.totalPerpVol24hUsd, 0),
    oiToMcPct: finiteOrNull(obj?.oiToMcPct),
    oiToFdvPct: finiteOrNull(obj?.oiToFdvPct),
    minFunding8h: finiteOrNull(obj?.minFunding8h),
    maxFunding8h: finiteOrNull(obj?.maxFunding8h),
    compressed1hVenues: strArray(obj?.compressed1hVenues),
    perpCollisionIgnored: obj?.perpCollisionIgnored === true,
    gateInDelisting: obj?.gateInDelisting === true,
    venueQuotes,
  };
}

function normalizeAlphaKrw(raw: unknown): AlphaControlKrwSummary {
  const obj = asRecordObj(raw);
  const venues = Array.isArray(obj?.venues)
    ? obj.venues
        .map(v => asRecordObj(v))
        .filter((v): v is Record<string, unknown> => v !== null && (v.venue === 'upbit' || v.venue === 'bithumb'))
        .map(v => ({
          venue: v.venue as 'upbit' | 'bithumb',
          priceUsd: finiteOrNull(v.priceUsd),
          volume24hUsd: finiteOr(v.volume24hUsd, 0),
          warning: v.warning === true,
        }))
    : [];
  return {
    krwSpotVol24hUsd: finiteOr(obj?.krwSpotVol24hUsd, 0),
    krwSpotSharePct: finiteOrNull(obj?.krwSpotSharePct),
    krwTotalVolSharePct: finiteOrNull(obj?.krwTotalVolSharePct),
    krwPremiumPct: finiteOrNull(obj?.krwPremiumPct),
    upbitWarning: obj?.upbitWarning === true,
    krwCollisionIgnored: obj?.krwCollisionIgnored === true,
    venues,
  };
}

function normalizeAlphaCycle(raw: unknown): AlphaControlCycle | null {
  const obj = asRecordObj(raw);
  if (!obj) return null;
  return {
    source: strOrNull(obj.source),
    days: finiteOr(obj.days, 0),
    firstDate: strOrNull(obj.firstDate),
    ath: finiteOrNull(obj.ath),
    athDate: strOrNull(obj.athDate),
    atl: finiteOrNull(obj.atl),
    atlDate: strOrNull(obj.atlDate),
    rawMaxPumpX: finiteOrNull(obj.rawMaxPumpX),
    cleanMaxPumpX: finiteOrNull(obj.cleanMaxPumpX),
    closeMaxPumpX: finiteOrNull(obj.closeMaxPumpX),
    closeLowDate: strOrNull(obj.closeLowDate),
    closeHighDate: strOrNull(obj.closeHighDate),
    runupFrom180dLowX: finiteOrNull(obj.runupFrom180dLowX),
    athDrawdownPct: finiteOrNull(obj.athDrawdownPct),
    pricePos30dPct: finiteOrNull(obj.pricePos30dPct),
    volRatio7dToPeakPct: finiteOrNull(obj.volRatio7dToPeakPct),
    isGraveyard: obj.isGraveyard === true,
    isExtended180d: obj.isExtended180d === true,
    isSuffocatedWashout: obj.isSuffocatedWashout === true,
  };
}

function normalizeAlphaUnlockLinkage(raw: unknown, fallbackWatchedId: string | null): AlphaControlUnlockLinkage {
  const obj = asRecordObj(raw);
  return {
    watchedTokenId: strOrNull(obj?.watchedTokenId) ?? fallbackWatchedId,
    externalReal30dPct: finiteOrNull(obj?.externalReal30dPct),
    externalReal90dPct: finiteOrNull(obj?.externalReal90dPct),
    externalReal90dTokens: finiteOr(obj?.externalReal90dTokens, 0),
    nominal90dTokens: finiteOr(obj?.nominal90dTokens, 0),
    nextRealUnlockAt: finiteOrNull(obj?.nextRealUnlockAt),
  };
}

function normalizeAlphaEvidences(raw: unknown): AlphaControlEvidence[] {
  if (!Array.isArray(raw)) return [];
  const out: AlphaControlEvidence[] = [];
  for (let i = 0; i < raw.length; i++) {
    const obj = asRecordObj(raw[i]);
    if (!obj || typeof obj.summary !== 'string') continue;
    const dim = obj.dimension;
    const dimension: AlphaControlEvidence['dimension'] =
      dim === 'discovery' || dim === 'control' || dim === 'security' || dim === 'perp'
      || dim === 'krw' || dim === 'cycle' || dim === 'unlock'
        ? dim
        : 'control';
    const st = obj.stance;
    const stance: AlphaControlEvidence['stance'] =
      st === 'supporting' || st === 'conflicting' || st === 'veto' || st === 'neutral'
        ? st
        : 'neutral';
    out.push({
      id: strOrNull(obj.id) ?? `ev-${i}`,
      dimension,
      stance,
      summary: obj.summary,
      measuredAt: finiteOr(obj.measuredAt, 0),
    });
  }
  return out;
}

function normalizeAlphaRecord(raw: unknown): AlphaControlRecord | null {
  const obj = asRecordObj(raw);
  if (!obj) return null;
  const alphaKey = strOrNull(obj.alphaKey);
  const symbol = strOrNull(obj.symbol);
  if (!alphaKey || !symbol) return null;

  const verdict: AlphaControlVerdict = typeof obj.verdict === 'string' && ALPHA_VERDICT_SET.has(obj.verdict)
    ? obj.verdict as AlphaControlVerdict
    : 'watch';
  const tier: AlphaControlTier = obj.tier === 'btw_micro' || obj.tier === 'strong_swing' ? obj.tier : null;
  const windowStage: AlphaWindowStage = typeof obj.windowStage === 'string' && ALPHA_WINDOW_STAGE_SET.has(obj.windowStage)
    ? obj.windowStage as AlphaWindowStage
    : 'window_a_alpha_only';
  const penetrationStatus: AlphaPenetrationStatus =
    typeof obj.penetrationStatus === 'string' && ALPHA_PENETRATION_SET.has(obj.penetrationStatus)
      ? obj.penetrationStatus as AlphaPenetrationStatus
      : 'unpenetrated';
  const alphaStatus: AlphaListingStatus =
    typeof obj.alphaStatus === 'string' && ALPHA_LISTING_STATUS_SET.has(obj.alphaStatus)
      ? obj.alphaStatus as AlphaListingStatus
      : 'ACTIVE';

  const contractAddress = strOrNull(obj.contractAddress);
  const contractShort = strOrNull(obj.contractShort) ?? (contractAddress ? shortHex(contractAddress) : null);
  const evmChainId = isSupportedChainId(obj.evmChainId) ? obj.evmChainId : null;
  const watchedTokenId = strOrNull(obj.watchedTokenId);
  const buckets = normalizeAlphaBuckets(obj.buckets, penetrationStatus);
  const perp = normalizeAlphaPerp(obj.perp, windowStage);
  const evidences = normalizeAlphaEvidences(obj.evidences);
  const primaryEvidence = strOrNull(obj.primaryEvidence) ?? evidences[0]?.summary ?? '等待深扫取证';
  const ageDays = finiteOrNull(obj.ageDays);
  const inDefaultWindow = typeof obj.inDefaultWindow === 'boolean'
    ? obj.inDefaultWindow
    : (ageDays !== null && ageDays >= ALPHA_CONTROL_DEFAULT_MIN_AGE_DAYS && ageDays <= ALPHA_CONTROL_DEFAULT_MAX_AGE_DAYS);
  const trackPool: AlphaTrackPool | undefined = typeof obj.trackPool === 'string' && ALPHA_TRACK_POOL_SET.has(obj.trackPool)
    ? obj.trackPool as AlphaTrackPool
    : undefined;
  const nonEvmManualReview = obj.nonEvmManualReview === true || buckets.penetrationStatus === 'non_evm_light';

  return {
    alphaKey,
    alphaId: strOrNull(obj.alphaId),
    symbol,
    name: strOrNull(obj.name) ?? symbol,
    chainNorm: strOrNull(obj.chainNorm) ?? 'unknown',
    chainIdRaw: strOrNull(obj.chainIdRaw) ?? '',
    evmChainId,
    contractAddress,
    contractShort,
    decimals: finiteOrNull(obj.decimals),
    listingTime: finiteOrNull(obj.listingTime),
    ageDays,
    inDefaultWindow,
    ...(trackPool !== undefined ? { trackPool } : {}),
    ...(nonEvmManualReview ? { nonEvmManualReview: true } : {}),
    onlineTge: obj.onlineTge === true,
    onlineAirdrop: obj.onlineAirdrop === true,
    alphaStatus,
    listingCex: obj.listingCex === true,
    cexCoinName: strOrNull(obj.cexCoinName),
    hasPriceMatchedBnSpot: obj.hasPriceMatchedBnSpot === true,
    bnTags: strArray(obj.bnTags),

    priceUsd: finiteOrNull(obj.priceUsd),
    marketCapUsd: finiteOrNull(obj.marketCapUsd),
    fdvUsd: finiteOrNull(obj.fdvUsd),
    circulatingSupply: finiteOrNull(obj.circulatingSupply),
    totalSupply: finiteOrNull(obj.totalSupply),
    alphaLiquidityUsd: finiteOrNull(obj.alphaLiquidityUsd),
    alphaVolume24hUsd: finiteOrNull(obj.alphaVolume24hUsd),
    dexLiquidityUsd: finiteOrNull(obj.dexLiquidityUsd),
    dexVolume24hUsd: finiteOrNull(obj.dexVolume24hUsd),
    dexTurnoverToLiq24h: finiteOrNull(obj.dexTurnoverToLiq24h),
    totalSpotVol24hUsd: finiteOr(obj.totalSpotVol24hUsd, 0),
    totalVol24hUsd: finiteOr(obj.totalVol24hUsd, 0),
    holdersCount: finiteOrNull(obj.holdersCount),

    verdict,
    tier,
    windowStage: perp.windowStage,
    penetrationStatus: buckets.penetrationStatus,
    vetoCodes: strArray(obj.vetoCodes) as AlphaControlRecord['vetoCodes'],
    failedGates: strArray(obj.failedGates) as AlphaControlRecord['failedGates'],
    effectiveControlMinPct: finiteOrNull(obj.effectiveControlMinPct) ?? buckets.effectiveControlMinPct,
    effectiveControlMaxPct: finiteOrNull(obj.effectiveControlMaxPct) ?? buckets.effectiveControlMaxPct,
    trueFloatMinUsd: finiteOrNull(obj.trueFloatMinUsd) ?? buckets.trueFloatMinUsd,
    trueFloatMaxUsd: finiteOrNull(obj.trueFloatMaxUsd) ?? buckets.trueFloatMaxUsd,

    buckets,
    security: normalizeAlphaSecurity(obj.security),
    perp,
    krw: normalizeAlphaKrw(obj.krw),
    cycle: normalizeAlphaCycle(obj.cycle),
    unlockLinkage: normalizeAlphaUnlockLinkage(obj.unlockLinkage, watchedTokenId),
    topHoldersPreview: normalizeHolderPreview(obj.topHoldersPreview),

    primaryEvidence,
    evidences,

    watchedTokenId,
    discoveredAt: finiteOr(obj.discoveredAt, 0),
    deepScannedAt: finiteOrNull(obj.deepScannedAt),
    updatedAt: finiteOr(obj.updatedAt, 0),
  };
}

function normalizeSourceHealth(raw: unknown): SourceHealthItem[] {
  if (!Array.isArray(raw)) return [];
  const out: SourceHealthItem[] = [];
  for (const item of raw) {
    const obj = asRecordObj(item);
    if (!obj || typeof obj.key !== 'string') continue;
    out.push({
      key: obj.key,
      label: strOrNull(obj.label) ?? obj.key,
      ok: obj.ok !== false,
      degraded: obj.degraded === true,
      at: finiteOrNull(obj.at),
      cooldownUntil: finiteOrNull(obj.cooldownUntil),
      detail: typeof obj.detail === 'string' ? obj.detail : '',
      error: strOrNull(obj.error),
    });
  }
  return out;
}

/**
 * 解析并容错归一 GET /api/token-regime/alpha-control 响应。
 * 兼容会话完整响应与只读令牌脱敏投影（contractAddress 缺失仅留 contractShort、holderShort 替代 address）。
 */
export function parseAlphaControlState(raw: unknown): AlphaControlStateView {
  const obj = asRecordObj(raw);
  if (!obj) throw new Error('Alpha 高控盘追踪响应无效');
  if (typeof obj.samplingEnabled !== 'boolean') throw new Error('Alpha 高控盘追踪响应缺少采样状态');
  if (!Array.isArray(obj.items)) throw new Error('Alpha 高控盘追踪响应缺少 items 列表');

  const items: AlphaControlRecord[] = [];
  for (const item of obj.items) {
    const parsed = normalizeAlphaRecord(item);
    if (parsed) items.push(parsed);
  }

  const defWinObj = asRecordObj(obj.defaultWindow);
  const defaultWindow = {
    minAgeDays: finiteOr(defWinObj?.minAgeDays, ALPHA_CONTROL_DEFAULT_MIN_AGE_DAYS),
    maxAgeDays: finiteOr(defWinObj?.maxAgeDays, ALPHA_CONTROL_DEFAULT_MAX_AGE_DAYS),
  };

  const sources = normalizeSourceHealth(obj.sources);
  const metaObj = asRecordObj(obj.meta);
  const meta: AlphaControlMetaRecord = {
    lastDiscoveryAt: finiteOrNull(metaObj?.lastDiscoveryAt),
    lastDeepScanAt: finiteOrNull(metaObj?.lastDeepScanAt),
    universeTotal: finiteOr(metaObj?.universeTotal, items.length),
    inWindow45_90Count: finiteOr(metaObj?.inWindow45_90Count, items.filter(i => i.inDefaultWindow).length),
    sources: normalizeSourceHealth(metaObj?.sources ?? sources),
    updatedAt: finiteOr(metaObj?.updatedAt, finiteOr(obj.generatedAt, 0)),
    ...(finiteOrNull(metaObj?.trackedCount) !== null ? { trackedCount: finiteOr(metaObj?.trackedCount, items.length) } : {}),
    ...(finiteOrNull(metaObj?.oldWashoutTrackedCount) !== null
      ? { oldWashoutTrackedCount: finiteOr(metaObj?.oldWashoutTrackedCount, 0) }
      : {}),
    ...(finiteOrNull(metaObj?.deepScannedCount) !== null ? { deepScannedCount: finiteOr(metaObj?.deepScannedCount, 0) } : {}),
    ...(finiteOrNull(metaObj?.pendingDeepScanCount) !== null ? { pendingDeepScanCount: finiteOr(metaObj?.pendingDeepScanCount, 0) } : {}),
  };

  const countsObj = asRecordObj(obj.counts);
  const counts = {
    total: finiteOr(countsObj?.total, items.length),
    inDefaultWindow: finiteOr(countsObj?.inDefaultWindow, items.filter(i => i.inDefaultWindow).length),
    candidate: finiteOr(countsObj?.candidate, items.filter(i => i.verdict === 'candidate').length),
    candidateInDefaultWindow: finiteOr(
      countsObj?.candidateInDefaultWindow,
      items.filter(i => i.verdict === 'candidate' && i.inDefaultWindow).length,
    ),
    watch: finiteOr(countsObj?.watch, items.filter(i => i.verdict === 'watch').length),
    rejected: finiteOr(countsObj?.rejected, items.filter(i => i.verdict === 'rejected').length),
    oldWashoutTotal: finiteOr(countsObj?.oldWashoutTotal, items.filter(i => isOldWashoutAlphaRecord(i)).length),
    oldWashoutCandidate: finiteOr(
      countsObj?.oldWashoutCandidate,
      items.filter(i => isOldWashoutAlphaRecord(i) && i.verdict === 'candidate').length,
    ),
    candidateInOldWashout: finiteOr(
      countsObj?.candidateInOldWashout,
      items.filter(i => isOldWashoutAlphaRecord(i) && i.verdict === 'candidate').length,
    ),
  };

  return {
    generatedAt: finiteOr(obj.generatedAt, 0),
    samplingEnabled: obj.samplingEnabled,
    storageAvailable: obj.storageAvailable !== false,
    storageError: strOrNull(obj.storageError),
    defaultWindow,
    meta,
    sources,
    counts,
    items,
  };
}

/** 判定当前 Alpha 状态是否来自只读令牌短地址投影（contractAddress 被脱敏省略而保留 contractShort）。 */
export function isAlphaControlReadOnlyProjection(view: AlphaControlStateView): boolean {
  for (const item of view.items) {
    if (item.contractAddress === null && item.contractShort !== null) return true;
    for (const holder of item.topHoldersPreview) {
      if (holder.address === '' && holder.shortAddress !== '—') return true;
    }
  }
  return false;
}

export function resolveAlphaAgeRange(
  agePreset: AlphaAgePreset,
  minAgeDaysInput: string,
  maxAgeDaysInput: string,
): { minAgeDays: number | null; maxAgeDays: number | null; invalid: boolean } {
  if (agePreset !== 'custom') {
    const spec = ALPHA_AGE_PRESET_SPECS.find(s => s.key === agePreset) ?? ALPHA_AGE_PRESET_SPECS[0]!;
    return { minAgeDays: spec.minAgeDays, maxAgeDays: spec.maxAgeDays, invalid: false };
  }
  const parseBound = (raw: string): number | null | 'invalid' => {
    const t = raw.trim();
    if (t === '') return null;
    const n = Number(t);
    if (!Number.isFinite(n) || n < 0 || n > 3650) return 'invalid';
    return n;
  };
  const minVal = parseBound(minAgeDaysInput);
  const maxVal = parseBound(maxAgeDaysInput);
  if (minVal === 'invalid' || maxVal === 'invalid') {
    return { minAgeDays: null, maxAgeDays: null, invalid: true };
  }
  if (minVal !== null && maxVal !== null && minVal > maxVal) {
    return { minAgeDays: minVal, maxAgeDays: maxVal, invalid: true };
  }
  return { minAgeDays: minVal, maxAgeDays: maxVal, invalid: false };
}

/**
 * 按上线天数窗口、永续窗口、Pre-TGE、币种搜索与三栏裁决过滤 Alpha 高控盘追踪列表，
 * 并按零黑盒分数的确定性比较器 compareAlphaControlRecords 排序。
 */
export function filterAlphaControlItems(
  rows: readonly AlphaControlRecord[],
  opts: AlphaControlFilterOptions,
): AlphaControlFilterResult {
  const { minAgeDays, maxAgeDays, invalid } = resolveAlphaAgeRange(opts.agePreset, opts.minAgeDays, opts.maxAgeDays);
  if (invalid) {
    return {
      windowItems: [],
      items: [],
      counts: { candidate: 0, watch: 0, rejected: 0, all: 0 },
      effectiveMinAgeDays: minAgeDays,
      effectiveMaxAgeDays: maxAgeDays,
      rangeInvalid: true,
    };
  }

  const q = opts.query.trim().toLowerCase();
  const hasQ = q.length > 0;
  const hasAgeBound = minAgeDays !== null || maxAgeDays !== null;

  const windowItems: AlphaControlRecord[] = [];
  let candidate = 0;
  let watch = 0;
  let rejected = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (opts.agePreset === 'old_washout') {
      if (!isOldWashoutAlphaRecord(row)) continue;
    } else if (hasAgeBound) {
      if (row.ageDays === null || !Number.isFinite(row.ageDays)) continue;
      if (minAgeDays !== null && row.ageDays < minAgeDays) continue;
      if (maxAgeDays !== null && row.ageDays > maxAgeDays) continue;
    }
    if (opts.windowStage !== 'all' && row.windowStage !== opts.windowStage) continue;
    if (opts.preTgeOnly && !row.onlineTge) continue;
    if (hasQ) {
      const hit = row.symbol.toLowerCase().includes(q)
        || row.name.toLowerCase().includes(q)
        || row.chainNorm.toLowerCase().includes(q)
        || (row.contractShort !== null && row.contractShort.toLowerCase().includes(q))
        || (row.contractAddress !== null && row.contractAddress.toLowerCase().includes(q));
      if (!hit) continue;
    }
    windowItems.push(row);
    if (row.verdict === 'candidate') candidate++;
    else if (row.verdict === 'watch') watch++;
    else rejected++;
  }

  const verdictMatched = opts.verdict === 'all'
    ? [...windowItems]
    : windowItems.filter(row => row.verdict === opts.verdict);
  verdictMatched.sort(compareAlphaControlRecords);

  return {
    windowItems,
    items: verdictMatched,
    counts: { candidate, watch, rejected, all: windowItems.length },
    effectiveMinAgeDays: minAgeDays,
    effectiveMaxAgeDays: maxAgeDays,
    rangeInvalid: false,
  };
}

export interface AlphaWatchlistDraftResult {
  draft: WatchlistDraft;
  mode: 'verified_evm' | 'perp_only';
  skipDexSearch: boolean;
  bannerTone: 'success' | 'info';
  bannerText: string;
}

function resolveSupportedEvmChainId(row: AlphaControlRecord): TokenRegimeChainId | null {
  if (row.chainNorm === 'ethereum') return 1;
  if (row.chainNorm === 'bsc') return 56;
  if (row.chainNorm === 'base') return 8453;
  if (row.evmChainId !== null && isSupportedChainId(row.evmChainId)) return row.evmChainId;
  return null;
}

/**
 * 将 Alpha 高控盘追踪行安全转换为深度观察池草稿：
 * - ETH/BSC/Base 且具备有效 0x 合约地址：预填官方合约并跳过 DexScreener 模糊搜索（防同名假币）；
 * - 非 ETH/BSC/Base 链或无完整 EVM 合约：清空 EVM 合约字段并明示纯衍生品模式入池；
 * - 始终交由用户人工核对后点击「确认加入观察池」。
 */
export function alphaRowToWatchlistDraft(row: AlphaControlRecord): AlphaWatchlistDraftResult {
  const symbol = normalizeSymbol(row.symbol);
  const displayName = (row.name || symbol).trim().slice(0, 48);
  const totalSupply = typeof row.totalSupply === 'number' && Number.isFinite(row.totalSupply) && row.totalSupply > 0 && row.totalSupply <= 1e18
    ? String(row.totalSupply)
    : '';
  const ageText = fmtAlphaAgeDays(row.ageDays);
  const ctrlText = fmtAlphaControlRange(row.effectiveControlMinPct, row.effectiveControlMaxPct, row.penetrationStatus);
  const floatText = fmtAlphaFloatRangeUsd(row.trueFloatMinUsd, row.trueFloatMaxUsd, row.penetrationStatus);

  const supportedChainId = resolveSupportedEvmChainId(row);
  const hasValidEvmContract = supportedChainId !== null
    && typeof row.contractAddress === 'string'
    && isValidEvmAddress(row.contractAddress);

  if (hasValidEvmContract) {
    const normalizedAddr = normalizeEvmAddress(row.contractAddress!);
    const decimals = typeof row.decimals === 'number' && Number.isInteger(row.decimals) && row.decimals >= 0 && row.decimals <= 36
      ? String(row.decimals)
      : '18';
    const notes = `Alpha 核验入池(${alphaChainLabel(row.chainNorm)}, ${ageText}, 控盘 ${ctrlText}, 游离 ${floatText})`.slice(0, 200);
    const goPlusChecked = row.security.verdict === 'CLEAN' || row.security.verdict === 'CAUTION';
    return {
      draft: {
        ...EMPTY_WATCHLIST_DRAFT,
        symbol,
        displayName,
        totalSupply,
        notes,
        chainId: String(supportedChainId),
        tokenAddress: normalizedAddr,
        decimals,
      },
      mode: 'verified_evm',
      skipDexSearch: true,
      bannerTone: 'success',
      bannerText: goPlusChecked
        ? '合约来自 Binance Alpha 官方列表并已完成 GoPlus/价格校验（已跳过 DexScreener 模糊搜索防同名假币），请人工核对后点击确认加入。'
        : '合约来自 Binance Alpha 官方列表（已跳过 DexScreener 模糊搜索防同名假币；GoPlus 安全待复核），请人工核对后点击确认加入。',
    };
  }

  const shortAddr = row.contractShort ?? (row.contractAddress ? shortHex(row.contractAddress) : null);
  const notes = `Alpha 原链 ${alphaChainLabel(row.chainNorm)}${shortAddr ? `(${shortAddr})` : ''}，纯衍生品模式入池(${ageText}, 控盘 ${ctrlText})`.slice(0, 200);
  return {
    draft: {
      ...EMPTY_WATCHLIST_DRAFT,
      symbol,
      displayName,
      totalSupply,
      notes,
      chainId: '1',
      tokenAddress: '',
      decimals: '18',
    },
    mode: 'perp_only',
    skipDexSearch: true,
    bannerTone: 'info',
    bannerText: `当前标的原始链为 ${alphaChainLabel(row.chainNorm)}${shortAddr ? `（${shortAddr}）` : ''}，已清空 EVM 合约字段，暂以纯衍生品模式加入深度观察池，请人工核对后点击确认加入。`,
  };
}

export function buildAlphaControlRefreshBody(
  options?: { alphaKey?: string | null; requestId?: string | null },
): { alphaKey?: string; requestId?: string } {
  const body: { alphaKey?: string; requestId?: string } = {};
  const alphaKey = typeof options?.alphaKey === 'string' ? options.alphaKey.trim() : '';
  if (alphaKey) body.alphaKey = alphaKey;
  const requestId = typeof options?.requestId === 'string' ? options.requestId.trim() : '';
  if (requestId) body.requestId = requestId;
  return body;
}

export function readAlphaCandidate45_90Count(
  kpis: TokenRegimeStateView['kpis'] & { alphaCandidate45_90Count?: number },
): number | null {
  const v = kpis.alphaCandidate45_90Count;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null;
}

export function alphaChainLabel(chainNorm: string): string {
  switch (chainNorm.toLowerCase()) {
    case 'ethereum': return 'ETH';
    case 'bsc': return 'BSC';
    case 'base': return 'Base';
    case 'arbitrum': return 'Arb';
    case 'optimism': return 'OP';
    case 'polygon': return 'Polygon';
    case 'avalanche': return 'Avax';
    case 'linea': return 'Linea';
    case 'sonic': return 'Sonic';
    case 'solana': return 'Solana';
    case 'sui': return 'Sui';
    case 'tron': return 'TRON';
    default: return chainNorm ? chainNorm.toUpperCase() : '未知链';
  }
}

export function alphaVerdictBadge(
  verdict: AlphaControlVerdict,
  tier: AlphaControlTier,
): { text: string; tone: 'ok' | 'accent' | 'warning' | 'danger' | 'muted' } {
  if (verdict === 'candidate') {
    if (tier === 'btw_micro') return { text: '超轻极控 <$3M', tone: 'ok' };
    return { text: '强控波段', tone: 'accent' };
  }
  if (verdict === 'watch') return { text: '观察待过考', tone: 'warning' };
  return { text: '排雷淘汰', tone: 'danger' };
}

export function alphaPenetrationBadge(
  status: AlphaPenetrationStatus,
): { text: string; tone: 'ok' | 'warning' | 'muted' } {
  switch (status) {
    case 'full': return { text: '已穿透', tone: 'ok' };
    case 'non_evm_light': return { text: '非 EVM 轻穿透', tone: 'warning' };
    case 'partial': return { text: '部分穿透', tone: 'warning' };
    case 'unpenetrated': return { text: '未穿透', tone: 'muted' };
  }
}

export function alphaWindowStageLabel(stage: AlphaWindowStage): string {
  switch (stage) {
    case 'window_b': return 'Window B · BN永续';
    case 'window_a_perp': return 'Window A · 外所永续';
    case 'window_a_alpha_only': return '仅 Alpha';
  }
}

export function alphaSecurityBadge(
  verdict: AlphaSecurityVerdict,
): { text: string; tone: 'ok' | 'warning' | 'danger' | 'muted' } {
  switch (verdict) {
    case 'CLEAN': return { text: '安全通过', tone: 'ok' };
    case 'CAUTION': return { text: '代理/提醒', tone: 'warning' };
    case 'CRITICAL_TRAP': return { text: '高危后门', tone: 'danger' };
    case 'UNKNOWN': return { text: '未核验', tone: 'muted' };
  }
}

export function alphaHolderBucketBadge(
  bucket: AlphaHolderBucket,
): { text: string; tone: 'ok' | 'accent' | 'warning' | 'danger' | 'muted' } {
  switch (bucket) {
    case 'hard_lock_contract': return { text: '桶1·硬合约锁', tone: 'ok' };
    case 'controlled_eoa': return { text: '桶2·裸EOA', tone: 'accent' };
    case 'korean_cex': return { text: '桶3A·韩所托管', tone: 'danger' };
    case 'bridge_suspected': return { text: '跨链桥假象', tone: 'danger' };
    case 'global_cex_custody': return { text: '桶3B·国际所托管', tone: 'warning' };
    case 'dex_lp': return { text: '桶4·DEX池', tone: 'muted' };
    case 'burn': return { text: '黑洞销毁', tone: 'muted' };
    case 'unclassified': return { text: '未区分', tone: 'muted' };
  }
}

export function alphaEvidenceStanceBadge(
  stance: AlphaControlEvidence['stance'],
): { text: string; tone: 'ok' | 'warning' | 'danger' | 'muted' } {
  switch (stance) {
    case 'veto': return { text: '排雷红线', tone: 'danger' };
    case 'supporting': return { text: '支持证据', tone: 'ok' };
    case 'conflicting': return { text: '冲突/闸门', tone: 'warning' };
    case 'neutral': return { text: '中性提示', tone: 'muted' };
  }
}

export function fmtAlphaPct(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${v.toFixed(digits)}%`;
}

export function fmtAlphaAgeDays(ageDays: number | null | undefined): string {
  if (ageDays === null || ageDays === undefined || !Number.isFinite(ageDays)) return '上线日未知';
  if (ageDays < 1) return '<1天';
  return `${Math.round(ageDays)}天`;
}

export function fmtAlphaControlRange(
  minPct: number | null | undefined,
  maxPct: number | null | undefined,
  penetrationStatus: AlphaPenetrationStatus,
  top50LivePct?: number | null,
): string {
  if (penetrationStatus === 'non_evm_light') {
    return typeof top50LivePct === 'number' && Number.isFinite(top50LivePct)
      ? `Top50 ${top50LivePct.toFixed(1)}%`
      : '轻穿透待核';
  }
  if (penetrationStatus === 'unpenetrated' || minPct === null || minPct === undefined || !Number.isFinite(minPct)) {
    return '未穿透';
  }
  if (maxPct !== null && maxPct !== undefined && Number.isFinite(maxPct) && Math.abs(maxPct - minPct) >= 0.05) {
    return `${minPct.toFixed(1)}%–${maxPct.toFixed(1)}%`;
  }
  return `${minPct.toFixed(1)}%`;
}

export function fmtAlphaFloatRangeUsd(
  minUsd: number | null | undefined,
  maxUsd: number | null | undefined,
  penetrationStatus: AlphaPenetrationStatus,
  estimatedMaxUsd?: number | null,
): string {
  if (penetrationStatus === 'non_evm_light') {
    return typeof estimatedMaxUsd === 'number' && Number.isFinite(estimatedMaxUsd)
      ? `估算 ≤ ${fmtCompactUsd(estimatedMaxUsd)}`
      : '需人工估算';
  }
  if (penetrationStatus === 'unpenetrated' || maxUsd === null || maxUsd === undefined || !Number.isFinite(maxUsd)) {
    return '未穿透';
  }
  if (minUsd !== null && minUsd !== undefined && Number.isFinite(minUsd) && Math.abs(maxUsd - minUsd) >= 1_000) {
    return `${fmtCompactUsd(minUsd)}–${fmtCompactUsd(maxUsd)}`;
  }
  return fmtCompactUsd(maxUsd);
}

export {
  ADDRESS_TAG_LABELS,
  ALPHA_CONTROL_DEFAULT_MAX_AGE_DAYS,
  ALPHA_CONTROL_DEFAULT_MIN_AGE_DAYS,
  DEFAULT_TOKEN_REGIME_ALERT_CONFIG,
  isOldWashoutAlphaRecord,
  REGIME_PHASE_META,
  TOKEN_REGIME_ALERT_BOUNDS,
  UNLOCK_CATEGORY_LABELS,
  type AlphaControlRecord,
  type AlphaControlRefreshResult,
  type AlphaControlStateView,
  type DetailTimeRange,
  type PerpHistoryInterval,
};
