// Entropy 单边剥头皮回测与实盘模型（docs/dexspread.md 第 35、45 节）：领先腿逐笔触发、Entropy 腿吃单，平仓等反向触发或到最长持有。
// 纯函数：模型、调优预设与严格参数校验；回测读库在 scalp-worker.ts，实盘状态机在 scalp-live.ts。
import { ParamsError } from './strategy.ts';
import { type Leg } from './model.ts';

export type ScalpExit = 'hold' | 'reverse' | 'mirror' | 'flip' | 'trail';
export const SCALP_EXITS: readonly ScalpExit[] = ['hold', 'reverse', 'mirror', 'flip', 'trail'];
export const DEFAULT_SCALP_TRAIL_BPS = 6;
/** 撮合取价的时间轴（第 64 节）：exchange 按 Entropy 行的交易所时间，local 按本机接收时刻（原口径）。 */
export type ScalpFillClock = 'exchange' | 'local';
export const SCALP_FILL_CLOCKS: readonly ScalpFillClock[] = ['exchange', 'local'];
export interface ScalpParams {
  /** 开仓：领先腿 windowMs 内中间价走了不少于这么多基点。 */ triggerBps: number;
  /** 平仓：领先腿反向走了不少于这么多基点（hold、trail 不用）。 */ exitBps: number;
  /** 移动止盈/止损：持仓期间领先腿自最有利极值逆向回撤不少于这么多基点时平仓（仅 trail 使用）。 */ trailBps?: number;
  windowMs: number;
  /** 发单到撮合的毫秒数：开仓、反手与平仓都按这个延迟后的一档成交。 */ latencyMs: number;
  /** 撮合取价的时间轴；缺省按 local（页面与接口请求缺省补 exchange）。 */ fillClock?: ScalpFillClock;
  /** IOC 限价比信号时的对价再让多少基点（开仓与反手）。 */ limitBps: number;
  /** Entropy 同窗口已朝同方向走了「阈值 × 这个比例」以上就算已经跟上，不开（mirror、flip 平仓同理）。 */ followShare: number;
  exit: ScalpExit;
  maxHoldSec: number;
  notionalUsd: number;
  /** 每边手续费（基点）。 */ feeBps: number;
}
export const SCALP_DEFAULTS: Omit<ScalpParams, 'feeBps' | 'exitBps'> = { triggerBps: 8, windowMs: 1000, latencyMs: 700, limitBps: 2, followShare: 0.5, exit: 'flip', maxHoldSec: 300, notionalUsd: 1000 };
export const SCALP_HOURS_MAX = 72;
/** 回放结束时最后一行距今超过这么久就当不知道价（录制每 60 秒至少一条关键帧，第 30.2 节）。 */
export const SCALP_STALE_MS = 65_000;
export const SCALP_TRADES_SHOWN = 200;
/** 两条腿合计读入的逐笔行数上限：每行 24 字节（按交易所时间取价时 Entropy 腿建时间轴期间每行最多再多 24 字节，建好后多 8 字节），约 240 MB；工作线程与实盘同一个 DEX 进程，超过就拒绝、请缩短小时数。 */
export const SCALP_ROWS_MAX = 10_000_000;

const RANGES: Record<Exclude<keyof ScalpParams, 'exit' | 'fillClock'>, [min: number, max: number, label: string]> = {
  triggerBps: [0.5, 200, '开仓阈值（基点）'], exitBps: [0.5, 200, '平仓阈值（基点）'], trailBps: [0.5, 200, '回撤止盈阈值（基点）'],
  windowMs: [100, 10_000, '判断窗口（毫秒）'], latencyMs: [0, 5000, '下单延迟（毫秒）'],
  limitBps: [0, 100, '限价余量（基点）'], followShare: [0, 1, '已跟上比例'], maxHoldSec: [1, 86_400, '最长持有（秒）'], notionalUsd: [1, 1_000_000, '每笔名义金额（美元）'], feeBps: [-50, 50, '每边手续费（基点）'],
};

// ---- 实盘配置与调优预设（docs/dexspread.md 第 45 节） ----
export type ScalpPresetId = 'sndk_balanced' | 'sndk_impulse' | 'rh_strict' | 'nvda_short_flip' | 'nvda_conservative_rev' | 'nvda_trail';

export interface ScalpLivePairParams {
  enabled: boolean;
  presetId: ScalpPresetId | 'custom' | null;
  triggerBps: number;
  exitBps: number;
  trailBps?: number;
  windowMs: number;
  limitBps: number;
  followShare: number;
  exit: ScalpExit;
  maxHoldSec: number;
  notionalUsd: number;
  /** 主动平仓或超时平仓的 IOC 保护滑点（基点）。 */
  closeSlippageBps: number;
  /** 单笔平仓或未成后的配对冷却秒数。 */
  cooldownSec: number;
}

export interface ScalpLiveLimits {
  maxOpen: number;
  maxNotionalUsd: number;
  dailyLossUsd: number;
  maxQuoteAgeSec: number;
  maxConsecutiveErrors: number;
  requireGrowthMode: boolean;
}

export interface ScalpLiveConfig {
  on: boolean;
  limits: ScalpLiveLimits;
  pairs: Record<string, ScalpLivePairParams>;
}

