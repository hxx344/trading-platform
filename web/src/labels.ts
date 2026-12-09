// Labels and formatting shared by the panels; the wording is the earlier page's.

export const label = (map: Record<string, string>, key: string | null | undefined): string => (key == null ? '' : map[key] ?? key);
export const clock = (at: number | null | undefined): string => (at ? new Date(at).toLocaleTimeString() : '—');
export const seconds = (ms: number): number => Math.round(ms / 1000);
/** Date and time, for history that spans days. */
export const stamp = (at: number | null | undefined): string => (at ? new Date(at).toLocaleString() : '—');
export const ago = (at: number | null | undefined, now = Date.now()): string => {
  if (!at) return '—';
  const s = Math.max(0, Math.round((now - at) / 1000));
  return s < 120 ? `${s} 秒前` : s < 7200 ? `${Math.round(s / 60)} 分钟前` : s < 172_800 ? `${Math.round(s / 3600)} 小时前` : `${Math.round(s / 86_400)} 天前`;
};
