// The side navigation groups the pages by the workspaces of the workbench's unified platform plan (section 2,
// docs/unified-platform-plan.md 2f1fc93), in its order, the way the workbench's src/workspace-nav.ts (4f65366) does.
// It only decides where an entry sits: the addresses and the data each page reads stay as they were.
// Kept free of the DOM so the server-side tests can import it.
import { parseRoute, type Route } from './route-parse.ts';
import { nativeSpreadHref } from './native-pair-route.ts';

export type WorkspaceId = 'overview' | 'market' | 'trading' | 'strategy' | 'options' | 'onchain' | 'research' | 'system';

export const workspaceOrder: readonly WorkspaceId[] = ['overview', 'market', 'trading', 'strategy', 'options', 'onchain', 'research', 'system'];

export const workspaceLabels: Record<WorkspaceId, string> = {
  overview: '总览与资产', market: '市场与机会', trading: '交易中心', strategy: '策略与风险',
  options: '期权', onchain: '链上', research: '研究室', system: '系统',
};

export type NavEntry = 'overview' | 'analytics' | 'native-spread' | 'crossex' | 'native-accounts' | 'asset' | 'positions' | 'daily-report' | 'monitor' | 'perpetual' | 'news' | 'var-screener' | 'token-regime' | 'oil' | 'hynix' | 'goldoil' | 'varlighter' | 'exdiv-arb' | 'fundingbook' | 'funding-arb' | 'mev' | 'chain-arb' | 'onchain-discount' | 'apyx' | 'cap-yt' | 'options' | 'replay' | 'status' | 'logs' | 'crowdsec' | 'audit' | 'feishu-alerts' | 'settings';

/** Every entry of the side navigation, in its order inside the workspace. A new page is registered here. */
export const navEntries: Record<NavEntry, { workspace: WorkspaceId; text: string; href: string }> = {
  // 全平台总览驾驶舱（docs/global-risk.md）：默认首页，汇总资产净值、策略健康度、跨策略敞口/保证金与一键全局急停；总是显示。
  overview: { workspace: 'overview', text: '总览驾驶舱', href: '#/overview' },
  // 绩效归因与执行质量（docs/analytics.md）：纯本地只读汇总策略 PnL 归因、组合净值/回撤/夏普与跨策略执行质量；总是显示。
  analytics: { workspace: 'overview', text: '绩效归因', href: '#/analytics' },
  asset: { workspace: 'overview', text: '资产', href: '#/asset' },
  // 持仓页（A-5）：资产账本已连接账户的持仓，只读；与资产页同条件显示。
  positions: { workspace: 'overview', text: '持仓', href: '#/positions' },
  // AI 每日汇报（docs/daily-report.md）：全平台每日汇总、资产净值日变动与独立飞书日报机器人；总是显示。
  'daily-report': { workspace: 'overview', text: 'AI 每日汇报', href: '#/daily-report' },
  monitor: { workspace: 'market', text: '行情监控', href: '#/monitor' },
  // 合约价差（docs/monitor.md）：原行情监控内永续子页签独立入口；服务接入 perpetual 监控时显示。
  perpetual: { workspace: 'market', text: '合约价差', href: '#/perpetual' },
  // EQN 快讯（docs/news.md）：/api/news 有应答时显示（config.json 写了 "news": false 时没有）。
  news: { workspace: 'market', text: '快讯', href: '#/news' },
  // Var 标的筛选（docs/var-screener.md）：/api/var-screener 有应答时显示（config.json 写了 "varScreener": false 时没有）。
  'var-screener': { workspace: 'market', text: 'Var 标的筛选', href: '#/var-screener' },
  // 币种阶段与见顶见底研判（docs/token-regime.md）：纯只读研判与告警，命令行入口默认启用。
  'token-regime': { workspace: 'market', text: '币种阶段研判', href: '#/token-regime' },
  oil: { workspace: 'trading', text: '原油', href: '#/oil' },
  hynix: { workspace: 'trading', text: '海力士', href: '#/hynix' },
  // 金油（docs/goldoil.md）：与原油共用执行账户，与海力士同条件显示。
  goldoil: { workspace: 'trading', text: '金油', href: '#/goldoil' },
  'native-spread': { workspace: 'trading', text: '跨所套利', href: '#/native-spread' },
  crossex: { workspace: 'trading', text: '跨所套利', href: '#/crossex' },
  // 交易账户（docs/native-spread.md）：集中管理原生跨所 11 所下单账户与静态 CEX 托管状态；总是显示。
  'native-accounts': { workspace: 'trading', text: '交易账户', href: '#/native-accounts' },
  // DEX 价差（原 Var/Lighter 价差回归，docs/varlighter.md、docs/dexspread.md）：config.json 写了 "varLighter": false 时没有。
  varlighter: { workspace: 'trading', text: 'DEX 价差', href: '#/varlighter' },
  // 除息套利（路径 A/B/C，docs/exdiv-arb.md）：总是显示；支持监控、Shadow 模拟盘与双腿实盘。
  'exdiv-arb': { workspace: 'trading', text: '除息套利', href: '#/exdiv-arb' },
  // 资金费组合（docs/fundingbook.md）：总是显示；默认不启用，在页面的设置里启用。
  fundingbook: { workspace: 'strategy', text: '资金费组合', href: '#/fundingbook' },
  // 跨所资金费套利监控（docs/funding-arb.md）：12 所全市场公开只读监控、稳定度与自选/飞书告警，命令行入口默认启用。
  'funding-arb': { workspace: 'strategy', text: '资金费套利', href: '#/funding-arb' },
  options: { workspace: 'options', text: '期权', href: '#/options' },
  // MEV 套利（docs/mev.md）：总是显示；还没启用时页面是启用向导。
  mev: { workspace: 'onchain', text: 'MEV 套利', href: '#/mev' },
  'chain-arb': { workspace: 'onchain', text: '链上折价套利', href: '#/chain-arb' },
  // Top 100 链上折价与「砸盘 vs 超发」监控（docs/onchain-discount.md）：零凭据公开监控，命令行入口默认启用。
  'onchain-discount': { workspace: 'onchain', text: '链上折价监控', href: '#/onchain-discount' },
  // Apyx 独立监控（docs/apyx.md）：纯只读公开链上与 Morpho 池监控，命令行入口默认启用。
  apyx: { workspace: 'onchain', text: 'Apyx 监控', href: '#/apyx' },
  // Cap Pendle YT-stcUSD 监控（docs/cap-yt.md）：复用资产 EVM 钱包与交易所 CAP 空单，命令行入口默认启用。
  'cap-yt': { workspace: 'onchain', text: 'Cap YT', href: '#/cap-yt' },
  // 离线行情回放与多策略模拟（docs/replay-sim.md）：纯离线确定性回放，总是显示。
  replay: { workspace: 'research', text: '历史回放', href: '#/replay' },
  status: { workspace: 'system', text: '运行状态', href: '#/status' },
  logs: { workspace: 'system', text: '日志', href: '#/logs' },
  crowdsec: { workspace: 'system', text: '拦截统计', href: '#/crowdsec' },
  audit: { workspace: 'system', text: '操作审计', href: '#/audit' },
  // 飞书告警（docs/feishu-alerts.md）：没有单独设置的飞书通知按类别开关；总是显示。
  'feishu-alerts': { workspace: 'system', text: '飞书告警', href: '#/feishu-alerts' },
  settings: { workspace: 'system', text: '设置', href: '#/settings' },
};

