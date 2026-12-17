// 币种阶段与见顶见底研判页共享常量、类型与样式映射。

export const PLOT_MARGIN = { top: 12, right: 62, bottom: 28 };
export const VENUE_COLORS = ['var(--accent)', 'var(--emerald)', 'var(--warning)', 'var(--chart-5)'] as const;

export type NoticeState = { tone: 'info' | 'error'; text: string } | null;

export function signTone(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '';
  return v >= 0 ? 'token-regime-pos' : 'token-regime-neg';
}
