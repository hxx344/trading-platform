// MEV 套利页不依赖 DOM 的部分（web/src/mev/mev-form.ts）：以太坊主网 PBS、二期开关、远端 Worker 状态门槛、风控表单往返与同步状态机。
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, parseSettings } from '../../src/mev/risk.ts';
import {
  BOOLEAN_SETTING_FIELDS, DEFAULT_ETH_BUILDERS, MEV_TABS, OPTIONAL_ETH_BUILDERS, SETTING_FIELDS, SETTING_GROUPS,
  TX_STATUS_LABELS, age, bps, compactUsd, commitSettingsSave, editSettingsSync, eth, explorerAddress, explorerTx,
  feePercent, hasBuilderEndpoint, initSettingsSync, mevDeployActionBlocker, mevHref, mevSettingsSaveBlocker,
  mevStartActionBlocker, mevStopActionBlocker, mevTokenAddBlocker, mevWriteBlocker, outcomeTone, receiveServerSettings,
  revertSettingsSync, settingsChanged, settingsForm, settingsRequest, shortAddress, startBlocker, startConfirmText,
  startSnapshotUnchanged, summarizeTodayProfits, toggleBuilderEndpoint, tokenAmount, txTone, usd, REDEPLOY_AFTER_MS,
  deployBlocker, deployConfirmText, insecurePage, resetConfirmText, setupRequest,
} from '../src/mev/mev-form.ts';
import { DEFAULT_ETH_BUILDERS as SERVER_DEFAULT_ETH_BUILDERS, OPTIONAL_ETH_BUILDERS as SERVER_OPTIONAL_ETH_BUILDERS } from '../../src/eth/endpoints.ts';
import { REDEPLOY_AFTER_MS as SERVER_REDEPLOY_AFTER_MS } from '../../src/mev/setup.ts';
import {
  DEFAULT_GUIDE_PARAMS, NODE_HARDWARE_BASELINE, initialGuideParams, isPrivateControlHost, mainLinkCommand,
  opsCommands, rethStartCommand, shellArg, splitHostPort, workerControlUrl, workerInstallCommand,
} from '../src/mev/mev-deploy-guide.ts';
import { parseRoute } from '../src/route-parse.ts';

const OPERATOR = '0x00000000000000000000000000000000000000a1';
const EXECUTOR = '0x00000000000000000000000000000000004d4556';
const OWNER = '0x000000000000000000000000000000000000b0b0';
const view = (patch = {}) => ({
  operator: OPERATOR,
  executor: EXECUTOR,
  owner: OWNER,
  verification: { ok: true, reason: null, checkedAt: 1 },
  head: { number: 22_000_000, ageSec: 3, baseFeeGwei: 1.5 },
  lagging: false,
  wallet: { eth: 0.2, nonce: 3 },
  worker: {
    mode: 'local',
    workerId: null,
    status: 'online',
    urlHost: null,
    protocolVersion: 1,
    instanceId: null,
    transport: 'http',
    wsConnected: false,
    logsSubscribed: false,
    pendingTxSubscribed: false,
    mevShare: { enabled: false, connected: false, hintsMatched: 0, backrunsSubmitted: 0, lastError: null },
    mempool: { enabled: false, active: false, seenTxs: 0, simulated: 0, submitted: 0 },
    discovery: { enabled: false, discoveredPools: 0, rejectedHoneypots: 0 },
    lastHeartbeatAt: 1,
    stale: false,
    error: null,
  },
  settings: DEFAULT_SETTINGS,
  fault: null,
  haltReason: null,
  ...patch,
});

test('每个页签的地址都能解析回这个页签，区块浏览器指向以太坊主网 Etherscan', () => {
  for (const { id } of MEV_TABS) assert.deepEqual(parseRoute(mevHref(id)), { page: 'mev', tab: id });
  assert.equal(mevHref('overview'), '#/mev');
  assert.notEqual(parseRoute('#/mev/other').page, 'mev');
  assert.notEqual(parseRoute('#/mevx').page, 'mev');
  assert.equal(explorerTx('0xabc'), 'https://etherscan.io/tx/0xabc');
  assert.equal(explorerAddress(EXECUTOR), `https://etherscan.io/address/${EXECUTOR}`);
});

