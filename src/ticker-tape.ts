// 工作台底部行情滚动条（Ticker Tape）共享契约、边界校验与纯展示计算；零 node:* 依赖，前后端共用。

export const TICKER_TAPE_PATH = '/api/ticker-tape';
export const TICKER_TAPE_CONFIG_PATH = '/api/ticker-tape/config';
export const TICKER_TAPE_REFRESH_MS = 5_000;
export const TICKER_TAPE_TIMEOUT_MS = 8_000;
export const TICKER_MAX_FUTURE_MS = 5_000;

export const TICKER_SECTIONS = ['perpetual', 'oil', 'goldoil', 'hynix', 'anthropic', 'optionsIv'] as const;
export type TickerSectionId = typeof TICKER_SECTIONS[number];

export const TICKER_SPEED_PROFILES = ['slow', 'normal', 'fast'] as const;
export type TickerSpeedProfile = typeof TICKER_SPEED_PROFILES[number];

export const DEFAULT_TICKER_SYMBOLS = ['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE', 'HYPE', 'SUI', 'AVAX', 'LINK'] as const;
export const MAX_CUSTOM_TICKER_SYMBOLS = 24;
export const MAX_AUTO_POSITION_SYMBOLS = 16;
export const MAX_TICKER_ITEMS = 36;
export const MAX_AVAILABLE_TICKER_SYMBOLS = 300;
export const TICKER_SYMBOL_RE = /^[A-Z0-9][A-Z0-9._-]{0,19}$/;

export const TICKER_CATEGORIES = ['perp', 'spot', 'commodity', 'equity', 'iv'] as const;
export type TickerCategory = typeof TICKER_CATEGORIES[number];

export const TICKER_SOURCES = ['perpetual', 'oil', 'goldoil', 'hynix', 'anthropic', 'optionsIv', 'varDirectory'] as const;
export type TickerSourceId = typeof TICKER_SOURCES[number];

export const TICKER_TARGET_PAGES = ['monitor', 'oil', 'hynix', 'goldoil', 'options', 'var-screener'] as const;
export type TickerTargetPage = typeof TICKER_TARGET_PAGES[number];

export const TICKER_VALUE_UNITS = ['usd', 'usdt_bbl', 'usdt_oz', 'vol_pts'] as const;
export type TickerValueUnit = typeof TICKER_VALUE_UNITS[number];

export const TICKER_SECONDARY_UNITS = ['pct', 'pct_annual', 'pts', 'usdt_bbl', 'bbl_per_oz'] as const;
export type TickerSecondaryUnit = typeof TICKER_SECONDARY_UNITS[number];

export const TICKER_DIRECTIONS = ['up', 'down', 'flat'] as const;
export type TickerDirection = typeof TICKER_DIRECTIONS[number];

export interface TickerSecondaryMetric {
  label: string;
  value: number;
  unit: TickerSecondaryUnit;
  signed: boolean;
}

export interface TickerTapeItem {
  id: string;
  symbol: string;
  category: TickerCategory;
  venue: string;
  source: TickerSourceId;
  value: number;
  valueUnit: TickerValueUnit;
  secondary: TickerSecondaryMetric | null;
  direction: TickerDirection;
  updatedAt: number;
  staleAfterMs: number;
  stale: boolean;
  targetPage: TickerTargetPage;
  href: string;
  /** 仅标记当前条目是否因持有该标而被关注；绝不携带仓位方向、数量、金额或账户信息。 */
  fromPosition?: boolean;
}

export interface TickerTapeView {
  schemaVersion: 1;
  /** 最新一条行情的源时间戳（毫秒）；无条目时为 null。不含请求时刻，保证未变化时命中 204。 */
  latestUpdatedAt: number | null;
  activeSources: TickerSourceId[];
  liveCount: number;
  staleCount: number;
  items: TickerTapeItem[];
  speed?: TickerSpeedProfile;
  configRevision?: number;
}

export interface TickerTapeConfigFields {
  schemaVersion: 1;
  sections: Record<TickerSectionId, boolean>;
  symbols: string[];
  autoImportPositions: boolean;
  pinPositionsFirst: boolean;
  markPositions: boolean;
  speed: TickerSpeedProfile;
}

export interface TickerTapeConfig extends TickerTapeConfigFields {
  revision: number;
  updatedAt: number | null;
}

