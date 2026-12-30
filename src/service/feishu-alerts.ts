// The switches of the Feishu alerts that have no setting of their own (docs/feishu-alerts.md). Every message the service
// queues through the notifier names its category; a category switched off here is logged and not queued. The switches
// live in notify.sqlite beside the outbox (a table older versions never read), on a connection of their own.
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT, runPassiveCheckpoint, type WalCheckpointResult } from '../core/sqlite-base.ts';
import { ContractError, exactKeys } from '../contracts.ts';
import type { FeishuCard } from './feishu-card.ts';

export type AlertGroup =
  | 'system'
  | 'crowdsec'
  | 'crossex'
  | 'apyx'
  | 'cap-yt'
  | 'exdiv-arb'
  | 'trading'
  | 'funding-arb'
  | 'token-regime'
  | 'onchain-discount'
  | 'fundingbook'
  | 'options'
  | 'dex'
  | 'mev';

export const ALERT_GROUPS: Record<AlertGroup, string> = {
  system: '系统与服务',
  crowdsec: '拦截统计（CrowdSec）',
  crossex: 'CrossEx 跨所全仓',
  apyx: 'Apyx 脱锚执行',
  'cap-yt': 'Cap YT 监控',
  'exdiv-arb': '除息套利',
  trading: '双腿交易（原油、海力士、金油、原生跨所）',
  'funding-arb': '跨所资金费套利',
  'token-regime': '币种阶段研判',
  'onchain-discount': '链上折价与超发监控',
  fundingbook: '资金费组合',
  options: '期权',
  dex: 'DEX 价差',
  mev: 'MEV 套利',
};

export interface CategoryDef {
  id: string; group: AlertGroup; name: string;
  /** The messages the category covers, as the page lists them. */
  detail: string;
  /** Funds or safety: the page asks before switching it off. */
  critical: boolean;
}