test('参数表单覆盖全部以太坊 PBS 与二期字段，默认值往返不变，服务端接受页面生成的请求', () => {
  const allKeys = [
    ...SETTING_FIELDS.map(field => field.key),
    ...BOOLEAN_SETTING_FIELDS.map(field => field.key),
    'submitMode',
    'builderEndpoints',
  ].sort();
  assert.deepEqual(allKeys, Object.keys(DEFAULT_SETTINGS).sort());
  for (const field of SETTING_FIELDS) assert.ok(SETTING_GROUPS.some(group => group.id === field.group), field.key);

  const form = settingsForm(DEFAULT_SETTINGS);
  for (const field of SETTING_FIELDS) assert.match(form[field.key], /^\d+(\.\d+)?$/, field.key);
  assert.equal(form.bribeShare, String(Number((DEFAULT_SETTINGS.bribeShare * 100).toPrecision(12))), '贿赂比例按百分数显示');
  assert.equal(form.submitMode, 'bundle');
  assert.equal(hasBuilderEndpoint(form.builderEndpointsText, DEFAULT_ETH_BUILDERS[0]), true);

  const request = settingsRequest(form);
  assert.ok(request.ok);
  assert.deepEqual(request.body.settings, DEFAULT_SETTINGS);
  assert.deepEqual(parseSettings(request.body.settings), DEFAULT_SETTINGS);
  assert.equal(settingsChanged(form, DEFAULT_SETTINGS), false);
  assert.equal(settingsChanged({ ...form, minNetUsd: ` ${form.minNetUsd} ` }, DEFAULT_SETTINGS), false);
  assert.equal(settingsChanged({ ...form, minNetUsd: '9' }, DEFAULT_SETTINGS), true);
  assert.equal(settingsChanged({ ...form, mevShareEnabled: true }, DEFAULT_SETTINGS), true);

  // 勾选可选 Builder（Quasar）与切换布尔开关
  const quasar = OPTIONAL_ETH_BUILDERS[0].url;
  const withQuasar = toggleBuilderEndpoint(form.builderEndpointsText, quasar, true);
  assert.equal(hasBuilderEndpoint(withQuasar, quasar), true);
  const changed = settingsRequest({ ...form, bribeShare: '75', minNetUsd: '4.5', mevShareEnabled: true, builderEndpointsText: withQuasar });
  assert.ok(changed.ok);
  assert.equal(changed.body.settings.bribeShare, 0.75);
  assert.equal(changed.body.settings.minNetUsd, 4.5);
  assert.equal(changed.body.settings.mevShareEnabled, true);
  assert.ok(changed.body.settings.builderEndpoints.includes(quasar));
  assert.deepEqual(parseSettings(changed.body.settings), changed.body.settings);

  // 提示文案中的数值范围必须与后端 src/mev/risk.ts 校验边界一致
  const hintOf = key => SETTING_FIELDS.find(f => f.key === key)?.hint ?? '';
  assert.match(hintOf('bundleBlockSpan'), /1–3 块/);
  assert.match(hintOf('maxControlDisconnectSec'), /0 表示关闭.*60–3600 秒/);
  assert.match(hintOf('mevShareRefundPct'), /0–90%/);
});