/** Keep each engine's route for deep links. Both routes share one open tab. */
export function tabPage(page: NavEntry): NavEntry {
  return page === 'crossex' ? 'native-spread' : page;
}

export function entryOf(route: Route): NavEntry {
  return tabPage(route.page);
}

export function visibleEntries(available: ReadonlySet<NavEntry>): NavEntry[] {
  return (Object.keys(navEntries) as NavEntry[]).filter(entry => available.has(entry)
    && !(entry === 'crossex' && available.has('native-spread')));
}

export type WorkspaceGroup = { id: WorkspaceId; label: string; entries: NavEntry[] };

/** The groups to show for the entries this service has; a workspace with no entry is left out, as in the workbench. */
export function workspaceGroups(available: ReadonlySet<NavEntry>): WorkspaceGroup[] {
  const entries = visibleEntries(available);
  return workspaceOrder
    .map(id => ({ id, label: workspaceLabels[id], entries: entries.filter(entry => navEntries[entry].workspace === id) }))
    .filter(group => group.entries.length > 0);
}

/** The breadcrumb of the topbar: the workspace, then the page. */
export function breadcrumbOf(route: Route): { workspace: string; page: string } {
  const entry = navEntries[entryOf(route)];
  return { workspace: workspaceLabels[entry.workspace], page: entry.text };
}

/** Keep only a parsed route, never the full URL, search string, form state or a mounted page. */
export function tabHref(route: Route): string {
  const home = navEntries[route.page].href;
  if (route.page === 'crossex' && route.contracts) return home + '/' + route.contracts;
  if (route.page === 'native-spread' && route.pair) return nativeSpreadHref(route.pair);
  if (route.page === 'native-accounts' && route.venue) return home + '/' + route.venue;
  if (route.page === 'token-regime' && route.tokenId) return home + '/' + route.tokenId;
  if (route.page === 'onchain-discount' && route.targetId) return home + '/' + encodeURIComponent(route.targetId);
  if (route.page === 'funding-arb' && route.assetKey) return home + '/' + route.assetKey.replace(':', '/');
  if ('tab' in route) {
    const root = parseRoute(home);
    if ('tab' in root && root.tab !== route.tab) return home + '/' + route.tab;
  }
  return home;
}
