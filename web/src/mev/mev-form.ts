// MEV 套利页（docs/mev.md 第 5 节）不依赖 DOM 的部分：页签与地址、读数格式、以太坊主网 PBS 与二期风控参数表单、
// 远端 Worker 状态门槛、开始实盘的确认文案。由 web/test/mev-form.test.mjs 覆盖。
import type { EthSubmitMode } from '../../../src/eth/builder-client.ts';
import type { Settings } from '../../../src/mev/risk.ts';
import type { OpportunityOutcome, SourceKind, TxStatus } from '../../../src/mev/store.ts';
import type { MevSetupView, MevStateView, MevWorkerView } from '../../../src/mev/views.ts';
import type { MevTab } from '../route-parse.ts';
import { formatGroupedDecimalFast } from '../shared/fast-format.ts';

export const MEV_BASE = '/api/mev';
export type { MevTab };
/** 与 src/eth/endpoints.ts 保持一致（由 web/test/mev-form.test.mjs 单测守门，避免前端打包牵入 node:net）。 */
export const DEFAULT_ETH_BUILDERS = [
  'https://rpc.titanbuilder.xyz',
  'https://rpc.beaverbuild.org',
  'https://relay.flashbots.net',
  'https://rsync-builder.xyz',
  'https://rpc.buildernet.org',
] as const;
export const OPTIONAL_ETH_BUILDERS = [
  { url: 'https://rpc.quasar.win', label: 'Quasar' },
  { url: 'https://rpc.eurekabuilder.xyz', label: 'Eureka' },
  { url: 'https://flashbots.btcs.com', label: 'Builder+ (BTCS)' },
] as const;

export const MEV_TABS: readonly { id: MevTab; label: string }[] = [
  { id: 'overview', label: '概览' },
  { id: 'opportunities', label: '机会' },
  { id: 'transactions', label: '交易' },
  { id: 'pools', label: '池子与代币' },
  { id: 'settings', label: '设置' },
  { id: 'deploy', label: '部署指南' },
];
export const mevHref = (tab: MevTab): string => (tab === 'overview' ? '#/mev' : `#/mev/${tab}`);

export const TX_STATUS_LABELS: Record<TxStatus, string> = {
  recorded: '已入库待发送',
  sent: '已发送',
  unknown: '结果不明',
  expired: '已过期未上链',
  success: '成功',
  reverted: '上链回滚',
  replaced: '被同 nonce 交易替换',
  lost: 'nonce 被占用',
};
export const txTone = (status: TxStatus): 'ok' | 'warn' | 'bad' | 'info' | '' =>
  status === 'success' ? 'ok' : status === 'reverted' || status === 'lost' ? 'bad' : status === 'unknown' || status === 'expired' ? 'warn' : status === 'replaced' ? '' : 'info';

export const OUTCOME_LABELS: Record<OpportunityOutcome, string> = {
  observed: '观察',
  sent: '已发送',
  blocked: '被风控拦下',
  thin: '净利不足',
};
export const outcomeTone = (outcome: OpportunityOutcome): 'ok' | 'warn' | 'info' | '' =>
  outcome === 'sent' ? 'ok' : outcome === 'blocked' ? 'warn' : outcome === 'observed' ? 'info' : '';

export const SUBMIT_MODE_LABELS: Record<EthSubmitMode, string> = {
  bundle: 'PBS 私有 Bundle',
  private_tx: 'PBS 私有交易',
  public_rpc: '公开内存池 RPC',
};

export const SOURCE_KIND_LABELS: Record<SourceKind, string> = {
  block_arb: '区块价差',
  mev_share: 'MEV-Share 反跑',
  mempool_backrun: 'Mempool 反跑',
};

export const WORKER_STATUS_LABELS: Record<MevWorkerView['status'], string> = {
  online: '在线',
  degraded: '降级',
  offline: '离线 / 失联',
  incompatible: '协议不兼容',
};

export const WORKER_TRANSPORT_LABELS: Record<MevWorkerView['transport'], string> = {
  ipc: '本地 IPC',
  ws: 'WebSocket',
  http: 'HTTP 轮询',
};

export const shortAddress = (address: string): string => (address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address);
export const explorerTx = (hash: string): string => `https://etherscan.io/tx/${hash}`;
export const explorerAddress = (address: string): string => `https://etherscan.io/address/${address}`;