test('参数表单拒绝非数字、不合法 Builder 端点与私有模式空 Builder 列表', () => {
  const form = settingsForm(DEFAULT_SETTINGS);
  for (const bad of ['', '-1', '1e3', 'abc', '1.', '.5', '+2', '1,000']) {
    assert.deepEqual(settingsRequest({ ...form, minNetUsd: bad }), { ok: false, message: '最低净利须为不带符号的数字' }, bad);
  }
  assert.equal(settingsRequest({ ...form, submitMode: 'bundle', builderEndpointsText: '' }).ok, false);
  assert.equal(settingsRequest({ ...form, submitMode: 'public_rpc', builderEndpointsText: '' }).ok, true);
  assert.equal(settingsRequest({ ...form, builderEndpointsText: 'http://rpc.titanbuilder.xyz' }).ok, false);
  assert.equal(settingsRequest({ ...form, builderEndpointsText: 'https://rpc.titanbuilder.xyz?k=1' }).ok, false);
});

test('开始实盘门槛：远端离线/陈旧/不兼容、核对未过、区块落后、余额不足时全部拦截', () => {
  assert.equal(startBlocker(view()), null);
  assert.match(startBlocker(view({ worker: { ...view().worker, mode: 'remote', status: 'offline', stale: true } })), /远端.*离线/);
  assert.match(startBlocker(view({ worker: { ...view().worker, mode: 'remote', status: 'incompatible', stale: false } })), /协议版本不兼容/);
  assert.equal(startBlocker(view({ verification: { ok: false, reason: '执行合约的链上代码与本仓库的产物不一致', checkedAt: 1 } })), '执行合约的链上代码与本仓库的产物不一致');
  assert.equal(startBlocker(view({ verification: { ok: false, reason: null, checkedAt: 1 } })), '合约核对未通过');
  assert.equal(startBlocker(view({ head: null })), '还没有读到链上状态');
  assert.equal(startBlocker(view({ wallet: null })), '还没有读到链上状态');
  assert.equal(startBlocker(view({ lagging: true })), '节点的最新区块落后');
  assert.match(startBlocker(view({ wallet: { eth: DEFAULT_SETTINGS.minWalletEth / 2, nonce: 0 } })), /^热钱包余额 .* ETH 低于下限 /);
});

test('确认文案带以太坊主网、提交通道、贿赂比例、远端节点信息与故障记录', () => {
  const text = startConfirmText(view({ worker: { ...view().worker, mode: 'remote', workerId: 'hetzner-1', urlHost: '100.64.0.9' } }));
  for (const part of ['以太坊主网', '远端 Worker', 'hetzner-1', OPERATOR, EXECUTOR, OWNER, 'PBS 私有 Bundle', '贿赂比例 70%', `每日 gas 预算 ${DEFAULT_SETTINGS.dailyGasBudgetEth} ETH`]) {
    assert.ok(text.includes(part), part);
  }
  assert.ok(text.endsWith('确认开始？'));
  assert.ok(startConfirmText(view({ fault: 'nonce 被外部交易占用', haltReason: '连续回滚' })).includes('上次的故障记录将被清除：nonce 被外部交易占用'));
  assert.ok(startConfirmText(view({ haltReason: '连续 3 笔上链回滚' })).includes('上次停止的原因：连续 3 笔上链回滚'));
});

test('读数格式与状态标签', () => {
  assert.equal(usd(1234.5), '$1,234.50');
  assert.equal(usd(-0.126), '-$0.13');
  assert.equal(usd(null), '—');
  assert.deepEqual([compactUsd(950), compactUsd(12_340), compactUsd(4_500_000), compactUsd(2.5e9), compactUsd(undefined)], ['$950', '$12.3k', '$4.50M', '$2.50B', '—']);
  assert.equal(eth(0.0123456789), '0.012346 ETH');
  assert.equal(bps(12.345), '12.35');
  assert.deepEqual([feePercent(500), feePercent(3000), feePercent(85)], ['0.05%', '0.30%', '0.0085%']);
  assert.equal(tokenAmount('1.230000000000000000', 'WETH'), '1.23 WETH');
  assert.equal(shortAddress(EXECUTOR), '0x0000…4556');
  const now = 1_800_000_000_000;
  assert.deepEqual([age(null, now), age(now - 30_000, now), age(now - 600_000, now)], ['—', '30 秒前', '10 分钟前']);
  for (const status of ['recorded', 'sent', 'unknown', 'expired', 'success', 'reverted', 'replaced', 'lost']) assert.ok(TX_STATUS_LABELS[status], status);
  assert.deepEqual(['success', 'reverted', 'lost', 'unknown', 'expired', 'replaced', 'sent', 'recorded'].map(status => txTone(status)), ['ok', 'bad', 'bad', 'warn', 'warn', '', 'info', 'info']);
  assert.deepEqual(['sent', 'blocked', 'observed', 'thin'].map(outcome => outcomeTone(outcome)), ['ok', 'warn', 'info', '']);
});

