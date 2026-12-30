// Fixed configuration schema shared with the import helper. Keep this file free of runtime module imports.
export const MODULE_CONFIG = [
  { key: 'oil', kind: 'parkable', label: '执行账户（原油、海力士、金油、原生跨所套利）' },
  { key: 'options', kind: 'parkable', label: '期权' },
  { key: 'monitor', kind: 'parkable', label: '行情监控' },
  { key: 'asset', kind: 'parkable', label: '资产账本' },
  { key: 'mev', kind: 'block' },
  { key: 'news', kind: 'flag', label: '快讯与异动行情', description: 'EQN 快讯' },
  { key: 'varScreener', kind: 'flag', label: 'Var 标的筛选', description: 'Var 标的筛选' },
  { key: 'crossExKoru', kind: 'flag', label: 'CrossEx', description: 'CrossEx KORU 跨所对冲' },
  { key: 'varLighter', kind: 'flag', description: 'Var/Lighter 价差' },
] as const;

/**
 * Default-on modules that can be switched off from the settings page through `disabledModules` without introducing new
 * top-level keys in config.json (docs/module-switch.md). When omitted from `disabledModules`, each module stays enabled
 * with 100% backward compatibility.
 */
export const DISABLED_DEFAULT_MODULES = [
  { id: 'optionsIv', label: '期权 IV 监控', shortLabel: '期权 IV' },
  { id: 'fundingArb', label: '资金费套利', shortLabel: '资金费套利' },
  { id: 'tokenRegime', label: '币种阶段研判', shortLabel: '币种阶段' },
  { id: 'onchainDiscount', label: '链上折价与超发监控', shortLabel: '链上折价' },
  { id: 'capYt', label: 'Cap YT 监控', shortLabel: 'Cap YT' },
  { id: 'dailyReport', label: 'AI 每日汇报', shortLabel: 'AI 日报' },
  { id: 'replay', label: '历史回放', shortLabel: '历史回放' },
  { id: 'analytics', label: '绩效归因', shortLabel: '绩效归因' },
] as const;

export type ModuleConfigKey = (typeof MODULE_CONFIG)[number]['key'];
export const MODULE_KEYS = MODULE_CONFIG.filter(module => module.kind !== 'flag').map(module => module.key);
export const MODULE_FLAGS = MODULE_CONFIG.filter(module => module.kind === 'flag');
export const PARKABLE_MODULES = MODULE_CONFIG.filter(module => module.kind === 'parkable').map(module => module.key);
export type ParkableModule = typeof PARKABLE_MODULES[number];
export type DisabledDefaultModule = (typeof DISABLED_DEFAULT_MODULES)[number]['id'];
export const DISABLED_DEFAULT_MODULE_KEYS: readonly DisabledDefaultModule[] = DISABLED_DEFAULT_MODULES.map(module => module.id);
export const DISABLED_MODULE_KEYS = [...PARKABLE_MODULES, ...DISABLED_DEFAULT_MODULE_KEYS] as const;
export type DisabledModuleKey = (typeof DISABLED_MODULE_KEYS)[number];
