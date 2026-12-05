// The settings page's module switches (docs/module-switch.md): what each module is called, what switching it off stops,
// the request (POST /api/import, action "modules") and the question asked before it is sent. Kept free of the DOM so the
// server-side tests import it. The states are those of src/service/module-switch.ts, restated here because the page
// does not build against node modules.

export type SwitchKey = 'oil' | 'options' | 'monitor' | 'asset' | 'crossex' | 'ondo' | 'asterWick' | 'news' | 'varScreener';
/** on: runs; off: switched off, settings kept; absent: never set up. */
export interface ModuleState { key: SwitchKey; label: string; state: 'on' | 'off' | 'absent' }

/** What stops when the module is switched off, shown in the table and again in the question. */
export const SWITCH_EFFECTS: Record<SwitchKey, string> = {
  oil: '「原油」「海力士」「金油」页面停用，原生跨所套利不能再用 Binance / Bybit / OKX 账户下单。交易所里已有的持仓与挂单不会被平掉或撤销。',
  options: '「期权」页面停用，定时开仓、任务执行与对账停止。账户里的期权持仓不会被平掉。',
  monitor: '行情监控、合约价差、链上折价套利的采集与告警停止；CrossEx 的机会来源、资金费组合和原生跨所详情用到的合约价差行情一并停止，原油与海力士的盘口改为逐次读取。',
  asset: '「资产」「持仓」页面停用，账本同步停止。已有的账本数据保留。',
  crossex: '「CrossEx」页面停用，不再下单和核对委托。Gate 账户里已有的持仓与挂单不会被平掉或撤销。',
  ondo: '「Ondo 挂单奖励」页面停用，奖励市场的采样停止。',
  asterWick: '「Aster 接针」页面停用，自动选币、挂单网与对冲平仓循环停止。停用前须先撤清活动挂单并结清全部实盘持仓。',
  news: '「快讯」页面与行情监控的「异动行情」页签停用，不再连接 EQN。',
  varScreener: '「Var 标的筛选」页面停用，原生跨所套利的标的列表退回内置清单。',
};

export const STATE_TEXT: Record<ModuleState['state'], string> = { on: '已开启', off: '已关闭', absent: '未配置' };

/** Whether the row has a button: a module never set up comes in through the workbench import first. */
export const switchable = (item: ModuleState): boolean => item.state !== 'absent';

export interface SwitchBody { action: 'modules'; modules: Partial<Record<SwitchKey, boolean>> }
/** The request that flips one module; null for one that was never set up. */
export function switchBody(item: ModuleState): SwitchBody | null {
  return switchable(item) ? { action: 'modules', modules: { [item.key]: item.state === 'off' } } : null;
}

/** The question asked before the request is sent. */
export function switchConfirm(item: ModuleState): { title: string; text: string; confirmLabel: string; danger: boolean } {
  const restart = '本服务会重启，约半分钟，期间已启用配对的划转与 ADL 暂停。';
  if (item.state === 'off') return { title: `开启${item.label}`, confirmLabel: '开启并重启服务', danger: false, text: `开启${item.label}？沿用关闭前保留的配置与密钥。${restart}启动失败时自动恢复为关闭。` };
  return { title: `关闭${item.label}`, confirmLabel: '关闭并重启服务', danger: true, text: `关闭${item.label}？${SWITCH_EFFECTS[item.key]}配置与密钥保留，之后可在这里重新开启。${restart}` };
}
