// The side navigation groups the pages by the workspaces of the workbench's unified platform plan (section 2,
// docs/unified-platform-plan.md 2f1fc93), in its order, the way the workbench's src/workspace-nav.ts (4f65366) does.
// It only decides where an entry sits: the addresses and the data each page reads stay as they were.
// Kept free of the DOM so the server-side tests can import it.
import type { Route } from './route-parse.ts';

export type WorkspaceId = 'overview' | 'market' | 'trading' | 'strategy' | 'options' | 'onchain' | 'research' | 'system';

export const workspaceOrder: readonly WorkspaceId[] = ['overview', 'market', 'trading', 'strategy', 'options', 'onchain', 'research', 'system'];

export const workspaceLabels: Record<WorkspaceId, string> = {
  overview: '总览与资产', market: '市场与机会', trading: '交易中心', strategy: '策略与风险',
  options: '期权', onchain: '链上', research: '研究室', system: '系统',
};

export type NavEntry = 'native-spread' | 'asset' | 'positions' | 'daily-report' | 'monitor' | 'news' | 'var-screener' | 'oil' | 'hynix' | 'goldoil' | 'crossex' | 'ondo' | 'varlighter' | 'aster-wick' | 'pairs' | 'fundingbook' | 'mev' | 'chain-arb' | 'apyx' | 'options' | 'status' | 'logs' | 'feishu-alerts' | 'settings';

/** Every entry of the side navigation, in its order inside the workspace. A new page is registered here. */
export const navEntries: Record<NavEntry, { workspace: WorkspaceId; text: string; href: string }> = {
  asset: { workspace: 'overview', text: '资产', href: '#/asset' },
  // 持仓页（A-5）：资产账本已连接账户的持仓，只读；与资产页同条件显示。
  positions: { workspace: 'overview', text: '持仓', href: '#/positions' },
  // AI 每日汇报（docs/daily-report.md）：全平台每日汇总、资产净值日变动与独立飞书日报机器人；总是显示。
  'daily-report': { workspace: 'overview', text: 'AI 每日汇报', href: '#/daily-report' },
  monitor: { workspace: 'market', text: '行情监控', href: '#/monitor' },
  // EQN 快讯（docs/news.md）：/api/news 有应答时显示（config.json 写了 "news": false 时没有）。
  news: { workspace: 'market', text: '快讯', href: '#/news' },
  // Var 标的筛选（docs/var-screener.md）：/api/var-screener 有应答时显示（config.json 写了 "varScreener": false 时没有）。
  'var-screener': { workspace: 'market', text: 'Var 标的筛选', href: '#/var-screener' },
  oil: { workspace: 'trading', text: '原油', href: '#/oil' },
  hynix: { workspace: 'trading', text: '海力士', href: '#/hynix' },
  // 金油（docs/goldoil.md）：与原油共用执行账户，与海力士同条件显示。
  goldoil: { workspace: 'trading', text: '金油', href: '#/goldoil' },
  'native-spread': { workspace: 'trading', text: '原生跨所套利', href: '#/native-spread' },
  crossex: { workspace: 'trading', text: 'CrossEx', href: '#/crossex' },
  ondo: { workspace: 'trading', text: 'Ondo 挂单奖励', href: '#/ondo' },
  // DEX 价差（原 Var/Lighter 价差回归，docs/varlighter.md、docs/dexspread.md）：config.json 写了 "varLighter": false 时没有。
  varlighter: { workspace: 'trading', text: 'DEX 价差', href: '#/varlighter' },
  // Aster 接针 + Binance 同步对冲（docs/aster-wick.md）：总是显示；还没配置账户时页面是账户配置向导。
  'aster-wick': { workspace: 'trading', text: 'Aster 接针', href: '#/aster-wick' },
  pairs: { workspace: 'strategy', text: '配对组', href: '#/' },
  // 资金费组合（docs/fundingbook.md）：总是显示；默认不启用，在页面的设置里启用。
  fundingbook: { workspace: 'strategy', text: '资金费组合', href: '#/fundingbook' },
  options: { workspace: 'options', text: '期权', href: '#/options' },
  // MEV 套利（docs/mev.md）：总是显示；还没启用时页面是启用向导。
  mev: { workspace: 'onchain', text: 'MEV 套利', href: '#/mev' },
  'chain-arb': { workspace: 'onchain', text: '链上折价套利', href: '#/chain-arb' },
  // Apyx 独立监控（docs/apyx.md）：纯只读公开链上与 Morpho 池监控，命令行入口默认启用。
  apyx: { workspace: 'onchain', text: 'Apyx 监控', href: '#/apyx' },
  status: { workspace: 'system', text: '运行状态', href: '#/status' },
  logs: { workspace: 'system', text: '日志', href: '#/logs' },
  // 飞书告警（docs/feishu-alerts.md）：没有单独设置的飞书通知按类别开关；总是显示。
  'feishu-alerts': { workspace: 'system', text: '飞书告警', href: '#/feishu-alerts' },
  settings: { workspace: 'system', text: '设置', href: '#/settings' },
};

/** The entry a route belongs to: the pair views sit under 配对组, every options tab under 期权, every CrossEx tab under CrossEx. */
export function entryOf(route: Route): NavEntry {
  switch (route.page) {
    case 'overview': case 'pair': return 'pairs';
    default: return route.page;
  }
}

export type WorkspaceGroup = { id: WorkspaceId; label: string; entries: NavEntry[] };

/** The groups to show for the entries this service has; a workspace with no entry is left out, as in the workbench. */
export function workspaceGroups(available: ReadonlySet<NavEntry>): WorkspaceGroup[] {
  const entries = (Object.keys(navEntries) as NavEntry[]).filter(entry => available.has(entry));
  return workspaceOrder
    .map(id => ({ id, label: workspaceLabels[id], entries: entries.filter(entry => navEntries[entry].workspace === id) }))
    .filter(group => group.entries.length > 0);
}

/** The breadcrumb of the topbar: the workspace, then the page. */
export function breadcrumbOf(route: Route): { workspace: string; page: string } {
  const entry = navEntries[entryOf(route)];
  return { workspace: workspaceLabels[entry.workspace], page: entry.text };
}