const mevUsdFormatters = new Map<number, Intl.NumberFormat>();

function getMevUsdFormatter(digits: number): Intl.NumberFormat {
  let fmt = mevUsdFormatters.get(digits);
  if (!fmt) {
    fmt = new Intl.NumberFormat('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
    mevUsdFormatters.set(digits, fmt);
  }
  return fmt;
}

export function usd(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const d = Number.isInteger(digits) && digits >= 0 && digits <= 20 ? digits : 2;
  const abs = Math.abs(value);
  const isZero = abs < 0.5 * 10 ** -d;
  return `${value < 0 && !isZero ? '-' : ''}$${formatGroupedDecimalFast(isZero ? 0 : abs, d, d, getMevUsdFormatter(d))}`;
}
export function compactUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const size = Math.abs(value);
  if (size >= 1e9) return `${value < 0 ? '-' : ''}$${(size / 1e9).toFixed(2)}B`;
  if (size >= 1e6) return `${value < 0 ? '-' : ''}$${(size / 1e6).toFixed(2)}M`;
  if (size >= 1e3) return `${value < 0 ? '-' : ''}$${(size / 1e3).toFixed(1)}k`;
  const rounded = Math.round(value);
  return `${rounded < 0 ? '-' : ''}$${Math.abs(rounded)}`;
}
export const eth = (value: number | null | undefined, digits = 6): string =>
  value === null || value === undefined || !Number.isFinite(value) ? '—' : `${value.toFixed(digits)} ETH`;
export const bps = (value: number): string => (Number.isFinite(value) ? value.toFixed(2) : '—');
export const feePercent = (ppm: number): string => `${(ppm / 10_000).toFixed(ppm % 100 ? 4 : 2)}%`;
/** 代币数量：最多 8 位有效小数，去掉尾零。 */
export function tokenAmount(value: string | null, symbol: string): string {
  if (value === null) return '—';
  const [whole, fraction = ''] = value.split('.');
  const kept = fraction.slice(0, 8).replace(/0+$/, '');
  return `${whole}${kept ? `.${kept}` : ''}${symbol ? ` ${symbol}` : ''}`;
}
export function age(at: number | null, now: number): string {
  if (at === null) return '—';
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  return seconds < 90 ? `${seconds} 秒前` : seconds < 5400 ? `${Math.round(seconds / 60)} 分钟前` : seconds < 172_800 ? `${Math.round(seconds / 3600)} 小时前` : `${Math.round(seconds / 86_400)} 天前`;
}

export type NumericSettingKey =
  | 'minNetUsd'
  | 'gasMultiple'
  | 'bribeShare'
  | 'minProfitRatio'
  | 'bundleBlockSpan'
  | 'dailyGasBudgetEth'
  | 'minWalletEth'
  | 'maxConsecutiveReverts'
  | 'maxGasLimit'
  | 'maxNotionalUsd'
  | 'maxControlDisconnectSec'
  | 'minEdgeBps'
  | 'minDepthUsd'
  | 'maxSimulationsPerBlock'
  | 'mevShareRefundPct';

export type BooleanSettingKey = 'mevShareEnabled' | 'mempoolBackrunEnabled' | 'longTailDiscoveryEnabled';

/** 表单里一项数值参数：`scale` 是页面数值与存储数值的比（百分比为 100）。 */
export interface SettingField {
  key: NumericSettingKey;
  label: string;
  unit: string;
  hint: string;
  scale: number;
  group: 'profit' | 'limits' | 'discovery' | 'orderflow';
}

