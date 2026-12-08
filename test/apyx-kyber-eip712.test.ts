import assert from 'node:assert/strict';
import test from 'node:test';
import { AbiCoder, keccak256, Wallet } from 'ethers';
import {
  APYX_CONTRACTS,
  APYX_DECIMALS,
  COW_CONTRACTS,
  COW_MAINNET_DOMAIN_SEPARATOR_HEX,
  KYBER_DSLO_CONTRACTS,
  KYBER_DSLO_DEFAULT_FEE_UNITS,
  KYBER_DSLO_DOMAIN_SEPARATOR_HEX,
} from '../src/apyx/contracts.ts';
import {
  classifyKyberOrderPair,
  computeKyberMakerFeeRaw,
  computeKyberOrderDigest,
  encodeKyberLinearGetters,
  encodeKyberStandardPredicate,
  packKyberFeeConfig,
  parseKyberStandardPredicate,
  signVaultKyberOrder,
  unpackKyberFeeConfig,
  validateKyberOrderPolicy,
  verifyKyberLinearGetters,
  type KyberDsloOrder,
} from '../src/apyx/kyber-eip712.ts';
import {
  computeRuntimeCodeHash,
  computeVaultDomainSeparator,
  decodeVaultState,
  DEFAULT_VAULT_GUARD_CONFIG_V3,
  ZERO_ADDRESS,
} from '../src/apyx/vault-codec.ts';
import { buildVaultOwnerCalldata } from '../src/apyx/wallet.ts';
import { DEFAULT_APYX_EXEC_CONFIG } from '../src/apyx/exec-types.ts';
import { configToDraft, DEFAULT_VAULT_V3_GUARD_DRAFT, validateConfigDraft, validateVaultGuardDraft } from '../web/src/apyx-exec-form.ts';
import { encodeVaultIntent, verifyWalletVault } from '../web/src/apyx-vault-intent.ts';

const OWNER_ADDR = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OP_PK = '0x1111111111111111111111111111111111111111111111111111111111111111';
const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
const VAULT_ADDR = '0x5555555555555555555555555555555555555555';
const RUNTIME_CODE = '0x600160005260206000f3';
const RUNTIME_CODE_HASH = computeRuntimeCodeHash(RUNTIME_CODE);
const DOMAIN_NAME = 'VaultCore';
const DOMAIN_VERSION = '1';

const abiCoder = AbiCoder.defaultAbiCoder();

function makeValidOrder(overrides: Partial<KyberDsloOrder> = {}): KyberDsloOrder {
  const makingAmount = 1_000_000_000n; // 1000 USDC
  const takingAmount = 1_100_000_000_000_000_000_000n; // 1100 apxUSD
  const getters = encodeKyberLinearGetters(makingAmount, takingAmount);
  const expiredAt = 1_800_000_180;
  return {
    salt: 123456789n,
    makerAsset: APYX_CONTRACTS.usdc.toLowerCase(),
    takerAsset: APYX_CONTRACTS.apxUsd.toLowerCase(),
    maker: VAULT_ADDR,
    receiver: VAULT_ADDR,
    allowedSender: ZERO_ADDRESS,
    makingAmount,
    takingAmount,
    feeConfig: packKyberFeeConfig(KYBER_DSLO_CONTRACTS.feeRecipient, KYBER_DSLO_DEFAULT_FEE_UNITS, false),
    makerAssetData: '0x',
    takerAssetData: '0x',
    getMakerAmount: getters.getMakerAmount,
    getTakerAmount: getters.getTakerAmount,
    predicate: encodeKyberStandardPredicate(VAULT_ADDR, 7n, expiredAt),
    interaction: '0x',
    ...overrides,
  };
}

