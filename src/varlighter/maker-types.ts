// 预测型 Hyperliquid（Entropy io / XYZ / HL 主盘）ALO 挂单 + Lighter 快腿对冲策略类型、配置校验与观察/实盘参数定义（docs/dexspread.md 第 66 节 M1/M2）。
// 纯数据结构与严格参数校验，不读写磁盘、不涉及实盘私钥或下单接口。
import { LEG_SYMBOL, pairUnitProblem } from './model.ts';
import { ParamsError } from './strategy.ts';

export type MakerMode = 'observe' | 'live';
export const MAKER_MODES: readonly MakerMode[] = ['observe', 'live'];

export type MakerPaperStrictness = 'strict' | 'optimistic';
export const MAKER_STRICTNESSES: readonly MakerPaperStrictness[] = ['strict', 'optimistic'];

export type MakerSide = 'buy' | 'sell';
export type MakerOrderRole = 'open' | 'close';
export type MakerOrderStatus =
  | 'pending_place'
  | 'resting'
  | 'pending_cancel'
  | 'pending_reconcile'
  | 'canceled'
  | 'alo_rejected'
  | 'filled'
  | 'filled_during_cancel';

/** Hyperliquid 慢腿场所：覆盖 HIP-3 entropy(io)、xyz 与 HL 主盘永续（hl / hl-main）。 */
export type MakerSlowVenue = 'entropy' | 'xyz' | 'hl' | 'hl-main';
export type CanonicalMakerSlowVenue = 'entropy' | 'xyz' | 'hl';
export const MAKER_SLOW_VENUES: readonly CanonicalMakerSlowVenue[] = ['entropy', 'xyz', 'hl'];
export const MAKER_SLOW_VENUE_NAMES: Readonly<Record<CanonicalMakerSlowVenue, string>> = {
  entropy: 'Entropy (io)',
  xyz: 'XYZ',
  hl: 'HL 主盘',
};
export type MakerHedgeVenue = 'lighter' | 'rh';
export const MAKER_HEDGE_VENUES: readonly MakerHedgeVenue[] = ['lighter', 'rh'];

/** 每小时 :58:30 – :01:30 UTC 资金费结算时钟防毒护盾策略：pull=闪撤优先（Quote-Pull），widen=动态拉宽 safetySkewBps，off=关闭。 */
export type MakerSettlementShieldPolicy = 'pull' | 'widen' | 'off';
export const MAKER_SETTLEMENT_SHIELD_POLICIES: readonly MakerSettlementShieldPolicy[] = ['pull', 'widen', 'off'];

/** 动态 BBO 深度微切片默认比例（占 Top-1 BBO 15%、Top-3 累计深度 8%）。 */
export const MAKER_BBO_TOP1_RATIO = 0.15;
export const MAKER_BBO_TOP3_RATIO = 0.08;

/** 整点资金费结算时钟防毒窗口（UTC）：节前 90s [:58:30..:59:59.999] 与节后 90s [:00:00..:01:30]。 */
export const MAKER_SHIELD_PRE_SEC = 90;
export const MAKER_SHIELD_POST_SEC = 90;
/** 整点结算后顺资费持仓禁止主动 Taker 平仓防踩踏窗口（UTC）：[00m00s..04m00s]。 */
export const MAKER_POST_UNWIND_FREEZE_SEC = 240;

/** M2 实盘独立 clientId 区间 [2^47, 2^47 + 2^46 - 1]，与 live.ts (< 2^45)、scalp-live (2^45..2^46-1)、order-bench (2^46+1..2^47-1) 及 double-maker (2^47+2^46..2^48-2) 严格无重叠。 */
export const MAKER_CLIENT_ID_MIN = 0x8000_0000_0000;
export const MAKER_CLIENT_ID_MAX = 0xbfff_ffff_ffff;

export const MAKER_CONFIG_KEY = 'maker_config';
export const MAKER_RUNTIME_KEY = 'maker_runtime';
export const MAKER_ACTIVE_KEY = 'maker_active';
export const MAKER_SINCE_KEY = 'maker_since';
export const MAKER_LIVE_STATE_KEY = 'maker_live_state';

export const MAKER_ORDERS_RETENTION_DAYS = 14;
export const MAKER_TRADES_RETENTION_DAYS = 90;
export const MAKER_MAX_PAIRS = 100;
export const MAKER_TELEMETRY_DEFAULT_HOURS = 24;
export const MAKER_TELEMETRY_MAX_HOURS = 336;
export const MAKER_TELEMETRY_DEFAULT_LIMIT = 40;
export const MAKER_TELEMETRY_MAX_LIMIT = 200;
export const MAKER_TELEMETRY_MAX_SCAN = 50_000;

export function normalizeMakerSlowVenue(venue: MakerSlowVenue): CanonicalMakerSlowVenue {
  return venue === 'hl-main' ? 'hl' : venue;
}