export interface TickerTapeConfigSaveInput {
  expectedRevision: number;
  sections: Record<TickerSectionId, boolean>;
  symbols: string[];
  autoImportPositions: boolean;
  pinPositionsFirst: boolean;
  markPositions: boolean;
  speed: TickerSpeedProfile;
}

export interface TickerAvailableSymbol {
  symbol: string;
  category: 'perp' | 'equity';
  venueCount: number;
}

export interface TickerDetectedPositions {
  symbols: string[];
  unmappedCount: number;
  sourcesReady: boolean;
}

export interface TickerTapeConfigView {
  schemaVersion: 1;
  config: TickerTapeConfig;
  defaults: TickerTapeConfigFields;
  sectionsAvailable: Record<TickerSectionId, boolean>;
  detectedPositions: TickerDetectedPositions;
  availableSymbols: TickerAvailableSymbol[];
  storageError: string | null;
}

export type TickerSpeedBand = 'xs' | 'sm' | 'md' | 'lg' | 'xl';

const CATEGORY_SET = new Set<string>(TICKER_CATEGORIES);
const SOURCE_SET = new Set<string>(TICKER_SOURCES);
const SECTION_SET = new Set<string>(TICKER_SECTIONS);
const SPEED_PROFILE_SET = new Set<string>(TICKER_SPEED_PROFILES);
const TARGET_SET = new Set<string>(TICKER_TARGET_PAGES);
const VALUE_UNIT_SET = new Set<string>(TICKER_VALUE_UNITS);
const SECONDARY_UNIT_SET = new Set<string>(TICKER_SECONDARY_UNITS);
const DIRECTION_SET = new Set<string>(TICKER_DIRECTIONS);
const SAFE_HREF_RE = /^#\/[a-z0-9/_-]+$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonEmptyString(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLen ? trimmed : null;
}

function parseSecondary(raw: unknown): TickerSecondaryMetric | null {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw)) throw new Error('行情副指标格式无效');
  const label = nonEmptyString(raw.label, 24);
  const value = finiteNumber(raw.value);
  const unit = typeof raw.unit === 'string' && SECONDARY_UNIT_SET.has(raw.unit) ? raw.unit as TickerSecondaryUnit : null;
  const signed = typeof raw.signed === 'boolean' ? raw.signed : null;
  if (!label || value === null || !unit || signed === null) throw new Error('行情副指标字段无效');
  return { label, value, unit, signed };
}

function parseItem(raw: unknown): TickerTapeItem {
  if (!isRecord(raw)) throw new Error('行情条目格式无效');
  const id = nonEmptyString(raw.id, 64);
  const symbol = nonEmptyString(raw.symbol, 32);
  const category = typeof raw.category === 'string' && CATEGORY_SET.has(raw.category) ? raw.category as TickerCategory : null;
  const venue = nonEmptyString(raw.venue, 32);
  const source = typeof raw.source === 'string' && SOURCE_SET.has(raw.source) ? raw.source as TickerSourceId : null;
  const value = finiteNumber(raw.value);
  const valueUnit = typeof raw.valueUnit === 'string' && VALUE_UNIT_SET.has(raw.valueUnit) ? raw.valueUnit as TickerValueUnit : null;
  const direction = typeof raw.direction === 'string' && DIRECTION_SET.has(raw.direction) ? raw.direction as TickerDirection : null;
  const updatedAt = finiteNumber(raw.updatedAt);
  const staleAfterMs = finiteNumber(raw.staleAfterMs);
  const stale = typeof raw.stale === 'boolean' ? raw.stale : null;
  const targetPage = typeof raw.targetPage === 'string' && TARGET_SET.has(raw.targetPage) ? raw.targetPage as TickerTargetPage : null;
  const href = typeof raw.href === 'string' && SAFE_HREF_RE.test(raw.href) ? raw.href : null;
  if (
    !id || !symbol || !category || !venue || !source
    || value === null || value <= 0 || !valueUnit
    || !direction || updatedAt === null || updatedAt <= 0
    || staleAfterMs === null || staleAfterMs <= 0 || stale === null
    || !targetPage || !href
  ) {
    throw new Error('行情条目字段无效');
  }
  if (raw.fromPosition !== undefined && typeof raw.fromPosition !== 'boolean') {
    throw new Error('行情持仓标记无效');
  }
  return {
    id,
    symbol,
    category,
    venue,
    source,
    value,
    valueUnit,
    secondary: parseSecondary(raw.secondary),
    direction,
    updatedAt,
    staleAfterMs,
    stale,
    targetPage,
    href,
    ...(raw.fromPosition === true ? { fromPosition: true } : {}),
  };
}