export const SETTING_FIELDS: readonly SettingField[] = [
  { key: 'minNetUsd', label: '最低净利', unit: '美元', hint: '扣掉主网基础 Gas 与 Builder 贿赂后至少归 owner 这么多才发送', scale: 1, group: 'profit' },
  { key: 'gasMultiple', label: '净利对基础 Gas 倍数', unit: '倍', hint: '归 owner 净利至少是主网基础 Gas 费用的这么多倍', scale: 1, group: 'profit' },
  { key: 'bribeShare', label: 'Builder 贿赂比例', unit: '%', hint: 'WETH 私有 Bundle 从盈利里按此比例付给 block.coinbase（仅成交扣付）；公开模式改作优先费比例', scale: 100, group: 'profit' },
  { key: 'minProfitRatio', label: '链上最低净利比例', unit: '%', hint: '合约 minProfit 取扣贿赂后模拟净利的这个比例；实际低于它整笔回滚', scale: 100, group: 'profit' },
  { key: 'bundleBlockSpan', label: 'Bundle 目标跨块数', unit: '块', hint: '每笔私有 Bundle 覆盖的连续目标块数量（1–3 块，推荐 1–2 块）', scale: 1, group: 'profit' },
  { key: 'dailyGasBudgetEth', label: '每日 gas 预算', unit: 'ETH', hint: '每个 UTC 日的热钱包 gas 支出上限（含未结清预留），用完当日不再发送', scale: 1, group: 'limits' },
  { key: 'minWalletEth', label: '热钱包余额下限', unit: 'ETH', hint: '热钱包余额低于它即自动停实盘', scale: 1, group: 'limits' },
  { key: 'maxConsecutiveReverts', label: '连续回滚熔断笔数', unit: '笔', hint: '连续这么多笔上链回滚后自动停实盘', scale: 1, group: 'limits' },
  { key: 'maxGasLimit', label: '单笔 gas 上限', unit: 'gas', hint: '估算 gas 的 1.3 倍超过它的环路不发送（主网多跳建议 600k–1.2M）', scale: 1, group: 'limits' },
  { key: 'maxNotionalUsd', label: '单笔名义上限', unit: '美元', hint: '闪电贷/闪电兑换第一跳输入上限（本金来自 Morpho/Balancer/池子，不占钱包资金）', scale: 1, group: 'limits' },
  { key: 'maxControlDisconnectSec', label: '主控失联停机阈值', unit: '秒', hint: '填 0 表示关闭死手开关（主平台重启/升级时远端节点自主续航）；或填 60–3600 秒，断连超时后自动降回观察模式', scale: 1, group: 'limits' },
  { key: 'minEdgeBps', label: '粗筛毛收益门槛', unit: '基点', hint: '按现货价算的环路毛收益超过它才去链上模拟', scale: 1, group: 'discovery' },
  { key: 'minDepthUsd', label: '池子最小深度', unit: '美元', hint: '两侧储备折合美元低于它的池子不参与枚举', scale: 1, group: 'discovery' },
  { key: 'maxSimulationsPerBlock', label: '每区块模拟条数', unit: '条', hint: '每个 12 秒主网块最多模拟的环路数（自建 Reth 节点可设高些）', scale: 1, group: 'discovery' },
  { key: 'mevShareRefundPct', label: 'MEV-Share 返还比例', unit: '%', hint: '同块反跑给原交易发送者的利润返还比例（0–90%，越高越容易中标）', scale: 1, group: 'orderflow' },
];

export const BOOLEAN_SETTING_FIELDS: readonly { key: BooleanSettingKey; label: string; hint: string }[] = [
  { key: 'mevShareEnabled', label: '启用 MEV-Share 同块反跑', hint: '连接 Flashbots MEV-Share SSE 流，仅做严格 2-tx 反跑（绝不抢跑或夹击）' },
  { key: 'mempoolBackrunEnabled', label: '启用本地 Mempool 反跑', hint: '仅在节点配了本地 IPC / WS 订阅 newPendingTransactions 时生效，本地模拟后发 2-tx 私有 Bundle' },
  { key: 'longTailDiscoveryEnabled', label: '启用长尾新池实时发现', hint: '监听建池事件并做防蜜罐双向回环检验，自动纳入非 Hook 新池（实验特性，默认关闭）' },
];

export const SETTING_GROUPS: readonly { id: SettingField['group']; label: string }[] = [
  { id: 'profit', label: '利润门槛与 PBS 出价' },
  { id: 'limits', label: '额度与熔断保护' },
  { id: 'discovery', label: '路径发现与模拟' },
  { id: 'orderflow', label: '二期订单流与长尾策略' },
];

export type SettingsForm = Record<NumericSettingKey, string> & Record<BooleanSettingKey, boolean> & {
  submitMode: EthSubmitMode;
  builderEndpointsText: string;
};

/** 去掉浮点乘法的尾差（0.7 × 100 = 70）。 */
const tidy = (value: number): string => String(Number(value.toPrecision(12)));