export function isMakerSlowVenue(value: unknown): value is MakerSlowVenue {
  return value === 'entropy' || value === 'xyz' || value === 'hl' || value === 'hl-main';
}

/** 慢腿场所对应的 Hyperliquid HIP-3 子盘名；HL 主盘无子盘前缀返回 null。 */
export function makerSlowDexOf(venue: MakerSlowVenue): 'io' | 'xyz' | null {
  const canonical = normalizeMakerSlowVenue(venue);
  if (canonical === 'entropy') return 'io';
  if (canonical === 'xyz') return 'xyz';
  return null;
}

/** 构造 Hyperliquid 协议层 coin 字段：io:SYM / xyz:SYM / 主盘 SYM。 */
export function makerSlowCoinOf(venue: MakerSlowVenue, symbol: string, marketCoin?: string | null): string {
  const trimmed = typeof marketCoin === 'string' ? marketCoin.trim() : '';
  const dex = makerSlowDexOf(venue);
  if (trimmed) {
    if (dex === null) {
      return trimmed.startsWith('hl:') ? trimmed.slice(3) : trimmed.startsWith('hl-main:') ? trimmed.slice(8) : trimmed;
    }
    if (trimmed.startsWith(`${dex}:`)) return trimmed;
  }
  return dex === null ? symbol : `${dex}:${symbol}`;
}

/**
 * 解析 Hyperliquid 私有流（orderUpdates / userFills / openOrders）中的 coin 字段：
 * - `io:<SYM>` -> `{ slowVenue: 'entropy', dex: 'io', symbol }`
 * - `xyz:<SYM>` -> `{ slowVenue: 'xyz', dex: 'xyz', symbol }`
 * - `<SYM>`（无冒号、非 `@` 现货索引且不含 `/` 现货交易对）-> `{ slowVenue: 'hl', dex: null, symbol }`
 * - 其他未知 HIP-3 子盘（如 `para:*`）或现货资产一律返回 null，严防跨盘/期现身份混淆（D1）。
 */
export function parseHyperliquidCoin(
  coin: unknown,
): { slowVenue: CanonicalMakerSlowVenue; dex: 'io' | 'xyz' | null; symbol: string; coin: string } | null {
  if (typeof coin !== 'string') return null;
  const text = coin.trim();
  if (!text || text.startsWith('@') || text.includes('/')) return null;
  const colonIdx = text.indexOf(':');
  if (colonIdx >= 0) {
    const dex = text.slice(0, colonIdx);
    const sym = text.slice(colonIdx + 1);
    if (!LEG_SYMBOL.test(sym)) return null;
    if (dex === 'io') return { slowVenue: 'entropy', dex: 'io', symbol: sym, coin: `io:${sym}` };
    if (dex === 'xyz') return { slowVenue: 'xyz', dex: 'xyz', symbol: sym, coin: `xyz:${sym}` };
    return null;
  }
  if (!LEG_SYMBOL.test(text)) return null;
  return { slowVenue: 'hl', dex: null, symbol: text, coin: text };
}

export interface MakerLimits {
  maxOpen: number;
  maxNotionalUsd: number;
  dailyLossUsd: number;
  maxQuoteAgeSec: number;
  maxEntropyLagMs: number;
  requireGrowthMode: boolean;
  /** 整点 :58:30 – :01:30 UTC 防毒护盾触发的小时资金费率绝对值阈值（bps/h，默认 1.5）。 */
  fundingShieldThresholdBps: number;
  /** 整点 :58:30 – :01:30 UTC 防毒护盾动作策略：pull（默认闪撤）/ widen（拉宽安全偏移）/ off。 */
  fundingShieldPolicy: MakerSettlementShieldPolicy;
}

export interface MakerPaperParams {
  strictness: MakerPaperStrictness;
  simPlaceLatencyMs: number;
  simCancelLatencyMs: number;
  simFillNotifyMs: number;
  simHedgeLatencyMs: number;
}

export interface MakerPairParams {
  enabled: boolean;
  adaptive: boolean;
  /** 是否启用动态 BBO 深度限幅微切片（0.15 * top1BboUsd / 0.08 * top3DepthUsd 滚动微切片建平仓）。 */
  bboClip: boolean;
  notionalUsd: number;
  minEdgeBps: number;
  exitEdgeBps: number;
  safetySkewBps: number;
  minQuoteOffsetBps: number;
  maxQuoteOffsetBps: number;
  requoteDriftBps: number;
  minQuoteLifeMs: number;
  toxicMoveBps: number;
  toxicOfiThreshold: number;
  toxicCooldownMs: number;
  maxHoldSec: number;
  stopLossBps: number;
  shortWindowMs: number;
  longWindowMs: number;
  kOfiBps: number;
  kVel: number;
}