export const ALERT_CATEGORIES = [
  { id: 'service-fault', group: 'system', name: '服务异常', detail: '服务上次异常退出、服务异常停止、配置未生效、停止期间写入租约失效、平台当日亏损熔断', critical: true },
  { id: 'service-lifecycle', group: 'system', name: '服务启动与停止', detail: '服务启动、收到停止信号后正常退出与重启合并摘要', critical: false },
  { id: 'health-outage', group: 'system', name: '依赖不可用', detail: '行情服务、DEX 价差服务、页面控制面不可用，永续行情断流，以及“仍未恢复”的重复提醒', critical: true },
  { id: 'health-recovery', group: 'system', name: '依赖恢复与重启', detail: '上述依赖恢复；行情服务、DEX 价差服务已重启', critical: false },
  { id: 'read-token', group: 'system', name: '只读令牌到期提醒', detail: '只读接口令牌到期前 7 天与 1 天的提醒', critical: false },
  { id: 'key-rotation', group: 'system', name: '密钥与钱包轮换提醒', detail: '交易所 API Key 与热钱包超过轮换周期的按周期去重提醒', critical: false },
  { id: 'crowdsec-fault', group: 'crowdsec', name: 'CrowdSec 攻击与采集异常', detail: 'SSH/HTTP 暴力破解突增、封禁告警激增与采集快照断源或过期', critical: true },
  { id: 'crowdsec-info', group: 'crowdsec', name: 'CrowdSec 封禁恢复与汇总', detail: '采集恢复正常、封禁概览与常规安全提示', critical: false },
  { id: 'crossex-fault', group: 'crossex', name: 'CrossEx 异常与人工核对', detail: '全部组合的异常暂停、未决与残腿交接、ADL 风险和人工核对', critical: true },
  { id: 'crossex-progress', group: 'crossex', name: 'CrossEx 建仓与平仓进度', detail: '全部组合的开平仓确认、暂停、恢复、停止和完成', critical: false },
  { id: 'crossex-margin', group: 'crossex', name: 'CrossEx 保证金与强平风险', detail: '全户共享保证金、合约强平参考距离、数据失效和恢复', critical: true },
  { id: 'apyx-fault', group: 'apyx', name: 'Apyx 执行异常与熔断', detail: 'STRC 对冲失败、裸露敞口转人工、急跌撤单熔断、CR 骤降或下限熔断、基本面异常熔断、健康因子预警与紧急降杠杆、链上重组孤立、Morpho 外部强平、日亏熔断、CoW 连续异常与一键急停', critical: true },
  { id: 'apyx-progress', group: 'apyx', name: 'Apyx 成交与钱包操作', detail: '启动运行、热钱包录入与移除、链上授权发出、CoW 接针成交并完成对冲、回归平仓收益汇总', critical: false },
  { id: 'cap-yt-fault', group: 'cap-yt', name: 'Cap YT 风险与对冲告警', detail: 'Pendle YT-stcUSD 隐含/底层 APY 越线、大额买 PT、Morpho 池异动、到期稀释临界与对冲覆盖异常', critical: true },
  { id: 'cap-yt-progress', group: 'cap-yt', name: 'Cap YT 指标恢复与提示', detail: 'Cap YT 各项风险指标回落恢复与常规状态提醒', critical: false },
  { id: 'exdiv-arb-fault', group: 'exdiv-arb', name: '除息套利对冲异常与人工核对', detail: '双腿建仓/平仓首腿不确定、次腿对冲失败或部分成交转人工、OKX 原生 1:3 Maker-Taker 状态库降级/写盘阻断/对冲失配/残腿挂单滞留转人工、合约锁定提醒、KORU/EWY 合成资金费飙升、自动加多护栏拦截与实仓核对异常', critical: true },
  { id: 'exdiv-arb-progress', group: 'exdiv-arb', name: '除息套利机会与成交进度', detail: '除息套利高净收益机会提醒、实盘双腿建仓与平仓完成通知、OKX 原生 1:3 Maker-Taker 分批建仓/只减平仓/收盘调仓与残腿修复进度、KORU 实物穿透贴水起跑/止盈/份额稀释与美股收盘 EWY 调仓提醒及单腿调仓成交汇总', critical: false },
  { id: 'job-fault', group: 'trading', name: '任务转人工与失败', detail: '原油、海力士、调平、金油、原生跨所任务转人工或失败，四腿成交不等、首腿偏离与另一任务暂停，委托待人工核对，追价策略身份不一致，移除 Variational 会话时仍有未结束任务', critical: true },
  { id: 'job-oil', group: 'trading', name: '原油任务进度', detail: '原油任务已确认、完成、已停止', critical: false },
  { id: 'job-hynix', group: 'trading', name: '海力士任务进度', detail: '海力士双腿任务已确认、完成、已停止', critical: false },
  { id: 'job-hynix-rebalance', group: 'trading', name: '海力士调平任务进度', detail: '海力士调平任务已确认、完成、已停止', critical: false },
  { id: 'job-goldoil', group: 'trading', name: '金油任务进度', detail: '金油任务已确认、完成、已停止', critical: false },
  { id: 'native-rule-fault', group: 'trading', name: '原生跨所规则异常', detail: '规则需人工核对或持续异常受阻', critical: true },
  { id: 'native-adl-fault', group: 'trading', name: '原生跨所 ADL 风险', detail: '疑似外部减仓、未决和人工接管', critical: true },
  { id: 'native-progress', group: 'trading', name: '原生跨所保护与规则进度', detail: 'ADL 平衡结果与异常受阻恢复', critical: false },
  { id: 'native-margin', group: 'trading', name: '原生跨所保证金与强平风险', detail: '各账户保证金占用、单腿强平距离、数据失效和恢复', critical: true },
  { id: 'job-native', group: 'trading', name: '原生跨所任务进度', detail: '原生跨所任务已确认、完成、已停止', critical: false },
  { id: 'hynix-balance', group: 'trading', name: '海力士两腿失衡', detail: '两腿失衡建议调平、尽快处理、升级、30 分钟重复提醒与恢复平衡通知（此处仅控制飞书发送、关闭后仍记日志；阈值与检测开关在海力士页修改）', critical: true },
  { id: 'rules-blocked', group: 'trading', name: '自动规则受阻', detail: '原油、海力士、金油自动规则受阻', critical: true },
  { id: 'funding-arb-fault', group: 'funding-arb', name: '资金费套利风险与自选异动', detail: '自选/持仓组合资金费反转、基差恶化、回本天数超限与采集故障提醒', critical: true },
  { id: 'funding-arb-progress', group: 'funding-arb', name: '资金费套利机会与汇总', detail: '全市场高稳定度跨所资金费套利机会与周期机会汇总', critical: false },
  { id: 'token-regime-fault', group: 'token-regime', name: '币种阶段高危异动', detail: '大额充所、OI 骤降、高位资金费率坍塌与见顶/派发等高危阶段切换', critical: true },
  { id: 'token-regime-progress', group: 'token-regime', name: '币种阶段常规切换', detail: '非高危阶段切换播报、初筛雷达入池与状态恢复提示', critical: false },
  { id: 'onchain-discount-fault', group: 'onchain-discount', name: '链上折价与超发高危告警', detail: 'Top 100 链上代币/包装币/LST 异常超发、增发伴随砸盘、LST 汇率/合约异常及显著折价提醒', critical: true },
  { id: 'onchain-discount-progress', group: 'onchain-discount', name: '链上折价恢复提示', detail: '链上折价确认新鲜恢复正常后的绿卡通知', critical: false },
  { id: 'fundingbook-fault', group: 'fundingbook', name: '资金费组合异常与风控', detail: '组合求解或路径规划失败、模拟盘风控异常与行情采集故障', critical: true },
  { id: 'fundingbook-progress', group: 'fundingbook', name: '资金费组合调仓与汇总', detail: '资金费组合换仓计划、轮次收益汇总与常规运行状态', critical: false },
  { id: 'options-fault', group: 'options', name: '期权异常', detail: '期权未启动、订单状态未确认、任务部分成交、失败或已停止、询价未成交或回退、定时开仓未执行、M50 信号缺失、AI 提案凭据过期或异常', critical: true },
  { id: 'options-progress', group: 'options', name: '期权进度', detail: '任务已确认、已完成（对冲单全部成交或没有对冲），询价开仓已成交，M50 开仓或换边建议，AI 提案建议与凭据恢复，重试后已启动', critical: false },
  { id: 'dex-live', group: 'dex', name: 'DEX 价差实盘与测速', detail: '实盘已停止、持仓需人工处理、对冲单或平仓单未发出、当日亏损上限、测速单待核对或意外成交，以及 DEX 价差服务上次异常退出', critical: true },
  { id: 'mev-fault', group: 'mev', name: 'MEV 停止实盘与失联', detail: 'MEV 套利已停止实盘（风控触发、主控断连或页面停止）及远端节点失联', critical: true },
  { id: 'mev-info', group: 'mev', name: 'MEV 运行信息', detail: '开始实盘、日汇总、执行合约部署、热钱包录入与移除及远端节点恢复', critical: false },
] as const satisfies readonly CategoryDef[];

