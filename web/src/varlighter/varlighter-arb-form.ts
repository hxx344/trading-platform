// 自适应套利页签（#/varlighter/arb，docs/dexspread.md 第 37 节）不依赖 DOM 的表单转换、脏草稿保护、候选排序与格式化。
import { DEFAULT_ARB_CONFIG, type ArbConfig, type ArbInventoryMode, type ArbL2HedgeMode, type ArbOpenMode, type ArbProfile } from '../../../src/varlighter/arb-adaptive.ts';
import { isHyperliquidVenue, type VenueId } from '../../../src/varlighter/model.ts';
import type { ArbCandidateView, ArbLiveExecSummary } from '../../../src/varlighter/views.ts';
import {
  normalizeFormValue,
  parseFiniteNumber,
  parseNumericField,
  shouldFollowServerForm,
  type NumericFieldSpec,
  type Parsed,
} from './form-shared.ts';

export type ArbNumberKey =
  | 'clipUsd'
  | 'maxPairNotionalUsd'
  | 'maxClipsPerPair'
  | 'clipCooldownSec'
  | 'clipStepBps'
  | 'minIocSlippageBps'
  | 'maxIocSlippageBps'
  | 'minEntryBps'
  | 'maxEntryBps'
  | 'minExitBps'
  | 'maxExitBps'
  | 'fundingWeight'
  | 'maxFundingTiltBps'
  | 'refreshSec'
  | 'guardianTriggerPct'
  | 'guardianRecoverPct'
  | 'guardianIntervalSec'
  | 'l2TakeFraction'
  | 'l2MinOrderUsd'
  | 'l2InvFloorFrac'
  | 'l2InvScaleBps'
  | 'l2UpperBps'
  | 'l2LowerBps'
  | 'l2ShortVolMult';

export interface ArbNumberField extends NumericFieldSpec<ArbNumberKey> {
  unit: string;
  hint: string;
}

export const ARB_NUMBER_FIELDS: readonly ArbNumberField[] = [
  { key: 'clipUsd', label: '单笔上限', min: 10, max: 50_000, unit: '美元', hint: '单笔最大开仓额；L2 穿档按双边可穿盘口深度自动向下缩量' },
  { key: 'maxPairNotionalUsd', label: '单币总上限', min: 10, max: 500_000, unit: '美元', hint: '同配对在持仓位名义总额上限' },
  { key: 'maxClipsPerPair', label: '单配对最大切片数', min: 1, max: 30, integer: true, unit: '笔', hint: '同方向阶梯叠仓或连续滚动最大切片数，1–30 笔' },
  { key: 'clipCooldownSec', label: '下单冷却', min: 1, max: 120, integer: true, unit: '秒', hint: '连发间隔、反向逐片减仓与回归分拍平仓冷却' },
  { key: 'clipStepBps', label: '阶梯递进阈值', min: 0, max: 20, unit: '基点', hint: '旧档位第 k 笔切片在基线阈值上额外加 k × 步长' },
  { key: 'minIocSlippageBps', label: '最小保护 IOC 滑点', min: 2, max: 100, unit: '基点', hint: '保护 IOC 限价吃单的滑点下限' },
  { key: 'maxIocSlippageBps', label: '最大保护 IOC 滑点', min: 2, max: 150, unit: '基点', hint: '抗在途同向漂移的保护上限（默认 50 bps），仍受实盘限额约束' },
  { key: 'minEntryBps', label: '最小入场偏离', min: 2, max: 200, unit: '基点', hint: '旧档位统计入场下限，与实时成本底线取较大值' },
  { key: 'maxEntryBps', label: '最大入场偏离', min: 5, max: 500, unit: '基点', hint: '旧档位自适应上调的上限' },
  { key: 'minExitBps', label: '最小出场偏离', min: -20, max: 10, unit: '基点', hint: '旧档位过冲平仓下限（负值为跨过基线吃反向价差）' },
  { key: 'maxExitBps', label: '最大出场偏离', min: -20, max: 20, unit: '基点', hint: '旧档位保守回归平仓上限' },
  { key: 'fundingWeight', label: '资金费倾斜权重', min: 0, max: 1.5, unit: '倍', hint: '旧档位按半衰期换算资金费对多空方向的非对称倾斜' },
  { key: 'maxFundingTiltBps', label: '资金费倾斜上限', min: 0, max: 8, unit: '基点', hint: '旧档位顺/逆资金费方向入场阈值的最大偏移' },
  { key: 'refreshSec', label: '自适应重算周期', min: 60, max: 1_800, integer: true, unit: '秒', hint: '旧档位结合 EMA 平滑滞后防抖动（默认 300 秒）' },
  { key: 'guardianTriggerPct', label: '保证金触发减仓阈值', min: 40, max: 95, unit: '%', hint: '任一实盘场所保证金使用率 ≥ 此阈值时拦新开仓并逐片平仓（默认 75%）' },
  { key: 'guardianRecoverPct', label: '保证金恢复阈值', min: 20, max: 90, unit: '%', hint: '回落 ≤ 此阈值时解除拦截，须严格小于触发阈值（默认 65%）' },
  { key: 'guardianIntervalSec', label: '保证金巡检间隔', min: 10, max: 150, integer: true, unit: '秒', hint: 'Guardian 强制刷新账户快照并巡检的间隔（默认 30 秒，上限 150 秒）' },
  { key: 'l2TakeFraction', label: 'L2 穿档吃单比例', min: 0.1, max: 1.0, unit: '倍', hint: '按双边可穿档总量 qMax 的比例下单（默认 0.5）' },
  { key: 'l2MinOrderUsd', label: 'L2 最小下单金额', min: 10, max: 500, unit: '美元', hint: 'L2 穿档与部分减仓后保留残仓的最小名义金额（默认 10）' },
  { key: 'l2InvFloorFrac', label: 'L2 库存加价起点', min: 0, max: 0.9, unit: '比例', hint: '净仓占比超过该比例后启动线性加价（默认 0.25）' },
  { key: 'l2InvScaleBps', label: 'L2 满仓惩罚加价', min: 0, max: 30, unit: '基点', hint: '同向满仓时附加的最大阈值加价，减仓或跨零时恒为 0（默认 10）' },
  { key: 'l2UpperBps', label: '上轨偏离（卖A买B）', min: 0.5, max: 50, optional: true, unit: '基点', hint: '留空自动统计；填写固定扣费后净上轨（宽哥参考 3.5–5）' },
  { key: 'l2LowerBps', label: '下轨偏离（买A卖B）', min: 0.5, max: 50, optional: true, unit: '基点', hint: '留空自动统计；填写固定扣费后净下轨（宽哥参考 3.5–5）' },
  { key: 'l2ShortVolMult', label: '5 秒波幅熔断倍数', min: 0, max: 20, unit: '倍', hint: '5 秒单腿波幅 >= max(12, 倍数 × 最小减仓轨) bps 时暂缓新开/降级翻仓（0 关闭，默认 3）' },
];