export const MAKER_ADAPTIVE_MANAGED_KEYS = [
  'minEdgeBps',
  'exitEdgeBps',
  'safetySkewBps',
  'minQuoteOffsetBps',
  'maxQuoteOffsetBps',
  'requoteDriftBps',
  'minQuoteLifeMs',
  'toxicMoveBps',
  'toxicOfiThreshold',
  'toxicCooldownMs',
  'kOfiBps',
] as const;

export type MakerAdaptiveManagedKey = typeof MAKER_ADAPTIVE_MANAGED_KEYS[number];

export interface MakerAdaptiveInputs {
  tickBps: number;
  spreadEBps: number;
  spreadLBps: number;
  binanceVolBps: number;
  basisElBps: number;
  basisElVolBps: number;
  entropyLagMs: number | null;
  netCostBps: number;
  cycleMs: number;
}

export interface MakerAdaptiveSnapshot {
  enabled: boolean;
  ready: boolean;
  samples: number;
  minSamples: number;
  updatedAt: number | null;
  inputs: MakerAdaptiveInputs | null;
  effective: MakerPairParams;
  reasons: string[];
}

export interface MakerConfig {
  on: boolean;
  mode: MakerMode;
  limits: MakerLimits;
  paper: MakerPaperParams;
  pairs: Record<string, MakerPairParams>;
}

export const DEFAULT_MAKER_LIMITS: MakerLimits = {
  maxOpen: 2,
  maxNotionalUsd: 2_000,
  dailyLossUsd: 50,
  maxQuoteAgeSec: 5,
  maxEntropyLagMs: 800,
  requireGrowthMode: true,
  fundingShieldThresholdBps: 1.5,
  fundingShieldPolicy: 'pull',
};

export const DEFAULT_MAKER_PAPER: MakerPaperParams = {
  strictness: 'strict',
  simPlaceLatencyMs: 550,
  simCancelLatencyMs: 500,
  simFillNotifyMs: 250,
  simHedgeLatencyMs: 320,
};

export const DEFAULT_MAKER_PAIR: MakerPairParams = {
  enabled: false,
  adaptive: false,
  bboClip: false,
  notionalUsd: 300,
  minEdgeBps: 2.5,
  exitEdgeBps: 0.5,
  safetySkewBps: 1.0,
  minQuoteOffsetBps: 0.5,
  maxQuoteOffsetBps: 25,
  requoteDriftBps: 1.0,
  minQuoteLifeMs: 800,
  toxicMoveBps: 3.0,
  toxicOfiThreshold: 0.65,
  toxicCooldownMs: 1_500,
  maxHoldSec: 120,
  stopLossBps: 25,
  shortWindowMs: 300,
  longWindowMs: 1_000,
  kOfiBps: 1.5,
  kVel: 0.3,
};

export const DEFAULT_MAKER_CONFIG: MakerConfig = {
  on: false,
  mode: 'observe',
  limits: { ...DEFAULT_MAKER_LIMITS },
  paper: { ...DEFAULT_MAKER_PAPER },
  pairs: {},
};

export type MakerLimitNumericKey = Exclude<keyof MakerLimits, 'requireGrowthMode' | 'fundingShieldPolicy'>;
export type MakerPairNumericKey = Exclude<keyof MakerPairParams, 'enabled' | 'adaptive' | 'bboClip'>;

export const MAKER_LIMIT_RANGES: Record<MakerLimitNumericKey, readonly [number, number, boolean, string]> = {
  maxOpen: [1, 20, true, '最大同时持仓（笔）'],
  maxNotionalUsd: [10, 500_000, false, '总持仓名义上限（美元）'],
  dailyLossUsd: [1, 100_000, false, '日亏熔断上限（美元）'],
  maxQuoteAgeSec: [0.5, 60, false, '盘口有效期（秒）'],
  maxEntropyLagMs: [100, 10_000, true, 'HL 慢腿最大允许滞后（毫秒）'],
  fundingShieldThresholdBps: [0.1, 100, false, '整点护盾资费阈值（bps/h）'],
};

export const MAKER_PAPER_RANGES: Record<Exclude<keyof MakerPaperParams, 'strictness'>, readonly [number, number, boolean, string]> = {
  simPlaceLatencyMs: [0, 5_000, true, '挂单生效延迟（毫秒）'],
  simCancelLatencyMs: [0, 5_000, true, '撤单在途延迟（毫秒）'],
  simFillNotifyMs: [0, 5_000, true, '成交通知延迟（毫秒）'],
  simHedgeLatencyMs: [0, 5_000, true, 'Lighter 对冲延迟（毫秒）'],
};