export type AlertCategory = typeof ALERT_CATEGORIES[number]['id'];
const BY_ID = new Map<string, CategoryDef>(ALERT_CATEGORIES.map(item => [item.id, item]));
export const alertCategoryMeta = (id: AlertCategory): CategoryDef => BY_ID.get(id)!;
export const alertCategoryName = (id: AlertCategory): string => { const item = BY_ID.get(id)!; return `${ALERT_GROUPS[item.group]} · ${item.name}`; };

// The modules below post finished texts through one callback each, so the wiring sorts them by their titles. A title
// that matches nothing falls into the module's fault category: a new message is never muted by a progress switch.
/** health-watch.ts: recoveries and restarts apart from the outages ("仍未恢复" is a repeat of the outage). */
export const healthCategory = (text: string): AlertCategory => /^【[^】]*(?:(?<!仍未)恢复|（已恢复）|已重启)】/.test(text) ? 'health-recovery' : 'health-outage';
export const mevCategory = (text: string): AlertCategory =>
  /^【(?:ETH MEV ?|MEV 套利)(?:开始实盘|日汇总(?:更新)?|远端节点已恢复)?】/.test(text) ? 'mev-info' : 'mev-fault';
/** options/engine.ts texts (before the 【期权】 prefix) and the supervisor's own; `已完成` is STATUS_NAMES.completed. A
 *  completed task is progress only with nothing after it or a fully filled hedge (hedgeText): a hedge that was cut short,
 *  not sent or left open by a closing asks for a manual step and stays with the faults. */
