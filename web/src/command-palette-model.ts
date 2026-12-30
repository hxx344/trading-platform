// 全局快捷命令面板（Ctrl+K / /）纯数据模型：无 DOM 依赖，供桌面/移动端速搜与单测复用。
import { navEntries, tabPage, visibleEntries, workspaceLabels, workspaceOrder, type NavEntry, type WorkspaceId } from './workspace-nav.ts';

export interface CommandPaletteItem {
  id: string;
  kind: 'page' | 'action';
  title: string;
  subtitle: string;
  workspaceLabel: string;
  page?: NavEntry;
  href?: string;
  action?: 'kill-switch';
  keywords: readonly string[];
  badge?: string;
  alternate?: CommandPaletteItem;
}

const ENTRY_KEYWORDS: Record<NavEntry, readonly string[]> = {
  overview: ['overview', 'home', 'cockpit', 'risk', '总览', '驾驶舱', '首页', '风控', '净值'],
  analytics: ['analytics', 'pnl', 'sharpe', '绩效', '归因', '回撤', '夏普'],
  asset: ['asset', 'wallet', 'balance', '资产', '余额', '净值', '钱包'],
  positions: ['positions', 'pos', '持仓', '仓位', '敞口'],
  'daily-report': ['daily', 'report', 'ai', '日报', '汇报'],
  monitor: ['monitor', 'market', 'quote', '行情', '监控', '盘口', 'anthropic', '原油', '海力士', '金油比', '异动'],
  perpetual: ['perpetual', 'perp', 'spread', 'funding', 'scanner', '合约价差', '永续', '价差', '资金费率排行', '持仓跟踪'],
  news: ['news', 'eqn', '快讯', '新闻', '消息'],
  'var-screener': ['var', 'screener', 'variational', '筛选', '标的'],
  'token-regime': ['token', 'regime', '研判', '阶段', '见顶', '见底'],
  oil: ['oil', 'bz', 'cl', 'brent', 'wti', '原油', '布伦特', '双腿'],
  hynix: ['hynix', 'skhy', 'skhynix', 'adr', '海力士', '正股', '溢价'],
  goldoil: ['goldoil', 'gold', 'xau', '金油', '黄金', '金油比'],
  'native-spread': ['native', 'spread', 'arb', '原生跨所套利', '跨所套利', '价差'],
  crossex: ['crossex', 'cx', 'margin', 'koru', 'ewy', 'soxl', 'rebalance', '跨所', '统一保证金', '调仓', '自动调仓'],
  'native-accounts': ['accounts', 'cex', 'key', '交易账户', '账户', '凭据'],
  varlighter: ['varlighter', 'dex', 'lighter', 'variational', '价差', '回归'],
  'exdiv-arb': ['exdiv', 'dividend', 'arb', '除息', '分红', '套利'],
  fundingbook: ['fundingbook', 'funding', '资金费组合', '组合'],
  'funding-arb': ['funding-arb', 'funding', '资金费套利', '费率'],
  options: ['options', 'iv', 'dvol', 'deribit', '期权', '波动率'],
  mev: ['mev', 'eth', 'flashbots', 'builder', '链上', '套利'],
  'chain-arb': ['chain-arb', 'dex', 'discount', '链上折价', '折价'],
  'onchain-discount': ['onchain', 'discount', 'overmint', 'dump', 'wtao', 'wrap', 'wrapped', 'stake', 'lst', '折价', '超发', '砸盘', '包装币', '质押币', '脱锚'],
  apyx: ['apyx', 'strc', 'morpho', 'cow', 'kyber', 'flash', '循环贷', '闪电贷', '链上'],
  'cap-yt': ['cap', 'yt', 'pendle', 'stcusd', 'cap-yt'],
  replay: ['replay', 'sim', 'backtest', '历史回放', '回放', '模拟'],
  status: ['status', 'health', 'host', '运行状态', '状态', '健康', '巡检'],
  logs: ['logs', 'log', 'trace', '日志', '链路', '导出'],
  crowdsec: ['crowdsec', 'waf', 'ban', '拦截', '安全'],
  audit: ['audit', '2fa', 'step-up', 'security', '操作审计', '审计'],
  'feishu-alerts': ['feishu', 'alert', 'bot', '飞书', '告警', '通知'],
  settings: ['settings', 'config', 'token', '设置', '令牌', '配置'],
};