export interface ScalpPreset {
  id: ScalpPresetId;
  name: string;
  tagline: string;
  recommendedFor: readonly string[];
  note: string;
  params: Omit<ScalpLivePairParams, 'enabled' | 'presetId'>;
}

export const SCALP_PRESETS: readonly ScalpPreset[] = [
  {
    id: 'sndk_balanced',
    name: '高波稳健反手',
    tagline: '高波美股 · 1000ms / 8bp / 反手 / 限价2bp',
    recommendedFor: ['binance:SNDKUSDT|entropy:SNDK'],
    note: '72h 实测 700ms 延迟下 188 笔 +$240.9（均笔 +12.8±3.2 bps，去 Top5 +$161.8），实盘名义 $500 控制穿档。',
    params: { triggerBps: 8, exitBps: 8, windowMs: 1000, limitBps: 2, followShare: 0.5, exit: 'flip', maxHoldSec: 300, notionalUsd: 500, closeSlippageBps: 30, cooldownSec: 5 },
  },
  {
    id: 'sndk_impulse',
    name: '短窗强脉冲',
    tagline: '高波短窗强脉冲 · 500ms / 10bp / 反手 / 限价1.5bp',
    recommendedFor: ['binance:SNDKUSDT|entropy:SNDK'],
    note: '500ms 短窗过滤慢跟随噪音，700ms 实测均笔 18–23 bps，在 650–800ms 延迟区间均稳健盈利。',
    params: { triggerBps: 10, exitBps: 10, windowMs: 500, limitBps: 1.5, followShare: 0.5, exit: 'flip', maxHoldSec: 300, notionalUsd: 500, closeSlippageBps: 30, cooldownSec: 5 },
  },
  {
    id: 'rh_strict',
    name: '严跟价过滤',
    tagline: '严过滤假信号 · 1000ms / 8bp / 反手 / 跟价比例0.2',
    recommendedFor: [],
    note: '将 followShare 收紧至 0.2 过滤领先腿假信号，降低 Entropy 已提前跟随时的追单滑点。',
    params: { triggerBps: 8, exitBps: 8, windowMs: 1000, limitBps: 1.5, followShare: 0.2, exit: 'flip', maxHoldSec: 300, notionalUsd: 500, closeSlippageBps: 30, cooldownSec: 5 },
  },
  {
    id: 'nvda_short_flip',
    name: '低点差急动',
    tagline: '低点差急动 · 500ms / 8bp / 反手 / 限价1.5bp',
    recommendedFor: [],
    note: '适配低点差龙头美股与短时急动，700ms 实测均笔 +16.7 bps（t=2.5，最大回撤 $8）。',
    params: { triggerBps: 8, exitBps: 8, windowMs: 500, limitBps: 1.5, followShare: 0.5, exit: 'flip', maxHoldSec: 300, notionalUsd: 500, closeSlippageBps: 30, cooldownSec: 5 },
  },
  {
    id: 'nvda_conservative_rev',
    name: '保守反向试跑',
    tagline: '推荐 Binance 美股 · 500ms / 6bp / 只平不反手',
    recommendedFor: ['binance:NVDAUSDT|entropy:NVDA'],
    note: '采用 reverse 反向平仓与 $300 小名义起步，避免 flip 双倍下单穿档，适合 Binance 美股永续领先新标的小额试跑。',
    params: { triggerBps: 6, exitBps: 6, windowMs: 500, limitBps: 1.5, followShare: 0.5, exit: 'reverse', maxHoldSec: 180, notionalUsd: 300, closeSlippageBps: 30, cooldownSec: 10 },
  },
  {
    id: 'nvda_trail',
    name: '领先峰值追踪',
    tagline: 'Binance 美股 · 500ms / 6bp / 峰值回撤6bp / 限价2bp',
    recommendedFor: [],
    note: '持仓期间单向追踪 Binance 领先价最有利极值，自极值逆向回撤 ≥ 6bp 时平仓并配 30s 超时兜底。',
    params: { triggerBps: 6, exitBps: 6, trailBps: DEFAULT_SCALP_TRAIL_BPS, windowMs: 500, limitBps: 2, followShare: 0.5, exit: 'trail', maxHoldSec: 30, notionalUsd: 300, closeSlippageBps: 30, cooldownSec: 5 },
  },
];

export const SCALP_PRESET_MAP: ReadonlyMap<ScalpPresetId, ScalpPreset> = new Map(SCALP_PRESETS.map(p => [p.id, p]));

export const DEFAULT_SCALP_LIVE_LIMITS: ScalpLiveLimits = {
  maxOpen: 1,
  maxNotionalUsd: 1_000,
  dailyLossUsd: 20,
  maxQuoteAgeSec: 10,
  maxConsecutiveErrors: 3,
  requireGrowthMode: true,
};

export const DEFAULT_SCALP_LIVE_CONFIG: ScalpLiveConfig = {
  on: false,
  limits: { ...DEFAULT_SCALP_LIVE_LIMITS },
  pairs: {},
};

