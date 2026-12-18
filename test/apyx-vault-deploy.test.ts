// 页面一键部署金库（docs/apyx.md §14）：产物校验、构造参数编码、地址预测、在途记录与创建交易发送。
// 只用合成的假产物，不含任何真实合约字节码。
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { AbiCoder, Interface } from 'ethers/abi';
import { getCreateAddress } from 'ethers/address';
import { keccak256 } from 'ethers/crypto';
import { toUtf8Bytes } from 'ethers/utils';
import {
  APYX_CONTRACTS, COW_CONTRACTS, COW_MAINNET_DOMAIN_SEPARATOR_HEX, KYBER_DSLO_CONTRACTS, KYBER_DSLO_DOMAIN_SEPARATOR_HEX, validEthRpcUrl,
} from '../src/apyx/contracts.ts';
import { FLASH_LOOP_CONTRACTS, FLASH_LOOP_MARKETS } from '../src/apyx/flash-loop-types.ts';
import { DEFAULT_VAULT_V3_GUARD_DRAFT, parseVaultProfileJson, recommendCowVaultGuardDraft, validateVaultGuardDraft, validateWalletSetupDraft } from '../web/src/apyx-exec-form.ts';
import { DEFAULT_FLASH_LOOP_GUARD_DRAFT, parseFlashLoopProfileJson, validateFlashLoopGuardDraft } from '../web/src/apyx-flash-loop-form.ts';
import {
  AUTO_BIND_RETRY_DELAYS_MS, VAULT_DEPLOY_CONSTRUCTOR_TYPES, buildCowDeployPlan, buildDeployedProfile, buildLoopDeployPlan, checkDeployedCode,
  clearPendingVaultDeploy, formatDeployedProfileFile, generateUniqueOperatorKey, isTransientBindRpcError, operatorAddressFromPrivateKey,
  parseVaultArtifact, predictDeployAddress, probeVaultDeploy, readPendingVaultDeploy, runWithTransientBindRetry, savePendingVaultDeploy,
  stripPlanData, type PendingVaultDeploy, type VaultArtifact, type VaultDeployProbeIo,
} from '../web/src/apyx-vault-deploy.ts';
import { sendBrowserDeployTx, type Eip1193Provider } from '../web/src/eth-browser-wallet.ts';

const RUNTIME = '0x600160005260206000f3';
const OWNER = '0x1111111111111111111111111111111111111111';
const OPERATOR = '0x2222222222222222222222222222222222222222';
const ZERO = '0x0000000000000000000000000000000000000000';

function fakeArtifact(kind: 'cow' | 'loop', patch: Record<string, unknown> = {}): string {
  const types = VAULT_DEPLOY_CONSTRUCTOR_TYPES[kind];
  const iface = new Interface([`constructor(${types})`, 'function ping() view returns (uint256)']);
  return JSON.stringify({
    name: kind === 'cow' ? 'CowSignerVault' : 'MorphoLoopVault',
    abi: JSON.parse(iface.formatJson()),
    creation: `0x60aa60bb${RUNTIME.slice(2)}`,
    runtime: RUNTIME,
    runtimeCodeHash: keccak256(RUNTIME),
    immutables: [],
    ...patch,
  });
}

function loaded(kind: 'cow' | 'loop'): VaultArtifact {
  const parsed = parseVaultArtifact(fakeArtifact(kind), kind);
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error);
  return parsed.artifact;
}

function cowGuard() {
  const checked = validateVaultGuardDraft({ ...DEFAULT_VAULT_V3_GUARD_DRAFT });
  assert.ok(checked.ok);
  return checked.guardConfig;
}

function loopGuard() {
  const spec = FLASH_LOOP_MARKETS['apyusd-usdc'];
  const checked = validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT }, spec.lltv18, spec.loanDecimals);
  assert.ok(checked.ok);
  return checked.guardConfig;
}

test('编译产物校验：合法产物通过，名称、指纹、immutable、创建码与构造参数任一不符即拒绝', () => {
  const cow = loaded('cow');
  assert.equal(cow.runtimeCodeHash, keccak256(RUNTIME));
  assert.equal(cow.runtimeBytes, 10);
  assert.ok(loaded('loop'));

  const reject = (raw: string, kind: 'cow' | 'loop', re: RegExp) => {
    const r = parseVaultArtifact(raw, kind);
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.error, re);
  };
  reject(fakeArtifact('loop'), 'cow', /选错了产物文件/);
  reject(fakeArtifact('cow', { runtimeCodeHash: keccak256('0x00') }), 'cow', /runtimeCodeHash/);
  reject(fakeArtifact('cow', { immutables: [{ id: 1 }] }), 'cow', /immutable/);
  reject(fakeArtifact('cow', { creation: '0x60aa60bb' }), 'cow', /不包含完整 runtime/);
  reject(fakeArtifact('cow', { runtime: '0xzz' }), 'cow', /十六进制/);
  reject(fakeArtifact('cow', { abi: JSON.parse(new Interface(['constructor(address,address)']).formatJson()) }), 'cow', /构造函数参数/);
  reject(fakeArtifact('loop', { abi: JSON.parse(new Interface([`constructor(${VAULT_DEPLOY_CONSTRUCTOR_TYPES.cow})`]).formatJson()) }), 'loop', /构造函数参数/);
  reject('x'.repeat(600 * 1024), 'cow', /过大/);
  reject('not json', 'cow', /JSON/);
});