export const optionsCategory = (text: string): AlertCategory =>
  /^期权\S*任务 \S+ (?:已确认：|结束：已完成(?:；BTC 永续（[^）]*）：\S+ \S+ \S+ 已成交(?:，均价 \S+)?)?$)|^期权询价开仓已成交|^期权 M50（[^）]*）：指数 |^期权 AI 提案：|^【期权已启动】/.test(text) ? 'options-progress' : 'options-fault';
function readCardHeaderMeta(card?: FeishuCard): { title: string; template: string } {
  if (!card || typeof card !== 'object') return { title: '', template: '' };
  const header = (card as { header?: unknown }).header;
  if (!header || typeof header !== 'object') return { title: '', template: '' };
  const template = typeof (header as { template?: unknown }).template === 'string' ? (header as { template: string }).template : '';
  const titleObj = (header as { title?: unknown }).title;
  const title = titleObj && typeof titleObj === 'object' && typeof (titleObj as { content?: unknown }).content === 'string'
    ? (titleObj as { content: string }).content
    : '';
  return { title, template };
}

/** CrossEx 跨所全仓：仅确认/完成/正常停止/恢复归进度，未知标题一律归异常。 */
export const crossexCategory = (text: string): AlertCategory =>
  /^【CrossEx[^】]*(?:已确认|已完成|任务完成|已停止|(?<!仍未)恢复|进度)】/.test(text) ? 'crossex-progress' : 'crossex-fault';
/** Cap YT 监控：恢复类绿卡或标题含回落/恢复（非“仍未恢复”）归进度，越线/异动/故障归异常。 */
export const capYtCategory = (text: string, card?: FeishuCard): AlertCategory => {
  const { template, title } = readCardHeaderMeta(card);
  const combinedTitle = `${title} ${text}`;
  if (/仍未恢复|未恢复/.test(combinedTitle)) return 'cap-yt-fault';
  if (template === 'green') return 'cap-yt-progress';
  return /^【Cap YT[^】]*(?:(?<!仍未)恢复|回落|回升至下限上方)[^】]*】/.test(text) ? 'cap-yt-progress' : 'cap-yt-fault';
};
/** 跨所资金费套利：机会播报与汇总归进度，自选/持仓资费异动与故障归异常。 */
export const fundingArbCategory = (text: string): AlertCategory =>
  /^【(?:跨所资金费套利机会|资金费套利机会汇总|跨所资金费套利[^】]*(?<!仍未)恢复)/.test(text) ? 'funding-arb-progress' : 'funding-arb-fault';