type ScalpLiveLimitNumericKey = Exclude<keyof ScalpLiveLimits, 'requireGrowthMode'>;
export const SCALP_LIVE_LIMIT_RANGES: Record<ScalpLiveLimitNumericKey, [min: number, max: number, integer: boolean, label: string]> = {
  maxOpen: [1, 20, true, '同时持有上限（笔）'],
  maxNotionalUsd: [10, 500_000, false, '剥头皮总名义上限（美元）'],
  dailyLossUsd: [1, 100_000, false, '当日亏损上限（美元）'],
  maxQuoteAgeSec: [1, 60, false, '盘口有效期（秒）'],
  maxConsecutiveErrors: [1, 20, true, '连续异常暂停阈值（次）'],
};

type ScalpPairNumericKey = Exclude<keyof ScalpLivePairParams, 'enabled' | 'presetId' | 'exit'>;
export const SCALP_LIVE_PAIR_RANGES: Record<ScalpPairNumericKey, [min: number, max: number, integer: boolean, label: string]> = {
  triggerBps: [0.5, 200, false, '开仓阈值（基点）'],
  exitBps: [0.5, 200, false, '平仓阈值（基点）'],
  trailBps: [0.5, 200, false, '回撤止盈阈值（基点）'],
  windowMs: [100, 10_000, true, '判断窗口（毫秒）'],
  limitBps: [0, 100, false, '限价余量（基点）'],
  followShare: [0, 1, false, '已跟上比例'],
  maxHoldSec: [1, 86_400, true, '最长持有（秒）'],
  notionalUsd: [10, 100_000, false, '单笔名义金额（美元）'],
  closeSlippageBps: [1, 300, false, '平仓保护滑点（基点）'],
  cooldownSec: [0, 3_600, true, '冷却时长（秒）'],
};

export const SCALP_PAIR_KEY = /^binance:([A-Za-z0-9._-]{1,24})\|entropy:([A-Za-z0-9._-]{1,24})$/;
export interface ScalpLeadLeg { venue: 'binance'; symbol: string }
export interface ScalpParsedPair { key: string; lead: ScalpLeadLeg; entropy: Leg; ratio: number }

/** 校验并拆分剥头皮配对键：领先腿必须是 Binance 美股 U 本位永续，交易腿必须是 Entropy（io）。 */
export function parseScalpPairKey(key: string): ScalpParsedPair | null {
  const match = SCALP_PAIR_KEY.exec(key);
  if (!match) return null;
  return {
    key,
    lead: { venue: 'binance', symbol: match[1] },
    entropy: { venue: 'entropy', symbol: match[2] },
    ratio: 1,
  };
}

export function recommendedScalpPreset(key: string): ScalpPreset {
  const parsed = parseScalpPairKey(key);
  if (parsed) {
    const exact = SCALP_PRESETS.find(p => p.recommendedFor.includes(parsed.key));
    if (exact) return exact;
    if (parsed.entropy.symbol === 'SNDK') return SCALP_PRESET_MAP.get('sndk_balanced')!;
    if (parsed.entropy.symbol === 'NVDA') return SCALP_PRESET_MAP.get('nvda_conservative_rev')!;
  }
  return SCALP_PRESET_MAP.get('nvda_conservative_rev')!;
}

export function defaultScalpPairParams(key: string, enabled = false): ScalpLivePairParams {
  const preset = recommendedScalpPreset(key);
  return { enabled, presetId: preset.id, ...preset.params };
}

export function parseScalpPairParams(key: string, raw: unknown, fallback?: ScalpLivePairParams): ScalpLivePairParams {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new ParamsError(`配对 ${key} 的参数须为对象`);
  const obj = raw as Record<string, unknown>;
  const allowed = new Set(['enabled', 'presetId', 'exit', ...Object.keys(SCALP_LIVE_PAIR_RANGES)]);
  for (const field of Object.keys(obj)) if (!allowed.has(field)) throw new ParamsError(`配对 ${key} 的参数包含未知字段 ${field.slice(0, 40)}`);
  const base = fallback ?? defaultScalpPairParams(key, false);
  let enabled = base.enabled;
  if ('enabled' in obj) {
    if (typeof obj.enabled !== 'boolean') throw new ParamsError(`配对 ${key} 的 enabled 须为布尔值`);
    enabled = obj.enabled;
  }
  let exit: ScalpExit = base.exit;
  if ('exit' in obj) {
    if (typeof obj.exit !== 'string' || !SCALP_EXITS.includes(obj.exit as ScalpExit)) throw new ParamsError(`配对 ${key} 的平仓方式须为 hold、reverse、mirror、flip 或 trail`);
    exit = obj.exit as ScalpExit;
  }
  let presetId: ScalpLivePairParams['presetId'] = base.presetId;
  if ('presetId' in obj) {
    if (obj.presetId !== null && obj.presetId !== 'custom' && (typeof obj.presetId !== 'string' || !SCALP_PRESET_MAP.has(obj.presetId as ScalpPresetId))) {
      throw new ParamsError(`配对 ${key} 的预设编号无效`);
    }
    presetId = obj.presetId as ScalpLivePairParams['presetId'];
  }
  const nums = { ...base } as Record<string, unknown>;
  for (const [field, [min, max, integer, label]] of Object.entries(SCALP_LIVE_PAIR_RANGES)) {
    if (!(field in obj)) continue;
    const val = obj[field];
    if (typeof val !== 'number' || !Number.isFinite(val) || (integer && !Number.isInteger(val)) || val < min || val > max) {
      throw new ParamsError(`${key} 的${label}须在 ${min} 到 ${max} 之间${integer ? '（整数）' : ''}`);
    }
    nums[field] = val;
  }
  const trailBps = exit === 'trail'
    ? (typeof nums.trailBps === 'number' ? nums.trailBps : DEFAULT_SCALP_TRAIL_BPS)
    : undefined;
  return {
    enabled,
    presetId,
    exit,
    triggerBps: nums.triggerBps as number,
    exitBps: nums.exitBps as number,
    ...(trailBps !== undefined ? { trailBps } : {}),
    windowMs: nums.windowMs as number,
    limitBps: nums.limitBps as number,
    followShare: nums.followShare as number,
    maxHoldSec: nums.maxHoldSec as number,
    notionalUsd: nums.notionalUsd as number,
    closeSlippageBps: nums.closeSlippageBps as number,
    cooldownSec: nums.cooldownSec as number,
  };
}