test('启用向导与部署确认', () => {
  const key = 'ab'.repeat(32);
  assert.deepEqual(setupRequest({ privateKey: ` ${key} `, owner: ` ${OWNER} `, rpcUrl: '' }), { ok: true, body: { privateKey: `0x${key}`, owner: OWNER } });
  assert.equal(setupRequest({ privateKey: 'bad', owner: OWNER, rpcUrl: '' }).ok, false);
  assert.equal(insecurePage({ protocol: 'https:', hostname: 'tp.example' }), false);
  assert.equal(insecurePage({ protocol: 'http:', hostname: '203.0.113.7' }), true);
  const setup = (patch = {}) => ({ stage: 'wallet', managed: false, operator: OPERATOR, owner: OWNER, rpcHost: 'ethereum-rpc.publicnode.com', defaultRpc: true, wallet: { eth: 0.12, nonce: 0, checkedAt: 1 }, rpcError: null, deploy: null, error: null, checkedAt: 2, ...patch });
  assert.equal(deployBlocker(setup()), null);
  assert.match(deployBlocker(setup({ wallet: { eth: 0, nonce: 0, checkedAt: 1 } })), /先转入主网 gas/);
  assert.ok(deployConfirmText(setup()).includes('以太坊主网'));
  assert.ok(resetConfirmText(setup()).includes(OPERATOR));
  assert.equal(REDEPLOY_AFTER_MS, SERVER_REDEPLOY_AFTER_MS);
});

test('设置同步状态机：编辑中服务端变更、保存后刷新在途与撤销均不回滚到陈旧值', () => {
  const s0 = DEFAULT_SETTINGS;
  const s1 = { ...s0, minNetUsd: 4.5 };
  const s2 = { ...s0, minNetUsd: 6, mevShareEnabled: true };

  let state = initSettingsSync(s0);
  state = editSettingsSync(state, 'minNetUsd', '6');
  state = editSettingsSync(state, 'mevShareEnabled', true);
  state = receiveServerSettings(state, s1);
  assert.equal(state.form.minNetUsd, '6');
  assert.equal(state.form.mevShareEnabled, true);
  state = commitSettingsSave(state, s2);
  assert.equal(settingsChanged(state.form, state.baseline), false);
  state = receiveServerSettings(state, s1);
  assert.equal(state.form.minNetUsd, '6', '已提交值不被陈旧轮询盖回');
  state = receiveServerSettings(state, s2);
  assert.equal(state.pendingSavedJson, null);

  let edited = editSettingsSync(state, 'minNetUsd', '9');
  assert.equal(settingsChanged(edited.form, edited.baseline), true);
  edited = revertSettingsSync(edited, s2);
  assert.equal(edited.form.minNetUsd, '6');
  assert.equal(edited.touched, false);
});