export const MAKER_PAIR_RANGES: Record<MakerPairNumericKey, readonly [number, number, boolean, string]> = {
  notionalUsd: [10, 100_000, false, '单笔名义金额（美元）'],
  minEdgeBps: [-10, 100, false, '开仓最小净边际（基点）'],
  exitEdgeBps: [-20, 100, false, '减仓最小净边际（基点）'],
  safetySkewBps: [0, 50, false, '公允价安全偏移（基点）'],
  minQuoteOffsetBps: [0, 50, false, '距对手盘口最小偏移（基点）'],
  maxQuoteOffsetBps: [0.5, 200, false, '距同侧盘口最大偏移（基点）'],
  requoteDriftBps: [0.1, 50, false, '改价偏离阈值（基点）'],
  minQuoteLifeMs: [0, 30_000, true, '最小挂单留存（毫秒）'],
  toxicMoveBps: [0.5, 100, false, '毒流急动撤单阈值（基点）'],
  toxicOfiThreshold: [0.1, 1, false, '毒流 OFI 撤单阈值'],
  toxicCooldownMs: [0, 60_000, true, '毒流撤单冷却（毫秒）'],
  maxHoldSec: [5, 86_400, true, '最大持仓秒数'],
  stopLossBps: [1, 500, false, '紧急减险止损（基点）'],
  shortWindowMs: [50, 2_000, true, '短窗动量/OFI（毫秒）'],
  longWindowMs: [200, 10_000, true, '长窗趋势（毫秒）'],
  kOfiBps: [0, 50, false, 'OFI 预测权重（基点）'],
  kVel: [0, 2, false, '动量预测权重'],
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const fail = (message: string): never => {
  throw new ParamsError(message);
};

function readNum(value: unknown, min: number, max: number, integer: boolean, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    fail(`${label}须为 ${min} 到 ${max} 之间的${integer ? '整数' : '数'}`);
  }
  return value as number;
}

export interface ParsedMakerPairKey {
  hedgeVenue: MakerHedgeVenue;
  hedgeSymbol: string;
  slowVenue: CanonicalMakerSlowVenue;
  rawSlowVenue: MakerSlowVenue;
  /** 慢腿合约代码（向后兼容保留 entropySymbol 字段名，与 slowSymbol 同值）。 */
  entropySymbol: string;
  slowSymbol: string;
}

const MAKER_PAIR_KEY_RE = /^(lighter|rh):([A-Za-z0-9._-]{1,24})\|(entropy|xyz|hl|hl-main):([A-Za-z0-9._-]{1,24})$/;

/**
 * 校验预测挂单配对键：接受 `(lighter|rh):<SYM>|(entropy|xyz|hl|hl-main):<SYM>`（乘数 1，两腿代码合规）。
 */
export function parseMakerPairKey(key: string): ParsedMakerPairKey | null {
  if (typeof key !== 'string') return null;
  const match = MAKER_PAIR_KEY_RE.exec(key);
  if (!match) return null;
  const hedgeVenue = match[1] as MakerHedgeVenue;
  const hedgeSymbol = match[2]!;
  const rawSlowVenue = match[3] as MakerSlowVenue;
  const slowSymbol = match[4]!;
  if (!LEG_SYMBOL.test(hedgeSymbol) || !LEG_SYMBOL.test(slowSymbol)) return null;
  const slowVenue = normalizeMakerSlowVenue(rawSlowVenue);
  if (pairUnitProblem({ venue: hedgeVenue, symbol: hedgeSymbol }, { venue: slowVenue, symbol: slowSymbol }, 1) !== null) {
    return null;
  }
  return {
    hedgeVenue,
    hedgeSymbol,
    slowVenue,
    rawSlowVenue,
    entropySymbol: slowSymbol,
    slowSymbol,
  };
}

export function readMakerLimits(raw: unknown, base: MakerLimits = DEFAULT_MAKER_LIMITS): MakerLimits {
  if (!isRecord(raw)) return fail('风控限额须为对象');
  const allowed = new Set(Object.keys(DEFAULT_MAKER_LIMITS));
  for (const key of Object.keys(raw)) if (!allowed.has(key)) fail(`风控限额包含未知字段 ${key.slice(0, 40)}`);
  const next: MakerLimits = { ...base };
  if ('requireGrowthMode' in raw) {
    if (typeof raw.requireGrowthMode !== 'boolean') fail('requireGrowthMode 须为布尔值');
    next.requireGrowthMode = raw.requireGrowthMode as boolean;
  }
  if ('fundingShieldPolicy' in raw) {
    if (typeof raw.fundingShieldPolicy !== 'string' || !(MAKER_SETTLEMENT_SHIELD_POLICIES as readonly string[]).includes(raw.fundingShieldPolicy)) {
      fail('整点防毒护盾策略仅支持 pull、widen 或 off');
    }
    next.fundingShieldPolicy = raw.fundingShieldPolicy as MakerSettlementShieldPolicy;
  }
  for (const [key, [min, max, integer, label]] of Object.entries(MAKER_LIMIT_RANGES) as [keyof typeof MAKER_LIMIT_RANGES, readonly [number, number, boolean, string]][]) {
    if (key in raw) next[key] = readNum(raw[key], min, max, integer, label);
  }
  return next;
}