export function parseScalpLiveConfig(body: unknown, current: ScalpLiveConfig = DEFAULT_SCALP_LIVE_CONFIG): ScalpLiveConfig {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new ParamsError('剥头皮实盘配置须为对象');
  const obj = body as Record<string, unknown>;
  for (const field of Object.keys(obj)) {
    if (field !== 'on' && field !== 'limits' && field !== 'pairs') throw new ParamsError(`剥头皮配置包含未知字段 ${field.slice(0, 40)}`);
  }
  let on = current.on;
  if ('on' in obj) {
    if (typeof obj.on !== 'boolean') throw new ParamsError('on 须为布尔值');
    on = obj.on;
  }
  const limits: ScalpLiveLimits = { ...current.limits };
  if ('limits' in obj) {
    const rawLim = obj.limits;
    if (rawLim === null || typeof rawLim !== 'object' || Array.isArray(rawLim)) throw new ParamsError('limits 须为对象');
    const limObj = rawLim as Record<string, unknown>;
    for (const field of Object.keys(limObj)) {
      if (field !== 'requireGrowthMode' && !(field in SCALP_LIVE_LIMIT_RANGES)) throw new ParamsError(`风控限额包含未知字段 ${field.slice(0, 40)}`);
    }
    if ('requireGrowthMode' in limObj) {
      if (typeof limObj.requireGrowthMode !== 'boolean') throw new ParamsError('requireGrowthMode 须为布尔值');
      limits.requireGrowthMode = limObj.requireGrowthMode;
    }
    for (const field of Object.keys(SCALP_LIVE_LIMIT_RANGES) as ScalpLiveLimitNumericKey[]) {
      const [min, max, integer, label] = SCALP_LIVE_LIMIT_RANGES[field];
      if (!(field in limObj)) continue;
      const val = limObj[field];
      if (typeof val !== 'number' || !Number.isFinite(val) || (integer && !Number.isInteger(val)) || val < min || val > max) {
        throw new ParamsError(`${label}须在 ${min} 到 ${max} 之间${integer ? '（整数）' : ''}`);
      }
      limits[field] = val;
    }
  }
  const pairs: Record<string, ScalpLivePairParams> = {};
  if ('pairs' in obj) {
    const rawPairs = obj.pairs;
    if (rawPairs === null || typeof rawPairs !== 'object' || Array.isArray(rawPairs)) throw new ParamsError('pairs 须为配对键到参数的映射对象');
    const pairEntries = Object.entries(rawPairs as Record<string, unknown>);
    if (pairEntries.length > 100) throw new ParamsError('剥头皮配置配对数不能超过 100 个');
    for (const [rawKey, rawVal] of pairEntries) {
      const parsed = parseScalpPairKey(rawKey);
      if (!parsed) throw new ParamsError(`配对 ${rawKey} 不支持单边剥头皮（仅支持 Binance 美股永续领先 + Entropy 交易，如 binance:NVDAUSDT|entropy:NVDA）`);
      pairs[parsed.key] = parseScalpPairParams(parsed.key, rawVal, current.pairs[parsed.key]);
    }
  } else {
    for (const [key, val] of Object.entries(current.pairs)) {
      const parsed = parseScalpPairKey(key);
      if (parsed) pairs[parsed.key] = { ...val };
    }
  }
  // 同一 Entropy 合约最多同时启用一个领先源，防止在同一净持仓合约上互相打架或反复反手抵消。
  const seenEntropy = new Map<string, string>();
  for (const [key, cfg] of Object.entries(pairs)) {
    if (!cfg.enabled) continue;
    const parsed = parseScalpPairKey(key)!;
    const contract = parsed.entropy.symbol.toUpperCase();
    const existing = seenEntropy.get(contract);
    if (existing) {
      throw new ParamsError(`同一 Entropy 合约 ${contract} 只能启用一个剥头皮配对（${existing} 与 ${key} 冲突）`);
    }
    seenEntropy.set(contract, key);
  }
  return { on, limits, pairs };
}