test('CoW 金库构造参数：协议与币对取平台常量，Kyber 与 apyUSD 开关正确落入编码', () => {
  const artifact = loaded('cow');
  const plan = buildCowDeployPlan(artifact, {
    owner: OWNER, operator: OPERATOR, domainName: ' Vault ', domainVersion: '1', enableKyber: true, enableApyUsd: true, guard: cowGuard(),
  });
  assert.ok(plan.ok, plan.ok ? '' : plan.error);
  assert.ok(plan.value.data.startsWith(artifact.creation));
  const args = AbiCoder.defaultAbiCoder().decode(
    ['address', 'address', 'address', 'address', 'bytes32', 'address', 'bytes32', 'address', 'address', 'address', 'address', 'bytes32', 'bytes32', 'tuple(uint256,uint256,uint16,bool,uint256,uint256,bool,uint32)'],
    `0x${plan.value.data.slice(artifact.creation.length)}`,
  );
  const lc = (v: unknown) => String(v).toLowerCase();
  assert.equal(lc(args[0]), OWNER);
  assert.equal(lc(args[1]), OPERATOR);
  assert.equal(lc(args[2]), COW_CONTRACTS.settlement.toLowerCase());
  assert.equal(lc(args[3]), COW_CONTRACTS.vaultRelayer.toLowerCase());
  assert.equal(lc(args[4]), COW_MAINNET_DOMAIN_SEPARATOR_HEX.toLowerCase());
  assert.equal(lc(args[5]), KYBER_DSLO_CONTRACTS.protocol.toLowerCase());
  assert.equal(lc(args[6]), KYBER_DSLO_DOMAIN_SEPARATOR_HEX.toLowerCase());
  assert.equal(lc(args[7]), KYBER_DSLO_CONTRACTS.feeRecipient.toLowerCase());
  assert.equal(lc(args[8]), APYX_CONTRACTS.usdc.toLowerCase());
  assert.equal(lc(args[9]), APYX_CONTRACTS.apxUsd.toLowerCase());
  assert.equal(lc(args[10]), APYX_CONTRACTS.apyUsd.toLowerCase());
  assert.equal(args[11], keccak256(toUtf8Bytes('Vault')));
  assert.equal(args[12], keccak256(toUtf8Bytes('1')));
  const g = args[13];
  assert.equal(g[0], 92_000_000n);
  assert.equal(g[1], 94_000_000n);
  assert.equal(g[2], 600n);
  assert.equal(g[3], false);
  assert.equal(g[4], 126_000_000n);
  assert.equal(g[5], 128_000_000n);
  assert.equal(g[7], 100n);

  // 按实时 CR / vaultRate 推荐 CoW v3 护栏：严守跨边隔离且绝不静默打开卖单开关
  const recLowCr = recommendCowVaultGuardDraft({ vaultVersion: 3, anchorCr: 0.9112, apyVaultRate: 1.4713 });
  assert.equal(recLowCr.maxBuyPrice, '0.86');
  assert.equal(recLowCr.minSellPrice, '0.88');
  assert.equal(recLowCr.secondaryMaxBuyPrice, '1.26');
  assert.equal(recLowCr.secondaryMinSellPrice, '1.28');
  assert.equal(recLowCr.allowSellOrders, false);
  assert.equal(recLowCr.allowSecondarySellOrders, false);
  assert.equal(validateVaultGuardDraft({ ...recLowCr, allowSellOrders: true, allowSecondarySellOrders: true }).ok, true);

  const recHighCr = recommendCowVaultGuardDraft({ vaultVersion: 3, anchorCr: 1.0, apyVaultRate: 1.4713 });
  assert.equal(recHighCr.maxBuyPrice, '0.95');
  assert.equal(recHighCr.minSellPrice, '0.97');
  assert.equal(recHighCr.secondaryMaxBuyPrice, '1.38');
  assert.equal(recHighCr.secondaryMinSellPrice, '1.41');
  assert.equal(validateVaultGuardDraft({ ...recHighCr, allowSellOrders: true, allowSecondarySellOrders: true }).ok, true);

  const recFallback = recommendCowVaultGuardDraft({ vaultVersion: 3, anchorCr: null, apyVaultRate: null });
  assert.equal(recFallback.secondaryMaxBuyPrice, '1.26');
  assert.equal(recFallback.secondaryMinSellPrice, '1.28');
  assert.equal(validateVaultGuardDraft(recFallback).ok, true);

  // v3 未启用副标的（显式 hasSecondaryBase=false 或 base 为 0/0/false）时保持 0/0/false，不触发链上 revert
  const recV3NoSecExplicit = recommendCowVaultGuardDraft({
    vaultVersion: 3, anchorCr: 0.9112, apyVaultRate: 1.4713, hasSecondaryBase: false,
  });
  assert.equal(recV3NoSecExplicit.maxBuyPrice, '0.86');
  assert.equal(recV3NoSecExplicit.minSellPrice, '0.88');
  assert.equal(recV3NoSecExplicit.secondaryMaxBuyPrice, '0');
  assert.equal(recV3NoSecExplicit.secondaryMinSellPrice, '0');
  assert.equal(recV3NoSecExplicit.allowSecondarySellOrders, false);
  assert.equal(validateVaultGuardDraft(recV3NoSecExplicit).ok, true);

  const recV3NoSecFromBase = recommendCowVaultGuardDraft({
    vaultVersion: 3,
    anchorCr: 0.9112,
    apyVaultRate: 1.4713,
    base: { ...DEFAULT_VAULT_V3_GUARD_DRAFT, secondaryMaxBuyPrice: '0', secondaryMinSellPrice: '0', allowSecondarySellOrders: false },
  });
  assert.equal(recV3NoSecFromBase.secondaryMaxBuyPrice, '0');
  assert.equal(recV3NoSecFromBase.secondaryMinSellPrice, '0');

  // 显式 vaultVersion: 2 搭配 v3 base 时返回干净 v2 草稿（无残留 secondary* 字段）
  const recExplicitV2 = recommendCowVaultGuardDraft({
    vaultVersion: 2, anchorCr: 0.9112, apyVaultRate: 1.4713, base: DEFAULT_VAULT_V3_GUARD_DRAFT,
  });
  assert.equal(recExplicitV2.vaultVersion, undefined);
  assert.equal(recExplicitV2.secondaryMaxBuyPrice, undefined);
  assert.equal(recExplicitV2.secondaryMinSellPrice, undefined);
  assert.equal(recExplicitV2.maxProtocolFeeUnits, undefined);
  assert.equal(validateVaultGuardDraft(recExplicitV2).ok, true);

  // 异常高 CR（> 1.2）时主副标的双双回退默认安全区间，不被推到天花板
  const recAbnormalCr = recommendCowVaultGuardDraft({ vaultVersion: 3, anchorCr: 50, apyVaultRate: 1.4713 });
  assert.equal(recAbnormalCr.maxBuyPrice, '0.92');
  assert.equal(recAbnormalCr.minSellPrice, '0.94');
  assert.equal(recAbnormalCr.secondaryMaxBuyPrice, '1.26');
  assert.equal(recAbnormalCr.secondaryMinSellPrice, '1.28');
  assert.equal(validateVaultGuardDraft(recAbnormalCr).ok, true);

  // 低 CR（例如 anchorCr=0.12、apyVaultRate=1.45 => fullNav=0.174 >= 0.11）：apxUSD 与 apyUSD 双双按低净值推荐，不再静默回落默认值 1.26/1.28
  const recVeryLowCr = recommendCowVaultGuardDraft({ vaultVersion: 3, anchorCr: 0.12, apyVaultRate: 1.45 });
  assert.equal(recVeryLowCr.maxBuyPrice, '0.11');
  assert.equal(recVeryLowCr.minSellPrice, '0.13');
  assert.equal(recVeryLowCr.secondaryMaxBuyPrice, '0.16');
  assert.equal(recVeryLowCr.secondaryMinSellPrice, '0.18');
  assert.equal(validateVaultGuardDraft({ ...recVeryLowCr, allowSellOrders: true, allowSecondarySellOrders: true }).ok, true);

  // 关闭 Kyber 与 apyUSD：对应地址、域分隔符、副标的护栏与费率全部归零
  const off = buildCowDeployPlan(artifact, {
    owner: OWNER, operator: OPERATOR, domainName: 'Vault', domainVersion: '1', enableKyber: false, enableApyUsd: false, guard: cowGuard(),
  });
  assert.ok(off.ok);
  const offArgs = AbiCoder.defaultAbiCoder().decode(
    ['address', 'address', 'address', 'address', 'bytes32', 'address', 'bytes32', 'address', 'address', 'address', 'address', 'bytes32', 'bytes32', 'tuple(uint256,uint256,uint16,bool,uint256,uint256,bool,uint32)'],
    `0x${off.value.data.slice(artifact.creation.length)}`,
  );
  assert.equal(lc(offArgs[5]), ZERO);
  assert.equal(offArgs[6], `0x${'0'.repeat(64)}`);
  assert.equal(lc(offArgs[7]), ZERO);
  assert.equal(lc(offArgs[10]), ZERO);
  assert.equal(offArgs[13][4], 0n);
  assert.equal(offArgs[13][5], 0n);
  assert.equal(offArgs[13][7], 0n);

  const bad = (patch: Partial<Parameters<typeof buildCowDeployPlan>[1]>, re: RegExp) => {
    const r = buildCowDeployPlan(artifact, {
      owner: OWNER, operator: OPERATOR, domainName: 'Vault', domainVersion: '1', enableKyber: true, enableApyUsd: true, guard: cowGuard(), ...patch,
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.error, re);
  };
  bad({ operator: OWNER }, /冷热分权/);
  bad({ operator: ZERO }, /Operator/);
  bad({ owner: APYX_CONTRACTS.usdc }, /USDC 不能与 Owner/);
  bad({ domainName: '' }, /domainName/);
  bad({ guard: { ...cowGuard(), maxProtocolFeeUnits: 50 } }, /100–500/);
  bad({ guard: { ...cowGuard(), secondaryMaxBuyPrice: '0' } }, /apyUSD/);
  bad({ guard: { ...cowGuard(), allowSellOrders: true, minSellPrice: '92000000' } }, /卖单/);
  bad({ guard: { ...cowGuard(), maxOrderDuration: 30 } }, /60–600/);
  assert.equal(buildCowDeployPlan(loaded('loop'), {
    owner: OWNER, operator: OPERATOR, domainName: 'Vault', domainVersion: '1', enableKyber: true, enableApyUsd: true, guard: cowGuard(),
  }).ok, false);
});

test('循环贷金库构造参数：市场与路由取白名单，LTV 与紧急护栏规则对齐私有仓', () => {
  const artifact = loaded('loop');
  const spec = FLASH_LOOP_MARKETS['apyusd-usdc'];
  const plan = buildLoopDeployPlan(artifact, { owner: OWNER, operator: OPERATOR, market: 'apyusd-usdc', routers: ['paraswap', 'pendle'], guard: loopGuard() });
  assert.ok(plan.ok, plan.ok ? '' : plan.error);
  assert.equal(plan.value.marketId, spec.marketId);
  const args = AbiCoder.defaultAbiCoder().decode(
    ['address', 'address', 'address', 'tuple(address,address,address,address,uint256)', 'address[]', 'tuple(uint256,uint256,uint256,uint16,uint16,uint256,uint256,uint256,uint256,uint256,bool)'],
    `0x${plan.value.data.slice(artifact.creation.length)}`,
  );
  const lc = (v: unknown) => String(v).toLowerCase();
  assert.equal(lc(args[2]), APYX_CONTRACTS.morphoBlue.toLowerCase());
  assert.equal(lc(args[3][0]), spec.loanToken);
  assert.equal(args[3][4], spec.lltv18);
  assert.deepEqual([...args[4]].map(lc), [FLASH_LOOP_CONTRACTS.paraswapV62.toLowerCase(), FLASH_LOOP_CONTRACTS.pendleV4.toLowerCase()]);
  assert.equal(args[5][3], 6800n);
  assert.equal(args[5][5], 50_000_000_000n);
  assert.equal(args[5][10], true);

  const apx = buildLoopDeployPlan(artifact, { owner: OWNER, operator: OPERATOR, market: 'apyusd-apxusd', routers: ['curve'], guard: loopGuard() });
  assert.ok(apx.ok);
  assert.equal(apx.value.marketId, FLASH_LOOP_MARKETS['apyusd-apxusd'].marketId);

  const bad = (patch: Partial<Parameters<typeof buildLoopDeployPlan>[1]>, re: RegExp) => {
    const r = buildLoopDeployPlan(artifact, { owner: OWNER, operator: OPERATOR, market: 'apyusd-usdc', routers: ['paraswap'], guard: loopGuard(), ...patch });
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.error, re);
  };
  bad({ routers: [] }, /路由/);
  bad({ operator: OWNER }, /冷热分权/);
  bad({ owner: FLASH_LOOP_CONTRACTS.paraswapV62 }, /换币路由/);
  bad({ guard: { ...loopGuard(), maxLtvBps: 8600 } }, /LLTV/);
  bad({ guard: { ...loopGuard(), emergencyLtvBps: 6900 } }, /\+ 200/);
  bad({ guard: { ...loopGuard(), emergencyMinSellPrice: '200000000' } }, /紧急最低卖价/);
  bad({ guard: { ...loopGuard(), minSellPrice: '100000000' } }, /热钱包平仓/);
  bad({ guard: { ...loopGuard(), maxBuyPrice: '0' } }, /静态最高买价/);
  bad({ guard: { ...loopGuard(), maxBuyPrice: (10n ** 18n + 1n).toString(), minSellPrice: (10n ** 18n + 2n).toString() } }, /1\.\.1e18/);
  bad({ guard: { ...loopGuard(), allowOperatorDeLoop: false, minSellPrice: '0', emergencyMinSellPrice: '0' } }, /静态最低卖价/);
  bad({ guard: { ...loopGuard(), allowOperatorDeLoop: false, minSellPrice: (10n ** 18n + 1n).toString() } }, /1\.\.1e18/);
  // emgSell === minSell 时：emergencyLtvBps 为 0 或落在 [maxLtvBps, LLTV) 放行，低于 maxLtvBps 或 >= LLTV 拦截
  assert.equal(buildLoopDeployPlan(artifact, {
    owner: OWNER, operator: OPERATOR, market: 'apyusd-usdc', routers: ['paraswap'],
    guard: { ...loopGuard(), emergencyMinSellPrice: loopGuard().minSellPrice, emergencyLtvBps: 0 },
  }).ok, true);
  assert.equal(buildLoopDeployPlan(artifact, {
    owner: OWNER, operator: OPERATOR, market: 'apyusd-usdc', routers: ['paraswap'],
    guard: { ...loopGuard(), emergencyMinSellPrice: loopGuard().minSellPrice, emergencyLtvBps: 6800 },
  }).ok, true);
  bad({ guard: { ...loopGuard(), emergencyMinSellPrice: loopGuard().minSellPrice, emergencyLtvBps: 6799 } }, /不得低于 LTV 硬顶/);
  bad({ guard: { ...loopGuard(), emergencyMinSellPrice: loopGuard().minSellPrice, emergencyLtvBps: 8600 } }, /LLTV/);
  bad({ guard: { ...loopGuard(), emergencyMinSellPrice: loopGuard().minSellPrice, emergencyLtvBps: -1 } }, /紧急 LTV/);
});