function encodeV2GetState(): string {
  const domainSep = computeVaultDomainSeparator(VAULT_ADDR, DOMAIN_NAME, DOMAIN_VERSION);
  return abiCoder.encode(
    [
      'address', 'address', 'address', 'bool', 'uint256',
      'address', 'address', 'address', 'address', 'uint8', 'uint8',
      'uint256', 'uint256', 'uint32', 'bool', 'bytes32', 'bytes32',
    ],
    [
      OWNER_ADDR, ZERO_ADDRESS, OP_ADDR, false, 1n,
      COW_CONTRACTS.settlement, COW_CONTRACTS.vaultRelayer,
      APYX_CONTRACTS.usdc, APYX_CONTRACTS.apxUsd, APYX_DECIMALS.usdc, APYX_DECIMALS.apxUsd,
      100_000_000n, 90_000_000n, 900, true, domainSep, COW_MAINNET_DOMAIN_SEPARATOR_HEX,
    ],
  );
}

function encodeV3GetState(overrides: Partial<{
  limitOrderProtocol: string;
  limitOrderDomainSeparator: string;
  protocolFeeRecipient: string;
  maxProtocolFeeUnits: number;
  secondaryBaseToken: string;
  secondaryBaseDecimals: number;
  secondaryMaxBuyPrice: bigint;
  secondaryMinSellPrice: bigint;
  allowSecondarySellOrders: boolean;
  protocolNonce: bigint;
  vaultVersion: number;
}> = {}): string {
  const domainSep = computeVaultDomainSeparator(VAULT_ADDR, DOMAIN_NAME, DOMAIN_VERSION);
  return abiCoder.encode(
    [
      'address', 'address', 'address', 'bool', 'uint256',
      'address', 'address', 'address', 'address', 'uint8', 'uint8',
      'uint256', 'uint256', 'uint32', 'bool', 'bytes32', 'bytes32',
      'address', 'bytes32', 'address', 'uint32',
      'address', 'uint8', 'uint256', 'uint256', 'bool', 'uint256', 'uint8',
    ],
    [
      OWNER_ADDR, ZERO_ADDRESS, OP_ADDR, false, 3n,
      COW_CONTRACTS.settlement, COW_CONTRACTS.vaultRelayer,
      APYX_CONTRACTS.usdc, APYX_CONTRACTS.apxUsd, APYX_DECIMALS.usdc, APYX_DECIMALS.apxUsd,
      100_000_000n, 90_000_000n, 900, true, domainSep, COW_MAINNET_DOMAIN_SEPARATOR_HEX,
      overrides.limitOrderProtocol ?? KYBER_DSLO_CONTRACTS.protocol,
      overrides.limitOrderDomainSeparator ?? KYBER_DSLO_DOMAIN_SEPARATOR_HEX,
      overrides.protocolFeeRecipient ?? KYBER_DSLO_CONTRACTS.feeRecipient,
      overrides.maxProtocolFeeUnits ?? Number(KYBER_DSLO_DEFAULT_FEE_UNITS),
      overrides.secondaryBaseToken ?? APYX_CONTRACTS.apyUsd,
      overrides.secondaryBaseDecimals ?? APYX_DECIMALS.apyUsd,
      overrides.secondaryMaxBuyPrice ?? 120_000_000n,
      overrides.secondaryMinSellPrice ?? 95_000_000n,
      overrides.allowSecondarySellOrders ?? true,
      overrides.protocolNonce ?? 4n,
      overrides.vaultVersion ?? 3,
    ],
  );
}

