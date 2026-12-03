// 移植自工作台 7745181 的 modules/monitor/lib/perpetual-crossex-config.ts。
export const MAX_CROSSEX_BLOCKED_BASES = 200;
export interface CrossExFilterConfig { requireSpotTransfer: boolean; blockedBases: string[] }
export interface SavedCrossExSettings { version: 1; revision: number; config: CrossExFilterConfig }

export const initialCrossExSettings = (): SavedCrossExSettings => ({
  version: 1,
  revision: 0,
  config: { requireSpotTransfer: false, blockedBases: [] },
});

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function validateCrossExConfig(value: unknown, previous = initialCrossExSettings().config): CrossExFilterConfig {
  if (!isObject(value) || Object.keys(value).some(key => key !== 'requireSpotTransfer' && key !== 'blockedBases')
    || typeof value.requireSpotTransfer !== 'boolean') {
    throw new Error('CrossEx 筛选配置无效');
  }
  return {
    requireSpotTransfer: value.requireSpotTransfer,
    blockedBases: normalizeCrossExBlockedBases(Object.hasOwn(value, 'blockedBases') ? value.blockedBases : previous.blockedBases),
  };
}

export function validateCrossExState(value: unknown): SavedCrossExSettings {
  if (!isObject(value) || Object.keys(value).some(key => !['version', 'config', 'revision'].includes(key))
    || value.version !== 1 || typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 0) {
    throw new Error('CrossEx 筛选设置版本无效');
  }
  return { version: 1, revision: value.revision, config: validateCrossExConfig(value.config) };
}

/** Match canonical base codes exactly; never guess a base by stripping a quote currency. */
export function normalizeCrossExBlockedBases(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_CROSSEX_BLOCKED_BASES) throw new Error(`屏蔽名单必须为数组，最多 ${MAX_CROSSEX_BLOCKED_BASES} 个币种`);
  const bases = value.map(item => {
    if (typeof item !== "string") throw new Error("屏蔽币种必须是币种代码");
    const base = item.trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9-]{0,39}$/.test(base)) throw new Error("请输入 1–40 位英文、数字或短横线组成的基础币种，如 BTC、ETH");
    return base;
  });
  return [...new Set(bases)].sort();
}