export const ARB_OPEN_MODE_OPTIONS: readonly { value: ArbOpenMode; label: string }[] = [
  { value: 'parallel_ioc', label: '双腿并发保护 IOC（单钱包 placeBatch，宽哥实盘）' },
  { value: 'sequential', label: '顺序先发薄盘后对冲（io→xyz 顺序兜底）' },
];

export const ARB_PROFILE_OPTIONS: readonly { value: ArbProfile; label: string }[] = [
  { value: 'standard', label: '标准档位（P90/95 混权，最长 12h）' },
  { value: 'thin_edge', label: '薄边际档位（thin_edge，P90/σ 温和目标，最长 48h）' },
  { value: 'l2_band', label: 'L2 穿档轨道（l2_band，io ⇄ xyz 1:1 宽哥模式，24/7）' },
];

export const ARB_INVENTORY_MODE_OPTIONS: readonly { value: ArbInventoryMode; label: string }[] = [
  { value: 'discrete', label: '离散切片（同向叠仓，全清再反手）' },
  { value: 'rolling', label: '连续净库存滚动（rolling，反向逐片减仓跨零翻边）' },
];

export const ARB_L2_HEDGE_MODE_OPTIONS: readonly { value: ArbL2HedgeMode; label: string }[] = [
  { value: 'wide_ioc', label: 'xyz 宽滑点 IOC 立即吃齐（不阻挡不回补 io，推荐）' },
  { value: 'economic', label: '沿用第二腿经济边界重试（conservative）' },
];

export const ARB_PRIMARY_BASE_KEYS: readonly ArbNumberKey[] = ['clipUsd', 'maxPairNotionalUsd'];
export const ARB_PRIMARY_BAND_KEYS: readonly ArbNumberKey[] = ['l2UpperBps', 'l2LowerBps'];
export const ARB_L2_TUNING_KEYS: readonly ArbNumberKey[] = ['l2TakeFraction', 'l2MinOrderUsd', 'l2InvFloorFrac', 'l2InvScaleBps', 'l2ShortVolMult'];
export const ARB_EXEC_KEYS: readonly ArbNumberKey[] = ['maxClipsPerPair', 'clipCooldownSec', 'minIocSlippageBps', 'maxIocSlippageBps'];
export const ARB_IOC_ONLY_KEYS: readonly ArbNumberKey[] = ['minIocSlippageBps', 'maxIocSlippageBps'];
export const ARB_GUARDIAN_KEYS: readonly ArbNumberKey[] = ['guardianTriggerPct', 'guardianRecoverPct', 'guardianIntervalSec'];
export const ARB_LEGACY_KEYS: readonly ArbNumberKey[] = ['clipStepBps', 'minEntryBps', 'maxEntryBps', 'minExitBps', 'maxExitBps', 'fundingWeight', 'maxFundingTiltBps', 'refreshSec'];
export const ARB_COLLAPSED_KEYS: readonly ArbNumberKey[] = [
  ...ARB_L2_TUNING_KEYS,
  ...ARB_EXEC_KEYS,
  ...ARB_GUARDIAN_KEYS,
  ...ARB_LEGACY_KEYS,
];