export function readMakerPaperParams(raw: unknown, base: MakerPaperParams = DEFAULT_MAKER_PAPER): MakerPaperParams {
  if (!isRecord(raw)) return fail('观察盘延迟与严格度设置须为对象');
  const allowed = new Set(Object.keys(DEFAULT_MAKER_PAPER));
  for (const key of Object.keys(raw)) if (!allowed.has(key)) fail(`观察盘设置包含未知字段 ${key.slice(0, 40)}`);
  const next: MakerPaperParams = { ...base };
  if ('strictness' in raw) {
    if (typeof raw.strictness !== 'string' || !(MAKER_STRICTNESSES as readonly string[]).includes(raw.strictness)) {
      fail('成交严格度仅支持 strict 或 optimistic');
    }
    next.strictness = raw.strictness as MakerPaperStrictness;
  }
  for (const [key, [min, max, integer, label]] of Object.entries(MAKER_PAPER_RANGES) as [keyof typeof MAKER_PAPER_RANGES, readonly [number, number, boolean, string]][]) {
    if (key in raw) next[key] = readNum(raw[key], min, max, integer, label);
  }
  return next;
}

export function readMakerPairParams(raw: unknown, base: MakerPairParams = DEFAULT_MAKER_PAIR): MakerPairParams {
  if (!isRecord(raw)) return fail('配对挂单参数须为对象');
  const allowed = new Set(Object.keys(DEFAULT_MAKER_PAIR));
  for (const key of Object.keys(raw)) if (!allowed.has(key)) fail(`配对挂单参数包含未知字段 ${key.slice(0, 40)}`);
  const next: MakerPairParams = { ...base };
  if ('enabled' in raw) {
    if (typeof raw.enabled !== 'boolean') fail('配对启用开关须为布尔值');
    next.enabled = raw.enabled as boolean;
  }
  if ('adaptive' in raw) {
    if (typeof raw.adaptive !== 'boolean') fail('配对自适应开关须为布尔值');
    next.adaptive = raw.adaptive as boolean;
  }
  if ('bboClip' in raw) {
    if (typeof raw.bboClip !== 'boolean') fail('动态 BBO 微切片开关须为布尔值');
    next.bboClip = raw.bboClip as boolean;
  }
  for (const [key, [min, max, integer, label]] of Object.entries(MAKER_PAIR_RANGES) as [keyof typeof MAKER_PAIR_RANGES, readonly [number, number, boolean, string]][]) {
    if (key in raw) next[key] = readNum(raw[key], min, max, integer, label);
  }
  if (next.minQuoteOffsetBps > next.maxQuoteOffsetBps) {
    fail('距对手盘口最小偏移不能大于最大偏移');
  }
  if (next.shortWindowMs > next.longWindowMs) {
    fail('短窗动量毫秒数不能大于长窗毫秒数');
  }
  if (next.exitEdgeBps > next.minEdgeBps) {
    fail('减仓最小净边际不能高于开仓最小净边际');
  }
  return next;
}

export function parseMakerConfig(raw: unknown, base: MakerConfig = DEFAULT_MAKER_CONFIG, options?: { allowLive?: boolean }): MakerConfig {
  if (!isRecord(raw)) return fail('预测挂单配置须为对象');
  const allowed = new Set(['on', 'mode', 'limits', 'paper', 'pairs', 'sessionId']);
  for (const key of Object.keys(raw)) if (!allowed.has(key)) fail(`预测挂单配置包含未知字段 ${key.slice(0, 40)}`);

  if ('sessionId' in raw && (typeof raw.sessionId !== 'string' || !raw.sessionId.trim())) {
    fail('预测挂单会话标识须为非空字符串');
  }

  let on = base.on;
  if ('on' in raw) {
    if (typeof raw.on !== 'boolean') fail('预测挂单总开关须为布尔值');
    on = raw.on as boolean;
  }

  let mode: MakerMode = base.mode;
  if ('mode' in raw) {
    if (typeof raw.mode !== 'string' || !(MAKER_MODES as readonly string[]).includes(raw.mode)) {
      fail('运行模式仅支持 observe 或 live');
    }
    if (raw.mode === 'live' && !options?.allowLive) {
      fail('M1 阶段仅开放观察模式模拟盘，实盘模式将在 M2 接入');
    }
    mode = raw.mode as MakerMode;
  }

  const limits = 'limits' in raw ? readMakerLimits(raw.limits, base.limits) : { ...base.limits };
  const paper = 'paper' in raw ? readMakerPaperParams(raw.paper, base.paper) : { ...base.paper };
  const pairs: Record<string, MakerPairParams> = Object.fromEntries(
    Object.entries(base.pairs).map(([k, v]) => [k, { ...v }]),
  );

  if ('pairs' in raw) {
    if (!isRecord(raw.pairs)) return fail('配对参数表须为对象');
    const entries = Object.entries(raw.pairs);
    if (entries.length > MAKER_MAX_PAIRS) fail(`预测挂单最多配置 ${MAKER_MAX_PAIRS} 个配对`);
    const replaced: Record<string, MakerPairParams> = {};
    for (const [pairKey, value] of entries) {
      if (!parseMakerPairKey(pairKey)) fail(`预测挂单配对键无效：${pairKey.slice(0, 48)}`);
      replaced[pairKey] = readMakerPairParams(value, pairs[pairKey] ?? DEFAULT_MAKER_PAIR);
    }
    return { on, mode, limits, paper, pairs: replaced };
  }

  return { on, mode, limits, paper, pairs };
}