/** 启动时读取持久化剥头皮配置：剔除升级前的旧领先源（如 lighter/rh）配对；limits 损坏或旧配对曾启用时强制关停并上报。 */
export function loadScalpLiveConfig(raw: unknown): { config: ScalpLiveConfig; droppedPairs: string[]; forcedOff: boolean; limitsInvalid: boolean } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { config: { ...DEFAULT_SCALP_LIVE_CONFIG, limits: { ...DEFAULT_SCALP_LIVE_LIMITS }, pairs: {} }, droppedPairs: [], forcedOff: false, limitsInvalid: false };
  }
  const obj = raw as Record<string, unknown>;
  let limits: ScalpLiveLimits = { ...DEFAULT_SCALP_LIVE_LIMITS };
  let limitsInvalid = false;
  if ('limits' in obj && obj.limits !== undefined) {
    try {
      limits = parseScalpLiveConfig({ on: false, limits: obj.limits, pairs: {} }, DEFAULT_SCALP_LIVE_CONFIG).limits;
    } catch {
      limits = { ...DEFAULT_SCALP_LIVE_LIMITS };
      limitsInvalid = true;
    }
  }
  const droppedPairs: string[] = [];
  let anyDroppedEnabled = false;
  let dedupDisabled = false;
  const pairs: Record<string, ScalpLivePairParams> = {};
  const seenEntropy = new Set<string>();
  if (obj.pairs !== null && typeof obj.pairs === 'object' && !Array.isArray(obj.pairs)) {
    for (const [rawKey, rawVal] of Object.entries(obj.pairs as Record<string, unknown>)) {
      const parsed = parseScalpPairKey(rawKey);
      const rawEnabled = rawVal !== null && typeof rawVal === 'object' && !Array.isArray(rawVal) && (rawVal as Record<string, unknown>).enabled === true;
      if (!parsed) {
        droppedPairs.push(rawKey);
        if (rawEnabled) anyDroppedEnabled = true;
        continue;
      }
      try {
        const cfg = parseScalpPairParams(parsed.key, rawVal);
        const contract = parsed.entropy.symbol.toUpperCase();
        if (cfg.enabled) {
          if (seenEntropy.has(contract)) {
            cfg.enabled = false;
            dedupDisabled = true;
          } else {
            seenEntropy.add(contract);
          }
        }
        pairs[parsed.key] = cfg;
      } catch {
        droppedPairs.push(rawKey);
        if (rawEnabled) anyDroppedEnabled = true;
      }
    }
  }
  const rawOn = obj.on === true;
  const forcedOff = (droppedPairs.length > 0 && (rawOn || anyDroppedEnabled)) || (dedupDisabled && rawOn) || (limitsInvalid && rawOn);
  const on = rawOn && !forcedOff;
  return { config: { on, limits, pairs }, droppedPairs, forcedOff, limitsInvalid };
}

export interface ScalpRequest { symbol: string; hours: number; params: ScalpParams }
/** 页面请求 { mode: 'scalp', symbol, hours, params? }；params 缺的字段用默认值，feeBps 缺省用 defaultFeeBps（Entropy 腿的净费率，未知时必须给）。 */
export function scalpRequest(body: unknown, defaultFeeBps: (symbol: string) => number | null): ScalpRequest {
  const fail = (message: string): never => { throw new ParamsError(message); };
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return fail('回测请求格式无效');
  const raw = body as Record<string, unknown>;
  const unknown = Object.keys(raw).find(key => !['mode', 'symbol', 'hours', 'params'].includes(key));
  if (unknown) fail(`回测请求包含未知字段 ${unknown.slice(0, 40)}`);
  const parsedSymbol = typeof raw.symbol === 'string' ? parseScalpPairKey(raw.symbol) : null;
  if (!parsedSymbol) return fail('配对键无效（仅支持 Binance 美股永续领先 + Entropy 交易，如 binance:NVDAUSDT|entropy:NVDA）');
  const symbol = parsedSymbol.key;
  const hours = raw.hours;
  if (typeof hours !== 'number' || !Number.isInteger(hours) || hours < 1 || hours > SCALP_HOURS_MAX) fail(`剥头皮回测时长须为 1 到 ${SCALP_HOURS_MAX} 小时的整数`);
  if (raw.params !== undefined && (raw.params === null || typeof raw.params !== 'object' || Array.isArray(raw.params))) fail('回测参数须为对象');
  const given = (raw.params ?? {}) as Record<string, unknown>;
  const extra = Object.keys(given).find(key => !(key in RANGES) && key !== 'exit' && key !== 'fillClock');
  if (extra) fail(`回测参数包含未知字段 ${extra.slice(0, 40)}`);
  const exit = given.exit === undefined ? SCALP_DEFAULTS.exit : given.exit;
  if (!SCALP_EXITS.includes(exit as ScalpExit)) fail('平仓方式须为 hold、reverse、mirror、flip 或 trail');
  const fillClock = given.fillClock === undefined ? 'exchange' : given.fillClock;
  if (!SCALP_FILL_CLOCKS.includes(fillClock as ScalpFillClock)) fail('撮合取价须为 exchange（交易所时间）或 local（本机接收时间）');
  const pick = (key: Exclude<keyof ScalpParams, 'exit' | 'fillClock'>, fallback: number | null): number => {
    const [min, max, label] = RANGES[key], value = given[key] === undefined ? fallback : given[key];
    if (value === null) return fail(`${label}未知，请填写`);
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) fail(`${label}须在 ${min} 到 ${max} 之间`);
    return value as number;
  };
  const triggerBps = pick('triggerBps', SCALP_DEFAULTS.triggerBps);
  const trailBps = exit === 'trail' || given.trailBps !== undefined ? pick('trailBps', DEFAULT_SCALP_TRAIL_BPS) : undefined;
  const params: ScalpParams = {
    triggerBps, exitBps: pick('exitBps', triggerBps),
    ...(trailBps !== undefined ? { trailBps } : {}),
    windowMs: pick('windowMs', SCALP_DEFAULTS.windowMs), latencyMs: pick('latencyMs', SCALP_DEFAULTS.latencyMs), fillClock: fillClock as ScalpFillClock,
    limitBps: pick('limitBps', SCALP_DEFAULTS.limitBps), followShare: pick('followShare', SCALP_DEFAULTS.followShare), exit: exit as ScalpExit,
    maxHoldSec: pick('maxHoldSec', SCALP_DEFAULTS.maxHoldSec), notionalUsd: pick('notionalUsd', SCALP_DEFAULTS.notionalUsd), feeBps: pick('feeBps', defaultFeeBps(symbol)),
  };
  return { symbol, hours: hours as number, params };
}