const WORKSPACE_PRIORITY: Record<WorkspaceId, number> = Object.fromEntries(
  workspaceOrder.map((id, idx) => [id, idx]),
) as Record<WorkspaceId, number>;

export function buildCommandItems(
  available: ReadonlySet<NavEntry>,
  options?: { hasKillSwitch?: boolean; currentPage?: NavEntry },
): CommandPaletteItem[] {
  const entries = visibleEntries(available)
    .sort((a, b) => {
      const wa = WORKSPACE_PRIORITY[navEntries[a].workspace] ?? 99;
      const wb = WORKSPACE_PRIORITY[navEntries[b].workspace] ?? 99;
      return wa - wb;
    });

  function pageItem(entry: NavEntry): CommandPaletteItem {
    const meta = navEntries[entry];
    const wsLabel = workspaceLabels[meta.workspace];
    return {
      id: `page:${entry}`,
      kind: 'page',
      title: meta.text,
      subtitle: `${wsLabel} · ${meta.href}`,
      workspaceLabel: wsLabel,
      page: entry,
      href: meta.href,
      keywords: [entry, meta.text, meta.href, wsLabel, ...ENTRY_KEYWORDS[entry]],
      badge: options?.currentPage && tabPage(options.currentPage) === tabPage(entry) ? '当前' : undefined,
    };
  }
  const items = entries.map(entry => {
    const item = pageItem(entry);
    if (entry === 'native-spread' && available.has('crossex')) item.alternate = pageItem('crossex');
    return item;
  });

  if (options?.hasKillSwitch) {
    items.push({
      id: 'action:kill-switch',
      kind: 'action',
      title: '全局急停（Kill Switch）',
      subtitle: '立即打开急停确认面板，暂停自动策略并撤销在途挂单',
      workspaceLabel: '风控动作',
      action: 'kill-switch',
      keywords: ['kill', 'switch', 'stop', 'emergency', 'cancel', '急停', '熔断', '全平', '撤单', '止损'],
      badge: '高危',
    });
  }

  return items;
}

function scoreItem(item: CommandPaletteItem, tokens: readonly string[]): number {
  const title = item.title.toLowerCase();
  const id = (item.page ?? item.action ?? item.id).toLowerCase();
  const haystack = [title, id, item.workspaceLabel.toLowerCase(), item.subtitle.toLowerCase(), ...item.keywords.map(k => k.toLowerCase())];
  let total = 0;
  for (const token of tokens) {
    let best = 0;
    if (title === token || id === token) best = 100;
    else if (title.startsWith(token) || id.startsWith(token)) best = 80;
    else if (title.includes(token) || id.includes(token)) best = 60;
    else if (haystack.some(field => field.startsWith(token))) best = 45;
    else if (haystack.some(field => field.includes(token))) best = 25;
    if (best === 0) return 0;
    total += best;
  }
  return total;
}

export function filterCommandItems(items: readonly CommandPaletteItem[], query: string): CommandPaletteItem[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [...items];
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [...items];
  const scored: { item: CommandPaletteItem; score: number; index: number }[] = [];
  items.forEach((item, index) => {
    // Match each channel independently. A shared title keeps the default route on a tie.
    let score = scoreItem(item, tokens);
    if (item.alternate) {
      const alternateScore = scoreItem(item.alternate, tokens);
      if (alternateScore > score) {
        item = item.alternate;
        score = alternateScore;
      }
    }
    if (score <= 0) return;
    scored.push({ item, score, index });
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map(entry => entry.item);
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: unknown; isContentEditable?: unknown };
  if (el.isContentEditable === true) return true;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}