export function normalizeBuilderLines(text: string): string[] {
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const raw of text.split(/[\r\n,]+/)) {
    const trimmed = raw.trim().replace(/\/+$/, '');
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) { seen.add(key); deduped.push(trimmed); }
  }
  return deduped;
}

export function hasBuilderEndpoint(text: string, url: string): boolean {
  const target = url.trim().replace(/\/+$/, '').toLowerCase();
  return normalizeBuilderLines(text).some(item => item.toLowerCase() === target);
}

export function toggleBuilderEndpoint(text: string, url: string, enabled: boolean): string {
  const target = url.trim().replace(/\/+$/, '');
  const list = normalizeBuilderLines(text);
  const filtered = list.filter(item => item.toLowerCase() !== target.toLowerCase());
  if (enabled) filtered.push(target);
  return filtered.join('\n');
}

export function settingsForm(settings: Settings): SettingsForm {
  const base: Record<string, unknown> = {
    submitMode: settings.submitMode,
    builderEndpointsText: settings.builderEndpoints.join('\n'),
    mevShareEnabled: settings.mevShareEnabled,
    mempoolBackrunEnabled: settings.mempoolBackrunEnabled,
    longTailDiscoveryEnabled: settings.longTailDiscoveryEnabled,
  };
  for (const field of SETTING_FIELDS) {
    base[field.key] = tidy(settings[field.key] * field.scale);
  }
  return base as SettingsForm;
}