test('前端钱包绑定与部署 RPC URL 校验统一：拦截非法内网/回环/元数据/.internal/带凭据与 hash 地址', () => {
  const baseDraft = {
    vaultAddress: predictDeployAddress(OWNER, 1),
    expectedCodeHash: keccak256(RUNTIME),
    domainName: 'Vault',
    domainVersion: '1',
    operatorPrivateKey: `0x${'11'.repeat(32)}`,
    expectedOwner: OWNER,
    rpcUrl: '',
  };
  assert.equal(validateWalletSetupDraft(baseDraft).ok, true);
  assert.equal(validateWalletSetupDraft({ ...baseDraft, rpcUrl: 'https://eth-mainnet.example.com/v2/key' }).ok, true);

  for (const badRpc of [
    'http://169.254.169.254/latest/meta-data/',
    'http://172.16.0.1:8545',
    'http://127.0.0.2:8545',
    'http://0.0.0.0:8545',
    'http://[::ffff:127.0.0.1]:8545',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://eth-node.internal:8545',
    'http://eth-mainnet.example.com',
    'https://user:pass@eth-mainnet.example.com',
    'https://eth-mainnet.example.com#frag',
    'ftp://eth-mainnet.example.com',
  ]) {
    const res = validateWalletSetupDraft({ ...baseDraft, rpcUrl: badRpc });
    assert.equal(res.ok, false, `应拦截非法 RPC URL: ${badRpc}`);
  }
  for (const candidate of ['http://127.0.0.1:8545', 'http://localhost:8545', 'http://10.0.0.1:8545', 'http://192.168.1.1:8545']) {
    assert.equal(validateWalletSetupDraft({ ...baseDraft, rpcUrl: candidate }).ok, validEthRpcUrl(candidate));
  }
});

