// Fixed configuration schema shared with the import helper. Keep this file free of runtime module imports.
export const MODULE_CONFIG = [
  { key: 'oil', kind: 'parkable', label: '执行账户（原油、海力士、金油、原生跨所套利）' },
  { key: 'options', kind: 'parkable', label: '期权' },
  { key: 'monitor', kind: 'parkable', label: '行情监控' },
  { key: 'asset', kind: 'parkable', label: '资产账本' },
  { key: 'crossex', kind: 'parkable', label: 'CrossEx' },
  { key: 'ondo', kind: 'parkable', label: 'Ondo 挂单奖励' },
  { key: 'asterWick', kind: 'parkable', label: 'Aster 接针' },
  { key: 'mev', kind: 'block' },
  { key: 'news', kind: 'flag', label: '快讯与异动行情', description: 'EQN 快讯' },
  { key: 'varScreener', kind: 'flag', label: 'Var 标的筛选', description: 'Var 标的筛选' },
  { key: 'varLighter', kind: 'flag', description: 'Var/Lighter 价差' },
] as const;

export type ModuleConfigKey = (typeof MODULE_CONFIG)[number]['key'];
export const MODULE_KEYS = MODULE_CONFIG.filter(module => module.kind !== 'flag').map(module => module.key);
export const MODULE_FLAGS = MODULE_CONFIG.filter(module => module.kind === 'flag');
export const PARKABLE_MODULES = MODULE_CONFIG.filter(module => module.kind === 'parkable').map(module => module.key);
export type ParkableModule = typeof PARKABLE_MODULES[number];