export interface ArbVisibleFields {
  /** 主区核心参数：l2_band 下 4 项（单笔、总上限、上下轨偏离），旧档位下 2 项（单笔、总上限）。 */
  primary: ArbNumberField[];
  /** 高级区：L2 穿档与库存微调（l2_band 下 4 项；旧档位仅兜底展示存在校验错误的 L2 字段）。 */
  l2Tuning: ArbNumberField[];
  /** 高级区：执行与滑点参数（旧档位顺序模式或 l2_band 经济对冲顺序模式下无错时隐藏 IOC 滑点区间）。 */
  execution: ArbNumberField[];
  /** 高级区：保证金守卫阈值（仅开启守卫或存在校验错误时显示）。 */
  guardian: ArbNumberField[];
  /** 高级区：旧版档位兼容参数（旧档位全量展示；l2_band 下仅兜底展示存在校验错误的字段）。 */
  legacy: ArbNumberField[];
  /** 是否在高级区展示旧版库存模式选择器（仅非 l2_band；l2_band 恒锁定 rolling）。 */
  showLegacyInventory: boolean;
  /** 是否在高级区展示顺序开仓对冲模式选择器（仅 l2_band + sequential）。 */
  showL2HedgeMode: boolean;
  /** 是否在主区守卫开关行展示发包前二次实时价差保护（仅 l2_band）。 */
  showL2PreSendGuard: boolean;
}

const FIELD_BY_KEY = new Map<ArbNumberKey, ArbNumberField>(ARB_NUMBER_FIELDS.map(field => [field.key, field]));
const pickFields = (keys: readonly ArbNumberKey[]): ArbNumberField[] =>
  keys.map(key => FIELD_BY_KEY.get(key)!);

export function arbVisibleFields(
  state: Pick<ArbConfigForm, 'profile' | 'openMode' | 'guardianEnabled'> & Partial<Pick<ArbConfigForm, 'l2HedgeMode'>>,
  errors?: Partial<Record<ArbNumberKey, string>>,
): ArbVisibleFields {
  const errMap = errors ?? {};
  const isL2 = state.profile === 'l2_band';
  const usesWideSeqIoc = isL2 && (state.l2HedgeMode ?? 'wide_ioc') === 'wide_ioc';
  const hideIoc = state.openMode === 'sequential' && !usesWideSeqIoc && !hasArbErrorsIn(errMap, ARB_IOC_ONLY_KEYS);
  const hideMaxClips = isL2 && !errMap.maxClipsPerPair;
  const showGuardian = state.guardianEnabled || hasArbErrorsIn(errMap, ARB_GUARDIAN_KEYS);
  const primaryKeys: ArbNumberKey[] = isL2
    ? [...ARB_PRIMARY_BASE_KEYS, ...ARB_PRIMARY_BAND_KEYS]
    : [...ARB_PRIMARY_BASE_KEYS];
  const l2TuningKeys: ArbNumberKey[] = isL2
    ? [...ARB_L2_TUNING_KEYS]
    : [...ARB_PRIMARY_BAND_KEYS, ...ARB_L2_TUNING_KEYS].filter(key => Boolean(errMap[key]));
  const executionKeys = ARB_EXEC_KEYS.filter(key =>
    (!hideIoc || !ARB_IOC_ONLY_KEYS.includes(key))
    && (!hideMaxClips || key !== 'maxClipsPerPair'));
  const guardianKeys = showGuardian ? [...ARB_GUARDIAN_KEYS] : [];
  const legacyKeys = isL2
    ? ARB_LEGACY_KEYS.filter(key => Boolean(errMap[key]))
    : [...ARB_LEGACY_KEYS];
  return {
    primary: pickFields(primaryKeys),
    l2Tuning: pickFields(l2TuningKeys),
    execution: pickFields(executionKeys),
    guardian: pickFields(guardianKeys),
    legacy: pickFields(legacyKeys),
    showLegacyInventory: !isL2,
    showL2HedgeMode: isL2 && state.openMode === 'sequential',
    showL2PreSendGuard: isL2,
  };
}

export function arbCollapsedKeysForProfile(profile: ArbProfile): readonly ArbNumberKey[] {
  return profile === 'l2_band'
    ? ARB_COLLAPSED_KEYS
    : [...ARB_PRIMARY_BAND_KEYS, ...ARB_COLLAPSED_KEYS];
}

export function arbCollapsedErrorCount(
  errors: Partial<Record<ArbNumberKey, string>>,
  profile: ArbProfile = 'l2_band',
): number {
  return arbCollapsedKeysForProfile(profile).filter(key => Boolean(errors[key])).length;
}

export function arbCollapsedConflictCount(
  conflicts: Partial<Record<ArbNumberKey, string>>,
  profile: ArbProfile = 'l2_band',
): number {
  return arbCollapsedKeysForProfile(profile).filter(key => Boolean(conflicts[key])).length;
}

