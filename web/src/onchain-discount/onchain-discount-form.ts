// 链上折价与「砸盘 vs 超发」监控前端纯函数：筛选排序、表单校验、图表域计算与格式化（零 DOM 依赖，可单测）。
import {
  ALERTABLE_VERDICTS,
  ASSET_CATEGORIES,
  CHAIN_CONFIGS,
  CUSTOM_TARGET_CATEGORIES,
  VERDICT_SEVERITY_RANK,
  isSupportedChainId,
  isValidSymbol,
  isValidTokenAddress,
  normalizeSymbol,
  normalizeTokenAddress,
} from '../../../src/onchain-discount/contracts.ts';
import type {
  AttributionVerdict,
  OnchainAssetCategory,
  OnchainDiscountAlertConfig,
  OnchainDiscountChainId,
  OnchainDiscountItemView,
} from '../../../src/onchain-discount/types.ts';
import { filterText } from '../shared/use-list-filters.ts';

export const ONCHAIN_DISCOUNT_FILTER_SCHEMA = {
  search: filterText(64),
  verdict: ['all', 'anomalies', 'overmint', 'mint_and_dump', 'rate_anomaly', 'dump', 'inconclusive', 'normal'] as const,
  category: ['all', 'wrapped_bridged', 'lst', 'canonical_onchain', 'stablecoin'] as const,
  chain: ['all', '1', '42161', '8453', '56', '43114', 'solana'] as const,
  minLiq: ['0', '50000', '100000', '500000', '1000000'] as const,
  showStablecoins: false,
  sortBy: ['severity', 'discount', 'supply1h', 'liquidity', 'rank'] as const,
  sortDir: ['desc', 'asc'] as const,
};

export interface OnchainDiscountFilters {
  search: string;
  verdict: (typeof ONCHAIN_DISCOUNT_FILTER_SCHEMA.verdict)[number];
  category: (typeof ONCHAIN_DISCOUNT_FILTER_SCHEMA.category)[number];
  chain: (typeof ONCHAIN_DISCOUNT_FILTER_SCHEMA.chain)[number];
  minLiq: (typeof ONCHAIN_DISCOUNT_FILTER_SCHEMA.minLiq)[number];
  showStablecoins: boolean;
  sortBy: (typeof ONCHAIN_DISCOUNT_FILTER_SCHEMA.sortBy)[number];
  sortDir: (typeof ONCHAIN_DISCOUNT_FILTER_SCHEMA.sortDir)[number];
}

export const DEFAULT_ONCHAIN_DISCOUNT_FILTERS: OnchainDiscountFilters = {
  search: '',
  verdict: 'all',
  category: 'all',
  chain: 'all',
  minLiq: '0',
  showStablecoins: false,
  sortBy: 'severity',
  sortDir: 'desc',
};