test('部署后 profile.json 与私有仓同构，可被页面导入解析；地址预测与代码指纹核对', () => {
  const vault = predictDeployAddress(OWNER, 7);
  assert.equal(vault, getCreateAddress({ from: OWNER, nonce: 7 }).toLowerCase());
  const codeHash = keccak256(RUNTIME);

  const cow = buildCowDeployPlan(loaded('cow'), {
    owner: OWNER, operator: OPERATOR, domainName: 'Vault', domainVersion: '1', enableKyber: true, enableApyUsd: true, guard: cowGuard(),
  });
  assert.ok(cow.ok);
  const cowProfile = buildDeployedProfile(stripPlanData(cow.value), vault, codeHash);
  const parsedCow = parseVaultProfileJson(JSON.stringify(cowProfile));
  assert.ok(parsedCow.ok, parsedCow.ok ? '' : parsedCow.error);
  assert.equal(parsedCow.profile.vaultAddress, vault);
  assert.equal(parsedCow.profile.expectedCodeHash, codeHash);
  assert.equal(cowProfile.secondaryBaseToken, APYX_CONTRACTS.apyUsd.toLowerCase());
  assert.equal(cowProfile.vaultVersion, 3);

  const loop = buildLoopDeployPlan(loaded('loop'), { owner: OWNER, operator: OPERATOR, market: 'apyusd-apxusd', routers: ['pendle'], guard: loopGuard() });
  assert.ok(loop.ok);
  const loopProfile = buildDeployedProfile(loop.value, vault, codeHash);
  const parsedLoop = parseFlashLoopProfileJson(JSON.stringify(loopProfile));
  assert.ok(parsedLoop.ok, parsedLoop.ok ? '' : parsedLoop.error);
  assert.equal(parsedLoop.profile.marketId, FLASH_LOOP_MARKETS['apyusd-apxusd'].marketId);
  assert.equal(JSON.stringify(loopProfile).includes('"data"'), false);

  assert.equal(checkDeployedCode(RUNTIME, codeHash), 'match');
  assert.equal(checkDeployedCode('0x', codeHash), 'empty');
  assert.equal(checkDeployedCode('0x6000', codeHash), 'mismatch');
});