test('部署指南命令生成器：IPC 与外部 RPC 模式、私网/公网协议判定、可选参数与 Shell 安全转义', () => {
  assert.equal(NODE_HARDWARE_BASELINE.length, 4);
  assert.equal(isPrivateControlHost('100.64.0.9'), true);
  assert.equal(isPrivateControlHost('100.127.255.254'), true);
  assert.equal(isPrivateControlHost('100.128.0.1'), false);
  assert.equal(isPrivateControlHost('mev.example.com'), false);
  assert.deepEqual(splitHostPort('100.64.0.9:4735'), { host: '100.64.0.9', port: '4735' });
  assert.deepEqual(splitHostPort('[fd7a:115c:a1e0::1]:4735'), { host: 'fd7a:115c:a1e0::1', port: '4735' });

  const prefilled = initialGuideParams({
    stage: 'ready', managed: true, remote: true, workerId: 'hetzner-reth-01',
    operator: OPERATOR, owner: OWNER, rpcHost: '127.0.0.1:8545', defaultRpc: false,
    wallet: null, rpcError: null, deploy: null, error: null, checkedAt: 1,
  }, { ...view().worker, mode: 'remote', workerId: 'hetzner-reth-01', urlHost: '100.64.0.9:4735' });
  assert.equal(prefilled.workerHost, '100.64.0.9');
  assert.equal(prefilled.workerPort, '4735');
  assert.equal(prefilled.workerId, 'hetzner-reth-01');
  assert.equal(prefilled.owner, OWNER);

  // IPC 模式（未填 executor 时省略 --executor，以便接入后在页面部署）
  const ipcCmd = workerInstallCommand(prefilled);
  assert.match(ipcCmd, /--listen 100\.64\.0\.9:4735/);
  assert.match(ipcCmd, /--ipc-path \/var\/lib\/reth\/reth\.ipc/);
  assert.match(ipcCmd, /--reth-group reth/);
  assert.ok(!ipcCmd.includes('--executor'), '未填合约地址时省略 --executor');
  assert.equal(workerControlUrl(prefilled), 'http://100.64.0.9:4735');
  assert.match(mainLinkCommand(prefilled), /--set-mev-remote --mev-worker-url http:\/\/100\.64\.0\.9:4735 --mev-worker-id hetzner-reth-01/);
  assert.match(rethStartCommand(prefilled), /reth node --chain mainnet --minimal/);

  // 外部 RPC 过渡模式 + 公网域名（强制 https://）+ 已有 executor + 换行/特殊字符转义
  const rpcParams = {
    ...DEFAULT_GUIDE_PARAMS,
    transport: 'rpc',
    workerHost: 'mev.example.com',
    workerPort: '8443',
    workerId: "node '1'\nrm -rf /",
    owner: OWNER,
    executor: EXECUTOR,
    rpcUrl: 'https://eth-mainnet.example.com/v2/key',
    wsUrl: '',
  };
  assert.equal(workerControlUrl(rpcParams), 'https://mev.example.com:8443');
  const rpcCmd = workerInstallCommand(rpcParams);
  assert.ok(!rpcCmd.includes('--ipc-path'));
  assert.ok(rpcCmd.includes(`--executor ${EXECUTOR}`));
  assert.ok(rpcCmd.includes(`--worker-id ${shellArg(rpcParams.workerId)}`));
  assert.ok(!rpcCmd.includes('\nrm -rf /'), '严禁通过换行符注入额外 Shell 命令');
  const ops = opsCommands(rpcParams);
  for (const command of [ops.upgrade, ipcCmd, rpcCmd, mainLinkCommand(prefilled)]) {
    assert.match(command, /bootstrap\.sh\) && .*sha256sum.*[a-f0-9]{64}  -' \] && bash -c "\$b" -- install(?:-mev-worker)?\.sh/);
  }
  assert.match(ops.rotateToken, /--control-token-stdin/);
  assert.match(ops.forkCheck, /mev-fork-check\.ts --rpc https:\/\/eth-mainnet\.example\.com\/v2\/key/);
  assert.match(ops.unbindAndUninstall, /--unset-mev/);
  assert.match(ops.unbindAndUninstall, /--uninstall/);
});