export function filterAndSortItems(
  items: readonly OnchainDiscountItemView[],
  filters: OnchainDiscountFilters,
): OnchainDiscountItemView[] {
  const q = filters.search.trim().toLowerCase();
  const minLiqNum = Number(filters.minLiq) || 0;

  const filtered = items.filter(item => {
    const t = item.target;
    const latest = item.latest;
    if (t.category === 'stablecoin' && !filters.showStablecoins && filters.category !== 'stablecoin') {
      return false;
    }
    if (filters.chain !== 'all' && String(t.chainId) !== filters.chain) return false;
    if (filters.category === 'wrapped_bridged' && t.category !== 'wrapped' && t.category !== 'bridged') return false;
    if (filters.category === 'lst' && t.category !== 'lst_exchange_rate' && t.category !== 'lst_rebasing') return false;
    if (filters.category === 'canonical_onchain' && t.category !== 'canonical_onchain') return false;
    if (filters.category === 'stablecoin' && t.category !== 'stablecoin') return false;

    const verdict: AttributionVerdict = latest?.verdict ?? 'normal';
    if (filters.verdict === 'anomalies' && verdict === 'normal') return false;
    if (filters.verdict !== 'all' && filters.verdict !== 'anomalies' && verdict !== filters.verdict) return false;

    if (minLiqNum > 0 && (latest?.totalLiquidityUsd ?? 0) < minLiqNum) return false;

    if (q) {
      const hay = [
        t.tokenSymbol,
        t.anchorSymbol,
        t.displayName,
        t.protocol ?? '',
        t.tokenAddress,
        CHAIN_CONFIGS[t.chainId].name,
        CHAIN_CONFIGS[t.chainId].short,
      ].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const dir = filters.sortDir === 'asc' ? 1 : -1;
  return [...filtered].sort((a, b) => {
    const la = a.latest;
    const lb = b.latest;
    let cmp = 0;
    if (filters.sortBy === 'severity') {
      const sa = VERDICT_SEVERITY_RANK[la?.verdict ?? 'normal'];
      const sb = VERDICT_SEVERITY_RANK[lb?.verdict ?? 'normal'];
      cmp = sa - sb;
      if (cmp === 0) cmp = (la?.discountPct ?? -999) - (lb?.discountPct ?? -999);
    } else if (filters.sortBy === 'discount') {
      cmp = (la?.discountPct ?? -999) - (lb?.discountPct ?? -999);
    } else if (filters.sortBy === 'supply1h') {
      cmp = (la?.supplyDelta1hPct ?? -999) - (lb?.supplyDelta1hPct ?? -999);
    } else if (filters.sortBy === 'liquidity') {
      cmp = (la?.totalLiquidityUsd ?? -1) - (lb?.totalLiquidityUsd ?? -1);
    } else if (filters.sortBy === 'rank') {
      const ra = a.target.marketCapRank ?? 999_999;
      const rb = b.target.marketCapRank ?? 999_999;
      // 排名越小越靠前，所以默认 desc 时仍把 #1 排最前面
      cmp = rb - ra;
    }
    if (cmp !== 0) return cmp * dir;
    return a.target.tokenSymbol.localeCompare(b.target.tokenSymbol);
  });
}

export interface AlertFormState {
  enabled: boolean;
  minDiscountPct: string;
  recoverDiscountPct: string;
  minLiquidityUsd: string;
  overmintSupplyJumpPct: string;
  cooldownMinutes: string;
  alertVerdicts: Exclude<AttributionVerdict, 'normal'>[];
  includeStablecoins: boolean;
  notifyRecovery: boolean;
}

export function alertFormFromConfig(cfg: OnchainDiscountAlertConfig): AlertFormState {
  return {
    enabled: cfg.enabled,
    minDiscountPct: String(cfg.minDiscountPct),
    recoverDiscountPct: String(cfg.recoverDiscountPct),
    minLiquidityUsd: String(cfg.minLiquidityUsd),
    overmintSupplyJumpPct: String(cfg.overmintSupplyJumpPct),
    cooldownMinutes: String(cfg.cooldownMinutes),
    alertVerdicts: [...cfg.alertVerdicts],
    includeStablecoins: cfg.includeStablecoins,
    notifyRecovery: cfg.notifyRecovery,
  };
}

export function buildAlertConfigPayload(form: AlertFormState): { ok: true; payload: OnchainDiscountAlertConfig } | { ok: false; error: string } {
  const minDiscountPct = Number(form.minDiscountPct.trim());
  const recoverDiscountPct = Number(form.recoverDiscountPct.trim());
  const minLiquidityUsd = Number(form.minLiquidityUsd.trim());
  const overmintSupplyJumpPct = Number(form.overmintSupplyJumpPct.trim());
  const cooldownMinutes = Number(form.cooldownMinutes.trim());

  if (!Number.isFinite(minDiscountPct) || minDiscountPct < 0.5 || minDiscountPct > 95) {
    return { ok: false, error: '折价触发阈值须在 0.5%–95% 之间' };
  }
  if (!Number.isFinite(recoverDiscountPct) || recoverDiscountPct < 0 || recoverDiscountPct >= minDiscountPct) {
    return { ok: false, error: '折价恢复阈值须为非负数且严格小于触发阈值' };
  }
  if (!Number.isFinite(minLiquidityUsd) || minLiquidityUsd < 0 || minLiquidityUsd > 100_000_000) {
    return { ok: false, error: '最低流动性门槛须在 0–100,000,000 USD 之间' };
  }
  if (!Number.isFinite(overmintSupplyJumpPct) || overmintSupplyJumpPct < 0.5 || overmintSupplyJumpPct > 500) {
    return { ok: false, error: '超发 1h 增幅阈值须在 0.5%–500% 之间' };
  }
  if (!Number.isInteger(cooldownMinutes) || cooldownMinutes < 1 || cooldownMinutes > 1440) {
    return { ok: false, error: '重复提醒冷却时间须为 1–1440 分钟的整数' };
  }
  const verdicts = form.alertVerdicts.filter((v): v is Exclude<AttributionVerdict, 'normal'> =>
    (ALERTABLE_VERDICTS as readonly string[]).includes(v));
  if (verdicts.length === 0) {
    return { ok: false, error: '请至少选择一种需要告警的归因类别' };
  }

  return {
    ok: true,
    payload: {
      enabled: form.enabled,
      minDiscountPct: Math.round(minDiscountPct * 100) / 100,
      recoverDiscountPct: Math.round(recoverDiscountPct * 100) / 100,
      minLiquidityUsd: Math.round(minLiquidityUsd),
      overmintSupplyJumpPct: Math.round(overmintSupplyJumpPct * 100) / 100,
      alertVerdicts: [...new Set(verdicts)],
      cooldownMinutes,
      includeStablecoins: form.includeStablecoins,
      notifyRecovery: form.notifyRecovery,
    },
  };
}

export interface CustomTargetFormState {
  anchorSymbol: string;
  tokenSymbol: string;
  displayName: string;
  chainId: string;
  tokenAddress: string;
  decimals: string;
  category: OnchainAssetCategory;
  protocol: string;
  fixedCap: boolean;
  checkPaused: boolean;
  notes: string;
}

export function initialCustomTargetForm(): CustomTargetFormState {
  return {
    anchorSymbol: '',
    tokenSymbol: '',
    displayName: '',
    chainId: '1',
    tokenAddress: '',
    decimals: '18',
    category: 'bridged',
    protocol: '',
    fixedCap: false,
    checkPaused: false,
    notes: '',
  };
}

export function buildCustomTargetPayload(form: CustomTargetFormState): {
  ok: true;
  payload: {
    anchorSymbol: string;
    tokenSymbol: string;
    displayName?: string;
    chainId: OnchainDiscountChainId;
    tokenAddress: string;
    decimals: number;
    category: OnchainAssetCategory;
    protocol: string | null;
    fixedCap: boolean;
    checkPaused: boolean;
    notes: string;
  };
} | { ok: false; error: string } {
  const chainIdRaw: unknown = form.chainId === 'solana' ? 'solana' : Number(form.chainId);
  if (!isSupportedChainId(chainIdRaw)) {
    return { ok: false, error: '请选择支持的区块链网络' };
  }
  if (!isValidSymbol(form.anchorSymbol)) {
    return { ok: false, error: '锚定现货代码须为 1–24 位字母、数字或连字符（如 TAO）' };
  }
  if (!isValidSymbol(form.tokenSymbol)) {
    return { ok: false, error: '链上代币代码须为 1–24 位字母、数字或连字符（如 wTAO）' };
  }
  if (!isValidTokenAddress(chainIdRaw, form.tokenAddress)) {
    return { ok: false, error: chainIdRaw === 'solana' ? '请输入合法的 Solana Mint 地址' : '请输入 0x 开头的 42 位 EVM 合约地址' };
  }
  const decimals = Number(form.decimals.trim());
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    return { ok: false, error: '代币小数位须为 0–36 的整数（如 wTAO 为 9，多数 ERC-20 为 18）' };
  }
  if (!(ASSET_CATEGORIES as readonly string[]).includes(form.category)) {
    return { ok: false, error: '资产类别无效' };
  }
  if (!(CUSTOM_TARGET_CATEGORIES as readonly string[]).includes(form.category)) {
    return { ok: false, error: '自定义标的暂不支持汇率型 LST（缺少链上汇率合约规格），请选择包装/跨链币或 Rebase 质押币' };
  }
  const displayName = form.displayName.trim();
  if (displayName.length > 60) return { ok: false, error: '展示名称最长 60 字符' };
  const protocol = form.protocol.trim();
  if (protocol.length > 48) return { ok: false, error: '协议或桥名称最长 48 字符' };
  const notes = form.notes.trim();
  if (notes.length > 200) return { ok: false, error: '备注最长 200 字符' };

  return {
    ok: true,
    payload: {
      anchorSymbol: normalizeSymbol(form.anchorSymbol),
      tokenSymbol: normalizeSymbol(form.tokenSymbol),
      ...(displayName ? { displayName } : {}),
      chainId: chainIdRaw,
      tokenAddress: normalizeTokenAddress(chainIdRaw, form.tokenAddress),
      decimals,
      category: form.category,
      protocol: protocol || null,
      fixedCap: form.fixedCap,
      checkPaused: chainIdRaw !== 'solana' && form.checkPaused,
      notes,
    },
  };
}

export function verdictToneClass(verdict: AttributionVerdict): string {
  if (verdict === 'overmint' || verdict === 'mint_and_dump') return 'od-badge-danger';
  if (verdict === 'rate_anomaly' || verdict === 'dump') return 'od-badge-warn';
  if (verdict === 'inconclusive') return 'od-badge-muted';
  return 'od-badge-ok';
}

export function formatUsdCompact(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (value >= 1_000_000_000) return `$${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `$${(value / 1_000).toFixed(1)}K`;
  return `$${value.toFixed(0)}`;
}

export function formatPriceUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (value >= 100) return `$${value.toFixed(2)}`;
  if (value >= 1) return `$${value.toFixed(4)}`;
  return `$${value.toPrecision(5)}`;
}

export function formatSupplyCompact(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(3)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(3)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(2)}K`;
  return value.toFixed(2);
}

export function formatDiscountPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (value > 0.005) return `折价 ${value.toFixed(2)}%`;
  if (value < -0.005) return `溢价 ${Math.abs(value).toFixed(2)}%`;
  return '0.00%';
}

export function formatSignedPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(2)}%`;
}

export function computeNumericDomain(
  values: readonly (number | null | undefined)[],
  fallback: readonly [number, number],
  minSpan = 0.5,
): readonly [number, number] {
  const nums = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (nums.length === 0) return fallback;
  const lo = Math.min(...nums);
  const hi = Math.max(...nums);
  const span = Math.max(minSpan, hi - lo);
  const pad = span * 0.12;
  return [lo - pad, hi + pad];
}

export function buildLinearTicks(domain: readonly [number, number], count = 4): number[] {
  const [lo, hi] = domain;
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return [lo];
  const steps = Math.max(2, count);
  return Array.from({ length: steps }, (_, i) => lo + ((hi - lo) * i) / (steps - 1));
}