test('在途部署记录：按金库类型分开保存、零字节码、损坏即清除，不按时间静默删除', () => {
  const mem = new Map<string, string>();
  const g = globalThis as unknown as { localStorage?: unknown };
  const prev = g.localStorage;
  g.localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); }, removeItem: (k: string) => { mem.delete(k); } };
  try {
    const plan = buildCowDeployPlan(loaded('cow'), {
      owner: OWNER, operator: OPERATOR, domainName: 'Vault', domainVersion: '1', enableKyber: true, enableApyUsd: true, guard: cowGuard(),
    });
    assert.ok(plan.ok);
    const now = 1_800_000_000_000;
    savePendingVaultDeploy({
      kind: 'cow', txHash: `0x${'ab'.repeat(32)}`, from: OWNER, nonce: 3, predictedAddress: '0xdead', expectedCodeHash: keccak256(RUNTIME),
      startedAt: now, plan: stripPlanData(plan.value),
    });
    assert.equal([...mem.values()].some(v => v.includes(RUNTIME.slice(2))), false, '在途记录不得保存字节码');
    const back = readPendingVaultDeploy('cow');
    assert.ok(back);
    assert.equal(back.predictedAddress, predictDeployAddress(OWNER, 3), '预测地址按 (from, nonce) 重算，不信任存储值');
    assert.equal(readPendingVaultDeploy('loop'), null);
    assert.equal(mem.size, 1, '记录只由用户手动清除');
    clearPendingVaultDeploy('cow');
    assert.equal(mem.size, 0);
    // 意图记录：钱包尚未返回哈希
    savePendingVaultDeploy({
      kind: 'cow', txHash: null, from: OWNER, nonce: 4, predictedAddress: '', expectedCodeHash: keccak256(RUNTIME),
      startedAt: now, plan: stripPlanData(plan.value),
    });
    assert.equal(readPendingVaultDeploy('cow')?.txHash, null);
    clearPendingVaultDeploy('cow');
    mem.set('tp:apyx:vault-deploy:v1:loop', '{"kind":"loop","txHash":"bad"}');
    assert.equal(readPendingVaultDeploy('loop'), null);
    assert.equal(mem.size, 0);
  } finally {
    g.localStorage = prev;
  }
});

test('创建交易：不带 to、value 为 0，校验主网、账号与冷热分权', async () => {
  const sent: Record<string, unknown>[] = [];
  const provider = (chain: string, account: string): Eip1193Provider => ({
    async request({ method, params }) {
      if (method === 'eth_chainId') return chain;
      if (method === 'eth_accounts') return [account];
      if (method === 'eth_sendTransaction') { sent.push((params as Record<string, unknown>[])[0]); return `0x${'cd'.repeat(32)}`; }
      throw new Error(method);
    },
  });
  const res = await sendBrowserDeployTx(provider('0x1', OWNER), { expectedFrom: OWNER, rejectFrom: [OPERATOR], data: '0x6000' });
  assert.equal(res.from, OWNER);
  assert.equal(sent.length, 1);
  assert.equal('to' in sent[0], false);
  assert.equal(sent[0].value, '0x0');
  assert.equal(sent[0].chainId, '0x1');
  await assert.rejects(sendBrowserDeployTx(provider('0x5', OWNER), { expectedFrom: OWNER, data: '0x6000' }), /以太坊主网/);
  await assert.rejects(sendBrowserDeployTx(provider('0x1', OPERATOR), { expectedFrom: OPERATOR, rejectFrom: [OPERATOR], data: '0x6000' }), /冷热分权/);
  await assert.rejects(sendBrowserDeployTx(provider('0x1', OPERATOR), { expectedFrom: OWNER, data: '0x6000' }), /不一致/);
  await assert.rejects(sendBrowserDeployTx(provider('0x1', OWNER), { expectedFrom: OWNER, data: '0x600' }), /calldata/);
  assert.equal(sent.length, 1);
});