export function arbLimitConflicts(
  form: Pick<ArbConfigForm, 'openMode' | 'clipUsd' | 'maxClipsPerPair' | 'maxIocSlippageBps'> & Partial<Pick<ArbConfigForm, 'profile' | 'l2HedgeMode'>>,
  limits: { perTradeUsd: number; maxOpen?: number; slippageBps: number },
): Partial<Record<ArbNumberKey, string>> {
  const out: Partial<Record<ArbNumberKey, string>> = {};
  const clipUsd = parseFiniteNumber(form.clipUsd);
  if (clipUsd !== null && clipUsd > limits.perTradeUsd) {
    out.clipUsd = `受实盘单笔硬上限 ${limits.perTradeUsd} 美元截断，实际按 ${limits.perTradeUsd} 美元开仓`;
  }
  const maxClips = form.profile === 'l2_band' ? null : parseFiniteNumber(form.maxClipsPerPair);
  if (limits.maxOpen !== undefined && maxClips !== null && maxClips > limits.maxOpen) {
    out.maxClipsPerPair = `受实盘同时持仓上限 ${limits.maxOpen} 笔截断，实际最多同时持 ${limits.maxOpen} 笔`;
  }
  const maxSlip = parseFiniteNumber(form.maxIocSlippageBps);
  const usesIocSlip = form.openMode === 'parallel_ioc' || (form.profile === 'l2_band' && (form.l2HedgeMode ?? 'wide_ioc') === 'wide_ioc');
  if (usesIocSlip && maxSlip !== null && maxSlip > limits.slippageBps) {
    out.maxIocSlippageBps = `受实盘限价保护 ${limits.slippageBps} bps 截断，实际最高 ${limits.slippageBps} bps`;
  }
  return out;
}

export const hasArbErrorsIn = (errors: Partial<Record<ArbNumberKey, string>>, keys: readonly ArbNumberKey[]): boolean =>
  keys.some(key => Boolean(errors[key]));

export type ArbConfigForm = {
  openMode: ArbOpenMode;
  profile: ArbProfile;
  inventoryMode: ArbInventoryMode;
  l2HedgeMode: ArbL2HedgeMode;
  l2PreSendGuard: boolean;
  requireGrowthMode: boolean;
  guardianEnabled: boolean;
} & Record<ArbNumberKey, string>;

export type ArbTuningPayload = Omit<ArbConfig, 'enabled' | 'pairs'>;

export type ArbCandidateFilter = 'all' | 'selected' | 'xyz';

export type KuangeScaleTier = 'conservative' | 'original';

export interface KuangeScaleTierSpec {
  id: KuangeScaleTier;
  label: string;
  shortLabel: string;
  clipUsd: number;
  maxPairNotionalUsd: number;
}

export const KUANGE_IO_XYZ_TIERS: readonly KuangeScaleTierSpec[] = [
  { id: 'conservative', label: '保守起步（$300 / $2,000）', shortLabel: '$300 / $2k', clipUsd: 300, maxPairNotionalUsd: 2_000 },
  { id: 'original', label: '宽哥原版大仓（$1,500 / $10,000）', shortLabel: '$1.5k / $10k', clipUsd: 1_500, maxPairNotionalUsd: 10_000 },
];

export const kuangeTierSpec = (tier: KuangeScaleTier): KuangeScaleTierSpec =>
  KUANGE_IO_XYZ_TIERS.find(item => item.id === tier) ?? KUANGE_IO_XYZ_TIERS[0]!;

export const KUANGE_LIVE_EXEC_PRESET: ArbLiveExecSummary = {
  firstLeg: 'entropy',
  openLegASlippageBps: 2,
  confirmMs: 0,
  hedgeQuietMs: 0,
  autoSizeByBalance: true,
};

export const KUANGE_LIVE_LIMIT_FLOOR = {
  maxOpen: 8,
  slippageBps: 50,
} as const;

export const KUANGE_IO_XYZ_PRESET_NOTE = '1:1 对齐宽哥实盘：双腿并发保护 IOC（同钱包 placeBatch，滑点 4–10 bps）、L2 穿档滚动、5 秒短窗波幅门禁、确认/静默 0 ms；不动总开关、配对、日亏上限与杠杆';

export interface KuangeLiveLimitsTarget {
  perTradeUsd: number;
  maxOpen: number;
  slippageBps: number;
}

export interface KuangeLiveSummary {
  livePerTradeUsd: number;
  liveMaxOpen?: number;
  liveSlippageBps: number;
  liveOpenLegASlippageBps?: number;
  liveExec?: ArbLiveExecSummary;
}

export interface KuangeSyncLivePayload {
  limits: KuangeLiveLimitsTarget;
  exec: ArbLiveExecSummary;
}

export interface KuangeDiffItem {
  scope: 'arb' | 'limits' | 'exec';
  label: string;
  current: string;
  target: string;
}

export interface KuangeAlignment {
  aligned: boolean;
  diffs: KuangeDiffItem[];
  unknownExecFields: string[];
  targetLimits: KuangeLiveLimitsTarget;
  syncLive: KuangeSyncLivePayload;
}

export const KUANGE_ARB_BAND_BOUNDS = {
  minEntryBps: 5.5,
  maxEntryBps: 50,
  minExitBps: DEFAULT_ARB_CONFIG.minExitBps,
  maxExitBps: DEFAULT_ARB_CONFIG.maxExitBps,
  fundingWeight: DEFAULT_ARB_CONFIG.fundingWeight,
  maxFundingTiltBps: DEFAULT_ARB_CONFIG.maxFundingTiltBps,
  refreshSec: DEFAULT_ARB_CONFIG.refreshSec,
} as const;

const safeLimitFloor = (value: number | undefined, floor: number, integer = false): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return floor;
  const normalized = integer ? Math.floor(value) : value;
  return Math.max(normalized, floor);
};