/** 一条腿的逐笔：t 为本机接收毫秒（升序），买卖价 NaN 为断点。x 是每行的交易所毫秒时间（不回退），只有按交易所时间取价的 Entropy 腿才有。 */
export interface ScalpLeg { t: Float64Array; bid: Float64Array; ask: Float64Array; n: number; x?: Float64Array; srcRows?: number; lagMs?: number | null }

/** 带来源时间的行少于这么多就不建交易所时间轴：个别行的滞后（如确认查询应答的几秒）不足以代表整段。 */
export const SCALP_SRC_ROWS_MIN = 30;
/** 来源时间比本机接收时刻超前这么多毫秒以上的行当作没有来源时间：时间轴不回退，超前的一行会把后面的行都钉在它的时刻上。 */
export const SCALP_SRC_AHEAD_MS = 1_000;
/**
 * 每行的交易所时间轴（第 64.2 节）：有来源时间的行用它，没有的行用「本机接收时刻 − 带来源时间行的滞后中位数」，
 * 再取到当前行为止的最大值保证不回退。src 里 NaN 表示没有；超前本机时刻太多的来源时间不算。
 * 可用的来源时间少于 minRows 行时不建轴（x 为 null），srcRows 仍如实回报。
 */
export function exchangeAxis(t: Float64Array, src: Float64Array, n: number, minRows = SCALP_SRC_ROWS_MIN): { x: Float64Array | null; srcRows: number; lagMs: number | null } {
  const usable = (i: number) => !Number.isNaN(src[i]!) && src[i]! <= t[i]! + SCALP_SRC_AHEAD_MS;
  let srcRows = 0;
  for (let i = 0; i < n; i++) if (usable(i)) srcRows++;
  if (!srcRows || srcRows < minRows) return { x: null, srcRows, lagMs: null };
  const lags = new Float64Array(srcRows);
  for (let i = 0, j = 0; i < n; i++) if (usable(i)) lags[j++] = t[i]! - src[i]!;
  lags.sort();
  const lagMs = lags[srcRows >> 1]!, x = new Float64Array(n);
  let last = -Infinity;
  for (let i = 0; i < n; i++) {
    const at = usable(i) ? src[i]! : t[i]! - lagMs;
    last = at > last ? at : last;
    x[i] = last;
  }
  return { x, srcRows, lagMs };
}

export type ScalpHow = 'reverse' | 'flip' | 'trail' | 'timeout' | 'end';
export interface ScalpTrade { openedAt: number; closedAt: number; side: 'long' | 'short'; entry: number; exit: number; netBps: number; netUsd: number; how: ScalpHow }
export interface ScalpSummary {
  sent: number; filled: number; flipSent: number; flipFilled: number;
  trades: number; wins: number; winRate: number | null; avgNetBps: number | null; /** 每笔均值的标准误。 */ stdErrBps: number | null;
  medianHoldMs: number | null; netUsd: number; maxDrawdownUsd: number;
  byHow: Record<ScalpHow, { trades: number; netUsd: number }>;
  halves: [{ trades: number; netUsd: number }, { trades: number; netUsd: number }];
  /** 去掉最好 5 笔后的净盈亏。 */ withoutTop5Usd: number; bestBps: number | null; worstBps: number | null;
  /** 领先腿有逐笔、但因任一腿价格不知道而没判断的次数。 */ unknown: number;
  /** 期末持仓没找到可用一档、没能平掉。 */ unclosed: boolean;
}
export interface ScalpResult {
  symbol: string; from: number; to: number; params: ScalpParams;
  lead: { leg: string; rows: number; firstAt: number | null; lastAt: number | null };
  entropy: { leg: string; rows: number; firstAt: number | null; lastAt: number | null };
  /** 撮合取价实际用的时间轴、Entropy 腿带交易所时间的行数、估算用的滞后中位数（第 64 节）。 */
  clock: { used: ScalpFillClock; srcRows: number; lagMs: number | null };
  trades: ScalpTrade[]; equity: { t: number; net: number }[]; summary: ScalpSummary;
}