export function loadMakerConfig(raw: unknown, options?: { allowLive?: boolean }): { config: MakerConfig; repaired: boolean } {
  if (!isRecord(raw)) return { config: { ...DEFAULT_MAKER_CONFIG, limits: { ...DEFAULT_MAKER_LIMITS }, paper: { ...DEFAULT_MAKER_PAPER }, pairs: {} }, repaired: raw !== null && raw !== undefined };
  try {
    let repaired = false;
    let mode: MakerMode = 'observe';
    if (raw.mode !== undefined) {
      if (raw.mode === 'observe') {
        mode = 'observe';
      } else if (raw.mode === 'live' && options?.allowLive) {
        mode = 'live';
      } else {
        repaired = true;
      }
    }
    if (raw.on !== undefined && typeof raw.on !== 'boolean') repaired = true;
    const on = typeof raw.on === 'boolean' ? raw.on : false;
    let limits: MakerLimits;
    if (raw.limits === undefined) {
      limits = { ...DEFAULT_MAKER_LIMITS };
    } else if (isRecord(raw.limits)) {
      const res = readMakerLimitsSafe(raw.limits);
      limits = res.value;
      if (res.repaired) repaired = true;
    } else {
      limits = { ...DEFAULT_MAKER_LIMITS };
      repaired = true;
    }
    let paper: MakerPaperParams;
    if (raw.paper === undefined) {
      paper = { ...DEFAULT_MAKER_PAPER };
    } else if (isRecord(raw.paper)) {
      const res = readMakerPaperParamsSafe(raw.paper);
      paper = res.value;
      if (res.repaired) repaired = true;
    } else {
      paper = { ...DEFAULT_MAKER_PAPER };
      repaired = true;
    }
    const pairs: Record<string, MakerPairParams> = {};
    if (raw.pairs !== undefined) {
      if (!isRecord(raw.pairs)) {
        repaired = true;
      } else {
        const entries = Object.entries(raw.pairs);
        if (entries.length > MAKER_MAX_PAIRS) repaired = true;
        for (const [key, val] of entries.slice(0, MAKER_MAX_PAIRS)) {
          if (!parseMakerPairKey(key) || !isRecord(val)) {
            repaired = true;
            continue;
          }
          const res = readMakerPairParamsSafe(val);
          pairs[key] = res.value;
          if (res.repaired) repaired = true;
        }
      }
    }
    return { config: { on, mode, limits, paper, pairs }, repaired };
  } catch {
    return { config: { ...DEFAULT_MAKER_CONFIG, limits: { ...DEFAULT_MAKER_LIMITS }, paper: { ...DEFAULT_MAKER_PAPER }, pairs: {} }, repaired: true };
  }
}

function isValidBoundNum(value: unknown, min: number, max: number, integer: boolean): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max && (!integer || Number.isInteger(value));
}

function readMakerLimitsSafe(raw: Record<string, unknown>): { value: MakerLimits; repaired: boolean } {
  const next: MakerLimits = { ...DEFAULT_MAKER_LIMITS };
  let repaired = false;
  if ('requireGrowthMode' in raw) {
    if (typeof raw.requireGrowthMode === 'boolean') next.requireGrowthMode = raw.requireGrowthMode;
    else repaired = true;
  }
  if ('fundingShieldPolicy' in raw) {
    if (typeof raw.fundingShieldPolicy === 'string' && (MAKER_SETTLEMENT_SHIELD_POLICIES as readonly string[]).includes(raw.fundingShieldPolicy)) {
      next.fundingShieldPolicy = raw.fundingShieldPolicy as MakerSettlementShieldPolicy;
    } else {
      repaired = true;
    }
  }
  for (const [key, [min, max, integer]] of Object.entries(MAKER_LIMIT_RANGES) as [keyof typeof MAKER_LIMIT_RANGES, readonly [number, number, boolean, string]][]) {
    if (!(key in raw)) continue;
    if (isValidBoundNum(raw[key], min, max, integer)) next[key] = raw[key];
    else repaired = true;
  }
  return { value: next, repaired };
}