/** 前端边界解析：拒绝非法结构，抛错后 useLiveResource 保留上次有效快照。 */
export function parseTickerTapeView(raw: unknown): TickerTapeView {
  if (!isRecord(raw) || raw.schemaVersion !== 1) throw new Error('行情滚动条响应格式无效');
  const latestUpdatedAt = raw.latestUpdatedAt === null ? null : finiteNumber(raw.latestUpdatedAt);
  if (raw.latestUpdatedAt !== null && (latestUpdatedAt === null || latestUpdatedAt <= 0)) {
    throw new Error('行情时间戳格式无效');
  }
  if (!Array.isArray(raw.activeSources) || !Array.isArray(raw.items)) {
    throw new Error('行情列表格式无效');
  }
  const activeSources: TickerSourceId[] = [];
  for (const source of raw.activeSources) {
    if (typeof source !== 'string' || !SOURCE_SET.has(source)) throw new Error('行情来源标识无效');
    activeSources.push(source as TickerSourceId);
  }
  const liveCount = finiteNumber(raw.liveCount);
  const staleCount = finiteNumber(raw.staleCount);
  if (
    liveCount === null || !Number.isInteger(liveCount) || liveCount < 0
    || staleCount === null || !Number.isInteger(staleCount) || staleCount < 0
  ) {
    throw new Error('行情统计数量无效');
  }
  let speed: TickerSpeedProfile | undefined;
  if (raw.speed !== undefined) {
    if (typeof raw.speed !== 'string' || !SPEED_PROFILE_SET.has(raw.speed)) {
      throw new Error('行情滚动速度档位无效');
    }
    speed = raw.speed as TickerSpeedProfile;
  }
  let configRevision: number | undefined;
  if (raw.configRevision !== undefined) {
    const rev = finiteNumber(raw.configRevision);
    if (rev === null || !Number.isInteger(rev) || rev < 0) {
      throw new Error('行情配置版本号无效');
    }
    configRevision = rev;
  }
  const items = raw.items.slice(0, 40).map(parseItem);
  return {
    schemaVersion: 1,
    latestUpdatedAt,
    activeSources,
    liveCount,
    staleCount,
    items,
    ...(speed !== undefined ? { speed } : {}),
    ...(configRevision !== undefined ? { configRevision } : {}),
  };
}

export function defaultTickerTapeConfigFields(): TickerTapeConfigFields {
  return {
    schemaVersion: 1,
    sections: {
      perpetual: true,
      oil: true,
      goldoil: true,
      hynix: true,
      anthropic: true,
      optionsIv: true,
    },
    symbols: [...DEFAULT_TICKER_SYMBOLS],
    autoImportPositions: true,
    pinPositionsFirst: true,
    markPositions: true,
    speed: 'normal',
  };
}

export function defaultTickerTapeConfig(): TickerTapeConfig {
  return {
    ...defaultTickerTapeConfigFields(),
    revision: 0,
    updatedAt: null,
  };
}

export function normalizeTickerSymbolInput(raw: string): string | null {
  const cleaned = raw.trim().toUpperCase();
  if (!cleaned || !TICKER_SYMBOL_RE.test(cleaned)) return null;
  return cleaned;
}

function parseSectionsRecord(raw: unknown, label: string): Record<TickerSectionId, boolean> {
  if (!isRecord(raw)) throw new Error(`${label}格式无效`);
  const keys = Object.keys(raw);
  if (keys.length !== TICKER_SECTIONS.length) throw new Error(`${label}条目不完整`);
  const out = {} as Record<TickerSectionId, boolean>;
  for (const key of keys) {
    if (!SECTION_SET.has(key)) throw new Error(`${label}包含未知板块：${key}`);
    if (typeof raw[key] !== 'boolean') throw new Error(`${label}开关须为布尔值`);
    out[key as TickerSectionId] = raw[key] as boolean;
  }
  return out;
}

