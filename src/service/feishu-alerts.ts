// The switches of the Feishu alerts that have no setting of their own (docs/feishu-alerts.md). Every message the service
// queues through the notifier names its category; a category switched off here is logged and not queued. The switches
// live in notify.sqlite beside the outbox (a table older versions never read), on a connection of their own.
import { DatabaseSync } from 'node:sqlite';
import { ContractError, exactKeys } from '../contracts.ts';

export type AlertGroup = 'system' | 'aster' | 'aster-wick' | 'apyx' | 'trading' | 'options' | 'crossex' | 'ondo' | 'dex' | 'mev';

export const ALERT_GROUPS: Record<AlertGroup, string> = {
  system: '系统与服务', aster: 'ASTER 配对', 'aster-wick': 'Aster 接针', apyx: 'Apyx 脱锚执行', trading: '双腿交易（原油、海力士、金油、原生跨所）', options: '期权',
  crossex: 'CrossEx', ondo: 'Ondo 挂单奖励', dex: 'DEX 价差', mev: 'MEV 套利',
};

interface CategoryDef {
  id: string; group: AlertGroup; name: string;
  /** The messages the category covers, as the page lists them. */
  detail: string;
  /** Funds or safety: the page asks before switching it off. */
  critical: boolean;
}

export const ALERT_CATEGORIES = [
  { id: 'service-fault', group: 'system', name: '服务异常', detail: '服务上次异常退出、服务异常停止、配置未生效、停止期间写入租约失效', critical: true },
  { id: 'service-lifecycle', group: 'system', name: '服务启动与停止', detail: '服务启动、收到停止信号后正常退出', critical: false },
  { id: 'health-outage', group: 'system', name: '依赖不可用', detail: '行情服务、DEX 价差服务、页面控制面不可用，ASTER 用户推送断开，永续行情断流，以及“仍未恢复”的重复提醒', critical: true },
  { id: 'health-recovery', group: 'system', name: '依赖恢复与重启', detail: '上述依赖恢复；行情服务、DEX 价差服务已重启', critical: false },
  { id: 'read-token', group: 'system', name: '只读令牌到期提醒', detail: '只读接口令牌到期前 7 天与 1 天的提醒', critical: false },
  { id: 'transfer-fault', group: 'aster', name: '划转结果未知与失败', detail: '划转结果未知、划转被拒、未知划转已结算、划转结算失败、划转循环出错', critical: true },
  { id: 'transfer-audit', group: 'aster', name: '划转参数修改与配对启停', detail: '划转参数已修改、配对已启用、配对已停用', critical: false },
  { id: 'margin', group: 'aster', name: '保证金平衡异常', detail: '保证金平衡异常、仍异常的重复提醒与恢复通知', critical: true },
  { id: 'adl-fault', group: 'aster', name: 'ADL 检测与异常', detail: '检测到 ADL、ADL 受阻、已暂停需人工处理、减仓单结果未知、读取失败、循环出错、推送丢弃', critical: true },
  { id: 'adl-done', group: 'aster', name: 'ADL 处理结果', detail: 'ADL 已平衡、ADL 重新开始', critical: false },
  { id: 'unwind-fault', group: 'aster', name: '双边拆单暂停', detail: '双边拆单暂停告警、因 ADL 自动暂停、停服撤单未结清', critical: true },
  { id: 'unwind-progress', group: 'aster', name: '双边拆单进度', detail: '双边拆单启动、平仓完成', critical: false },
  { id: 'aster-wick-fault', group: 'aster-wick', name: 'Aster 接针异常与熔断', detail: '对冲失败、裸露敞口转人工、日亏熔断、连亏暂停、行情/用户流断连急撤、一键急停、重启自动恢复拦截', critical: true },
  { id: 'aster-wick-progress', group: 'aster-wick', name: 'Aster 接针启动与成交', detail: '账户录入与移除、启动与重启自动恢复、接针成交并完成对冲、回归平仓收益汇总', critical: false },
  { id: 'apyx-fault', group: 'apyx', name: 'Apyx 执行异常与熔断', detail: 'STRC 对冲失败、裸露敞口转人工、急跌撤单熔断、CR 骤降或下限熔断、基本面异常熔断、健康因子预警与紧急降杠杆、链上重组孤立、Morpho 外部强平、日亏熔断、CoW 连续异常与一键急停', critical: true },
  { id: 'apyx-progress', group: 'apyx', name: 'Apyx 成交与钱包操作', detail: '启动运行、热钱包录入与移除、链上授权发出、CoW 接针成交并完成对冲、回归平仓收益汇总', critical: false },
  { id: 'job-fault', group: 'trading', name: '任务转人工与失败', detail: '原油、海力士、调平、金油、原生跨所任务转人工或失败，四腿成交不等、首腿偏离与另一任务暂停，委托待人工核对，追价策略身份不一致，移除 Variational 会话时仍有未结束任务', critical: true },
  { id: 'job-oil', group: 'trading', name: '原油任务进度', detail: '原油任务已确认、完成、已停止', critical: false },
  { id: 'job-hynix', group: 'trading', name: '海力士任务进度', detail: '海力士双腿任务已确认、完成、已停止', critical: false },
  { id: 'job-hynix-rebalance', group: 'trading', name: '海力士调平任务进度', detail: '海力士调平任务已确认、完成、已停止', critical: false },
  { id: 'job-goldoil', group: 'trading', name: '金油任务进度', detail: '金油任务已确认、完成、已停止', critical: false },
  { id: 'job-native', group: 'trading', name: '原生跨所任务进度', detail: '原生跨所任务已确认、完成、已停止', critical: false },
  { id: 'hynix-balance', group: 'trading', name: '海力士两腿失衡', detail: '两腿失衡建议调平、尽快处理、升级、30 分钟重复提醒与恢复平衡通知（此处仅控制飞书发送、关闭后仍记日志；阈值与检测开关在海力士页修改）', critical: true },
  { id: 'rules-blocked', group: 'trading', name: '自动规则受阻', detail: '原油、海力士、金油自动规则受阻', critical: true },
  { id: 'options-fault', group: 'options', name: '期权异常', detail: '期权未启动、订单状态未确认、任务部分成交、失败或已停止、询价未成交或回退、定时开仓未执行、M50 信号缺失、AI 提案凭据过期或异常', critical: true },
  { id: 'options-progress', group: 'options', name: '期权进度', detail: '任务已确认、已完成（对冲单全部成交或没有对冲），询价开仓已成交，M50 开仓或换边建议，AI 提案建议与凭据恢复，重试后已启动', critical: false },
  { id: 'crossex-fault', group: 'crossex', name: 'CrossEx 异常', detail: '订单结果未知、需人工处理、账户读取失败、执行锁失效、恢复后待核对订单与恢复失败、未启动', critical: true },
  { id: 'crossex-progress', group: 'crossex', name: 'CrossEx 进度', detail: '执行已确认、已结束，重试后已启动', critical: false },
  { id: 'ondo-risk', group: 'ondo', name: 'Ondo 风险提醒', detail: '撤单未获确认、会话停止等挂单引擎的风险提醒', critical: true },
  { id: 'dex-live', group: 'dex', name: 'DEX 价差实盘与测速', detail: '实盘已停止、持仓需人工处理、对冲单或平仓单未发出、当日亏损上限、测速单待核对或意外成交，以及 DEX 价差服务上次异常退出', critical: true },
  { id: 'mev-fault', group: 'mev', name: 'MEV 停止实盘与失联', detail: 'MEV 套利已停止实盘（风控触发、主控断连或页面停止）及远端节点失联', critical: true },
  { id: 'mev-info', group: 'mev', name: 'MEV 运行信息', detail: '开始实盘、日汇总、执行合约部署、热钱包录入与移除及远端节点恢复', critical: false },
] as const satisfies readonly CategoryDef[];