function readMakerPaperParamsSafe(raw: Record<string, unknown>): { value: MakerPaperParams; repaired: boolean } {
  const next: MakerPaperParams = { ...DEFAULT_MAKER_PAPER };
  let repaired = false;
  if ('strictness' in raw) {
    if (typeof raw.strictness === 'string' && (MAKER_STRICTNESSES as readonly string[]).includes(raw.strictness)) {
      next.strictness = raw.strictness as MakerPaperStrictness;
    } else {
      repaired = true;
    }
  }
  for (const [key, [min, max, integer]] of Object.entries(MAKER_PAPER_RANGES) as [keyof typeof MAKER_PAPER_RANGES, readonly [number, number, boolean, string]][]) {
    if (!(key in raw)) continue;
    if (isValidBoundNum(raw[key], min, max, integer)) next[key] = raw[key];
    else repaired = true;
  }
  return { value: next, repaired };
}

function readMakerPairParamsSafe(raw: Record<string, unknown>): { value: MakerPairParams; repaired: boolean } {
  const next: MakerPairParams = { ...DEFAULT_MAKER_PAIR };
  let repaired = false;
  if ('enabled' in raw) {
    if (typeof raw.enabled === 'boolean') next.enabled = raw.enabled;
    else repaired = true;
  }
  if ('adaptive' in raw) {
    if (typeof raw.adaptive === 'boolean') next.adaptive = raw.adaptive;
    else repaired = true;
  }
  if ('bboClip' in raw) {
    if (typeof raw.bboClip === 'boolean') next.bboClip = raw.bboClip;
    else repaired = true;
  }
  for (const [key, [min, max, integer]] of Object.entries(MAKER_PAIR_RANGES) as [keyof typeof MAKER_PAIR_RANGES, readonly [number, number, boolean, string]][]) {
    if (!(key in raw)) continue;
    if (isValidBoundNum(raw[key], min, max, integer)) next[key] = raw[key];
    else repaired = true;
  }
  if (next.minQuoteOffsetBps > next.maxQuoteOffsetBps) {
    next.minQuoteOffsetBps = Math.min(next.minQuoteOffsetBps, next.maxQuoteOffsetBps);
    repaired = true;
  }
  if (next.shortWindowMs > next.longWindowMs) {
    next.shortWindowMs = Math.min(next.shortWindowMs, next.longWindowMs);
    repaired = true;
  }
  if (next.exitEdgeBps > next.minEdgeBps) {
    next.exitEdgeBps = Math.min(next.exitEdgeBps, next.minEdgeBps);
    repaired = true;
  }
  return { value: next, repaired };
}

export interface MakerOrderRecord {
  id: string;
  sessionId: string;
  mode: MakerMode;
  pairKey: string;
  symbol: string;
  side: MakerSide;
  role: MakerOrderRole;
  strictness: MakerPaperStrictness;
  qty: number;
  /** 累计已成交基础数量（观察盘/实盘内存态透出，缺省或未部分成交时由状态决定）。 */
  filledQty?: number;
  /** M2 实盘累计已在快腿对冲的基础数量。 */
  hedgedQty?: number;
  /** M2 实盘自编号（0x + 32 hex）。 */
  cloid?: string | null;
  quotePrice: number;
  predFairE: number;
  refMicroB: number;
  refLighterMid: number;
  queueAheadSz: number;
  /** 当前剩余队列前量（逐笔真实成交扣减后的余量，观察盘内存态透出）。 */
  queueRemainingSz?: number;
  status: MakerOrderStatus;
  cancelReason: string | null;
  touched: boolean;
  simPlaceMs: number;
  simCancelMs: number;
  simNotifyMs: number;
  simHedgeMs: number;
  createdAt: number;
  restingAt: number | null;
  cancelReqAt: number | null;
  doneAt: number | null;
  fillPrice: number | null;
  hedgeExpectedPx: number | null;
  hedgePrice: number | null;
  hedgeAt: number | null;
  hedgeSlipBps: number | null;
  cancelTotalMs: number | null;
  markout1sBps: number | null;
  markout3sBps: number | null;
  markout10sBps: number | null;
  markoutL1sBps: number | null;
  markoutL3sBps: number | null;
  markoutL10sBps: number | null;
  /** 成交时刻对冲后预期单边/双腿成本备注。 */
  note: string;
}