export function parseTickerSymbolList(raw: unknown, maxCount = MAX_CUSTOM_TICKER_SYMBOLS): string[] {
  if (!Array.isArray(raw)) throw new Error('行情品种列表格式无效');
  if (raw.length > maxCount) throw new Error(`自选品种最多 ${maxCount} 个`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error('行情品种代码须为字符串');
    const sym = normalizeTickerSymbolInput(item);
    if (!sym) throw new Error(`行情品种代码无效：${item.slice(0, 24)}`);
    if (!seen.has(sym)) {
      seen.add(sym);
      out.push(sym);
    }
  }
  return out;
}

function parseTickerConfigFields(raw: Record<string, unknown>): TickerTapeConfigFields {
  if (raw.schemaVersion !== 1) throw new Error('底栏设置版本不受支持');
  const sections = parseSectionsRecord(raw.sections, '板块开关');
  const symbols = parseTickerSymbolList(raw.symbols, MAX_CUSTOM_TICKER_SYMBOLS);
  if (typeof raw.autoImportPositions !== 'boolean') throw new Error('自动导入持仓开关无效');
  if (typeof raw.pinPositionsFirst !== 'boolean') throw new Error('持仓置顶开关无效');
  if (typeof raw.markPositions !== 'boolean') throw new Error('持仓徽章开关无效');
  if (typeof raw.speed !== 'string' || !SPEED_PROFILE_SET.has(raw.speed)) throw new Error('滚动速度档位无效');
  return {
    schemaVersion: 1,
    sections,
    symbols,
    autoImportPositions: raw.autoImportPositions,
    pinPositionsFirst: raw.pinPositionsFirst,
    markPositions: raw.markPositions,
    speed: raw.speed as TickerSpeedProfile,
  };
}

export function parseTickerTapeConfig(raw: unknown): TickerTapeConfig {
  if (!isRecord(raw)) throw new Error('底栏设置格式无效');
  const fields = parseTickerConfigFields(raw);
  const revision = finiteNumber(raw.revision);
  if (revision === null || !Number.isInteger(revision) || revision < 0) throw new Error('底栏设置版本号无效');
  let updatedAt: number | null = null;
  if (raw.updatedAt !== null && raw.updatedAt !== undefined) {
    const ts = finiteNumber(raw.updatedAt);
    if (ts === null || !Number.isInteger(ts) || ts <= 0) throw new Error('底栏设置更新时间无效');
    updatedAt = ts;
  }
  return { ...fields, revision, updatedAt };
}

export function parseTickerTapeConfigView(raw: unknown): TickerTapeConfigView {
  if (!isRecord(raw) || raw.schemaVersion !== 1) throw new Error('底栏设置响应格式无效');
  const config = parseTickerTapeConfig(raw.config);
  if (!isRecord(raw.defaults)) throw new Error('默认配置格式无效');
  const defaults = parseTickerConfigFields(raw.defaults);
  const sectionsAvailable = parseSectionsRecord(raw.sectionsAvailable, '板块可用状态');
  if (!isRecord(raw.detectedPositions)) throw new Error('持仓识别结果格式无效');
  const detectedRaw = raw.detectedPositions;
  const detectedSymbols = parseTickerSymbolList(detectedRaw.symbols, MAX_CUSTOM_TICKER_SYMBOLS);
  const unmappedCount = finiteNumber(detectedRaw.unmappedCount);
  if (unmappedCount === null || !Number.isInteger(unmappedCount) || unmappedCount < 0) {
    throw new Error('未匹配持仓计数无效');
  }
  if (typeof detectedRaw.sourcesReady !== 'boolean') throw new Error('持仓源就绪标志无效');
  if (!Array.isArray(raw.availableSymbols)) throw new Error('候选品种目录格式无效');
  const availableSymbols: TickerAvailableSymbol[] = [];
  for (const entry of raw.availableSymbols.slice(0, MAX_AVAILABLE_TICKER_SYMBOLS)) {
    if (!isRecord(entry)) throw new Error('候选品种项格式无效');
    const symbol = typeof entry.symbol === 'string' ? normalizeTickerSymbolInput(entry.symbol) : null;
    const category = entry.category === 'perp' || entry.category === 'equity' ? entry.category : null;
    const venueCount = finiteNumber(entry.venueCount);
    if (!symbol || !category || venueCount === null || !Number.isInteger(venueCount) || venueCount < 1) {
      throw new Error('候选品种字段无效');
    }
    availableSymbols.push({ symbol, category, venueCount });
  }
  let storageError: string | null = null;
  if (raw.storageError !== null && raw.storageError !== undefined) {
    if (typeof raw.storageError !== 'string') throw new Error('存储状态说明格式无效');
    storageError = raw.storageError.slice(0, 240);
  }
  return {
    schemaVersion: 1,
    config,
    defaults,
    sectionsAvailable,
    detectedPositions: {
      symbols: detectedSymbols,
      unmappedCount,
      sourcesReady: detectedRaw.sourcesReady,
    },
    availableSymbols,
    storageError,
  };
}