const PURE_HTTPS_ORIGIN = /^https:\/\/[^/?#@\s]+$/i;

/** 表单转成请求体；有填错的项时给出第一处的说明。完整范围由服务端校验。 */
export function settingsRequest(form: SettingsForm): { ok: true; body: { settings: Settings } } | { ok: false; message: string } {
  const settings = {} as Record<string, unknown>;
  for (const field of SETTING_FIELDS) {
    const text = form[field.key].trim();
    const value = Number(text);
    if (!/^\d+(\.\d+)?$/.test(text) || !Number.isFinite(value)) return { ok: false, message: `${field.label}须为不带符号的数字` };
    settings[field.key] = Number((value / field.scale).toPrecision(12));
  }
  if (!['bundle', 'private_tx', 'public_rpc'].includes(form.submitMode)) {
    return { ok: false, message: '提交通道无效' };
  }
  settings.submitMode = form.submitMode;
  const builders = normalizeBuilderLines(form.builderEndpointsText);
  if (builders.length > 12) return { ok: false, message: 'Builder 端点最多填写 12 个' };
  for (const url of builders) {
    if (!PURE_HTTPS_ORIGIN.test(url)) return { ok: false, message: 'Builder 端点须为纯净 https://<host>（不含路径凭据与查询参数）' };
  }
  if ((form.submitMode === 'bundle' || form.submitMode === 'private_tx') && builders.length === 0) {
    return { ok: false, message: '私有发单模式下至少保留 1 个 Builder 端点' };
  }
  settings.builderEndpoints = builders;
  settings.mevShareEnabled = Boolean(form.mevShareEnabled);
  settings.mempoolBackrunEnabled = Boolean(form.mempoolBackrunEnabled);
  settings.longTailDiscoveryEnabled = Boolean(form.longTailDiscoveryEnabled);
  return { ok: true, body: { settings: settings as unknown as Settings } };
}

export function settingsChanged(form: SettingsForm, settings: Settings): boolean {
  const saved = settingsForm(settings);
  if (form.submitMode !== saved.submitMode) return true;
  if (form.mevShareEnabled !== saved.mevShareEnabled) return true;
  if (form.mempoolBackrunEnabled !== saved.mempoolBackrunEnabled) return true;
  if (form.longTailDiscoveryEnabled !== saved.longTailDiscoveryEnabled) return true;
  if (normalizeBuilderLines(form.builderEndpointsText).join('\n') !== normalizeBuilderLines(saved.builderEndpointsText).join('\n')) return true;
  return SETTING_FIELDS.some(field => form[field.key].trim() !== saved[field.key]);
}

const settingsKey = (settings: Settings): string => JSON.stringify([
  ...SETTING_FIELDS.map(field => settings[field.key]),
  settings.submitMode,
  settings.builderEndpoints,
  settings.mevShareEnabled,
  settings.mempoolBackrunEnabled,
  settings.longTailDiscoveryEnabled,
]);

export interface SettingsSyncState {
  form: SettingsForm;
  baseline: Settings;
  lastServerJson: string;
  pendingSavedJson: string | null;
  touched: boolean;
}

export function initSettingsSync(server: Settings): SettingsSyncState {
  return { form: settingsForm(server), baseline: server, lastServerJson: settingsKey(server), pendingSavedJson: null, touched: false };
}

export function editSettingsSync<K extends keyof SettingsForm>(state: SettingsSyncState, key: K, value: SettingsForm[K]): SettingsSyncState {
  const form = { ...state.form, [key]: value };
  return { ...state, form, touched: settingsChanged(form, state.baseline) };
}

export function commitSettingsSave(state: SettingsSyncState, submitted: Settings): SettingsSyncState {
  const savedJson = settingsKey(submitted);
  return {
    form: settingsForm(submitted),
    baseline: submitted,
    lastServerJson: state.lastServerJson,
    pendingSavedJson: state.lastServerJson === savedJson ? null : savedJson,
    touched: false,
  };
}

export function receiveServerSettings(state: SettingsSyncState, server: Settings): SettingsSyncState {
  const serverJson = settingsKey(server);
  if (state.pendingSavedJson !== null && serverJson === state.pendingSavedJson) {
    return { ...state, baseline: server, lastServerJson: serverJson, pendingSavedJson: null, touched: settingsChanged(state.form, server) };
  }
  if (state.touched) {
    if (serverJson === state.lastServerJson) return state;
    return { ...state, lastServerJson: serverJson, pendingSavedJson: null };
  }
  if (state.pendingSavedJson !== null && serverJson === state.lastServerJson) return state;
  if (serverJson === state.lastServerJson && settingsKey(state.baseline) === serverJson) return state;
  return { form: settingsForm(server), baseline: server, lastServerJson: serverJson, pendingSavedJson: null, touched: false };
}

export function revertSettingsSync(state: SettingsSyncState, server: Settings): SettingsSyncState {
  if (state.pendingSavedJson !== null) {
    return { ...state, form: settingsForm(state.baseline), touched: false };
  }
  return { form: settingsForm(server), baseline: server, lastServerJson: settingsKey(server), pendingSavedJson: null, touched: false };
}

/** 确认弹窗期间核验状态、身份与全量风控/二期参数是否发生任何变化。 */
export function startSnapshotUnchanged(seen: MevStateView, latest: MevStateView): boolean {
  return latest.chainId === seen.chainId
    && latest.operator === seen.operator
    && latest.executor === seen.executor
    && latest.owner === seen.owner
    && (latest.fault ?? null) === (seen.fault ?? null)
    && (latest.haltReason ?? null) === (seen.haltReason ?? null)
    && latest.worker.mode === seen.worker.mode
    && latest.worker.workerId === seen.worker.workerId
    && latest.worker.urlHost === seen.worker.urlHost
    && latest.worker.instanceId === seen.worker.instanceId
    && settingsKey(latest.settings) === settingsKey(seen.settings);
}

export interface TodayProfitSummary {
  totalUsd: number | null;
  value: string;
  tone: 'up' | '';
  missingSymbols: string[];
  missingNote: string | null;
}

/** 汇总今日归 owner 净利（L228）：全缺价显 —，部分缺价明确标注不静默当 0 累加。 */
export function summarizeTodayProfits(profits: MevStateView['today']['profits']): TodayProfitSummary {
  if (!profits.length) {
    return { totalUsd: null, value: '—', tone: '', missingSymbols: [], missingNote: null };
  }
  let sum = 0;
  let priced = 0;
  const missingSymbols: string[] = [];
  for (const item of profits) {
    if (typeof item.usd === 'number' && Number.isFinite(item.usd)) {
      sum += item.usd;
      priced++;
    } else {
      missingSymbols.push(item.symbol);
    }
  }
  if (priced === 0) {
    return {
      totalUsd: null,
      value: '—',
      tone: '',
      missingSymbols,
      missingNote: `缺价暂无法折算美元（${missingSymbols.join('、')}）`,
    };
  }
  if (missingSymbols.length > 0) {
    return {
      totalUsd: sum,
      value: `${usd(sum)}（部分）`,
      tone: sum > 0 ? 'up' : '',
      missingSymbols,
      missingNote: `部分资产缺价未计入（${missingSymbols.join('、')}）`,
    };
  }
  return {
    totalUsd: sum,
    value: usd(sum),
    tone: sum > 0 ? 'up' : '',
    missingSymbols: [],
    missingNote: null,
  };
}

/** 现在能不能开始实盘；不能时给出原因（服务端和远端 Worker 还会再核对一遍）。 */
export function startBlocker(view: MevStateView): string | null {
  if (view.worker?.status === 'incompatible') return '远端 Worker 协议版本不兼容，请先升级主平台或节点 Worker';
  if (view.worker?.mode === 'remote' && (view.worker.status === 'offline' || view.worker.stale)) {
    return '远端以太坊节点 Worker 离线或状态已过期，恢复在线前不能开始实盘';
  }
  if (!view.verification.ok) return view.verification.reason ?? '合约核对未通过';
  if (!view.head || !view.wallet) return '还没有读到链上状态';
  if (view.lagging) return '节点的最新区块落后';
  if (view.wallet.eth < view.settings.minWalletEth) return `热钱包余额 ${eth(view.wallet.eth)} 低于下限 ${view.settings.minWalletEth} ETH`;
  return null;
}

/** 开始实盘前给用户核对的内容。 */
export function startConfirmText(view: MevStateView): string {
  const workerLine = view.worker?.mode === 'remote'
    ? `执行节点：远端 Worker（${view.worker.workerId ?? view.worker.urlHost ?? '远端节点'}，热钱包仅在节点机签名）`
    : '执行节点：本机托管';
  const lines = [
    '开始实盘后，模块会用以太坊主网热钱包自动签名并发送套利交易，花费真实的 gas。',
    workerLine,
    `热钱包：${view.operator}（余额 ${eth(view.wallet?.eth)}）`,
    `执行合约：${view.executor}`,
    `利润收款（owner）：${view.owner}`,
    `提交通道：${SUBMIT_MODE_LABELS[view.settings.submitMode]}（${view.settings.builderEndpoints.length} 个 Builder，贿赂比例 ${Math.round(view.settings.bribeShare * 100)}%）`,
    `每日 gas 预算 ${view.settings.dailyGasBudgetEth} ETH，最低净利 ${view.settings.minNetUsd} 美元，连续回滚 ${view.settings.maxConsecutiveReverts} 笔熔断。`,
  ];
  if (view.fault) lines.push(`上次的故障记录将被清除：${view.fault}`);
  else if (view.haltReason) lines.push(`上次停止的原因：${view.haltReason}`);
  lines.push('确认开始？');
  return lines.join('\n');
}

// ---- 启用向导（docs/mev.md 第 6 节）----
/** 与服务端 src/mev/setup.ts 的 REDEPLOY_AFTER_MS 一致：部署交易发出这么久没上链才能加价重发。 */
export const REDEPLOY_AFTER_MS = 5 * 60_000;
export interface SetupForm { privateKey: string; owner: string; rpcUrl: string }

/** 表单到请求。只做格式检查，地址与私钥是否相同等由服务端核对；报错里不带私钥。 */
export function setupRequest(form: SetupForm): { ok: true; body: { privateKey: string; owner: string; rpcUrl?: string } } | { ok: false; message: string } {
  const key = form.privateKey.trim().replace(/^0x/i, ''), owner = form.owner.trim(), rpcUrl = form.rpcUrl.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(key)) return { ok: false, message: '私钥须为 64 位十六进制（可带 0x）。助记词不行，请从钱包里导出这个地址的私钥' };
  if (!/^0x[0-9a-fA-F]{40}$/.test(owner)) return { ok: false, message: '利润收款地址须为 0x 开头的 40 位十六进制地址' };
  if (rpcUrl && !/^https?:\/\/\S+$/i.test(rpcUrl)) return { ok: false, message: '节点地址须以 https:// 开头（本机或内网自建节点可用 http://）' };
  return { ok: true, body: { privateKey: `0x${key}`, owner, ...(rpcUrl ? { rpcUrl } : {}) } };
}