test('Kyber DSLO feeConfig 编解码、向上取整费用与线性计算器校验', () => {
  const packed = packKyberFeeConfig(KYBER_DSLO_CONTRACTS.feeRecipient, 100n, false);
  const unpacked = unpackKyberFeeConfig(packed);
  assert.equal(unpacked.feeRecipient, KYBER_DSLO_CONTRACTS.feeRecipient.toLowerCase());
  assert.equal(unpacked.feeUnits, 100);
  assert.equal(unpacked.isTakerAssetFee, false);
  assert.equal(unpacked.dirtyUpperBits, false);

  const dirty = packed | (1n << 200n);
  assert.equal(unpackKyberFeeConfig(dirty).dirtyUpperBits, true);

  // 0.10% = 100 / 100_000，严格向上取整
  assert.equal(computeKyberMakerFeeRaw(1_000_000_000n, 100n), 1_000_000n); // 1000 USDC -> 1 USDC
  assert.equal(computeKyberMakerFeeRaw(1_001n, 100n), 2n); // 1.001 -> 2
  assert.equal(computeKyberMakerFeeRaw(1n, 100n), 1n);
  assert.equal(computeKyberMakerFeeRaw(0n, 100n), 0n);

  const order = makeValidOrder();
  assert.equal(verifyKyberLinearGetters(order), true);
  assert.equal(verifyKyberLinearGetters({ ...order, getMakerAmount: '0x', getTakerAmount: '0x' }), true);
  assert.equal(verifyKyberLinearGetters({ ...order, takingAmount: order.takingAmount + 1n }), false);
  assert.deepEqual(classifyKyberOrderPair(APYX_CONTRACTS.usdc, APYX_CONTRACTS.apxUsd), { baseAsset: 'apxUSD', side: 'buy' });
  assert.deepEqual(classifyKyberOrderPair(APYX_CONTRACTS.usdc, APYX_CONTRACTS.apyUsd), { baseAsset: 'apyUSD', side: 'buy' });
  assert.deepEqual(classifyKyberOrderPair(APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.usdc), { baseAsset: 'apyUSD', side: 'sell' });
  assert.equal(classifyKyberOrderPair(APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.apyUsd), null);
});

test('Kyber DSLO predicate 编解码与对抗篡改拒绝', () => {
  const pred = encodeKyberStandardPredicate(VAULT_ADDR, 42n, 1_800_000_500);
  const parsed = parseKyberStandardPredicate(pred, VAULT_ADDR);
  assert.deepEqual(parsed, { nonce: 42n, expiredAt: 1_800_000_500 });

  // 错误 maker 拒绝
  assert.equal(parseKyberStandardPredicate(pred, OWNER_ADDR), null);
  // 错误 protocol target 拒绝
  const badProto = encodeKyberStandardPredicate(VAULT_ADDR, 42n, 1_800_000_500, OWNER_ADDR);
  assert.equal(parseKyberStandardPredicate(badProto, VAULT_ADDR), null);
  // 错误 selector / 截断载荷拒绝
  assert.equal(parseKyberStandardPredicate('0xdeadbeef' + pred.slice(10), VAULT_ADDR), null);
  assert.equal(parseKyberStandardPredicate(pred.slice(0, 60), VAULT_ADDR), null);
});