test('P1-17 startSnapshotUnchanged 全字段比对：任一风控、钱包、远端 Worker 实例或故障变化均判定变更', () => {
  const base = view({ chainId: 1 });
  assert.equal(startSnapshotUnchanged(base, view({ chainId: 1, head: { number: 22_000_005, ageSec: 1, baseFeeGwei: 3 }, wallet: { eth: 0.25, nonce: 4 } })), true, '仅区块头或钱包余额刷新不应误判变更');
  const settingMutations = [
    { maxNotionalUsd: base.settings.maxNotionalUsd + 100 },
    { minWalletEth: base.settings.minWalletEth + 0.01 },
    { maxGasLimit: base.settings.maxGasLimit + 10_000 },
    { minProfitRatio: base.settings.minProfitRatio + 0.01 },
    { bundleBlockSpan: base.settings.bundleBlockSpan === 1 ? 2 : 1 },
    { builderEndpoints: [...base.settings.builderEndpoints, OPTIONAL_ETH_BUILDERS[0].url] },
    { mevShareEnabled: !base.settings.mevShareEnabled },
    { mempoolBackrunEnabled: !base.settings.mempoolBackrunEnabled },
    { longTailDiscoveryEnabled: !base.settings.longTailDiscoveryEnabled },
  ];
  for (const patch of settingMutations) {
    assert.equal(startSnapshotUnchanged(base, view({ chainId: 1, settings: { ...base.settings, ...patch } })), false, JSON.stringify(patch));
  }
  assert.equal(startSnapshotUnchanged(base, view({ chainId: 1, operator: OWNER })), false, '热钱包变更必须拦截');
  assert.equal(startSnapshotUnchanged(base, view({ chainId: 1, executor: OWNER })), false, '执行合约变更必须拦截');
  assert.equal(startSnapshotUnchanged(base, view({ chainId: 1, owner: OPERATOR })), false, '收款地址变更必须拦截');
  assert.equal(startSnapshotUnchanged(base, view({ chainId: 1, fault: '新故障' })), false);
  assert.equal(startSnapshotUnchanged(base, view({ chainId: 1, haltReason: '新停机原因' })), false);
  assert.equal(startSnapshotUnchanged(base, view({ chainId: 1, worker: { ...base.worker, mode: 'remote' } })), false);
  assert.equal(startSnapshotUnchanged(base, view({ chainId: 1, worker: { ...base.worker, workerId: 'node-2' } })), false);
  assert.equal(startSnapshotUnchanged(base, view({ chainId: 1, worker: { ...base.worker, urlHost: '100.64.0.9' } })), false);
  assert.equal(startSnapshotUnchanged(base, view({ chainId: 1, worker: { ...base.worker, instanceId: 'inst-2' } })), false);
});

test('P1-18 summarizeTodayProfits 区分空利润、全缺价（显 — 非 $0.00）与部分缺价明确标注', () => {
  assert.deepEqual(summarizeTodayProfits([]), {
    totalUsd: null, value: '—', tone: '', missingSymbols: [], missingNote: null,
  });

  const allMissing = summarizeTodayProfits([
    { token: '0x1', symbol: 'AAA', amount: '10', usd: null },
    { token: '0x2', symbol: 'BBB', amount: '5', usd: null },
  ]);
  assert.equal(allMissing.totalUsd, null);
  assert.equal(allMissing.value, '—', '全部缺价严禁显示 $0.00');
  assert.equal(allMissing.tone, '');
  assert.deepEqual(allMissing.missingSymbols, ['AAA', 'BBB']);
  assert.match(allMissing.missingNote ?? '', /缺价.*AAA.*BBB/);

  const partial = summarizeTodayProfits([
    { token: '0x1', symbol: 'WETH', amount: '0.01', usd: 34.5 },
    { token: '0x2', symbol: 'NEW', amount: '12', usd: null },
  ]);
  assert.equal(partial.totalUsd, 34.5);
  assert.equal(partial.value, '$34.50（部分）');
  assert.equal(partial.tone, 'up');
  assert.deepEqual(partial.missingSymbols, ['NEW']);
  assert.match(partial.missingNote ?? '', /部分资产缺价未计入.*NEW/);

  const full = summarizeTodayProfits([
    { token: '0x1', symbol: 'WETH', amount: '0.01', usd: 34.5 },
    { token: '0x2', symbol: 'USDC', amount: '10', usd: 10 },
  ]);
  assert.equal(full.totalUsd, 44.5);
  assert.equal(full.value, '$44.50');
  assert.equal(full.tone, 'up');
  assert.equal(full.missingNote, null);
});

