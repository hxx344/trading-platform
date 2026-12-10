// 除息套利页纯函数表单校验、格式化与排序逻辑（无 DOM 依赖，便于 web/test 离线单测）。
import type {
  ExDivEventInput, ExDivEventRowView, ExDivPath, ExDivWarningCode,
} from '../../src/exdiv-arb/types.ts';

export type ExDivTab = 'opportunities' | 'desk' | 'positions' | 'settings';
export const EXDIV_TABS: readonly { id: ExDivTab; label: string; href: string }[] = [
  { id: 'opportunities', label: '机会榜与日历', href: '#/exdiv-arb' },
  { id: 'desk', label: '双腿预览与自动规则', href: '#/exdiv-arb/desk' },
  { id: 'positions', label: '持仓、任务与核对', href: '#/exdiv-arb/positions' },
  { id: 'settings', label: '账户与风控设置', href: '#/exdiv-arb/settings' },
];

export const PATH_LABELS: Record<ExDivPath, string> = {
  A: '路径 A · 杠杆 ETF + 正股',
  B: '路径 B · 站内多空双空',
  C: '路径 C · HL 空 + BN 多',
};

export const PATH_SHORT_LABELS: Record<ExDivPath, string> = {
  A: 'A · 杠杆/正股',
  B: 'B · 站内双空',
  C: 'C · 跨所 1:1',
};

export const WARNING_LABELS: Record<ExDivWarningCode, string> = {
  quote_missing: '行情缺失',
  quote_stale: '行情过期',
  exemption_unverified: '豁免未核实',
  winter_est_funding_trap: '冬令时08:00资金费风险',
  low_liquidity: '流动性偏薄',
  hl_basis_wide: '跨所基差偏宽',
  past_cutoff: '已过除息切价',
  cross_settlement_usdc_usdt: 'USDC/USDT 跨保证金',
  negative_net_yield: '净收益为负',
};

export function formatCountdown(msToCutoff: number): string {
  const abs = Math.abs(msToCutoff);
  const totalMin = Math.floor(abs / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  const body = days > 0 ? `${days}天 ${hours}时` : hours > 0 ? `${hours}时 ${mins}分` : `${mins}分`;
  return msToCutoff >= 0 ? `距切价 ${body}` : `已过切价 ${body}`;
}

export function formatBp(bp: number): string {
  const sign = bp > 0 ? '+' : '';
  return `${sign}${bp.toFixed(1)} bp`;
}

export function formatUsd(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const sign = v > 0 ? '+' : v < 0 ? '-' : '';
  return `${sign}$${Math.abs(v).toFixed(2)}`;
}

export function formatCutoffUtc8(utcMs: number): string {
  const d = new Date(utcMs + 8 * 3_600_000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${y}-${m}-${day} ${hh}:${mm} UTC+8`;
}

export function filterAndSortEvents(
  rows: readonly ExDivEventRowView[],
  pathFilter: 'ALL' | ExDivPath,
  onlyUpcoming: boolean,
): ExDivEventRowView[] {
  return rows
    .filter(r => (pathFilter === 'ALL' || r.event.path === pathFilter))
    .filter(r => (!onlyUpcoming || r.pricing.msToCutoff > -24 * 3_600_000))
    .sort((a, b) => {
      if (a.event.enabled !== b.event.enabled) return a.event.enabled ? -1 : 1;
      const aPast = a.pricing.msToCutoff < 0;
      const bPast = b.pricing.msToCutoff < 0;
      if (aPast !== bPast) return aPast ? 1 : -1;
      if (b.pricing.netYieldLeg1Bp !== a.pricing.netYieldLeg1Bp) {
        return b.pricing.netYieldLeg1Bp - a.pricing.netYieldLeg1Bp;
      }
      return a.event.cutoffUtcMs - b.event.cutoffUtcMs;
    });
}

export interface EventDraft {
  id?: string;
  path: ExDivPath;
  name: string;
  issuer: string;
  exDate: string;
  leg1Symbol: string;
  leg1DividendUsd: string;
  leg2Symbol: string;
  leg2DividendUsd: string;
  hedgeRatio: string;
  notes: string;
  enabled: boolean;
}

export function defaultEventDraft(path: ExDivPath = 'B'): EventDraft {
  return {
    path,
    name: '',
    issuer: '',
    exDate: '',
    leg1Symbol: path === 'C' ? 'xyz:' : '',
    leg1DividendUsd: '',
    leg2Symbol: '',
    leg2DividendUsd: '0',
    hedgeRatio: path === 'A' ? '2' : '1',
    notes: '',
    enabled: true,
  };
}

export function validateEventDraft(draft: EventDraft): { ok: true; payload: ExDivEventInput } | { ok: false; error: string } {
  const name = draft.name.trim();
  if (!name) return { ok: false, error: '请填写事件名称' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.exDate.trim())) {
    return { ok: false, error: '除息日须为 YYYY-MM-DD 格式' };
  }
  const leg1Symbol = draft.leg1Symbol.trim();
  const leg2Symbol = draft.leg2Symbol.trim();
  if (!leg1Symbol || !leg2Symbol) return { ok: false, error: '请填写双腿合约代码' };
  const leg1DividendUsd = Number(draft.leg1DividendUsd);
  const leg2DividendUsd = draft.path === 'B' ? Number(draft.leg2DividendUsd || '0') : 0;
  if (!Number.isFinite(leg1DividendUsd) || leg1DividendUsd < 0) return { ok: false, error: 'Leg 1 预计每股分红无效' };
  if (!Number.isFinite(leg2DividendUsd) || leg2DividendUsd < 0) return { ok: false, error: 'Leg 2 预计每股分红无效' };
  if (leg1DividendUsd === 0 && leg2DividendUsd === 0) return { ok: false, error: '至少一条腿的预计分红金额须大于 0' };
  const hedgeRatio = Number(draft.hedgeRatio);
  if (!Number.isFinite(hedgeRatio) || hedgeRatio < 0.1 || hedgeRatio > 5) {
    return { ok: false, error: '对冲名义比例须在 0.1–5 之间' };
  }
  return {
    ok: true,
    payload: {
      ...(draft.id ? { id: draft.id } : {}),
      path: draft.path,
      name,
      issuer: draft.issuer.trim(),
      exDate: draft.exDate.trim(),
      leg1Symbol,
      leg1DividendUsd,
      leg2Symbol,
      leg2DividendUsd,
      hedgeRatio,
      notes: draft.notes.trim(),
      enabled: draft.enabled,
    },
  };
}