test('validateKyberOrderPolicy 白名单守卫拒绝所有高危篡改，signVaultKyberOrder 生成确定性 EIP-1271 签名', () => {
  const baseOrder = makeValidOrder();
  const baseOpts = {
    expectedMaker: VAULT_ADDR,
    expectedNonce: 7n,
    maxFeeUnits: 100,
    expectedFeeRecipient: KYBER_DSLO_CONTRACTS.feeRecipient,
    nowSec: 1_800_000_000,
    maxTtlSec: 600,
  };
  const okPred = validateKyberOrderPolicy(baseOrder, baseOpts);
  assert.deepEqual(okPred, { nonce: 7n, expiredAt: 1_800_000_180 });

  // 各类篡改必须被拒绝
  assert.throws(() => validateKyberOrderPolicy({ ...baseOrder, allowedSender: OWNER_ADDR }, baseOpts), /allowedSender/);
  assert.throws(() => validateKyberOrderPolicy({ ...baseOrder, interaction: '0x1234' }, baseOpts), /interaction/);
  assert.throws(() => validateKyberOrderPolicy({ ...baseOrder, makerAssetData: '0x01' }, baseOpts), /makerAssetData/);
  assert.throws(() => validateKyberOrderPolicy({ ...baseOrder, takerAssetData: '0x01' }, baseOpts), /takerAssetData/);
  assert.throws(() => validateKyberOrderPolicy({
    ...baseOrder,
    feeConfig: packKyberFeeConfig(KYBER_DSLO_CONTRACTS.feeRecipient, 100n, true),
  }, baseOpts), /费率配置/);
  assert.throws(() => validateKyberOrderPolicy({
    ...baseOrder,
    feeConfig: packKyberFeeConfig(KYBER_DSLO_CONTRACTS.feeRecipient, 101n, false),
  }, baseOpts), /费率配置/);
  assert.throws(() => validateKyberOrderPolicy({
    ...baseOrder,
    feeConfig: packKyberFeeConfig(KYBER_DSLO_CONTRACTS.feeRecipient, 100n, false) | (1n << 220n),
  }, baseOpts), /费率配置/);
  assert.throws(() => validateKyberOrderPolicy({
    ...baseOrder,
    feeConfig: packKyberFeeConfig(OWNER_ADDR, 100n, false),
  }, baseOpts), /feeRecipient/);
  assert.throws(() => validateKyberOrderPolicy(baseOrder, { ...baseOpts, expectedNonce: 8n }), /nonce/);
  assert.throws(() => validateKyberOrderPolicy(baseOrder, { ...baseOpts, nowSec: 1_800_000_200 }), /已过期/);
  assert.throws(() => validateKyberOrderPolicy({
    ...baseOrder,
    predicate: encodeKyberStandardPredicate(VAULT_ADDR, 7n, 1_800_001_000),
  }, baseOpts), /超出允许窗口/);

  // 签名确定性 & 摘要一致
  const signed = signVaultKyberOrder(baseOrder, {
    vaultAddress: VAULT_ADDR,
    vaultEpoch: 3n,
    operatorPrivateKey: OP_PK,
    vaultDomain: { domainName: DOMAIN_NAME, domainVersion: DOMAIN_VERSION },
    validFrom: 1_800_000_000,
  });
  assert.equal(signed.orderHash, computeKyberOrderDigest(baseOrder));
  assert.match(signed.signature, /^0x[0-9a-f]+$/);
  assert.equal(signed.operatorSig.length, 132);
});

test('decodeVaultState 自动识别 v2 (544B) 与 v3 (896B)，拒绝非法长度与版本', () => {
  const v2 = decodeVaultState(encodeV2GetState());
  assert.equal(v2.vaultVersion, 2);
  assert.equal(v2.limitOrderProtocol, ZERO_ADDRESS);
  assert.equal(v2.secondaryBaseToken, ZERO_ADDRESS);
  assert.equal(v2.protocolNonce, 0n);

  const v3 = decodeVaultState(encodeV3GetState());
  assert.equal(v3.vaultVersion, 3);
  assert.equal(v3.limitOrderProtocol, KYBER_DSLO_CONTRACTS.protocol.toLowerCase());
  assert.equal(v3.protocolFeeRecipient, KYBER_DSLO_CONTRACTS.feeRecipient.toLowerCase());
  assert.equal(v3.maxProtocolFeeUnits, Number(KYBER_DSLO_DEFAULT_FEE_UNITS));
  assert.equal(v3.secondaryBaseToken, APYX_CONTRACTS.apyUsd.toLowerCase());
  assert.equal(v3.secondaryMaxBuyPrice, 120_000_000n);
  assert.equal(v3.protocolNonce, 4n);

  assert.throws(() => decodeVaultState(encodeV3GetState({ vaultVersion: 4 })), /vaultVersion/);
  assert.throws(() => decodeVaultState('0x1234'), /长度无效/);
});