export function computeKuangeLiveLimits(
  current: { perTradeUsd: number; maxOpen?: number; slippageBps: number },
  tier: KuangeScaleTier = 'conservative',
): KuangeLiveLimitsTarget {
  const spec = kuangeTierSpec(tier);
  return {
    perTradeUsd: safeLimitFloor(current.perTradeUsd, spec.clipUsd),
    maxOpen: safeLimitFloor(current.maxOpen, KUANGE_LIVE_LIMIT_FLOOR.maxOpen, true),
    slippageBps: safeLimitFloor(current.slippageBps, KUANGE_LIVE_LIMIT_FLOOR.slippageBps),
  };
}

export function applyKuangeIoXyzPreset(form: ArbConfigForm, tier: KuangeScaleTier = 'conservative'): ArbConfigForm {
  const spec = kuangeTierSpec(tier);
  return {
    ...form,
    profile: 'l2_band',
    inventoryMode: 'rolling',
    openMode: 'parallel_ioc',
    l2HedgeMode: 'wide_ioc',
    l2PreSendGuard: true,
    l2ShortVolMult: '3',
    requireGrowthMode: true,
    clipUsd: String(spec.clipUsd),
    maxPairNotionalUsd: String(spec.maxPairNotionalUsd),
    maxClipsPerPair: '8',
    clipCooldownSec: '1',
    clipStepBps: '0',
    minIocSlippageBps: '4',
    maxIocSlippageBps: '10',
    minEntryBps: String(KUANGE_ARB_BAND_BOUNDS.minEntryBps),
    maxEntryBps: String(KUANGE_ARB_BAND_BOUNDS.maxEntryBps),
    minExitBps: String(KUANGE_ARB_BAND_BOUNDS.minExitBps),
    maxExitBps: String(KUANGE_ARB_BAND_BOUNDS.maxExitBps),
    fundingWeight: String(KUANGE_ARB_BAND_BOUNDS.fundingWeight),
    maxFundingTiltBps: String(KUANGE_ARB_BAND_BOUNDS.maxFundingTiltBps),
    refreshSec: String(KUANGE_ARB_BAND_BOUNDS.refreshSec),
    l2TakeFraction: '0.5',
    l2MinOrderUsd: '10',
    l2InvFloorFrac: '0.25',
    l2InvScaleBps: '10',
    l2UpperBps: '',
    l2LowerBps: '',
  };
}

const fmtBandPair = (upper: number | null | undefined, lower: number | null | undefined): string =>
  upper == null && lower == null ? '自动统计' : `${upper ?? '自动'} / ${lower ?? '自动'} bps`;

