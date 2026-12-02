// The Feishu alert switches' pure logic (FeishuAlertsPage.tsx, docs/feishu-alerts.md): the view's shape, the wording of
// the counts, the confirm before a funds-or-safety category goes off and the request body. Kept free of the DOM.

export const FEISHU_ALERTS_PATH = '/api/feishu-alerts';
export const FEISHU_ALERTS_REFRESH_MS = 10_000;

export type AlertCategoryView = { id: string; name: string; detail: string; critical: boolean; enabled: boolean; updatedAt: number | null };
export type AlertGroupView = { id: string; name: string; categories: AlertCategoryView[] };
export type AlertSettingsView = { available: boolean; error: string | null; robot: boolean; groups: AlertGroupView[] };

export const groupSummary = (group: AlertGroupView): string => {
  const on = group.categories.filter(item => item.enabled).length;
  return on === group.categories.length ? `${on} 类全部开启` : `已开启 ${on} / ${group.categories.length} 类`;
};

/** The categories switched off across the page, critical ones counted apart for the heading's warning. */
export function mutedCount(view: AlertSettingsView): { muted: number; critical: number } {
  const off = view.groups.flatMap(group => group.categories).filter(item => !item.enabled);
  return { muted: off.length, critical: off.filter(item => item.critical).length };
}

/** Asked before a funds-or-safety category is switched off; null when the change needs no confirm. */
export function switchConfirm(group: AlertGroupView, item: AlertCategoryView, enabled: boolean): string | null {
  if (enabled || !item.critical) return null;
  return `关闭「${group.name} · ${item.name}」的飞书通知？这一类属于资金与安全相关告警（${item.detail}）。关闭后这些消息只写入「日志」页，不再发到飞书。`;
}

export const switchBody = (item: AlertCategoryView, enabled: boolean): { category: string; enabled: boolean } => ({ category: item.id, enabled });