test('在途核对：确定结果才进终态，读不到一律等待，替换与 nonce 修正可找回', async () => {
  const plan = buildCowDeployPlan(loaded('cow'), {
    owner: OWNER, operator: OPERATOR, domainName: 'Vault', domainVersion: '1', enableKyber: true, enableApyUsd: true, guard: cowGuard(),
  });
  assert.ok(plan.ok);
  const COLD = '0x3333333333333333333333333333333333333333';
  const HASH = `0x${'ab'.repeat(32)}`;
  const rec = (patch: Partial<PendingVaultDeploy> = {}): PendingVaultDeploy => ({
    kind: 'cow', txHash: HASH, from: COLD, nonce: 7, predictedAddress: predictDeployAddress(COLD, 7),
    expectedCodeHash: keccak256(RUNTIME), startedAt: 0, plan: stripPlanData(plan.value), ...patch,
  });
  const io = (o: { receipt?: Awaited<ReturnType<VaultDeployProbeIo['receipt']>>; tx?: { from: string; nonce: number } | null; code?: Record<string, string | null>; latest?: number | null; fail?: boolean }): VaultDeployProbeIo => ({
    receipt: async () => { if (o.fail) throw new Error('rpc'); return o.receipt ?? null; },
    txSenderNonce: async () => o.tx ?? null,
    code: async addr => { if (o.fail) throw new Error('rpc'); return o.code && addr in o.code ? o.code[addr] : '0x'; },
    latestNonce: async () => o.latest ?? null,
  });
  const at7 = predictDeployAddress(COLD, 7);
  const at8 = predictDeployAddress(COLD, 8);

  assert.equal((await probeVaultDeploy(rec(), io({ receipt: { status: 'reverted', contractAddress: null } }))).kind, 'reverted');
  assert.equal((await probeVaultDeploy(rec(), io({ receipt: { status: 'confirmed', contractAddress: at7 }, code: { [at7]: RUNTIME } }))).kind, 'deployed');
  assert.equal((await probeVaultDeploy(rec(), io({ receipt: { status: 'confirmed', contractAddress: at7 }, code: { [at7]: '0x6000' } }))).kind, 'code-mismatch');
  // 被加速替换：原哈希无回执，预测地址已有代码
  assert.equal((await probeVaultDeploy(rec(), io({ code: { [at7]: RUNTIME } }))).kind, 'deployed');
  // 只有意图记录（无哈希）也能按预测地址找回
  assert.equal((await probeVaultDeploy(rec({ txHash: null }), io({ code: { [at7]: RUNTIME } }))).kind, 'deployed');
  // nonce 猜错：回执给出 nonce 8 的地址，链上交易确认 nonce 8 → 修正后核对
  const fixed = await probeVaultDeploy(rec(), io({ receipt: { status: 'confirmed', contractAddress: at8 }, tx: { from: COLD, nonce: 8 }, code: { [at8]: RUNTIME } }));
  assert.equal(fixed.kind, 'deployed');
  assert.ok(fixed.kind === 'deployed' && fixed.record.nonce === 8 && fixed.record.predictedAddress === at8);
  // 回执地址与链上 nonce 推算不符 → 终态拒绝；读不到交易 → 继续等待
  assert.equal((await probeVaultDeploy(rec(), io({ receipt: { status: 'confirmed', contractAddress: OWNER }, tx: { from: COLD, nonce: 8 } }))).kind, 'address-mismatch');
  assert.equal((await probeVaultDeploy(rec(), io({ receipt: { status: 'confirmed', contractAddress: at8 }, tx: null }))).kind, 'waiting');
  // 回执已成功、地址相符但节点读不到代码：只等待，绝不判 nonce-consumed
  const lag = await probeVaultDeploy(rec(), io({ receipt: { status: 'confirmed', contractAddress: at7 }, latest: 99 }));
  assert.ok(lag.kind === 'waiting' && lag.receiptConfirmed === true);
  // 无回执时按链上交易 nonce 修正：实际 nonce 8 已部署 → deployed
  const moved = await probeVaultDeploy(rec(), io({ tx: { from: COLD, nonce: 8 }, code: { [at8]: RUNTIME }, latest: 99 }));
  assert.ok(moved.kind === 'deployed' && moved.record.nonce === 8);
  // nonce 已被占用且预测地址无代码 → nonce-consumed；只有链上交易核实过 nonce 才算 verified
  const consumed = await probeVaultDeploy(rec(), io({ latest: 8 }));
  assert.ok(consumed.kind === 'nonce-consumed' && consumed.verified === false);
  const consumedVerified = await probeVaultDeploy(rec(), io({ tx: { from: COLD, nonce: 7 }, latest: 8 }));
  assert.ok(consumedVerified.kind === 'nonce-consumed' && consumedVerified.verified === true);
  const intentOnly = await probeVaultDeploy(rec({ txHash: null }), io({ latest: 8 }));
  assert.ok(intentOnly.kind === 'nonce-consumed' && intentOnly.verified === false);
  assert.equal((await probeVaultDeploy(rec(), io({ latest: 7 }))).kind, 'waiting');
  // 读取失败不当成「没有」
  assert.equal((await probeVaultDeploy(rec(), io({ fail: true, latest: 99 }))).kind, 'waiting');
  assert.equal((await probeVaultDeploy(rec(), io({ code: { [at7]: null }, latest: 99 }))).kind, 'waiting');
});