export function inspectKuangeAlignment(
  config: ArbConfig,
  live: KuangeLiveSummary,
  tier: KuangeScaleTier = 'conservative',
): KuangeAlignment {
  const spec = kuangeTierSpec(tier);
  const targetLimits = computeKuangeLiveLimits(
    { perTradeUsd: live.livePerTradeUsd, maxOpen: live.liveMaxOpen, slippageBps: live.liveSlippageBps },
    tier,
  );
  const diffs: KuangeDiffItem[] = [];
  const profile = config.profile ?? 'standard';
  const invMode = config.inventoryMode ?? 'discrete';
  const hedgeMode = config.l2HedgeMode ?? (profile === 'l2_band' ? 'wide_ioc' : 'economic');

  if (profile !== 'l2_band') diffs.push({ scope: 'arb', label: '策略档位', current: profile, target: 'l2_band' });
  if (invMode !== 'rolling') diffs.push({ scope: 'arb', label: '库存模式', current: invMode, target: 'rolling' });
  if (config.openMode !== 'parallel_ioc') diffs.push({ scope: 'arb', label: '开仓方式', current: '顺序对冲', target: '并发 IOC' });
  if (config.openMode === 'sequential' && hedgeMode !== 'wide_ioc') diffs.push({ scope: 'arb', label: '顺序对冲', current: hedgeMode, target: 'wide_ioc' });
  if (config.requireGrowthMode !== true) diffs.push({ scope: 'arb', label: '10× 费率拦截', current: '关', target: '开' });
  if (config.clipUsd !== spec.clipUsd) diffs.push({ scope: 'arb', label: '单笔上限', current: `$${config.clipUsd}`, target: `$${spec.clipUsd}` });
  if (config.maxPairNotionalUsd !== spec.maxPairNotionalUsd) diffs.push({ scope: 'arb', label: '单币总上限', current: `$${config.maxPairNotionalUsd}`, target: `$${spec.maxPairNotionalUsd}` });
  if (config.maxClipsPerPair !== 8) diffs.push({ scope: 'arb', label: '最大切片数', current: `${config.maxClipsPerPair} 笔`, target: '8 笔' });
  if (config.clipCooldownSec !== 1) diffs.push({ scope: 'arb', label: '下单冷却', current: `${config.clipCooldownSec} s`, target: '1 s' });
  if (config.clipStepBps !== 0) diffs.push({ scope: 'arb', label: '阶梯递进', current: `${config.clipStepBps} bps`, target: '0 bps' });
  if (config.minIocSlippageBps !== 4 || config.maxIocSlippageBps !== 10) {
    diffs.push({ scope: 'arb', label: 'IOC 滑点区间', current: `${config.minIocSlippageBps}–${config.maxIocSlippageBps} bps`, target: '4–10 bps' });
  }
  const takeFrac = config.l2TakeFraction ?? DEFAULT_ARB_CONFIG.l2TakeFraction!;
  const minOrd = config.l2MinOrderUsd ?? DEFAULT_ARB_CONFIG.l2MinOrderUsd!;
  const invFloor = config.l2InvFloorFrac ?? DEFAULT_ARB_CONFIG.l2InvFloorFrac!;
  const invScale = config.l2InvScaleBps ?? DEFAULT_ARB_CONFIG.l2InvScaleBps!;
  const shortVolMult = config.l2ShortVolMult ?? DEFAULT_ARB_CONFIG.l2ShortVolMult!;
  const upper = config.l2UpperBps ?? null;
  const lower = config.l2LowerBps ?? null;
  if (takeFrac !== 0.5) diffs.push({ scope: 'arb', label: 'L2 吃单比例', current: String(takeFrac), target: '0.5' });
  if (minOrd !== 10) diffs.push({ scope: 'arb', label: 'L2 最小下单', current: `$${minOrd}`, target: '$10' });
  if (Math.abs(invFloor - 0.25) > 1e-6) diffs.push({ scope: 'arb', label: 'L2 库存加价起点', current: String(invFloor), target: '0.25' });
  if (Math.abs(invScale - 10) > 1e-6) diffs.push({ scope: 'arb', label: 'L2 满仓加价', current: `${invScale} bps`, target: '10 bps' });
  if (Math.abs(shortVolMult - 3) > 1e-6) diffs.push({ scope: 'arb', label: '5 秒波幅倍数', current: `${shortVolMult}×`, target: '3×' });
  if (upper !== null || lower !== null) diffs.push({ scope: 'arb', label: '上下轨偏离', current: fmtBandPair(upper, lower), target: '自动统计' });
  if (config.minEntryBps !== KUANGE_ARB_BAND_BOUNDS.minEntryBps || config.maxEntryBps !== KUANGE_ARB_BAND_BOUNDS.maxEntryBps) {
    diffs.push({
      scope: 'arb',
      label: '入场阈值区间',
      current: `${config.minEntryBps}–${config.maxEntryBps} bps`,
      target: `${KUANGE_ARB_BAND_BOUNDS.minEntryBps}–${KUANGE_ARB_BAND_BOUNDS.maxEntryBps} bps`,
    });
  }
  if (config.minExitBps !== KUANGE_ARB_BAND_BOUNDS.minExitBps || config.maxExitBps !== KUANGE_ARB_BAND_BOUNDS.maxExitBps) {
    diffs.push({
      scope: 'arb',
      label: '出场阈值区间',
      current: `${config.minExitBps}–${config.maxExitBps} bps`,
      target: `${KUANGE_ARB_BAND_BOUNDS.minExitBps}–${KUANGE_ARB_BAND_BOUNDS.maxExitBps} bps`,
    });
  }
  if (config.fundingWeight !== KUANGE_ARB_BAND_BOUNDS.fundingWeight || config.maxFundingTiltBps !== KUANGE_ARB_BAND_BOUNDS.maxFundingTiltBps) {
    diffs.push({
      scope: 'arb',
      label: '资金费率倾斜',
      current: `${config.fundingWeight} / ${config.maxFundingTiltBps} bps`,
      target: `${KUANGE_ARB_BAND_BOUNDS.fundingWeight} / ${KUANGE_ARB_BAND_BOUNDS.maxFundingTiltBps} bps`,
    });
  }
  if (config.refreshSec !== KUANGE_ARB_BAND_BOUNDS.refreshSec) {
    diffs.push({ scope: 'arb', label: '参数刷新间隔', current: `${config.refreshSec} s`, target: `${KUANGE_ARB_BAND_BOUNDS.refreshSec} s` });
  }

  if (!Number.isFinite(live.livePerTradeUsd) || live.livePerTradeUsd < targetLimits.perTradeUsd) {
    diffs.push({ scope: 'limits', label: '实盘单笔上限', current: Number.isFinite(live.livePerTradeUsd) ? `$${live.livePerTradeUsd}` : '异常', target: `$${targetLimits.perTradeUsd}` });
  }
  const curMaxOpen = live.liveMaxOpen ?? 1;
  if (!Number.isFinite(curMaxOpen) || curMaxOpen < targetLimits.maxOpen) {
    diffs.push({ scope: 'limits', label: '实盘同时上限', current: Number.isFinite(curMaxOpen) ? `${curMaxOpen} 笔` : '异常', target: `${targetLimits.maxOpen} 笔` });
  }
  if (!Number.isFinite(live.liveSlippageBps) || live.liveSlippageBps < targetLimits.slippageBps) {
    diffs.push({ scope: 'limits', label: '实盘保护滑点', current: Number.isFinite(live.liveSlippageBps) ? `${live.liveSlippageBps} bps` : '异常', target: `${targetLimits.slippageBps} bps` });
  }

  const unknownExecFields: string[] = [];
  if (live.liveExec) {
    if (live.liveExec.firstLeg !== KUANGE_LIVE_EXEC_PRESET.firstLeg) {
      diffs.push({ scope: 'exec', label: '优先第一腿', current: live.liveExec.firstLeg === 'entropy' ? 'Entropy' : 'A 腿', target: 'Entropy' });
    }
    if (live.liveExec.openLegASlippageBps !== KUANGE_LIVE_EXEC_PRESET.openLegASlippageBps) {
      diffs.push({ scope: 'exec', label: '第一腿滑点', current: `${live.liveExec.openLegASlippageBps} bps`, target: `${KUANGE_LIVE_EXEC_PRESET.openLegASlippageBps} bps` });
    }
    if (live.liveExec.confirmMs !== KUANGE_LIVE_EXEC_PRESET.confirmMs) {
      diffs.push({ scope: 'exec', label: '信号确认', current: `${live.liveExec.confirmMs} ms`, target: '0 ms' });
    }
    if (live.liveExec.hedgeQuietMs !== KUANGE_LIVE_EXEC_PRESET.hedgeQuietMs) {
      diffs.push({ scope: 'exec', label: '对冲腿静默', current: `${live.liveExec.hedgeQuietMs} ms`, target: '0 ms' });
    }
    if (live.liveExec.autoSizeByBalance !== KUANGE_LIVE_EXEC_PRESET.autoSizeByBalance) {
      diffs.push({ scope: 'exec', label: '余额自动缩量', current: '关', target: '开' });
    }
  } else {
    unknownExecFields.push('优先第一腿', '信号确认', '对冲腿静默', '余额自动缩量');
    if (live.liveOpenLegASlippageBps === undefined) {
      unknownExecFields.push('第一腿滑点');
    } else if (live.liveOpenLegASlippageBps !== KUANGE_LIVE_EXEC_PRESET.openLegASlippageBps) {
      diffs.push({ scope: 'exec', label: '第一腿滑点', current: `${live.liveOpenLegASlippageBps} bps`, target: `${KUANGE_LIVE_EXEC_PRESET.openLegASlippageBps} bps` });
    }
  }

  return {
    aligned: diffs.length === 0 && unknownExecFields.length === 0,
    diffs,
    unknownExecFields,
    targetLimits,
    syncLive: { limits: targetLimits, exec: { ...KUANGE_LIVE_EXEC_PRESET } },
  };
}