test('P3-4 契约守门：前端 MEV 默认与可选 Builder 端点清单与后端 src/eth/endpoints.ts 严格一致', () => {
  assert.deepEqual(DEFAULT_ETH_BUILDERS, SERVER_DEFAULT_ETH_BUILDERS);
  assert.deepEqual(OPTIONAL_ETH_BUILDERS, SERVER_OPTIONAL_ETH_BUILDERS);
});

test('P2-15 MEV 禁用按钮动态阻断原因：可用时返回 null，禁用时给出具体原因', () => {
  const ready = view();
  assert.equal(mevWriteBlocker(ready.worker, false), null);
  assert.match(mevWriteBlocker(ready.worker, true) ?? '', /刷新失败|离线/);
  assert.match(mevWriteBlocker({ ...ready.worker, status: 'incompatible' }, false) ?? '', /协议版本不兼容/);
  assert.match(mevWriteBlocker({ ...ready.worker, mode: 'remote', status: 'offline' }, false) ?? '', /离线|已过期/);
  assert.match(mevWriteBlocker({ ...ready.worker, mode: 'remote', stale: true }, false) ?? '', /离线|已过期/);

  assert.equal(mevStartActionBlocker(ready, false, null), null);
  assert.equal(mevStartActionBlocker(ready, false, 'start'), '正在开启实盘');
  assert.equal(mevStartActionBlocker(ready, false, 'settings'), '另一项操作进行中');
  assert.match(mevStartActionBlocker(view({ lagging: true }), false, null) ?? '', /区块落后/);

  assert.equal(mevStopActionBlocker(ready.worker, null), null);
  assert.equal(mevStopActionBlocker(ready.worker, 'stop'), '正在停止实盘');
  assert.match(mevStopActionBlocker({ status: 'incompatible' }, null) ?? '', /协议版本不兼容/);

  assert.equal(mevSettingsSaveBlocker({ dirty: false, busy: null, worker: ready.worker, refreshFailed: false }), '尚未修改参数');
  assert.equal(mevSettingsSaveBlocker({ dirty: true, busy: null, worker: ready.worker, refreshFailed: false }), null);
  assert.equal(mevSettingsSaveBlocker({ dirty: true, busy: 'settings', worker: ready.worker, refreshFailed: false }), '正在保存参数');

  assert.match(mevTokenAddBlocker({ address: '', busy: null, worker: ready.worker, refreshFailed: false }) ?? '', /请先输入/);
  assert.match(mevTokenAddBlocker({ address: '0x123', busy: null, worker: ready.worker, refreshFailed: false }) ?? '', /40 位十六进制/);
  assert.equal(mevTokenAddBlocker({ address: OPERATOR, busy: null, worker: ready.worker, refreshFailed: false }), null);

  assert.equal(mevDeployActionBlocker({ stage: 'wallet', wallet: { eth: 0.1, nonce: 0 }, rpcError: null }, false, null), null);
  assert.equal(mevDeployActionBlocker({ stage: 'wallet', wallet: { eth: 0.1, nonce: 0 }, rpcError: null }, false, 'deploy'), '正在提交部署请求');
  assert.match(mevDeployActionBlocker({ stage: 'wallet', wallet: { eth: 0, nonce: 0 }, rpcError: null }, false, null) ?? '', /还没有 ETH/);
});
