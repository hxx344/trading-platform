// The settings page's module switches (docs/module-switch.md): what each module is called, what switching it off stops,
// the request (POST /api/import, action "modules") and the question asked before it is sent. Kept free of the DOM so the
// server-side tests import it. The states are those of src/service/module-switch.ts, restated here because the page
// does not build against node modules.

export type SwitchKey =
  | 'oil'
  | 'options'
  | 'monitor'
  | 'asset'
  | 'news'
  | 'varScreener'
  | 'crossExKoru'
  | 'optionsIv'
  | 'fundingArb'
  | 'tokenRegime'
  | 'onchainDiscount'
  | 'capYt'
  | 'dailyReport'
  | 'replay'
  | 'analytics';
/** on: runs; off: switched off, settings kept; absent: never set up. */
export interface ModuleState { key: SwitchKey; label: string; state: 'on' | 'off' | 'absent' }

/** What stops when the module is switched off, shown in the table and again in the question. */
export const SWITCH_EFFECTS: Record<SwitchKey, string> = {
  oil: '「原油」「海力士」「金油」页面停用，原生跨所套利不能再用 Binance / Bybit / OKX 账户下单。交易所里已有的持仓与挂单不会被平掉或撤销。',
  options: '「期权」页面停用，定时开仓、任务执行与对账停止。账户里的期权持仓不会被平掉。',
  monitor: '行情监控、合约价差、链上折价套利的采集与告警停止；资金费组合和原生跨所详情用到的合约价差行情一并停止，原油与海力士的盘口改为逐次读取。',
  asset: '「资产」「持仓」页面停用，账本同步停止。已有的账本数据保留。',
  news: '「快讯」页面与行情监控的「异动行情」页签停用，不再连接 EQN。',
  crossExKoru: 'CrossEx 页面停用，停止 KORU 行情与任务核对。',
  varScreener: '「Var 标的筛选」页面停用，原生跨所套利的标的列表退回内置清单。',
  optionsIv: 'Deribit 期权 IV 监控与波动率曲面历史停止采集；若未配置期权实盘账户，「期权」导航入口一并隐藏。已有历史数据保留。',
  fundingArb: '「资金费套利」页面停用，停止跨所资金费排行归档、自选跟踪与告警。已有自选与历史数据保留。',
  tokenRegime: '「币种阶段研判」页面停用，停止链上与衍生品阶段追踪和异动告警。已有观察币与历史数据保留。',
  onchainDiscount: '「链上折价监控」页面停用，停止 Top 100 折价采样、Mint 日志取证与飞书告警。已有自定义标的与历史曲线保留。',
  capYt: '「Cap YT」页面停用，停止 Pendle YT 链上采集与告警，资产账本暂不汇总累计 $CAP。已有手动对冲与成本数据保留。',
  dailyReport: '「AI 每日汇报」页面停用，停止每日定时生成与飞书日报推送。已有日报与昨日记忆保留。',
  replay: '「历史回放」页面停用，停止离线回放与多策略模拟接口。已有行情录制与回放记录保留。',
  analytics: '「绩效归因」页面停用，关闭策略级 PnL 归因与执行质量只读聚合接口。不影响任何实盘交易与历史账本。',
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
  const restart = '本服务会重启，约半分钟，期间本服务暂时不可用。';
  if (item.state === 'off') return { title: `开启${item.label}`, confirmLabel: '开启并重启服务', danger: false, text: `开启${item.label}？沿用关闭前保留的配置与密钥。${restart}启动失败时自动恢复为关闭。` };
  return { title: `关闭${item.label}`, confirmLabel: '关闭并重启服务', danger: true, text: `关闭${item.label}？${SWITCH_EFFECTS[item.key]}配置与密钥保留，之后可在这里重新开启。${restart}` };
}