export function arbConfigForm(config: ArbConfig): ArbConfigForm {
  const profile = config.profile ?? 'standard';
  const form = {
    openMode: config.openMode,
    profile,
    inventoryMode: profile === 'l2_band' ? 'rolling' : (config.inventoryMode ?? 'discrete'),
    l2HedgeMode: config.l2HedgeMode ?? (profile === 'l2_band' ? 'wide_ioc' : 'economic'),
    l2PreSendGuard: config.l2PreSendGuard !== false,
    requireGrowthMode: config.requireGrowthMode,
    guardianEnabled: config.guardianEnabled === true,
  } as ArbConfigForm;
  for (const field of ARB_NUMBER_FIELDS) {
    const val = config[field.key] !== undefined ? config[field.key] : DEFAULT_ARB_CONFIG[field.key];
    form[field.key] = val === null || val === undefined ? '' : String(val);
  }
  return form;
}

const arbFormKey = (form: ArbConfigForm): string => JSON.stringify([
  form.openMode,
  form.profile,
  form.inventoryMode,
  form.l2HedgeMode,
  form.l2PreSendGuard,
  form.requireGrowthMode,
  form.guardianEnabled,
  ARB_NUMBER_FIELDS.map(field => normalizeFormValue(form[field.key])),
]);

export const sameArbForm = (a: ArbConfigForm, b: ArbConfigForm): boolean => arbFormKey(a) === arbFormKey(b);

export const followServerArbForm = (current: ArbConfigForm, base: ArbConfigForm, next: ArbConfigForm): boolean =>
  shouldFollowServerForm(current, base, next, sameArbForm);

const parseArbField = (field: ArbNumberField, raw: string): Parsed<number | null> =>
  parseNumericField(field, raw, { normalizeMinus: true, rangeIntegerSuffix: true });

const ARB_RANGE_PAIRS: readonly { minKey: ArbNumberKey; maxKey: ArbNumberKey; strictLt?: boolean; error: string }[] = [
  { minKey: 'minIocSlippageBps', maxKey: 'maxIocSlippageBps', error: '最小保护滑点不能大于最大保护滑点' },
  { minKey: 'minEntryBps', maxKey: 'maxEntryBps', strictLt: true, error: '最小入场偏离须小于最大入场偏离' },
  { minKey: 'minExitBps', maxKey: 'maxExitBps', error: '最小出场偏离不能大于最大出场偏离' },
  { minKey: 'guardianRecoverPct', maxKey: 'guardianTriggerPct', strictLt: true, error: '保证金恢复阈值须小于触发阈值' },
];

export function arbFieldErrors(form: ArbConfigForm): Partial<Record<ArbNumberKey, string>> {
  const out: Partial<Record<ArbNumberKey, string>> = {};
  const nums: Partial<Record<ArbNumberKey, number>> = {};
  for (const field of ARB_NUMBER_FIELDS) {
    const parsed = parseArbField(field, form[field.key]);
    if (!parsed.ok) out[field.key] = parsed.error;
    else if (parsed.value !== null) nums[field.key] = parsed.value;
  }
  for (const rule of ARB_RANGE_PAIRS) {
    if (out[rule.minKey] || out[rule.maxKey]) continue;
    const minVal = nums[rule.minKey];
    const maxVal = nums[rule.maxKey];
    if (minVal === undefined || maxVal === undefined) continue;
    if (rule.strictLt ? minVal >= maxVal : minVal > maxVal) {
      out[rule.minKey] = rule.error;
      out[rule.maxKey] = rule.error;
    }
  }
  return out;
}