/** 页面经明文 http 打开且不是本机或 Tailscale：录入私钥前要提醒。 */
export { insecurePage } from '../page-transport.ts';

export function deployBlocker(setup: MevSetupView): string | null {
  if (!setup.wallet) return setup.rpcError ? '读不到热钱包余额' : '正在读取热钱包余额';
  if (setup.wallet.eth <= 0) return '热钱包里还没有 ETH，先转入主网 gas';
  return null;
}

export function deployConfirmText(setup: MevSetupView): string {
  return [
    setup.deploy ? '在同一个 nonce 上加价重发部署交易？' : '由以太坊主网热钱包发出部署执行合约（V2）的交易？',
    `热钱包：${setup.operator}（余额 ${eth(setup.wallet?.eth)}）`,
    `利润收款地址（合约 owner，部署后不可更改）：${setup.owner}`,
    '部署费用从热钱包以太坊主网余额里出，发出后不能撤回。请再核对一遍收款地址。',
  ].join('\n');
}

export function resetConfirmText(setup: MevSetupView): string {
  const pending = setup.deploy ? '\n部署交易已经发出、还没有结果：它之后仍可能上链并花掉这笔 gas。服务器会记下合约地址，重新录入同一把私钥与收款地址时沿用；换了收款地址则需要重新部署。' : '';
  return `移除热钱包 ${setup.operator}？\n服务器上的私钥会被删除。链上的执行合约与钱包里的余额不受影响；余额要用你自己保存的私钥取回，移除前请确认私钥另有备份。${pending}`;
}