/** 币种阶段研判：同时核对卡片标题与纯文本正文；仅非高危阶段切换与恢复归进度，大额充所/OI骤降/费率坍塌/派发见顶归异常。 */
export const tokenRegimeCategory = (text: string, card?: FeishuCard): AlertCategory => {
  const cleaned = text.trim();
  const { title: cardTitle, template } = readCardHeaderMeta(card);
  const highRiskRe = /大额充所|净充所|OI\s*骤降|坍塌|异常|告警|见顶|筑顶|派发|崩盘|高危|尾部风险|仍未恢复/;
  if (template === 'red') return 'token-regime-fault';
  if (cardTitle && highRiskRe.test(cardTitle)) return 'token-regime-fault';
  if (/^【[^】]*(?:大额充所|净充所|OI\s*骤降|坍塌|异常|告警|见顶|筑顶|派发|崩盘)/.test(cleaned)) return 'token-regime-fault';
  // 真实 token-regime 卡片标题形如 "[BTC] 阶段切换：震荡蓄势 → 趋势拉升"，正文形如 "震荡蓄势 → 趋势拉升（前阶段驻留 4.2h）。..."
  if (cardTitle && /\[[^\]]+\]\s*阶段切换：/.test(cardTitle)) return 'token-regime-progress';
  if (/^(?:【[^】]*】\s*)?\[[^\]]+\]\s*阶段切换：.*→\s*(?!.*(?:见顶|筑顶|派发|崩盘|高危|尾部风险))/.test(cleaned)) return 'token-regime-progress';
  if (/^[^\n【\[]+→\s*(?!.*(?:见顶|筑顶|派发|崩盘|高危|尾部风险))[^\n]*（前阶段驻留 /.test(cleaned)) return 'token-regime-progress';
  if (/^【币种阶段研判[^】]*(?:(?<!仍未)恢复|入池)】/.test(cleaned)) return 'token-regime-progress';
  return 'token-regime-fault';
};
/** 资金费组合：仅调仓/汇总/恢复/启动归进度，其余一律归异常。 */
export const fundingbookCategory = (text: string): AlertCategory =>
  /^【资金费组合[^】]*(?:调仓|汇总|完成|(?<!仍未)恢复|启动)】/.test(text) ? 'fundingbook-progress' : 'fundingbook-fault';
/** CrowdSec 拦截统计：恢复与概览汇总归信息，攻击突增/采集故障归异常。 */
export const crowdsecCategory = (text: string): AlertCategory =>
  /^【(?:CrowdSec|拦截统计)[^】]*(?:(?<!仍未)恢复|汇总|概览)】/.test(text) ? 'crowdsec-info' : 'crowdsec-fault';
/** 链上折价与超发监控：仅确认恢复类绿卡归进度，超发/增发砸盘/折价/LST 异常归高危告警。 */
export const onchainDiscountCategory = (text: string, card?: FeishuCard): AlertCategory => {
  const { template, title } = readCardHeaderMeta(card);
  const combined = `${title} ${text}`;
  if (/仍未恢复|未恢复/.test(combined)) return 'onchain-discount-fault';
  if (template === 'green') return 'onchain-discount-progress';
  return /^【链上折价已恢复】/.test(text.trim()) ? 'onchain-discount-progress' : 'onchain-discount-fault';
};

export interface AlertSettingsView {
  /** False when the switches could not be opened: every category is sent and saves are refused. */
  available: boolean; error: string | null;
  /** Whether secrets.json has the alert robot; without one every alert is only logged. */
  robot: boolean;
  groups: { id: AlertGroup; name: string; categories: { id: AlertCategory; name: string; detail: string; critical: boolean; enabled: boolean; updatedAt: number | null }[] }[];
}

export interface AlertSettingsOptions {
  robot: boolean;
  /** The groups of the modules this service runs; the others are left out of the page. */
  groups(): ReadonlySet<AlertGroup>;
  /** Told after a switch changed, with the line for the log and the robot. Its failure never undoes the save. */
  onChange?(text: string): void;
  now?: () => number;
  log?: (line: string) => void;
}

/**
 * Opens the switches. A file or table that cannot be opened is logged and shown: every category stays on and saves answer
 * 503, the alerts themselves are not affected. Rows naming a category this version does not know are kept and ignored:
 * the ASTER pair categories (transfer-fault … unwind-progress) left with the pairs (docs/pair-removal.md), their rows stay.
 */