function indexAt(leg: ScalpLeg, at: number, axis: Float64Array = leg.t): number {
  let lo = 0, hi = leg.n - 1, found = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (axis[mid]! <= at) { found = mid; lo = mid + 1; } else hi = mid - 1; }
  return found;
}
/** at 时刻的一档；不知道（还没有行、断点、断点之前的那段、最后一行太旧）为 null。axis 缺省是本机接收时刻，传 leg.x 则按交易所时间。 */
export function scalpTop(leg: ScalpLeg, at: number, axis: Float64Array = leg.t): { bid: number; ask: number; mid: number } | null {
  const i = indexAt(leg, at, axis);
  if (i < 0) return null;
  const bid = leg.bid[i]!, ask = leg.ask[i]!;
  if (Number.isNaN(bid) || Number.isNaN(ask)) return null;
  if (i + 1 < leg.n ? Number.isNaN(leg.bid[i + 1]!) : at - axis[i]! > SCALP_STALE_MS) return null;
  return { bid, ask, mid: (bid + ask) / 2 };
}

export function runScalp(symbol: string, legs: { lead: string; entropy: string }, lead: ScalpLeg, ent: ScalpLeg, from: number, to: number, p: ScalpParams): ScalpResult {
  const trades: ScalpTrade[] = [];
  let sent = 0, filled = 0, flipSent = 0, flipFilled = 0, unknown = 0, unclosed = false;
  let pos: { dir: number; px: number; at: number; bestLeadMid: number } | null = null, busyUntil = -Infinity;
  // 撮合价的时间轴：按交易所时间且这条腿有交易所时间轴才用它，否则是本机接收时刻（第 64.2 节）。
  const used: ScalpFillClock = p.fillClock === 'exchange' && ent.x ? 'exchange' : 'local', fillAxis = used === 'exchange' ? ent.x! : ent.t;
  const fillTop = (at: number) => scalpTop(ent, at, fillAxis);
  const hold = p.maxHoldSec * 1000, trailBps = p.trailBps ?? DEFAULT_SCALP_TRAIL_BPS, usd = (bps: number) => bps * p.notionalUsd / 10_000;
  const openPos = (t: number, dir: number, px: number, fallbackLeadMid: number): { dir: number; px: number; at: number; bestLeadMid: number } => {
    const fillAt = t + p.latencyMs;
    const fillLead = p.exit === 'trail' ? scalpTop(lead, fillAt) : null;
    return { dir, px, at: fillAt, bestLeadMid: fillLead ? fillLead.mid : fallbackLeadMid };
  };
  const record = (closedAt: number, out: number, how: ScalpHow) => {
    const position = pos!, netBps = position.dir * (out - position.px) / position.px * 10_000 - 2 * p.feeBps;
    trades.push({ openedAt: position.at, closedAt, side: position.dir > 0 ? 'long' : 'short', entry: position.px, exit: out, netBps, netUsd: usd(netBps), how });
  };
  /** 吃单平仓：latencyMs 后按对价成交，不设限价；那一刻不知道价就不平，下一行再试。 */
  const close = (t: number, how: ScalpHow): boolean => {
    const fill = fillTop(t + p.latencyMs);
    if (!fill || !pos) return false;
    record(t + p.latencyMs, pos.dir > 0 ? fill.bid : fill.ask, how);
    pos = null; busyUntil = t + p.latencyMs;
    return true;
  };
  /** IOC：限价 = 信号时对价 ± limitBps，latencyMs 后对价不越过限价按那一刻的对价成交；返回成交价或 null。 */
  const ioc = (t: number, dir: number, signal: { bid: number; ask: number }): number | null => {
    busyUntil = t + p.latencyMs;
    const fill = fillTop(t + p.latencyMs);
    if (!fill) return null;
    const limit = dir > 0 ? signal.ask * (1 + p.limitBps / 10_000) : signal.bid * (1 - p.limitBps / 10_000);
    const px = dir > 0 ? fill.ask : fill.bid;
    return (dir > 0 ? px > limit : px < limit) ? null : px;
  };
  const start = indexAt(lead, from) + 1;
  let lastLeadBid = start > 0 ? lead.bid[start - 1]! : NaN;
  let lastLeadAsk = start > 0 ? lead.ask[start - 1]! : NaN;
  for (let i = Math.max(0, start); i < lead.n; i++) {
    const t = lead.t[i]!;
    if (t > to) break;
    const rowBid = lead.bid[i]!, rowAsk = lead.ask[i]!;
    const isGap = Number.isNaN(rowBid) || Number.isNaN(rowAsk);
    const samePrice = !isGap && rowBid === lastLeadBid && rowAsk === lastLeadAsk;
    lastLeadBid = isGap ? NaN : rowBid;
    lastLeadAsk = isGap ? NaN : rowAsk;
    if (t < busyUntil) continue;
    if (t > to - p.latencyMs) continue; // 撮合会落在回放区间之外（to 之后没有数据）：不再开、平或反手，持仓留到期末平
    if (pos && t - pos.at >= hold) { close(t, 'timeout'); continue; }
    // 与实盘 §59.1 一致：同价仅挂单量变化/60s 关键帧行只负责超时平仓，不重复触发信号评估。
    if (samePrice) continue;
    if (pos && p.exit === 'trail') {
      const a1 = scalpTop(lead, t);
      if (!a1) { unknown++; continue; }
      const peak = pos.dir > 0 ? Math.max(pos.bestLeadMid, a1.mid) : Math.min(pos.bestLeadMid, a1.mid);
      pos.bestLeadMid = peak;
      if (peak > 0 && pos.dir * (peak - a1.mid) / peak * 10_000 >= trailBps) close(t, 'trail');
      continue;
    }
    const a1 = scalpTop(lead, t), a0 = scalpTop(lead, t - p.windowMs), e1 = scalpTop(ent, t), e0 = scalpTop(ent, t - p.windowMs);
    if (!a1 || !a0 || !e1 || !e0) { unknown++; continue; }
    const move = (a1.mid - a0.mid) / a0.mid * 10_000, dir = Math.sign(move);
    if (dir === 0) continue;
    const followed = (e1.mid - e0.mid) / e0.mid * 10_000 * dir;
    if (pos) {
      if (p.exit === 'hold' || dir !== -pos.dir || Math.abs(move) < p.exitBps) continue;
      const mirror = followed < p.exitBps * p.followShare;
      if (p.exit === 'reverse' || (p.exit === 'mirror' && mirror)) { close(t, 'reverse'); continue; }
      if (p.exit !== 'flip' || !mirror) continue;
      flipSent++;
      const px = ioc(t, dir, e1);
      if (px === null) continue;
      flipFilled++;
      record(t + p.latencyMs, px, 'flip');
      pos = openPos(t, dir, px, a1.mid);
      continue;
    }
    if (Math.abs(move) < p.triggerBps || followed >= p.triggerBps * p.followShare) continue;
    sent++;
    const px = ioc(t, dir, e1);
    if (px === null) continue;
    filled++;
    pos = openPos(t, dir, px, a1.mid);
  }
  const open = pos as { dir: number; px: number; at: number; bestLeadMid: number } | null;
  if (open) {
    // 回放结束：按 to 时刻的一档平掉（「期末」），与盘中成交统一使用选定的 fillAxis（local / exchange）；不知道价就记为没能平掉。
    const fill = fillTop(to);
    if (fill) record(Math.max(to, open.at), open.dir > 0 ? fill.bid : fill.ask, 'end');
    else unclosed = true;
  }
  const equity: { t: number; net: number }[] = [];
  let cumulative = 0, peak = 0, maxDrawdown = 0;
  for (const trade of trades) { cumulative += trade.netUsd; peak = Math.max(peak, cumulative); maxDrawdown = Math.max(maxDrawdown, peak - cumulative); equity.push({ t: trade.closedAt, net: cumulative }); }
  const count = trades.length, sumBps = trades.reduce((sum, trade) => sum + trade.netBps, 0), mean = count ? sumBps / count : null;
  const variance = count > 1 && mean !== null ? trades.reduce((sum, trade) => sum + (trade.netBps - mean) ** 2, 0) / (count - 1) : null;
  const holds = trades.map(trade => trade.closedAt - trade.openedAt).sort((a, b) => a - b);
  const byNet = trades.map(trade => trade.netUsd).sort((a, b) => b - a);
  const byHow = { reverse: { trades: 0, netUsd: 0 }, flip: { trades: 0, netUsd: 0 }, trail: { trades: 0, netUsd: 0 }, timeout: { trades: 0, netUsd: 0 }, end: { trades: 0, netUsd: 0 } };
  for (const trade of trades) { byHow[trade.how].trades++; byHow[trade.how].netUsd += trade.netUsd; }
  const middle = from + (to - from) / 2, halves: ScalpSummary['halves'] = [{ trades: 0, netUsd: 0 }, { trades: 0, netUsd: 0 }];
  for (const trade of trades) { const half = halves[trade.closedAt < middle ? 0 : 1]; half.trades++; half.netUsd += trade.netUsd; }
  const wins = trades.filter(trade => trade.netBps > 0).length, netUsd = trades.reduce((sum, trade) => sum + trade.netUsd, 0);
  const bps = trades.map(trade => trade.netBps);
  const range = (leg: ScalpLeg) => ({ rows: leg.n, firstAt: leg.n ? leg.t[0]! : null, lastAt: leg.n ? leg.t[leg.n - 1]! : null });
  return {
    symbol, from, to, params: p, lead: { leg: legs.lead, ...range(lead) }, entropy: { leg: legs.entropy, ...range(ent) },
    clock: { used, srcRows: ent.srcRows ?? 0, lagMs: ent.lagMs ?? null }, trades, equity,
    summary: {
      sent, filled, flipSent, flipFilled, trades: count, wins, winRate: count ? wins / count : null, avgNetBps: mean,
      stdErrBps: variance === null ? null : Math.sqrt(variance / count), medianHoldMs: holds.length ? holds[holds.length >> 1]! : null,
      netUsd, maxDrawdownUsd: maxDrawdown, byHow, halves, withoutTop5Usd: netUsd - byNet.slice(0, 5).reduce((sum, value) => sum + value, 0),
      bestBps: count ? bps.reduce((a, b) => Math.max(a, b)) : null, worstBps: count ? bps.reduce((a, b) => Math.min(a, b)) : null, unknown, unclosed,
    },
  };
}