export const MEV_REFRESH_FAILED_BLOCKER = '主平台状态刷新失败或网络离线，等待恢复后再操作';

/** 远端 Worker 或主平台离线导致不能下发写操作时的阻断原因；可写时返回 null。 */
export function mevWriteBlocker(
  worker: Pick<MevWorkerView, 'mode' | 'status' | 'stale'>,
  refreshFailed: boolean,
): string | null {
  if (refreshFailed) return MEV_REFRESH_FAILED_BLOCKER;
  if (worker.status === 'incompatible') return '远端 Worker 协议版本不兼容，请先升级主平台或节点 Worker';
  if (worker.mode === 'remote' && (worker.status === 'offline' || worker.stale)) {
    return '远端以太坊节点 Worker 离线或状态已过期，恢复在线前不能修改';
  }
  return null;
}

export function mevStartActionBlocker(view: MevStateView, refreshFailed: boolean, busy: string | null): string | null {
  if (busy === 'start') return '正在开启实盘';
  if (busy !== null) return '另一项操作进行中';
  return refreshFailed ? MEV_REFRESH_FAILED_BLOCKER : startBlocker(view);
}

export function mevStopActionBlocker(worker: Pick<MevWorkerView, 'status'>, busy: string | null): string | null {
  if (busy === 'stop') return '正在停止实盘';
  if (busy !== null) return '另一项操作进行中';
  if (worker.status === 'incompatible') return '远端 Worker 协议版本不兼容，请先升级主平台或节点 Worker';
  return null;
}

export function mevSettingsSaveBlocker(input: {
  dirty: boolean;
  busy: string | null;
  worker: Pick<MevWorkerView, 'mode' | 'status' | 'stale'>;
  refreshFailed: boolean;
}): string | null {
  if (input.busy === 'settings') return '正在保存参数';
  if (input.busy !== null) return '另一项操作进行中';
  const writeReason = mevWriteBlocker(input.worker, input.refreshFailed);
  if (writeReason) return writeReason;
  if (!input.dirty) return '尚未修改参数';
  return null;
}

export function mevTokenAddBlocker(input: {
  address: string;
  busy: string | null;
  worker: Pick<MevWorkerView, 'mode' | 'status' | 'stale'>;
  refreshFailed: boolean;
}): string | null {
  if (input.busy === 'token:add') return '正在加入白名单';
  if (input.busy !== null) return '另一项操作进行中';
  const writeReason = mevWriteBlocker(input.worker, input.refreshFailed);
  if (writeReason) return writeReason;
  const trimmed = input.address.trim();
  if (!trimmed) return '请先输入 0x 开头的 40 位十六进制代币地址';
  if (!/^0x[0-9a-fA-F]{40}$/.test(trimmed)) return '代币地址须为 0x 开头的 40 位十六进制地址';
  return null;
}

export function mevDeployActionBlocker(setup: MevSetupView, refreshFailed: boolean, busy: string | null): string | null {
  if (busy === 'deploy') return '正在提交部署请求';
  if (busy !== null) return '另一项操作进行中';
  return refreshFailed ? MEV_REFRESH_FAILED_BLOCKER : deployBlocker(setup);
}