test('创建交易：本地校验全部通过后才回调 onBeforeSend，再调用 eth_sendTransaction', async () => {
  const order: string[] = [];
  const provider: Eip1193Provider = {
    async request({ method }) {
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_accounts') return [OWNER];
      if (method === 'eth_sendTransaction') { order.push('send'); throw Object.assign(new Error('timeout'), { code: -32603 }); }
      throw new Error(method);
    },
  };
  await assert.rejects(sendBrowserDeployTx(provider, { expectedFrom: OWNER, data: '0x6000', onBeforeSend: from => { order.push(`intent:${from}`); } }), /timeout/);
  assert.deepEqual(order, [`intent:${OWNER}`, 'send']);
  order.length = 0;
  await assert.rejects(sendBrowserDeployTx(provider, { expectedFrom: OWNER, rejectFrom: [OWNER], data: '0x6000', onBeforeSend: () => { order.push('intent'); } }), /冷热分权/);
  await assert.rejects(sendBrowserDeployTx(provider, { expectedFrom: OWNER, data: '0x600', onBeforeSend: () => { order.push('intent'); } }), /calldata/);
  assert.deepEqual(order, [], '校验失败时不落意图记录、不发送');
});

test('自动生成专用热钱包：避开冷钱包、已知 Operator 与协议常量，全部碰撞时 fail-closed 报错', () => {
  // 确定性字节序列：前两次返回 scalar=1（对应已知地址），第三次返回 scalar=2
  const key1Bytes = new Uint8Array(32); key1Bytes[31] = 1;
  const key2Bytes = new Uint8Array(32); key2Bytes[31] = 2;
  const key1Hex = `0x${'00'.repeat(31)}01`;
  const key2Hex = `0x${'00'.repeat(31)}02`;
  const addr1 = operatorAddressFromPrivateKey(key1Hex);
  const addr2 = operatorAddressFromPrivateKey(key2Hex);
  assert.ok(addr1 && addr2 && addr1 !== addr2);
  assert.equal(operatorAddressFromPrivateKey(key1Hex.slice(2)), addr1);
  assert.equal(operatorAddressFromPrivateKey('0x1234'), null);
  assert.equal(operatorAddressFromPrivateKey(`0x${'00'.repeat(32)}`), null);

  let calls = 0;
  const upperHexAddr1 = `0x${addr1.slice(2).toUpperCase()}`;
  const gen = generateUniqueOperatorKey([upperHexAddr1, null, undefined, 'not-an-address'], bytes => {
    calls += 1;
    bytes.set(calls <= 2 ? key1Bytes : key2Bytes);
    return bytes;
  });
  assert.equal(calls, 3);
  assert.equal(gen.privateKey, key2Hex);
  assert.equal(gen.address, addr2);

  // 连续 16 次全部碰撞时必须拒绝而非返回碰撞地址
  assert.throws(
    () => generateUniqueOperatorKey([addr1], bytes => { bytes.set(key1Bytes); return bytes; }),
    /未能生成不冲突的专用 Operator 热钱包/,
  );

  // 真实 CSPRNG 生成两次应当合法且互不相同
  const a = generateUniqueOperatorKey([OWNER]);
  const b = generateUniqueOperatorKey([OWNER, a.address]);
  assert.match(a.privateKey, /^0x[0-9a-f]{64}$/);
  assert.match(a.address, /^0x[0-9a-f]{40}$/);
  assert.equal(operatorAddressFromPrivateKey(a.privateKey), a.address);
  assert.notEqual(a.address, b.address);
  assert.notEqual(a.address, OWNER);
});

test('formatDeployedProfileFile 生成可下载 profile.json 且零私钥', () => {
  const vault = predictDeployAddress(OWNER, 9);
  const codeHash = keccak256(RUNTIME);
  const cow = buildCowDeployPlan(loaded('cow'), {
    owner: OWNER, operator: OPERATOR, domainName: 'Vault', domainVersion: '1', enableKyber: true, enableApyUsd: true, guard: cowGuard(),
  });
  assert.ok(cow.ok);
  const cowFile = formatDeployedProfileFile(stripPlanData(cow.value), vault, codeHash);
  assert.equal(cowFile.filename, `profile-cow-${vault.slice(2, 10)}.json`);
  assert.equal(cowFile.content.includes('privateKey'), false);
  const parsedCow = parseVaultProfileJson(cowFile.content);
  assert.ok(parsedCow.ok && parsedCow.profile.vaultAddress === vault);

  const loop = buildLoopDeployPlan(loaded('loop'), { owner: OWNER, operator: OPERATOR, market: 'apyusd-usdc', routers: ['paraswap'], guard: loopGuard() });
  assert.ok(loop.ok);
  const loopFile = formatDeployedProfileFile(stripPlanData(loop.value), vault, codeHash);
  assert.equal(loopFile.filename, `profile-loop-${vault.slice(2, 10)}.json`);
  const parsedLoop = parseFlashLoopProfileJson(loopFile.content);
  assert.ok(parsedLoop.ok && parsedLoop.profile.vaultAddress === vault);
});