test('前端 encodeVaultIntent 与后端 buildVaultOwnerCalldata 在 v3 全部新动作上逐字节一致', () => {
  const approveKyberIntent = {
    action: 'approveSpender' as const,
    vaultAddress: VAULT_ADDR,
    spender: KYBER_DSLO_CONTRACTS.protocol,
    token: 'USDC' as const,
    amount: '25000',
    expectedAllowanceRaw: '0',
  };
  const feApprove = encodeVaultIntent(approveKyberIntent);
  const beApprove = buildVaultOwnerCalldata(approveKyberIntent, { vaultAddress: VAULT_ADDR });
  assert.equal(feApprove.data, beApprove.data);
  assert.equal(feApprove.to, beApprove.to);

  const approveApyIntent = {
    action: 'approveSpender' as const,
    vaultAddress: VAULT_ADDR,
    spender: KYBER_DSLO_CONTRACTS.protocol,
    token: 'apyUSD' as const,
    amount: '5000',
    expectedAllowanceRaw: '0',
  };
  assert.equal(
    encodeVaultIntent(approveApyIntent).data,
    buildVaultOwnerCalldata(approveApyIntent, { vaultAddress: VAULT_ADDR }).data,
  );

  for (const action of ['revokeAllSpenderApprovals', 'advanceProtocolNonce'] as const) {
    const intent = { action, vaultAddress: VAULT_ADDR };
    assert.equal(encodeVaultIntent(intent).data, buildVaultOwnerCalldata(intent, { vaultAddress: VAULT_ADDR }).data);
  }

  const guardV3 = {
    maxBuyPrice: DEFAULT_VAULT_GUARD_CONFIG_V3.maxBuyPrice.toString(),
    minSellPrice: DEFAULT_VAULT_GUARD_CONFIG_V3.minSellPrice.toString(),
    maxOrderDuration: DEFAULT_VAULT_GUARD_CONFIG_V3.maxOrderDuration,
    allowSellOrders: DEFAULT_VAULT_GUARD_CONFIG_V3.allowSellOrders,
    secondaryMaxBuyPrice: DEFAULT_VAULT_GUARD_CONFIG_V3.secondaryMaxBuyPrice.toString(),
    secondaryMinSellPrice: DEFAULT_VAULT_GUARD_CONFIG_V3.secondaryMinSellPrice.toString(),
    allowSecondarySellOrders: DEFAULT_VAULT_GUARD_CONFIG_V3.allowSecondarySellOrders,
    maxProtocolFeeUnits: DEFAULT_VAULT_GUARD_CONFIG_V3.maxProtocolFeeUnits,
  };
  const feGuard = encodeVaultIntent({ action: 'setGuardConfig', vaultAddress: VAULT_ADDR, vaultVersion: 3, guardConfig: guardV3 });
  const beGuard = buildVaultOwnerCalldata({ action: 'setGuardConfig', vaultAddress: VAULT_ADDR, vaultVersion: 3, guardConfig: guardV3 }, { vaultAddress: VAULT_ADDR });
  assert.equal(feGuard.data, beGuard.data);
});

test('前端 verifyWalletVault 完整核验 v3 28字状态并拦截被篡改的 Kyber 协议/副标的字段', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const makeProvider = (rawState: string) => ({
    async request({ method }: { method: string; params?: unknown[] }) {
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_getBlockByNumber') {
        return { number: '0x1500000', timestamp: `0x${nowSec.toString(16)}` };
      }
      if (method === 'eth_getCode') return RUNTIME_CODE;
      if (method === 'eth_call') return rawState;
      throw new Error(`unexpected method ${method}`);
    },
  });
  const pin = {
    vaultAddress: VAULT_ADDR,
    owner: OWNER_ADDR,
    operator: OP_ADDR,
    expectedCodeHash: RUNTIME_CODE_HASH,
    domainName: DOMAIN_NAME,
    domainVersion: DOMAIN_VERSION,
  };
  const intent = { action: 'advanceProtocolNonce' as const, vaultAddress: VAULT_ADDR };
  const verified = await verifyWalletVault(makeProvider(encodeV3GetState()), pin, intent, null);
  assert.equal(verified.vaultVersion, 3);
  assert.equal(verified.onchainGuard.maxProtocolFeeUnits, 100);
  assert.equal(verified.onchainGuard.secondaryMaxBuyPrice, '120000000');

  // 篡改 Kyber 协议地址 -> 必须拒绝
  await assert.rejects(
    verifyWalletVault(makeProvider(encodeV3GetState({ limitOrderProtocol: OWNER_ADDR })), pin, intent, null),
    /KyberSwap DSLO/,
  );
  // 篡改副标的代币地址 -> 必须拒绝
  await assert.rejects(
    verifyWalletVault(makeProvider(encodeV3GetState({ secondaryBaseToken: OWNER_ADDR })), pin, intent, null),
    /副标的/,
  );
  // 校验 keccak256 一致性（防编译期优化误报）
  assert.equal(keccak256(RUNTIME_CODE).toLowerCase(), RUNTIME_CODE_HASH);
});

