// M-5c: the pair-chart link (the workbench's chart URL, ?monitor=perpetual&perpView=chart…) next to this page's hash route
// (#/monitor). The workbench keeps ?monitor= as its hub tab; here the tab is saved locally, so the parameter only marks a
// chart link: it opens its market over the saved tab, and is dropped with the chart parameters when the chart is left or
// another market is chosen. The hash is kept as it is.
import { perpetualChartUrl, perpetualWorkspaceUrl, type PerpetualChartSelection } from '../monitor-perpetual/perpetual-chart-state.ts';

const opportunityKeys = ['symbol', 'longExchange', 'shortExchange'] as const;
export const MONITOR_LINK_PARAMS = ['monitor', 'perpView', 'chartBase', 'chartLong', 'chartShort', 'chartDays', ...opportunityKeys] as const;

export function opportunityLink(params: URLSearchParams): Partial<Record<typeof opportunityKeys[number], string>> {
  const selection: Partial<Record<typeof opportunityKeys[number], string>> = {};
  for (const key of opportunityKeys) {
    if (!params.has(key)) continue;
    const values = params.getAll(key);
    if (values.length !== 1 || !/^[A-Za-z0-9._-]{1,48}$/.test(values[0])) return {};
    selection[key] = values[0];
  }
  return selection;
}

export function withoutOpportunityLink(href: string): string {
  const url = new URL(href);
  for (const key of opportunityKeys) url.searchParams.delete(key);
  return url.href;
}

/** The market a link names (?monitor=), or null. */
export function linkedMonitorTab(href: string): string | null {
  try { return new URL(href).searchParams.get('monitor'); } catch { return null; }
}

/** `href` without the chart link's parameters; other parameters and the hash stay. */
export function withoutMonitorLink(href: string): string {
  const url = new URL(href);
  for (const key of MONITOR_LINK_PARAMS) url.searchParams.delete(key);
  return url.href;
}

export type PerpetualWorkspace = 'opportunities' | 'positions' | 'funding-ranking';

/** 独立 #/perpetual 页上的图表深链不再写 ?monitor=perpetual，避免切回 #/monitor 时被旧链重定向弹回。 */
export function perpetualChartLink(href: string, selection: PerpetualChartSelection | null): string {
  const url = new URL(perpetualChartUrl(href, selection));
  url.searchParams.delete('monitor');
  return url.href;
}

/** 独立 #/perpetual 页的工作区链接，清理旧 monitor 参数并按需写 perpView。 */
export function perpetualWorkspaceLink(href: string, workspace: PerpetualWorkspace): string {
  const url = new URL(perpetualWorkspaceUrl(href, workspace === 'positions' ? 'positions' : 'opportunities'));
  url.searchParams.delete('monitor');
  if (workspace === 'funding-ranking') url.searchParams.set('perpView', workspace);
  return url.href;
}