test('自动绑定瞬态 RPC 重试：仅重试确定未落盘的节点滞后错误，401/角色冲突/超时绝不重试，卸载即停', async () => {
  assert.deepEqual([...AUTO_BIND_RETRY_DELAYS_MS], [2_500, 4_000, 6_000]);
  assert.equal(isTransientBindRpcError({ status: 409, code: 'vault_code_missing' }), true);
  assert.equal(isTransientBindRpcError({ status: 502, code: 'rpc_unavailable' }), true);
  assert.equal(isTransientBindRpcError({ status: 502, code: 'rpc_incomplete' }), true);

  for (const nonTransient of [
    { status: 502, code: '' },
    { status: 502 },
    { status: 401, code: 'unauthorized' },
    { status: 400, code: 'bad_request' },
    { status: 409, code: 'wallet_exists' },
    { status: 409, code: 'wallet_shared' },
    { status: 409, code: 'operator_mismatch' },
    { status: 409, code: 'vault_code_mismatch' },
    { status: 409, code: 'owner_mismatch' },
    { status: 502, code: 'upstream_other' },
    new DOMException('timeout', 'TimeoutError'),
    new Error('network abort'),
  ]) {
    assert.equal(isTransientBindRpcError(nonTransient), false);
  }

  // 前两次返回 vault_code_missing / rpc_unavailable，第三次成功
  const retryLog: Array<[number, number, number]> = [];
  const sleeps: number[] = [];
  let tries = 0;
  const res = await runWithTransientBindRetry(async () => {
    tries += 1;
    if (tries === 1) throw Object.assign(new Error('not synced'), { status: 409, code: 'vault_code_missing' });
    if (tries === 2) throw Object.assign(new Error('rpc down'), { status: 502, code: 'rpc_unavailable' });
    return 'bound';
  }, {
    delaysMs: [10, 20, 30],
    onRetry: (nextAttempt, totalAttempts, delayMs) => { retryLog.push([nextAttempt, totalAttempts, delayMs]); },
    sleep: async ms => { sleeps.push(ms); },
  });
  assert.equal(res, 'bound');
  assert.equal(tries, 3);
  assert.deepEqual(retryLog, [[2, 4, 10], [3, 4, 20]]);
  assert.deepEqual(sleeps, [10, 20]);

  // 401 立刻失败不重试
  let authTries = 0;
  await assert.rejects(
    runWithTransientBindRetry(async () => {
      authTries += 1;
      throw Object.assign(new Error('expired'), { status: 401, code: 'unauthorized' });
    }, { delaysMs: [10, 20], sleep: async () => {} }),
    /expired/,
  );
  assert.equal(authTries, 1);

  // 卸载中止：sleep 后 shouldAbort 为 true 不再发下一次请求
  let aborted = false;
  let abortTries = 0;
  await assert.rejects(
    runWithTransientBindRetry(async () => {
      abortTries += 1;
      throw Object.assign(new Error('lag'), { status: 409, code: 'vault_code_missing' });
    }, {
      delaysMs: [10, 20],
      shouldAbort: () => aborted,
      sleep: async () => { aborted = true; },
    }),
    /lag/,
  );
  assert.equal(abortTries, 1);

  // 耗尽重试次数后抛出最后一次错误
  let exhaustTries = 0;
  await assert.rejects(
    runWithTransientBindRetry(async () => {
      exhaustTries += 1;
      throw Object.assign(new Error(`lag-${exhaustTries}`), { status: 502, code: 'rpc_incomplete' });
    }, { delaysMs: [5, 10], sleep: async () => {} }),
    /lag-3/,
  );
  assert.equal(exhaustTries, 3);

  // AbortSignal 在默认定时器等待期间立即中止并退出（不空等 60 秒）
  const ac = new AbortController();
  const t0 = Date.now();
  let sigTries = 0;
  await assert.rejects(
    runWithTransientBindRetry(async () => {
      sigTries += 1;
      throw Object.assign(new Error('lag-signal'), { status: 409, code: 'vault_code_missing' });
    }, {
      delaysMs: [60_000],
      signal: ac.signal,
      onRetry: () => { setTimeout(() => ac.abort(), 15); },
    }),
    /lag-signal/,
  );
  assert.equal(sigTries, 1);
  assert.ok(Date.now() - t0 < 2_000, 'AbortSignal 应立即取消退避定时器');
});

test('部署面板静态门禁：严守 CSP、零字节码、零旧合约名，私钥只用于本机推导地址且不落盘', () => {
  for (const rel of ['web/src/ApyxVaultDeployPanel.tsx', 'web/src/apyx-vault-deploy.ts']) {
    const raw = readFileSync(join(process.cwd(), rel), 'utf8');
    const code = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.equal(/\bstyle\s*=/.test(code), false, `${rel} 禁止内联 style=`);
    assert.equal(/<img\b/i.test(code), false, `${rel} 禁止 <img>`);
    assert.equal(/0x6080604052/i.test(raw), false, `${rel} 不得内嵌合约字节码`);
    assert.equal(raw.includes('ApyxCowVault') || raw.includes('ApyxFlashLoopVault'), false, `${rel} 严禁残留旧合约名`);
  }
  const panel = readFileSync(join(process.cwd(), 'web/src/ApyxVaultDeployPanel.tsx'), 'utf8');
  assert.equal(/api\(|fetch\(/.test(panel), false, '部署面板不得请求服务端');
  assert.equal(/operatorPrivateKey[^\n]*(setItem|save|JSON\.stringify)/.test(panel), false, '部署面板不得保存 Operator 私钥');
  const loopPanelSubfiles = globSync('web/src/apyx-loop/*.{ts,tsx}', { cwd: process.cwd() }).map(f => f.replaceAll('\\', '/')).sort();
  assert.ok(loopPanelSubfiles.length >= 7, 'web/src/apyx-loop 子模块须纳入静态私钥防泄露扫描');
  for (const rel of ['web/src/ApyxWalletTab.tsx', 'web/src/ApyxLoopVaultPanel.tsx', ...loopPanelSubfiles]) {
    const raw = readFileSync(join(process.cwd(), rel), 'utf8');
    assert.equal(/(deployOperatorKey|operatorPrivateKey)[^\n]*(localStorage|sessionStorage|setItem|savePendingVaultDeploy|downloadJsonFile)/.test(raw), false, `${rel} 不得将热私钥持久化或写入下载文件`);
  }
});