export function openAlertSettings(file: string, { robot, groups, onChange, now = Date.now, log = line => process.stderr.write(`${line}\n`) }: AlertSettingsOptions) {
  const off = new Set<string>(), changedAt = new Map<string, number>();
  let db: DatabaseSync | null = null, error: string | null = null;
  try {
    db = new DatabaseSync(file);
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=2000; PRAGMA cache_size=-256; PRAGMA temp_store=FILE; PRAGMA journal_size_limit=${DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT};
      CREATE TABLE IF NOT EXISTS alert_switches (category TEXT PRIMARY KEY, enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL);`);
    for (const row of db.prepare('SELECT category, enabled, updated_at AS at FROM alert_switches').all() as { category: string; enabled: number; at: number }[]) {
      if (!BY_ID.has(row.category)) continue;
      changedAt.set(row.category, row.at);
      if (!row.enabled) off.add(row.category);
    }
  } catch (failure) {
    try { db?.close(); } catch { /* already unusable */ }
    db = null; off.clear(); changedAt.clear();
    error = `飞书告警设置无法打开，所有告警照常发送、开关不能保存：${failure instanceof Error ? failure.message.slice(0, 200) : String(failure)}`;
    log(error);
  }
  const view = (): AlertSettingsView => {
    const shown = groups();
    return {
      available: db !== null, error, robot,
      groups: (Object.keys(ALERT_GROUPS) as AlertGroup[]).filter(id => shown.has(id)).map(id => ({
        id, name: ALERT_GROUPS[id],
        categories: ALERT_CATEGORIES.filter(item => item.group === id).map(item => ({ id: item.id, name: item.name, detail: item.detail, critical: item.critical, enabled: !off.has(item.id), updatedAt: changedAt.get(item.id) ?? null })),
      })),
    };
  };
  return {
    enabled: (category: AlertCategory): boolean => !off.has(category),
    view,
    /** `{ category, enabled }`: one switch per request; answers the new view. */
    save(body: unknown): AlertSettingsView {
      const { category, enabled } = exactKeys(body, ['category', 'enabled']);
      const item = typeof category === 'string' ? BY_ID.get(category) : undefined;
      if (!item) throw new ContractError(400, 'alert_category', '没有这个飞书告警类别');
      if (typeof enabled !== 'boolean') throw new ContractError(400, 'alert_enabled', '开关须为 true 或 false');
      if (!db) throw new ContractError(503, 'settings_unavailable', error ?? '飞书告警设置不可用');
      if (enabled === !off.has(item.id)) return view();
      const at = now();
      try {
        db.prepare('INSERT INTO alert_switches (category, enabled, updated_at) VALUES (?, ?, ?) ON CONFLICT(category) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at').run(item.id, enabled ? 1 : 0, at);
      } catch (failure) {
        throw new ContractError(503, 'settings_unavailable', `飞书告警设置未能保存：${failure instanceof Error ? failure.message.slice(0, 200) : String(failure)}`);
      }
      if (enabled) off.delete(item.id); else off.add(item.id);
      changedAt.set(item.id, at);
      const text = `【飞书告警设置】已${enabled ? '开启' : '关闭'}「${alertCategoryName(item.id as AlertCategory)}」的飞书通知${enabled ? '' : `；关闭期间这类消息只写入日志${item.critical ? '（属于资金与安全相关告警）' : ''}`}`;
      try { onChange?.(text); } catch (failure) { log(`飞书告警设置已保存，但修改通知未能入队：${failure instanceof Error ? failure.message.slice(0, 160) : String(failure)}`); }
      return view();
    },
    journalSizeLimitBytes: (): number => (db
      ? Number((db.prepare('PRAGMA journal_size_limit').get() as { journal_size_limit?: number } | undefined)?.journal_size_limit ?? -1)
      : -1),
    checkpointPassive: (): WalCheckpointResult => (db
      ? runPassiveCheckpoint(db)
      : { ok: false, skipped: true, busy: 0, logFrames: 0, checkpointedFrames: 0 }),
    close: (): void => { try { db?.close(); } catch { /* best effort */ } db = null; },
  };
}
export type AlertSettings = ReturnType<typeof openAlertSettings>;