export interface MakerPosition {
  id: string;
  sessionId: string;
  mode: MakerMode;
  pairKey: string;
  symbol: string;
  hedgeVenue: MakerHedgeVenue;
  /** 慢腿场所（缺省兼容旧记录为 entropy）。 */
  slowVenue?: CanonicalMakerSlowVenue;
  entropySymbol: string;
  /** 持仓方向：buy = 做多 HL 慢腿 + 做空 Lighter；sell = 做空 HL 慢腿 + 做多 Lighter。 */
  side: MakerSide;
  qty: number;
  /** 已在 Lighter 端完成对冲的基础数量（用于部分成交分批对冲与重启精准补差）。 */
  hedgedQty?: number;
  /** 多分片 Lighter 对冲仓位按子账户编号归属的剩余数量映射（用于 reduceOnly 平仓/减险/ADL 定向拆单路由）。 */
  hedgeShardQtys?: Record<string, number>;
  /** 待人工确认的未平齐残余数量（如 ADL 或对冲超上限后保留锁定）。 */
  attentionReason?: string | null;
  notionalUsd: number;
  openedAt: number;
  entryOrderId: string;
  entryPriceE: number;
  entryPriceL: number;
  entryHedgeExpectedPx: number;
  entryHedgeSlipBps: number | null;
  entryGrossFeeUsd: number;
  entryRebateUsd: number;
  entryNetFeeUsd: number;
  entryLighterTakerFeeBps?: number;
  hedgePending: boolean;
  closingPending: boolean;
  closeRetries: number;
  /** 成交时刻参考价，用于后续回填或平仓。 */
  entryMicroB: number;
  entryLighterMid: number;
  markout1sBps: number | null;
  markout3sBps: number | null;
  markout10sBps: number | null;
}

export interface MakerTradeRecord {
  id: string;
  sessionId: string;
  mode: MakerMode;
  pairKey: string;
  symbol: string;
  side: MakerSide;
  strictness: MakerPaperStrictness;
  qty: number;
  notionalUsd: number;
  openedAt: number;
  closedAt: number;
  entryPriceE: number;
  entryPriceL: number;
  exitPriceE: number;
  exitPriceL: number;
  grossUsd: number;
  feesUsd: number;
  grossFeesUsd: number;
  rebateUsd: number;
  netBeforeRebateUsd: number;
  netUsd: number;
  reason: string;
  markout1sBps: number | null;
  markout3sBps: number | null;
  markout10sBps: number | null;
}

export interface MakerFunnelStats {
  submitted: number;
  aloRejected: number;
  placed: number;
  canceled: number;
  filledNormal: number;
  filledDuringCancel: number;
  touchWithoutFill: number;
  cancelEscapeRate: number | null;
}

export interface MakerMarkoutStats {
  count1s: number;
  avg1sBps: number | null;
  count3s: number;
  avg3sBps: number | null;
  count10s: number;
  avg10sBps: number | null;
  avgLighter1sBps: number | null;
  avgLighter3sBps: number | null;
  avgLighter10sBps: number | null;
}

export interface MakerHedgeSlipDist {
  n: number;
  avgBps: number | null;
  p50Bps: number | null;
  p90Bps: number | null;
}

export type MakerShieldWindowPhase = 'idle' | 'pre_settlement' | 'post_settlement';

export interface MakerSettlementShieldStatus {
  enabled: boolean;
  policy: MakerSettlementShieldPolicy;
  thresholdBps: number;
  inShieldWindow: boolean;
  windowPhase: MakerShieldWindowPhase;
  inPostUnwindFreezeWindow: boolean;
  secToNextSettlement: number;
}

export interface MakerAdlIncidentSummary {
  id: string;
  pairKey: string;
  slowVenue: CanonicalMakerSlowVenue;
  hedgeVenue: MakerHedgeVenue;
  symbol: string;
  tid: number;
  adlQty: number;
  reducedQty: number;
  remainingQty: number;
  attempts: number;
  tier: 1 | 2 | 3;
  status: 'reducing' | 'done' | 'manual_review';
  note: string;
  at: number;
}

export interface MakerLiveStatusSummary {
  available: boolean;
  slowVenuesReady: CanonicalMakerSlowVenue[];
  hedgeVenuesReady: MakerHedgeVenue[];
  pendingReconcilePairs: string[];
  attentionPairs: string[];
  archiveHandoffs?: { pairKey: string; reason: string; at: number | null }[];
  adlIncidents: MakerAdlIncidentSummary[];
  privateStreamsConnected: number;
}

export interface MakerCandidateM2Ext {
  slowVenue?: CanonicalMakerSlowVenue;
  bboClipUsd?: number | null;
  bboTop1Usd?: number | null;
  bboTop3Usd?: number | null;
  bboThinSkipped?: boolean;
  hourlyFundingSlowBps?: number | null;
  hourlyFundingHedgeBps?: number | null;
  shieldActive?: boolean;
  shieldSummary?: string | null;
  postUnwindFrozen?: boolean;
  reconcilePending?: boolean;
}

export interface MakerViewM2Ext {
  liveStatus?: MakerLiveStatusSummary;
  shieldStatus?: MakerSettlementShieldStatus;
}