test('前端表单 configToDraft / validateConfigDraft 支持 Kyber 与 apyUSD 完整往返与越界拒绝', () => {
  const draft = configToDraft(DEFAULT_APYX_EXEC_CONFIG);
  assert.equal(draft.kyberEnabled, false);
  assert.equal(draft.kyberSharePct, '50');
  assert.equal(draft.apyUsdEnabled, false);
  assert.equal(draft.crDropStepPct, '10');
  assert.equal(draft.minCappedCr, '0.2');

  const ok = validateConfigDraft({
    ...draft,
    kyberEnabled: true,
    kyberSharePct: '60',
    maxUnhedgedDustUsd: '150',
    apyUsdEnabled: true,
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.config.kyberEnabled, true);
    assert.equal(ok.config.kyberSharePct, 60);
    assert.equal(ok.config.maxUnhedgedDustUsd, 150);
    assert.equal(ok.config.apyUsdEnabled, true);
  }

  const badShare = validateConfigDraft({ ...draft, kyberSharePct: '120' });
  assert.equal(badShare.ok, false);
  if (!badShare.ok) assert.match(badShare.error, /Kyber|比例|份额|100/);

  const badDust = validateConfigDraft({ ...draft, maxUnhedgedDustUsd: '250' });
  assert.equal(badDust.ok, false);
  if (!badDust.ok) assert.match(badDust.error, /碎单|上限|USD|200/);
});