/** 本地时钟二次复核单条行情新鲜度（L049：轮询周期不等于数据有效期）。 */
export function isTickerItemStale(
  item: Pick<TickerTapeItem, 'stale' | 'updatedAt' | 'staleAfterMs'>,
  now: number,
): boolean {
  if (item.stale) return true;
  if (!Number.isFinite(now)) return false;
  return now - item.updatedAt > item.staleAfterMs || item.updatedAt > now + TICKER_MAX_FUTURE_MS;
}

const FMT_0 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
const FMT_1 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const FMT_2 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const FMT_3 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
const FMT_4 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 4 });
const FMT_6 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 6, maximumFractionDigits: 6 });

export function formatTickerValue(value: number, unit: TickerValueUnit): string {
  if (!Number.isFinite(value)) return '--';
  if (unit === 'vol_pts') return `${FMT_1.format(value)}%`;
  if (unit === 'usdt_bbl' || unit === 'usdt_oz') return `$${FMT_2.format(value)}`;
  if (value >= 100_000) return `$${FMT_0.format(value)}`;
  if (value >= 10_000) return `$${FMT_1.format(value)}`;
  if (value >= 10) return `$${FMT_2.format(value)}`;
  if (value >= 1) return `$${FMT_3.format(value)}`;
  if (value >= 0.01) return `$${FMT_4.format(value)}`;
  return `$${FMT_6.format(value)}`;
}

export function formatTickerSecondary(secondary: TickerSecondaryMetric | null): string | null {
  if (!secondary || !Number.isFinite(secondary.value)) return null;
  const sign = secondary.signed ? (secondary.value > 0 ? '+' : secondary.value < 0 ? '-' : '') : '';
  const abs = Math.abs(secondary.value);
  switch (secondary.unit) {
    case 'pct':
      return `${secondary.label} ${sign}${FMT_2.format(abs)}%`;
    case 'pct_annual':
      return `${secondary.label} ${sign}${FMT_1.format(abs)}%`;
    case 'pts':
      return `${secondary.label} ${sign}${FMT_1.format(abs)}pt`;
    case 'usdt_bbl':
      return `${secondary.label} ${sign}$${FMT_2.format(abs)}`;
    case 'bbl_per_oz':
      return `${secondary.label} ${FMT_2.format(secondary.value)}`;
  }
}

export function tickerValueUnitLabel(unit: TickerValueUnit): string {
  switch (unit) {
    case 'usd': return 'USD';
    case 'usdt_bbl': return 'USDT/桶';
    case 'usdt_oz': return 'USDT/盎司';
    case 'vol_pts': return '隐含波动率指数（DVOL）';
  }
}

/** 离散速度档位（映射至 CSS data-speed，零内联 style=）。 */
export function tickerSpeedBand(renderedCount: number): TickerSpeedBand {
  if (renderedCount <= 6) return 'xs';
  if (renderedCount <= 10) return 'sm';
  if (renderedCount <= 14) return 'md';
  if (renderedCount <= 18) return 'lg';
  return 'xl';
}

/**
 * 依据当前会话可用入口解析点击跳转地址，避免产生死链。
 * 原油 / 金油 / 海力士未开启执行模块时，若行情监控页可用则回退到 #/monitor。
 */
export function resolveTickerHref(
  item: Pick<TickerTapeItem, 'targetPage' | 'href'> & { source?: TickerSourceId },
  available: ReadonlySet<string>,
): string | null {
  if (item.source === 'perpetual' && available.has('perpetual')) return '#/perpetual';
  if (available.has(item.targetPage)) return item.href;
  if ((item.targetPage === 'oil' || item.targetPage === 'goldoil' || item.targetPage === 'hynix') && available.has('monitor')) {
    return '#/monitor';
  }
  return null;
}
