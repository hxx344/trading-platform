import type { TradeRequestDomain } from '../../../src/trade-request.ts';

export type ManagedDomain = Extract<TradeRequestDomain, 'apyx' | 'options' | 'mev' | 'exdiv-arb' | 'crossex'>;

/** 按域隔离的交易操作中文文案映射（P2-3：杜绝跨领域键名串用，如 crossex:rebalance 与 exdiv-arb:rebalance）。 */
export const DOMAIN_OPERATION_LABELS: Readonly<Record<ManagedDomain, Readonly<Record<string, string>>>> = {
  crossex: {
    setup: '账户配置',
    leverage: '设置杠杆',
    'settle-leverage': '核实杠杆',
    start: '启动跨所计划',
    control: '任务控制',
    balance: '一键平衡',
    rebalance: 'CrossEx 比例调仓',
    'rebalance-config': '自动调仓设置',
    portfolio: 'CrossEx 组合管理',
  },
  'exdiv-arb': {
    settings: '除息风控设置',
    'auto-rule': '保存自动规则',
    open: '双腿开仓',
    close: '双腿平仓',
    reconcile: '查单核对',
    dismiss: '核实归档',
    'koru-rebalance-config': 'KORU 调仓设置',
    rebalance: 'EWY 单腿调仓',
    'sync-remote': '按实仓同步恢复',
    'bg-config': 'Bitget 四腿参数配置',
    'bg-open': 'Bitget 四腿分批开仓',
    'bg-close': 'Bitget 四腿只减平仓',
    'bg-stop': 'Bitget 四腿停止续批',
    'bg-rebalance': 'Bitget 四腿敞口调仓',
    'bg-reconcile': 'Bitget 四腿原号核单',
    'bg-repair': 'Bitget 四腿残腿修复',
    'bg-handoff': 'Bitget 四腿人工交接',
    'bg-account-bitget': '配置 Bitget 主账户',
    'bg-account-binance': '配置 Binance 对手账户',
    'bg-okx-add': '新增 OKX 池专户',
    'bg-okx-cred': '轮换 OKX 池凭据',
    'bg-okx-update': '更新 OKX 池账户配置',
    'bg-okx-remove': '移除 OKX 池账户',
  },
  apyx: {
    config: '保存参数',
    start: '启动执行',
    pause: '暂停执行',
    stop: '停止执行',
    'emergency-cancel': '急停全撤',
    'review-strc': '复核 STRC 原单',
    'fl-review-strc': '复核循环贷 STRC 原单',
    unwind: '强平仓位',
    dismiss: '核实归档',
    approve: '链上授权',
    'vault-emergency-pause': '金库链上锁定',
    'vault-invalidate': '金库链上作废',
    'kyber-cancel-orders': 'Kyber 批量撤单',
    'kyber-advance-nonce': 'Kyber 推进 Nonce 作废',
    'fl-config': '循环贷保存参数',
    'fl-start': '循环贷启动',
    'fl-pause': '循环贷暂停',
    'fl-stop': '循环贷停止',
    'fl-trigger': '循环贷手动开仓',
    'fl-live-test-open': '循环贷小额实盘试单',
    'fl-deloop': '循环贷单块平仓',
    'fl-dismiss': '循环贷核实归档',
    'fl-emergency-pause': '循环贷金库锁定',
    'fl-reset-reverts': '重置回滚熔断',
  },
  options: {
    'task-start': '执行组合',
    'task-stop': '停止组合',
    'auto-open': '定时开仓开关',
    'rfq-create': '发起询价',
    'rfq-execute': '执行报价',
    'rfq-cancel': '取消询价',
    'evidence-review': '核对期权原单',
  },
  mev: {
    'live-start': '开始实盘',
    'live-stop': '停止实盘',
    deploy: '部署合约',
  },
};

export function domainOperationLabel(domain: ManagedDomain, operation: string): string {
  return DOMAIN_OPERATION_LABELS[domain][operation] ?? operation;
}

/** 各业务域待核交易回执的交易所分步核对指引（UX-5）。 */
export const DOMAIN_VERIFY_GUIDES: Readonly<Record<TradeRequestDomain, readonly string[]>> = {
  crossex: [
    '复制原号，在 Gate CrossEx 委托/成交记录按 clientOrderId 检索是否已受理',
    '核对两腿实际持仓与当前挂单，确认是否存在残腿或未撤余单',
    '确认原请求未到达执行器后，可点「封存未到达的原号」解除槽位',
  ],
  'exdiv-arb': [
    '复制原号，核对 Binance 与 Hyperliquid 对应合约的挂单与成交明细',
    'Bitget 50× 四腿（KORU / SKHYNIX / SKHY）请在 Bitget 与对应 Binance/OKX 账户按 bk1 前缀订单号核对挂单、成交与持仓，必要时执行原号核单',
    '确认双腿持仓比例一致，再刷新本页或执行按实仓同步恢复',
  ],
  apyx: [
    '复制原号，在 Etherscan / CoW Explorer / Kyber 与 Binance STRC 持仓核对状态',
    '确认链上交易与对冲空单终态后再执行「已核对」或重新提交',
  ],
  options: [
    '复制原号，在 Bybit 期权委托历史、RFQ 记录与组合持仓中核查',
    '若存在部分成交腿，先在组合执行页核对剩余腿再处理',
  ],
  mev: [
    '复制原号，在运行状态/交易页及 Etherscan 核查操作员钱包最近交易',
    '确认引擎处于预期观察或实盘模式后再执行后续操作',
  ],
  dex: [
    '复制原号，在 Variational 与 Lighter 核对挂单、成交及净仓位',
    '确认现场无重复敞口后，点击「核对后清除标记」释放待查槽位',
  ],
  execution: [
    '复制原号，核对对应交易所的策略/委托记录、持仓变化及页面执行进度',
    '点击「按原编号核对」拉取服务端权威回执，确认结果前勿盲目重发',
  ],
  'oil-rules': [
    '复制原号，刷新自动规则列表并核对规则启停状态与在途任务',
    '点击「按原编号核对」查询权威受理状态，避免重复触发规则',
  ],
};