test('R3 回归：encodeVaultIntent 白名单 spender、撤权归一化 expectedAllowance=0、verifyWalletVault 强校 v2/v3 边界与护栏一致性', async () => {
  // 1) 非白名单 spender 必须拒绝
  assert.throws(() => encodeVaultIntent({
    action: 'approveSpender',
    vaultAddress: VAULT_ADDR,
    spender: OWNER_ADDR,
    token: 'USDC',
    amount: '100',
    expectedAllowanceRaw: '0',
  }), /白名单/);

  // 2) 撤销授权（amount=0）前后端统一归一化 expectedAllowance=0
  const revokeSpender = {
    action: 'approveSpender' as const,
    vaultAddress: VAULT_ADDR,
    spender: KYBER_DSLO_CONTRACTS.protocol,
    token: 'USDC' as const,
    amount: '0',
    expectedAllowanceRaw: '999000000',
  };
  assert.equal(
    encodeVaultIntent(revokeSpender).data,
    buildVaultOwnerCalldata(revokeSpender, { vaultAddress: VAULT_ADDR }).data,
  );

  // 3) buildVaultOwnerCalldata v3 setGuardConfig 省略副标的字段时默认为 0/0/false（与显式全零逐字节一致）
  const omittedCall = buildVaultOwnerCalldata({
    action: 'setGuardConfig',
    vaultAddress: VAULT_ADDR,
    vaultVersion: 3,
    guardConfig: {
      maxBuyPrice: '92000000',
      minSellPrice: '94000000',
      maxOrderDuration: 600,
      allowSellOrders: false,
    },
  }, { vaultAddress: VAULT_ADDR });
  const explicitZeroCall = buildVaultOwnerCalldata({
    action: 'setGuardConfig',
    vaultAddress: VAULT_ADDR,
    vaultVersion: 3,
    guardConfig: {
      maxBuyPrice: '92000000',
      minSellPrice: '94000000',
      maxOrderDuration: 600,
      allowSellOrders: false,
      secondaryMaxBuyPrice: '0',
      secondaryMinSellPrice: '0',
      allowSecondarySellOrders: false,
      maxProtocolFeeUnits: 100,
    },
  }, { vaultAddress: VAULT_ADDR });
  assert.equal(omittedCall.data, explicitZeroCall.data);

  // 4) validateVaultGuardDraft 拒绝半零副标的护栏，接受全零禁用
  const halfZero = validateVaultGuardDraft({
    ...DEFAULT_VAULT_V3_GUARD_DRAFT,
    secondaryMaxBuyPrice: '0',
    secondaryMinSellPrice: '1.22',
    allowSecondarySellOrders: false,
  });
  assert.equal(halfZero.ok, false);
  const fullZero = validateVaultGuardDraft({
    ...DEFAULT_VAULT_V3_GUARD_DRAFT,
    secondaryMaxBuyPrice: '0',
    secondaryMinSellPrice: '0',
    allowSecondarySellOrders: false,
  });
  assert.equal(fullZero.ok, true);

  // 5) verifyWalletVault 拦截 v2/v3 错配操作与护栏版本
  const nowSec = Math.floor(Date.now() / 1000);
  const makeProvider = (rawState: string) => ({
    async request({ method }: { method: string; params?: unknown[] }) {
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_getBlockByNumber') return { number: '0x1500000', timestamp: `0x${nowSec.toString(16)}` };
      if (method === 'eth_getCode') return RUNTIME_CODE;
      if (method === 'eth_call') return rawState;
      throw new Error(`unexpected method ${method}`);
    },
  });
  const pin = {
    vaultAddress: VAULT_ADDR,
    owner: OWNER_ADDR,
    operator: OP_ADDR,
    expectedCodeHash: RUNTIME_CODE_HASH,
    domainName: DOMAIN_NAME,
    domainVersion: DOMAIN_VERSION,
  };
  await assert.rejects(
    verifyWalletVault(makeProvider(encodeV2GetState()), pin, { action: 'advanceProtocolNonce', vaultAddress: VAULT_ADDR }, null),
    /v2.*不支持/,
  );
  await assert.rejects(
    verifyWalletVault(makeProvider(encodeV2GetState()), pin, {
      action: 'setGuardConfig',
      vaultAddress: VAULT_ADDR,
      vaultVersion: 3,
      guardConfig: {
        maxBuyPrice: '92000000',
        minSellPrice: '94000000',
        maxOrderDuration: 600,
        allowSellOrders: false,
        secondaryMaxBuyPrice: '0',
        secondaryMinSellPrice: '0',
        allowSecondarySellOrders: false,
        maxProtocolFeeUnits: 100,
      },
    }, null),
    /v2.*禁止发送 v3/,
  );
  await assert.rejects(
    verifyWalletVault(makeProvider(encodeV3GetState()), pin, {
      action: 'setGuardConfig',
      vaultAddress: VAULT_ADDR,
      guardConfig: {
        maxBuyPrice: '92000000',
        minSellPrice: '94000000',
        maxOrderDuration: 600,
        allowSellOrders: false,
      },
    }, null),
    /v3.*禁止发送 v2/,
  );
  await assert.rejects(
    verifyWalletVault(makeProvider(encodeV3GetState({ limitOrderProtocol: ZERO_ADDRESS })), pin, {
      action: 'advanceProtocolNonce',
      vaultAddress: VAULT_ADDR,
    }, null),
    /未启用 KyberSwap DSLO/,
  );
});