export type AlertCategory = typeof ALERT_CATEGORIES[number]['id'];
const BY_ID = new Map<string, CategoryDef>(ALERT_CATEGORIES.map(item => [item.id, item]));
export const alertCategoryName = (id: AlertCategory): string => { const item = BY_ID.get(id)!; return `${ALERT_GROUPS[item.group]} · ${item.name}`; };

// The modules below post finished texts through one callback each, so the wiring sorts them by their titles. A title
// that matches nothing falls into the module's fault category: a new message is never muted by a progress switch.
/** health-watch.ts: recoveries and restarts apart from the outages ("仍未恢复" is a repeat of the outage). */
export const healthCategory = (text: string): AlertCategory => /^【[^】]*(?:(?<!仍未)恢复|（已恢复）|已重启)】/.test(text) ? 'health-recovery' : 'health-outage';
export const crossexCategory = (text: string): AlertCategory => /^【CrossEx (?:已确认|已结束|已启动)】/.test(text) ? 'crossex-progress' : 'crossex-fault';
export const unwindCategory = (text: string): AlertCategory => /^【双边拆单(?:启动|平仓完成)】/.test(text) ? 'unwind-progress' : 'unwind-fault';
export const mevCategory = (text: string): AlertCategory =>
  /^【(?:ETH MEV ?|MEV 套利)(?:开始实盘|日汇总(?:更新)?|远端节点已恢复)?】/.test(text) ? 'mev-info' : 'mev-fault';
/** options/engine.ts texts (before the 【期权】 prefix) and the supervisor's own; `已完成` is STATUS_NAMES.completed. A
 *  completed task is progress only with nothing after it or a fully filled hedge (hedgeText): a hedge that was cut short,
 *  not sent or left open by a closing asks for a manual step and stays with the faults. */
export const optionsCategory = (text: string): AlertCategory =>
  /^期权\S*任务 \S+ (?:已确认：|结束：已完成(?:；BTC 永续（[^）]*）：\S+ \S+ \S+ 已成交(?:，均价 \S+)?)?$)|^期权询价开仓已成交|^期权 M50（[^）]*）：指数 |^期权 AI 提案：|^【期权已启动】/.test(text) ? 'options-progress' : 'options-fault';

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
 * 503, the alerts themselves are not affected. Rows naming a category this version does not know are kept and ignored.
 */
export function openAlertSettings(file: string, { robot, groups, onChange, now = Date.now, log = line => process.stderr.write(`${line}\n`) }: AlertSettingsOptions) {
  const off = new Set<string>(), changedAt = new Map<string, number>();
  let db: DatabaseSync | null = null, error: string | null = null;
  try {
    db = new DatabaseSync(file);
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=2000;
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
    close: (): void => { try { db?.close(); } catch { /* best effort */ } db = null; },
  };
}
export type AlertSettings = ReturnType<typeof openAlertSettings>;