export function parseArbConfigForm(form: ArbConfigForm): Parsed<ArbTuningPayload> {
  const next = {
    openMode: form.openMode,
    profile: form.profile,
    inventoryMode: form.profile === 'l2_band' ? 'rolling' : form.inventoryMode,
    l2HedgeMode: form.l2HedgeMode,
    l2PreSendGuard: form.l2PreSendGuard,
    requireGrowthMode: form.requireGrowthMode,
    guardianEnabled: form.guardianEnabled,
  } as ArbTuningPayload;
  for (const field of ARB_NUMBER_FIELDS) {
    const parsed = parseArbField(field, form[field.key]);
    if (!parsed.ok) return parsed;
    (next as unknown as Record<string, unknown>)[field.key] = parsed.value;
  }
  for (const rule of ARB_RANGE_PAIRS) {
    const minVal = next[rule.minKey], maxVal = next[rule.maxKey];
    if (typeof minVal !== 'number' || typeof maxVal !== 'number') continue;
    if (rule.strictLt ? minVal >= maxVal : minVal > maxVal) return { ok: false, error: rule.error };
  }
  return { ok: true, value: next };
}

export function sortArbCandidates(
  rows: readonly ArbCandidateView[],
  query: string,
  filter: ArbCandidateFilter,
  arbEnabled = true,
): ArbCandidateView[] {
  const needle = query.trim().toLowerCase();
  const isSelected = (row: ArbCandidateView) => arbEnabled && row.arbSelected;
  const filtered = rows.filter(row => {
    if (filter === 'selected' && !isSelected(row)) return false;
    if (filter === 'xyz' && row.a.venue !== 'xyz' && row.b.venue !== 'xyz') return false;
    if (!needle) return true;
    return [row.key, row.symbol, row.name, row.a.name, row.b.name].some(item => item.toLowerCase().includes(needle));
  });
  const rank = (row: ArbCandidateView) => {
    if (isSelected(row)) return 0;
    if (row.a.venue === 'xyz' || row.b.venue === 'xyz') return 1;
    return 2;
  };
  return [...filtered].sort((x, y) => {
    const r = rank(x) - rank(y);
    if (r !== 0) return r;
    const readyDiff = Number(Boolean(y.adaptive?.ready)) - Number(Boolean(x.adaptive?.ready));
    if (readyDiff !== 0) return readyDiff;
    return x.key < y.key ? -1 : x.key > y.key ? 1 : 0;
  });
}

export const arbFundingCarryBpsPerHour = (aHourly: number | null, bHourly: number | null): number | null =>
  aHourly !== null && bHourly !== null && Number.isFinite(aHourly) && Number.isFinite(bHourly)
    ? (aHourly - bHourly) * 1e4
    : null;

export const arbMinOrderFloorUsd = (
  minQuoteA: number,
  minQuoteB: number,
  config: Pick<ArbConfig, 'profile' | 'l2MinOrderUsd'>,
): number => {
  const minBase = (config.profile ?? 'standard') === 'l2_band' ? (config.l2MinOrderUsd ?? 10) : 15;
  return Math.max(minBase, Math.ceil(minQuoteA * 1.2), Math.ceil(minQuoteB * 1.2));
};

export function growthModeLabel(
  mode: 'enabled' | 'disabled' | null,
  venue?: VenueId,
): { text: string; tone: 'ok' | 'warn' | 'bad' | '' } {
  if (mode === 'disabled') return { text: '10× 费率拦截', tone: 'bad' };
  if (mode === 'enabled') return { text: 'growth', tone: 'ok' };
  if (venue && isHyperliquidVenue(venue)) return { text: '费率未知（拦截）', tone: 'warn' };
  return { text: '标准', tone: '' };
}

/**
 * 汇总配对行内 Hyperliquid growthMode 徽章（与后端 arb-adaptive.ts:678 fail-closed 对齐，#85 P3-1）：
 * - 任一腿为 disabled -> 红色「10× 费率」；
 * - 否则任一 Hyperliquid 腿（entropy / xyz）growthMode !== 'enabled'（含 null）-> 警告「growth 未知」；
 * - 仅全部 Hyperliquid 腿均为 enabled 时渲染绿色「growth」。
 */
export function pairGrowthModeBadge(
  a: { venue: VenueId; growthMode: 'enabled' | 'disabled' | null },
  b: { venue: VenueId; growthMode: 'enabled' | 'disabled' | null },
): { text: string; tone: 'ok' | 'warn' | 'bad' } | null {
  const legs = [a, b];
  if (legs.some(leg => leg.growthMode === 'disabled')) {
    return { text: '10× 费率', tone: 'bad' };
  }
  const hlLegs = legs.filter(leg => isHyperliquidVenue(leg.venue));
  if (hlLegs.some(leg => leg.growthMode !== 'enabled')) {
    return { text: 'growth 未知', tone: 'warn' };
  }
  if (hlLegs.length > 0 && hlLegs.every(leg => leg.growthMode === 'enabled')) {
    return { text: 'growth', tone: 'ok' };
  }
  if (legs.some(leg => leg.growthMode === 'enabled')) {
    return { text: 'growth', tone: 'ok' };
  }
  return null;
}
