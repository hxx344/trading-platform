// ApyxCowVault 合约与编译产物验证 + @ethereumjs/vm 全量攻防 / 结算模拟 / 确定性 Fuzz / 状态机 Invariant 测试（docs/apyx.md）。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { AbiCoder, Interface, TypedDataEncoder, Wallet, id } from 'ethers';
import {
  VAULT_ARTIFACT_FILE,
  VAULT_MOCKS_SOURCE,
  VAULT_SOURCE,
  compile,
  readSource,
  sourceHash,
} from '../scripts/apyx-compile.ts';
import {
  OFFLINE_ONLY_NOTICE,
  inspectVaultOnchain,
  runCli as runVaultCli,
} from '../scripts/deploy-apyx-vault.ts';
import type { RpcCall, RpcClient, RpcOutcome } from '../src/mev/rpc.ts';
import { APYX_CONTRACTS, COW_CONTRACTS, ETH_MAINNET_CHAIN_ID, vaultHeadIsCurrent } from '../src/apyx/contracts.ts';
import {
  COW_DEFAULT_APP_DATA_HASH,
  COW_DOMAIN_NAME,
  COW_DOMAIN_VERSION,
  COW_MAINNET_DOMAIN_SEPARATOR_HEX,
  packCowOrderUid,
} from '../src/apyx/cow-eip712.ts';
import {
  VAULT_ABI,
  VAULT_CREATION_CODE,
  VAULT_IMMUTABLE_OFFSETS,
  VAULT_IMMUTABLE_REFERENCES,
  VAULT_RUNTIME_CODE,
  VAULT_SOURCE_SHA256,
} from '../src/apyx/vault-artifact.ts';
import {
  DEFAULT_VAULT_GUARD_CONFIG,
  VAULT_BALANCE_ERC20,
  VAULT_EIP712_NAME,
  VAULT_EIP712_VERSION,
  VAULT_KIND_SELL,
  VAULT_MAX_APX_APPROVAL,
  VAULT_MAX_USDC_APPROVAL,
  classifyVaultRuntime,
  computeVaultDomainSeparator,
  computeVaultOrderApprovalDigest,
  decodeVaultState,
  encodeAcceptOwnershipCall,
  encodeApproveRelayerCall,
  encodeBumpOrderEpochCall,
  encodeCancelOwnershipTransferCall,
  encodeEmergencyPauseCall,
  encodeGetGuardConfigCall,
  encodeGetVaultStateCall,
  encodeInspectOrderCall,
  encodeInvalidateCowOrderCall,
  encodeInvalidateCowOrdersCall,
  encodeIsValidSignatureCall,
  encodePauseCall,
  encodeRescueErc20Call,
  encodeRevokeRelayerApprovalsCall,
  encodeSetGuardConfigCall,
  encodeSetOperatorCall,
  encodeTransferOwnershipCall,
  encodeUnpauseCall,
  encodeVaultDeploymentData,
  encodeVaultEip1271Signature,
  encodeWithdrawEthCall,
  encodeWithdrawTokenCall,
  signVaultOrderApproval,
  validateGuardConfig,
  type VaultCowOrderStruct,
  type VaultGuardConfig,
} from '../src/apyx/vault-deploy.ts';
import { AbiReader, hexOf, selector } from '../src/mev/codec.ts';

const require = createRequire(import.meta.url);
const fromVm = createRequire(require.resolve('@ethereumjs/vm'));
/* eslint-disable @typescript-eslint/no-explicit-any */
const { createVM } = require('@ethereumjs/vm') as any;
const util = fromVm('@ethereumjs/util') as any;
const { createBlock } = fromVm('@ethereumjs/block') as any;
const { Common, Mainnet, Sepolia, Hardfork } = fromVm('@ethereumjs/common') as any;

const compiled = compile([VAULT_SOURCE, VAULT_MOCKS_SOURCE]);
const vaultIface = new Interface(VAULT_ABI as unknown as any[]);
const mockErc20Iface = new Interface(compiled.get('MockApyxERC20')!.abi as unknown as any[]);
const mockOracleIface = new Interface(compiled.get('MockChainlinkCrOracle')!.abi as unknown as any[]);
const mockRelayerIface = new Interface(compiled.get('MockVaultRelayer')!.abi as unknown as any[]);
const mockSettlementIface = new Interface(compiled.get('MockGPv2Settlement')!.abi as unknown as any[]);
const abiCoder = AbiCoder.defaultAbiCoder();

const DEPLOYER = '0x' + '11'.repeat(20);
const OWNER_WALLET = new Wallet('0x1111111111111111111111111111111111111111111111111111111111111111');
const NEW_OWNER_WALLET = new Wallet('0x2222222222222222222222222222222222222222222222222222222222222222');
const OPERATOR_WALLET = new Wallet('0x3333333333333333333333333333333333333333333333333333333333333333');
const OPERATOR2_WALLET = new Wallet('0x4444444444444444444444444444444444444444444444444444444444444444');
const STRANGER_WALLET = new Wallet('0x5555555555555555555555555555555555555555555555555555555555555555');

const OWNER = OWNER_WALLET.address.toLowerCase();
const NEW_OWNER = NEW_OWNER_WALLET.address.toLowerCase();
const OPERATOR = OPERATOR_WALLET.address.toLowerCase();
const OPERATOR2 = OPERATOR2_WALLET.address.toLowerCase();
const STRANGER = STRANGER_WALLET.address.toLowerCase();

const USDC = APYX_CONTRACTS.usdc.toLowerCase();
const APX_USD = APYX_CONTRACTS.apxUsd.toLowerCase();
const SETTLEMENT = COW_CONTRACTS.settlement.toLowerCase();
const RELAYER = COW_CONTRACTS.vaultRelayer.toLowerCase();
const CR_ORACLE = APYX_CONTRACTS.crOracle.toLowerCase();

const ERC1271_MAGIC = '0x1626ba7e';
const ERC1271_INVALID = '0xffffffff';
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

const REASON = {
  OK: 0,
  WRONG_CHAIN: 1,
  PAUSED: 2,
  INVALIDATED_ORDER: 3,
  OPERATOR_UNSET: 4,
  MALFORMED_SIGNATURE: 5,
  EPOCH_MISMATCH: 6,
  DIGEST_MISMATCH: 7,
  BAD_SIGNATURE: 8,
  WRONG_SIGNER: 9,
  BAD_RECEIVER: 10,
  BAD_TOKENS: 11,
  BAD_FEE_OR_KIND: 12,
  BAD_PARTIAL_OR_BALANCE: 13,
  BAD_VALID_TO: 14,
  AMOUNT_BOUNDS: 15,
  SELL_DISABLED: 16,
  ORACLE_INVALID: 17,
  ORACLE_STALE: 18,
  ORACLE_BOUNDS: 19,
  PRICE_OUT_OF_BOUNDS: 20,
} as const;

const COW_DOMAIN = {
  name: COW_DOMAIN_NAME,
  version: COW_DOMAIN_VERSION,
  chainId: Number(ETH_MAINNET_CHAIN_ID),
  verifyingContract: COW_CONTRACTS.settlement,
};

const ORDER_TYPES = {
  Order: [
    { name: 'sellToken', type: 'address' },
    { name: 'buyToken', type: 'address' },
    { name: 'receiver', type: 'address' },
    { name: 'sellAmount', type: 'uint256' },
    { name: 'buyAmount', type: 'uint256' },
    { name: 'validTo', type: 'uint32' },
    { name: 'appData', type: 'bytes32' },
    { name: 'feeAmount', type: 'uint256' },
    { name: 'kind', type: 'string' },
    { name: 'partiallyFillable', type: 'bool' },
    { name: 'sellTokenBalance', type: 'string' },
    { name: 'buyTokenBalance', type: 'string' },
  ],
};

interface EvmLog {
  address: string;
  topics: string[];
  data: string;
}

interface CallResult {
  ok: boolean;
  data: string;
  created: string | null;
  logs: EvmLog[];
}

function errorSelectorOf(result: CallResult): string {
  return result.data.slice(0, 10).toLowerCase();
}

function cowOrderDigestWithEthers(order: {
  sellToken: string;
  buyToken: string;
  receiver: string;
  sellAmount: bigint;
  buyAmount: bigint;
  validTo: number;
  appData: string;
  feeAmount?: bigint;
  kindString?: string;
  partiallyFillable?: boolean;
  sellTokenBalanceString?: string;
  buyTokenBalanceString?: string;
}): string {
  return TypedDataEncoder.hash(COW_DOMAIN, ORDER_TYPES, {
    sellToken: order.sellToken,
    buyToken: order.buyToken,
    receiver: order.receiver,
    sellAmount: order.sellAmount.toString(),
    buyAmount: order.buyAmount.toString(),
    validTo: order.validTo,
    appData: order.appData,
    feeAmount: (order.feeAmount ?? 0n).toString(),
    kind: order.kindString ?? 'sell',
    partiallyFillable: order.partiallyFillable ?? false,
    sellTokenBalance: order.sellTokenBalanceString ?? 'erc20',
    buyTokenBalance: order.buyTokenBalanceString ?? 'erc20',
  }).toLowerCase();
}

function orderToTuple(order: VaultCowOrderStruct): unknown[] {
  return [
    order.sellToken,
    order.buyToken,
    order.receiver,
    order.sellAmount,
    order.buyAmount,
    order.validTo,
    order.appData,
    order.feeAmount ?? 0n,
    order.kind ?? VAULT_KIND_SELL,
    order.partiallyFillable ?? false,
    order.sellTokenBalance ?? VAULT_BALANCE_ERC20,
    order.buyTokenBalance ?? VAULT_BALANCE_ERC20,
  ];
}

function makeOrder(
  vaultAddress: string,
  overrides: Partial<VaultCowOrderStruct> & { nowSec?: number },
): VaultCowOrderStruct {
  const nowSec = overrides.nowSec ?? 1_800_000_000;
  return {
    sellToken: overrides.sellToken ?? USDC,
    buyToken: overrides.buyToken ?? APX_USD,
    receiver: overrides.receiver ?? vaultAddress,
    sellAmount: overrides.sellAmount ?? 1_000_000_000n, // 1000 USDC
    buyAmount: overrides.buyAmount ?? 1_100n * 10n ** 18n, // 1100 apxUSD (~0.909 USDC/apxUSD)
    validTo: overrides.validTo ?? nowSec + 180,
    appData: overrides.appData ?? COW_DEFAULT_APP_DATA_HASH,
    feeAmount: overrides.feeAmount ?? 0n,
    kind: overrides.kind ?? VAULT_KIND_SELL,
    partiallyFillable: overrides.partiallyFillable ?? false,
    sellTokenBalance: overrides.sellTokenBalance ?? VAULT_BALANCE_ERC20,
    buyTokenBalance: overrides.buyTokenBalance ?? VAULT_BALANCE_ERC20,
  };
}

async function createTestWorld(options: {
  owner?: string;
  operator?: string;
  guardConfig?: VaultGuardConfig;
  timestamp?: bigint;
  crAnswer?: bigint;
  usdcSilent?: boolean;
  usdcZeroReset?: boolean;
} = {}) {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  let blockNumber = 26_566_200n;
  let blockTimestamp = options.timestamp ?? 1_800_000_000n;

  async function call(
    from: string,
    to: string | null,
    data: string,
    opts: { value?: bigint; isStatic?: boolean } = {},
  ): Promise<CallResult> {
    const result = await vm.evm.runCall({
      caller: util.createAddressFromString(from),
      ...(to ? { to: util.createAddressFromString(to) } : {}),
      data: util.hexToBytes(data),
      value: opts.value ?? 0n,
      isStatic: opts.isStatic ?? false,
      gasLimit: 30_000_000n,
      block: createBlock({ header: { number: blockNumber, timestamp: blockTimestamp } }, { common }),
    });
    const exec = result.execResult;
    return {
      ok: exec.exceptionError === undefined,
      data: util.bytesToHex(exec.returnValue).toLowerCase(),
      created: result.createdAddress ? String(result.createdAddress).toLowerCase() : null,
      logs: (exec.logs ?? []).map((log: [Uint8Array, Uint8Array[], Uint8Array]) => ({
        address: util.bytesToHex(log[0]).toLowerCase(),
        topics: log[1].map((topic: Uint8Array) => util.bytesToHex(topic).toLowerCase()),
        data: util.bytesToHex(log[2]).toLowerCase(),
      })),
    };
  }

  async function fundEth(address: string, wei: bigint): Promise<void> {
    const addr = util.createAddressFromString(address);
    const acc = (await vm.stateManager.getAccount(addr)) ?? new (fromVm('@ethereumjs/util').Account)();
    await vm.stateManager.putAccount(addr, acc);
    await vm.stateManager.modifyAccountFields(addr, { balance: acc.balance + wei });
  }

  async function ethBalance(address: string): Promise<bigint> {
    const acc = await vm.stateManager.getAccount(util.createAddressFromString(address));
    return acc ? acc.balance : 0n;
  }

  async function putMockAt(mainnetAddress: string, contractName: string): Promise<void> {
    const runtime = compiled.get(contractName)!.runtime;
    await vm.stateManager.putCode(util.createAddressFromString(mainnetAddress), util.hexToBytes(runtime));
  }

  // 在以太坊主网硬编码地址安装 Mock 协议合约
  await putMockAt(USDC, 'MockApyxERC20');
  await putMockAt(APX_USD, 'MockApyxERC20');
  await putMockAt(CR_ORACLE, 'MockChainlinkCrOracle');
  await putMockAt(RELAYER, 'MockVaultRelayer');
  await putMockAt(SETTLEMENT, 'MockGPv2Settlement');

  const sendMock = async (to: string, iface: Interface, fn: string, args: readonly unknown[]) => {
    const res = await call(DEPLOYER, to, iface.encodeFunctionData(fn, args));
    assert.ok(res.ok, `${fn} 调用失败：${res.data}`);
    return res;
  };

  await sendMock(USDC, mockErc20Iface, 'configure', [6, options.usdcSilent ?? false, options.usdcZeroReset ?? false]);
  await sendMock(APX_USD, mockErc20Iface, 'configure', [18, false, false]);
  await sendMock(RELAYER, mockRelayerIface, 'init', [SETTLEMENT]);
  await sendMock(SETTLEMENT, mockSettlementIface, 'init', [RELAYER]);

  const initialRoundId = (1n << 64n) | 800n;
  const initialAnswer = options.crAnswer ?? 98_960_000n; // 0.9896 CR
  await sendMock(CR_ORACLE, mockOracleIface, 'setRoundData', [
    initialRoundId,
    initialAnswer,
    blockTimestamp - 30n,
    blockTimestamp - 15n,
    initialRoundId,
  ]);

  // 为所有测试地址充入充足测试 ETH 以便发送交易
  for (const addr of [DEPLOYER, OWNER, NEW_OWNER, OPERATOR, OPERATOR2, STRANGER]) {
    await fundEth(addr, 100n * 10n ** 18n);
  }

  const deployVault = async (
    ownerAddr = options.owner ?? OWNER,
    operatorAddr = options.operator ?? OPERATOR,
    cfg = options.guardConfig ?? DEFAULT_VAULT_GUARD_CONFIG,
  ): Promise<string> => {
    const made = await call(DEPLOYER, null, encodeVaultDeploymentData(ownerAddr, operatorAddr, cfg));
    assert.ok(made.ok && made.created, `部署 ApyxCowVault 失败：${made.data}`);
    return made.created!;
  };

  const creationNonce: bigint = (await vm.stateManager.getAccount(util.createAddressFromString(DEPLOYER))).nonce;
  const vault = await deployVault();

  const deployContract = async (name: string, argsData = '0x'): Promise<string> => {
    const creation = compiled.get(name)!.creation;
    const made = await call(DEPLOYER, null, creation + argsData.slice(2));
    assert.ok(made.ok && made.created, `部署 ${name} 失败：${made.data}`);
    return made.created!;
  };

  const balanceOf = async (token: string, account: string): Promise<bigint> => {
    const res = await call(DEPLOYER, token, mockErc20Iface.encodeFunctionData('balanceOf', [account]), { isStatic: true });
    assert.ok(res.ok);
    return new AbiReader(res.data).uint(0);
  };

  const allowanceOf = async (token: string, ownerAddr: string, spender: string): Promise<bigint> => {
    const res = await call(DEPLOYER, token, mockErc20Iface.encodeFunctionData('allowance', [ownerAddr, spender]), { isStatic: true });
    assert.ok(res.ok);
    return new AbiReader(res.data).uint(0);
  };

  const mint = async (token: string, to: string, amount: bigint): Promise<void> => {
    await sendMock(token, mockErc20Iface, 'mint', [to, amount]);
  };

  const filledAmountOf = async (orderUid: string): Promise<bigint> => {
    const res = await call(DEPLOYER, SETTLEMENT, mockSettlementIface.encodeFunctionData('filledAmount', [orderUid]), { isStatic: true });
    assert.ok(res.ok);
    return new AbiReader(res.data).uint(0);
  };

  const isValidSig = async (vaultAddr: string, orderDigest: string, sigHex: string): Promise<CallResult> =>
    call(SETTLEMENT, vaultAddr, encodeIsValidSignatureCall(orderDigest, sigHex), { isStatic: true });

  const inspectOrder = async (
    vaultAddr: string,
    orderDigest: string,
    sigHex: string,
  ): Promise<{ ok: boolean; valid: boolean; reasonCode: number }> => {
    const res = await call(STRANGER, vaultAddr, encodeInspectOrderCall(orderDigest, sigHex), { isStatic: true });
    if (!res.ok) return { ok: false, valid: false, reasonCode: -1 };
    const [valid, reasonCode] = vaultIface.decodeFunctionResult('inspectOrder', res.data);
    return { ok: true, valid: Boolean(valid), reasonCode: Number(reasonCode) };
  };

  const readEpoch = async (vaultAddr = vault): Promise<bigint> => {
    const res = await call(DEPLOYER, vaultAddr, vaultIface.encodeFunctionData('orderEpoch'), { isStatic: true });
    assert.ok(res.ok);
    return new AbiReader(res.data).uint(0);
  };

  const codeOf = async (address: string): Promise<string> =>
    util.bytesToHex(await vm.stateManager.getCode(util.createAddressFromString(address))).toLowerCase();

  return {
    vm,
    vault,
    creationNonce,
    call,
    deployVault,
    deployContract,
    fundEth,
    ethBalance,
    balanceOf,
    allowanceOf,
    mint,
    filledAmountOf,
    isValidSig,
    inspectOrder,
    readEpoch,
    codeOf,
    sendMock,
    getTimestamp: () => blockTimestamp,
    setTimestamp: (ts: bigint) => {
      blockTimestamp = ts;
    },
    advanceTime: (deltaSec: bigint) => {
      blockTimestamp += deltaSec;
    },
    setOracle: async (
      answer: bigint,
      updatedAt = blockTimestamp - 10n,
      roundId = (1n << 64n) | 801n,
      answeredInRound = roundId,
      startedAt = updatedAt - 10n,
    ) => {
      await sendMock(CR_ORACLE, mockOracleIface, 'setRoundData', [
        roundId,
        answer,
        startedAt,
        updatedAt,
        answeredInRound,
      ]);
    },
  };
}

function buildSignedVaultOrder(
  vaultAddress: string,
  order: VaultCowOrderStruct,
  epoch: bigint,
  signerKey: string,
  overrides: {
    orderDigest?: string;
    approvalDigestVault?: string;
    approvalEpoch?: bigint;
    approvalChainId?: bigint;
    operatorSigHex?: string;
  } = {},
) {
  const orderDigest = overrides.orderDigest ?? cowOrderDigestWithEthers(order);
  const operatorSig = overrides.operatorSigHex ?? signVaultOrderApproval(
    overrides.approvalDigestVault ?? vaultAddress,
    orderDigest,
    overrides.approvalEpoch ?? epoch,
    signerKey,
    overrides.approvalChainId ?? ETH_MAINNET_CHAIN_ID,
  );
  const signature = encodeVaultEip1271Signature(order, epoch, operatorSig);
  const orderUid = packCowOrderUid(
    Uint8Array.from(Buffer.from(orderDigest.slice(2), 'hex')),
    vaultAddress,
    order.validTo,
  );
  return { orderDigest, operatorSig, signature, orderUid };
}

test('入库编译产物与源码一致，部署字节码与 ABI/EIP-712 编码器与 ethers 逐字节一致', async () => {
  const built = compiled.get('ApyxCowVault')!;
  assert.equal(VAULT_SOURCE_SHA256, sourceHash(readSource(VAULT_SOURCE)), `${VAULT_ARTIFACT_FILE} 源码哈希不符`);
  assert.equal(VAULT_CREATION_CODE, built.creation);
  assert.equal(VAULT_RUNTIME_CODE, built.runtime);
  assert.deepEqual([...VAULT_IMMUTABLE_OFFSETS], built.immutables);
  assert.deepEqual(VAULT_IMMUTABLE_REFERENCES, built.immutableReferences);
  assert.equal(VAULT_IMMUTABLE_OFFSETS.length, 0);

  const w = await createTestWorld();
  assert.equal(await w.codeOf(w.vault), VAULT_RUNTIME_CODE);
  assert.equal(classifyVaultRuntime(await w.codeOf(w.vault)), 'current');
  assert.equal(classifyVaultRuntime('0x'), 'unknown');
  const legacyCode = readFileSync(new URL('./fixtures/apyx-vault-v0.196.0-runtime.hex', import.meta.url), 'utf8').trim();
  assert.equal(classifyVaultRuntime(legacyCode), 'legacy');
  assert.equal(classifyVaultRuntime(legacyCode.slice(0, -2) + (legacyCode.endsWith('00') ? '01' : '00')), 'unknown');
  assert.equal(vaultIface.hasFunction('approveRelayer(address,uint256)'), false);

  // 校验 vault-deploy.ts 与 ethers Interface / TypedDataEncoder 逐字节一致
  const cfgTuple = [
    DEFAULT_VAULT_GUARD_CONFIG.minOracleCr,
    DEFAULT_VAULT_GUARD_CONFIG.maxOracleCr,
    BigInt(DEFAULT_VAULT_GUARD_CONFIG.maxOracleStaleSec),
    DEFAULT_VAULT_GUARD_CONFIG.ownerMaxBuyPrice,
    BigInt(DEFAULT_VAULT_GUARD_CONFIG.minBuyDiscountBps),
    BigInt(DEFAULT_VAULT_GUARD_CONFIG.maxOrderDuration),
    DEFAULT_VAULT_GUARD_CONFIG.allowSellOrders,
    DEFAULT_VAULT_GUARD_CONFIG.ownerMinSellPrice,
    BigInt(DEFAULT_VAULT_GUARD_CONFIG.minSellCrRatioBps),
  ];
  assert.equal(
    encodeVaultDeploymentData(OWNER, OPERATOR, DEFAULT_VAULT_GUARD_CONFIG),
    (VAULT_CREATION_CODE + abiCoder.encode(
      ['address', 'address', 'tuple(uint256,uint256,uint256,uint256,uint16,uint16,bool,uint256,uint16)'],
      [OWNER, OPERATOR, cfgTuple],
    ).slice(2)).toLowerCase(),
  );

  // 校验 Vault 自身 EIP-712 Domain 与 VaultOrderApproval 与链上一致
  const vaultDomain = {
    name: VAULT_EIP712_NAME,
    version: VAULT_EIP712_VERSION,
    chainId: 1,
    verifyingContract: w.vault,
  };
  const approvalTypes = {
    VaultOrderApproval: [
      { name: 'orderDigest', type: 'bytes32' },
      { name: 'epoch', type: 'uint256' },
    ],
  };
  assert.equal(hexOf(computeVaultDomainSeparator(w.vault)), TypedDataEncoder.hashDomain(vaultDomain).toLowerCase());

  const domainRes = await w.call(DEPLOYER, w.vault, vaultIface.encodeFunctionData('vaultDomainSeparator'), { isStatic: true });
  assert.ok(domainRes.ok);
  assert.equal(domainRes.data, TypedDataEncoder.hashDomain(vaultDomain).toLowerCase());

  const cowDomainRes = await w.call(DEPLOYER, w.vault, vaultIface.encodeFunctionData('COW_DOMAIN_SEPARATOR'), { isStatic: true });
  assert.ok(cowDomainRes.ok);
  assert.equal(cowDomainRes.data, COW_MAINNET_DOMAIN_SEPARATOR_HEX);

  const sampleOrder = makeOrder(w.vault, { nowSec: Number(w.getTimestamp()) });
  const digest = cowOrderDigestWithEthers(sampleOrder);
  const expectedAuthDigest = TypedDataEncoder.hash(vaultDomain, approvalTypes, {
    orderDigest: digest,
    epoch: 1n,
  }).toLowerCase();
  assert.equal(hexOf(computeVaultOrderApprovalDigest(w.vault, digest, 1n)), expectedAuthDigest);

  const chainAuthRes = await w.call(DEPLOYER, w.vault, vaultIface.encodeFunctionData('computeVaultAuthDigest', [digest, 1n]), { isStatic: true });
  assert.ok(chainAuthRes.ok);
  assert.equal(chainAuthRes.data, expectedAuthDigest);

  // 校验所有编码器与 ethers Interface 逐字节一致
  const fakeUid = '0x' + 'ab'.repeat(32) + w.vault.slice(2) + '6b4a0000';
  assert.equal(encodeApproveRelayerCall('USDC', 0n, 500_000_000n), vaultIface.encodeFunctionData('approveRelayer', [USDC, 0n, 500_000_000n]).toLowerCase());
  assert.equal(encodeRevokeRelayerApprovalsCall(), vaultIface.encodeFunctionData('revokeRelayerApprovals').toLowerCase());
  assert.equal(encodeSetOperatorCall(OPERATOR2), vaultIface.encodeFunctionData('setOperator', [OPERATOR2]).toLowerCase());
  assert.equal(encodeSetGuardConfigCall(DEFAULT_VAULT_GUARD_CONFIG), vaultIface.encodeFunctionData('setGuardConfig', [cfgTuple]).toLowerCase());
  assert.equal(encodePauseCall(), vaultIface.encodeFunctionData('pause').toLowerCase());
  assert.equal(encodeUnpauseCall(), vaultIface.encodeFunctionData('unpause').toLowerCase());
  assert.equal(encodeEmergencyPauseCall(), vaultIface.encodeFunctionData('emergencyPause').toLowerCase());
  assert.equal(encodeBumpOrderEpochCall(), vaultIface.encodeFunctionData('bumpOrderEpoch').toLowerCase());
  assert.equal(encodeInvalidateCowOrderCall(fakeUid), vaultIface.encodeFunctionData('invalidateCowOrder', [fakeUid]).toLowerCase());
  assert.equal(encodeInvalidateCowOrdersCall([fakeUid]), vaultIface.encodeFunctionData('invalidateCowOrders', [[fakeUid]]).toLowerCase());
  assert.equal(encodeTransferOwnershipCall(NEW_OWNER), vaultIface.encodeFunctionData('transferOwnership', [NEW_OWNER]).toLowerCase());
  assert.equal(encodeCancelOwnershipTransferCall(), vaultIface.encodeFunctionData('cancelOwnershipTransfer').toLowerCase());
  assert.equal(encodeAcceptOwnershipCall(), vaultIface.encodeFunctionData('acceptOwnership').toLowerCase());
  assert.equal(encodeWithdrawTokenCall(USDC, OWNER, 1000n), vaultIface.encodeFunctionData('withdrawToken', [USDC, OWNER, 1000n]).toLowerCase());
  assert.equal(encodeRescueErc20Call(APX_USD, OWNER), vaultIface.encodeFunctionData('rescueERC20', [APX_USD, OWNER]).toLowerCase());
  assert.equal(encodeWithdrawEthCall(OWNER, 12345n), vaultIface.encodeFunctionData('withdrawETH', [OWNER, 12345n]).toLowerCase());
  assert.equal(encodeGetVaultStateCall(), vaultIface.encodeFunctionData('getVaultState').toLowerCase());
  assert.equal(encodeGetGuardConfigCall(), vaultIface.encodeFunctionData('getGuardConfig').toLowerCase());

  const stateRes = await w.call(DEPLOYER, w.vault, encodeGetVaultStateCall(), { isStatic: true });
  assert.ok(stateRes.ok);
  const decodedState = decodeVaultState(stateRes.data);
  assert.equal(decodedState.owner, OWNER);
  assert.equal(decodedState.operator, OPERATOR);
  assert.equal(decodedState.paused, false);
  assert.equal(decodedState.orderEpoch, 1n);
  assert.equal(decodedState.minBuyDiscountBps, 800);
  const withStateWord = (index: number, word: bigint) => {
    const offset = 2 + 64 * index;
    return stateRes.data.slice(0, offset) + word.toString(16).padStart(64, '0') + stateRes.data.slice(offset + 64);
  };
  assert.throws(() => decodeVaultState(stateRes.data + '00'), /14 个 ABI 字/);
  assert.throws(() => decodeVaultState(withStateWord(0, (1n << 160n) + BigInt(OWNER))), /地址/);
  assert.throws(() => decodeVaultState(withStateWord(11, 2n)), /布尔值/);

  // ERC-165 支持校验
  const sup1271 = await w.call(DEPLOYER, w.vault, vaultIface.encodeFunctionData('supportsInterface', [ERC1271_MAGIC]), { isStatic: true });
  const sup165 = await w.call(DEPLOYER, w.vault, vaultIface.encodeFunctionData('supportsInterface', ['0x01ffc9a7']), { isStatic: true });
  const supBad = await w.call(DEPLOYER, w.vault, vaultIface.encodeFunctionData('supportsInterface', ['0xdeadbeef']), { isStatic: true });
  assert.equal(new AbiReader(sup1271.data).uint(0), 1n);
  assert.equal(new AbiReader(sup165.data).uint(0), 1n);
  assert.equal(new AbiReader(supBad.data).uint(0), 0n);
});

test('冷热分权与 Ownable2Step：禁用 renounceOwnership、operator 链上零资金/授权/解停权限', async () => {
  const w = await createTestWorld();

  // 部署防呆：owner==0 或 owner==operator 均失败；operator==0 允许（但签单拒签）
  assert.equal((await w.call(DEPLOYER, null, (VAULT_CREATION_CODE + abiCoder.encode(
    ['address', 'address', 'tuple(uint256,uint256,uint256,uint256,uint16,uint16,bool,uint256,uint16)'],
    ['0x' + '00'.repeat(20), OPERATOR, [80_000_000n, 100_000_000n, 604800n, 92_000_000n, 800n, 600n, false, 90_000_000n, 9500n]],
  ).slice(2)))).ok, false);
  assert.equal((await w.call(DEPLOYER, null, (VAULT_CREATION_CODE + abiCoder.encode(
    ['address', 'address', 'tuple(uint256,uint256,uint256,uint256,uint16,uint16,bool,uint256,uint16)'],
    [OWNER, OWNER, [80_000_000n, 100_000_000n, 604800n, 92_000_000n, 800n, 600n, false, 90_000_000n, 9500n]],
  ).slice(2)))).ok, false);

  await w.mint(USDC, w.vault, 5_000_000_000n);
  await w.mint(APX_USD, w.vault, 5_000n * 10n ** 18n);

  // operator 与 stranger 绝不能调用任何 owner 专属函数
  for (const caller of [OPERATOR, STRANGER]) {
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodeWithdrawTokenCall(USDC, caller, 1n))), selector('NotOwner()'));
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodeRescueErc20Call(APX_USD, caller))), selector('NotOwner()'));
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodeWithdrawEthCall(caller, 1n))), selector('NotOwner()'));
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodeApproveRelayerCall('USDC', 0n, 100n))), selector('NotOwner()'));
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodeRevokeRelayerApprovalsCall())), selector('NotOwner()'));
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodeSetOperatorCall(STRANGER))), selector('NotOwner()'));
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodeSetGuardConfigCall(DEFAULT_VAULT_GUARD_CONFIG))), selector('NotOwner()'));
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodePauseCall())), selector('NotOwner()'));
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodeUnpauseCall())), selector('NotOwner()'));
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodeTransferOwnershipCall(caller))), selector('NotOwner()'));
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, vaultIface.encodeFunctionData('renounceOwnership'))), selector('NotOwner()'));
  }

  // renounceOwnership 对 owner 也永久禁用
  assert.equal(
    errorSelectorOf(await w.call(OWNER, w.vault, vaultIface.encodeFunctionData('renounceOwnership'))),
    selector('OwnershipRenounceDisabled()'),
  );

  // operator 可紧急熔断暂停，但无权 unpause
  assert.ok((await w.call(OPERATOR, w.vault, encodeEmergencyPauseCall())).ok);
  assert.equal(decodeVaultState((await w.call(DEPLOYER, w.vault, encodeGetVaultStateCall())).data).paused, true);
  assert.equal(errorSelectorOf(await w.call(OPERATOR, w.vault, encodeUnpauseCall())), selector('NotOwner()'));
  assert.ok((await w.call(OWNER, w.vault, encodeUnpauseCall())).ok);
  assert.equal(decodeVaultState((await w.call(DEPLOYER, w.vault, encodeGetVaultStateCall())).data).paused, false);

  // Ownable2Step 两步交接、禁止与 operator 重合及撤销交接
  assert.equal(errorSelectorOf(await w.call(OWNER, w.vault, encodeTransferOwnershipCall(OPERATOR))), selector('InvalidAddress()'));
  assert.equal(errorSelectorOf(await w.call(OWNER, w.vault, encodeTransferOwnershipCall(w.vault))), selector('InvalidAddress()'));
  assert.ok((await w.call(OWNER, w.vault, encodeTransferOwnershipCall(NEW_OWNER))).ok);
  // pendingOwner 产生期间，禁止把 operator 设为 pendingOwner
  assert.equal(errorSelectorOf(await w.call(OWNER, w.vault, encodeSetOperatorCall(NEW_OWNER))), selector('InvalidAddress()'));
  // 未 accept 前 NEW_OWNER 仍无权操作
  assert.equal(errorSelectorOf(await w.call(NEW_OWNER, w.vault, encodePauseCall())), selector('NotOwner()'));
  assert.equal(errorSelectorOf(await w.call(STRANGER, w.vault, encodeAcceptOwnershipCall())), selector('NotPendingOwner()'));
  // cancelOwnershipTransfer 可取消待交接
  assert.ok((await w.call(OWNER, w.vault, encodeCancelOwnershipTransferCall())).ok);
  assert.equal(errorSelectorOf(await w.call(NEW_OWNER, w.vault, encodeAcceptOwnershipCall())), selector('NotPendingOwner()'));

  // 完成交接后旧 owner 立即失权
  assert.ok((await w.call(OWNER, w.vault, encodeTransferOwnershipCall(NEW_OWNER))).ok);
  assert.ok((await w.call(NEW_OWNER, w.vault, encodeAcceptOwnershipCall())).ok);
  assert.equal(decodeVaultState((await w.call(DEPLOYER, w.vault, encodeGetVaultStateCall())).data).owner, NEW_OWNER);
  assert.equal(errorSelectorOf(await w.call(OWNER, w.vault, encodePauseCall())), selector('NotOwner()'));
  assert.ok((await w.call(NEW_OWNER, w.vault, encodeSetOperatorCall(OPERATOR2))).ok);
});

test('有界授权（含 USDT 式非零先归零与无返回值代币）、ETH 拒收与强制注入救援、重入攻击 PoC', async () => {
  const w = await createTestWorld({ usdcSilent: true, usdcZeroReset: true });

  // 非白名单代币与超上限授权均拒绝
  const randomToken = await w.deployContract('MockApyxERC20');
  assert.equal(errorSelectorOf(await w.call(OWNER, w.vault, vaultIface.encodeFunctionData('approveRelayer', [randomToken, 0n, 100n]))), selector('UnsupportedToken()'));
  assert.equal(errorSelectorOf(await w.call(OWNER, w.vault, vaultIface.encodeFunctionData('approveRelayer', [USDC, 0n, VAULT_MAX_USDC_APPROVAL + 1n]))), selector('ApprovalCapExceeded(uint256,uint256)'));
  assert.equal(errorSelectorOf(await w.call(OWNER, w.vault, vaultIface.encodeFunctionData('approveRelayer', [APX_USD, 0n, VAULT_MAX_APX_APPROVAL + 1n]))), selector('ApprovalCapExceeded(uint256,uint256)'));
  assert.equal(errorSelectorOf(await w.call(OWNER, w.vault, vaultIface.encodeFunctionData('approveRelayer', [USDC, 0n, (1n << 256n) - 1n]))), selector('ApprovalCapExceeded(uint256,uint256)'));

  // USDC 为 silent=true 且 requireZeroReset=true：非零覆盖必须先归零再设为目标值，且无返回值也成功
  assert.ok((await w.call(OWNER, w.vault, encodeApproveRelayerCall('USDC', 0n, 500_000_000n))).ok);
  assert.equal(await w.allowanceOf(USDC, w.vault, RELAYER), 500_000_000n);
  assert.ok((await w.call(OWNER, w.vault, encodeApproveRelayerCall('USDC', 500_000_000n, 1_200_000_000n))).ok);
  assert.equal(await w.allowanceOf(USDC, w.vault, RELAYER), 1_200_000_000n);
  assert.ok((await w.call(OWNER, w.vault, encodeApproveRelayerCall('apxUSD', 0n, 300n * 10n ** 18n))).ok);
  assert.equal(await w.allowanceOf(APX_USD, w.vault, RELAYER), 300n * 10n ** 18n);
  assert.ok((await w.call(OWNER, w.vault, encodeRevokeRelayerApprovalsCall())).ok);
  assert.equal(await w.allowanceOf(USDC, w.vault, RELAYER), 0n);
  assert.equal(await w.allowanceOf(APX_USD, w.vault, RELAYER), 0n);

  // 拒收意外转入 ETH（receive 与 fallback），但强制注入（如 coinbase/selfdestruct）的 ETH 可由 owner 提走
  assert.equal(errorSelectorOf(await w.call(OWNER, w.vault, '0x', { value: 10n ** 17n })), selector('EthNotAccepted()'));
  assert.equal(errorSelectorOf(await w.call(STRANGER, w.vault, '0xdeadbeef', { value: 10n ** 17n })), selector('EthNotAccepted()'));
  await w.fundEth(w.vault, 5n * 10n ** 17n);
  assert.equal(await w.ethBalance(w.vault), 5n * 10n ** 17n);

  // ETH 回调重入攻击 PoC
  const attacker = await w.deployContract('MockEthReentrancyAttacker', abiCoder.encode(['address'], [w.vault]));
  assert.ok((await w.call(OWNER, w.vault, encodeWithdrawEthCall(attacker, 10n ** 17n))).ok);
  const attackerAttempted = await w.call(DEPLOYER, attacker, '0x' + selector('attempted()').slice(2), { isStatic: true });
  const attackerReentered = await w.call(DEPLOYER, attacker, '0x' + selector('reenterSucceeded()').slice(2), { isStatic: true });
  assert.equal(new AbiReader(attackerAttempted.data).uint(0), 1n);
  assert.equal(new AbiReader(attackerReentered.data).uint(0), 0n, 'ETH 回调重入 withdrawETH 必须被 ReentrancyGuard 拦截');

  // ERC-20 钩子重入 withdrawToken & approveRelayer PoC
  await w.mint(USDC, w.vault, 2_000_000_000n);
  await w.sendMock(USDC, mockErc20Iface, 'setReenterHook', [w.vault, encodeWithdrawTokenCall(USDC, OWNER, 1_000_000n)]);
  assert.ok((await w.call(OWNER, w.vault, encodeWithdrawTokenCall(USDC, OWNER, 1_000_000_000n))).ok);
  assert.equal(await w.balanceOf(USDC, OWNER), 1_000_000_000n);
  const reenterOk1 = await w.call(DEPLOYER, USDC, mockErc20Iface.encodeFunctionData('reenterSucceeded'), { isStatic: true });
  assert.equal(new AbiReader(reenterOk1.data).uint(0), 0n, 'ERC-20 transfer 重入 withdrawToken 必须失败');

  await w.sendMock(USDC, mockErc20Iface, 'setReenterHook', [w.vault, encodeApproveRelayerCall('USDC', 0n, 999n)]);
  assert.ok((await w.call(OWNER, w.vault, encodeApproveRelayerCall('USDC', 0n, 500_000_000n))).ok);
  assert.equal(await w.allowanceOf(USDC, w.vault, RELAYER), 500_000_000n);
  const reenterOk2 = await w.call(DEPLOYER, USDC, mockErc20Iface.encodeFunctionData('reenterSucceeded'), { isStatic: true });
  assert.equal(new AbiReader(reenterOk2.data).uint(0), 0n, 'ERC-20 approve 重入 approveRelayer 必须失败');

  // 任意第三方 ERC-20 救援（含无返回值代币）
  await w.sendMock(randomToken, mockErc20Iface, 'configure', [18, true, false]);
  await w.mint(randomToken, w.vault, 42n * 10n ** 18n);
  assert.ok((await w.call(OWNER, w.vault, encodeRescueErc20Call(randomToken, OWNER))).ok);
  assert.equal(await w.balanceOf(randomToken, OWNER), 42n * 10n ** 18n);
  assert.equal(await w.balanceOf(randomToken, w.vault), 0n);
});

test('MockGPv2Settlement + MockVaultRelayer 端到端真实结算（买单 + 正盈余、卖单开关、休市 4 天长假预言机）', async () => {
  const w = await createTestWorld({ crAnswer: 98_960_000n }); // CR = 0.9896
  // maxBuyCap = floor(98_960_000 * 9200 / 10000) = 91_043_200 (0.910432)
  // ownerMaxBuyPrice = 0.92 => effectiveMaxBuy = 0.910432
  await w.mint(USDC, w.vault, 5_000_000_000n);
  await w.mint(APX_USD, SETTLEMENT, 20_000n * 10n ** 18n);
  await w.mint(USDC, SETTLEMENT, 20_000_000_000n);
  assert.ok((await w.call(OWNER, w.vault, encodeApproveRelayerCall('USDC', 0n, 2_000_000_000n))).ok);

  const nowSec = Number(w.getTimestamp());
  // 1000 USDC 买 1100 apxUSD（限价 ~0.90909091 <= 0.910432）
  const buyOrder = makeOrder(w.vault, {
    nowSec,
    sellAmount: 1_000_000_000n,
    buyAmount: 1_100n * 10n ** 18n,
    validTo: nowSec + 180,
  });
  const signedBuy = buildSignedVaultOrder(w.vault, buyOrder, 1n, OPERATOR_WALLET.privateKey);

  // STATICCALL isValidSignature & inspectOrder 通过
  const sigRes = await w.isValidSig(w.vault, signedBuy.orderDigest, signedBuy.signature);
  assert.ok(sigRes.ok);
  assert.equal(sigRes.data.slice(0, 10), ERC1271_MAGIC);
  assert.deepEqual(await w.inspectOrder(w.vault, signedBuy.orderDigest, signedBuy.signature), {
    ok: true,
    valid: true,
    reasonCode: REASON.OK,
  });

  // 模拟美股周末 + 4 天长假：Capped CR 在 96 小时未更新（仍 <= 7 天 maxOracleStaleSec）照常通过！
  w.advanceTime(96n * 3_600n);
  const holidayOrder = makeOrder(w.vault, {
    nowSec: Number(w.getTimestamp()),
    sellAmount: 1_000_000_000n,
    buyAmount: 1_100n * 10n ** 18n,
  });
  const signedHoliday = buildSignedVaultOrder(w.vault, holidayOrder, 1n, OPERATOR_WALLET.privateKey);
  assert.equal((await w.isValidSig(w.vault, signedHoliday.orderDigest, signedHoliday.signature)).data.slice(0, 10), ERC1271_MAGIC);

  // 通过 MockGPv2Settlement 真实结算买单（Solver 多给 5 apxUSD 正盈余 = 1105 apxUSD）
  const deliveredApx = 1_105n * 10n ** 18n;
  const settleCall = await w.call(
    STRANGER,
    SETTLEMENT,
    mockSettlementIface.encodeFunctionData('settleEip1271Order', [
      orderToTuple(holidayOrder),
      w.vault,
      signedHoliday.signature,
      deliveredApx,
    ]),
  );
  assert.ok(settleCall.ok, `Settlement 买单结算失败：${settleCall.data}`);
  assert.equal(await w.balanceOf(USDC, w.vault), 4_000_000_000n);
  assert.equal(await w.balanceOf(APX_USD, w.vault), deliveredApx);
  assert.equal(await w.allowanceOf(USDC, w.vault, RELAYER), 1_000_000_000n);
  assert.equal(await w.filledAmountOf(signedHoliday.orderUid), 1_000_000_000n);

  // 结算先行消耗了额度，冷钱包按结算前余额确认的非零更新必须整笔回滚。
  const staleApproval = await w.call(OWNER, w.vault, encodeApproveRelayerCall('USDC', 2_000_000_000n, 3_000_000_000n));
  assert.equal(staleApproval.ok, false);
  assert.equal(staleApproval.data, vaultIface.encodeErrorResult('AllowanceChanged', [2_000_000_000n, 1_000_000_000n]));
  assert.equal(await w.allowanceOf(USDC, w.vault, RELAYER), 1_000_000_000n);
  assert.ok((await w.call(OWNER, w.vault, encodeApproveRelayerCall('USDC', 2_000_000_000n, 0n))).ok);
  assert.equal(await w.allowanceOf(USDC, w.vault, RELAYER), 0n);

  // 重放同一订单必须被 Settlement 拒绝
  assert.equal((await w.call(
    STRANGER,
    SETTLEMENT,
    mockSettlementIface.encodeFunctionData('settleEip1271Order', [
      orderToTuple(holidayOrder),
      w.vault,
      signedHoliday.signature,
      deliveredApx,
    ]),
  )).ok, false);

  // 卖单在 allowSellOrders=false 时被拒；由 owner 开启并授权 apxUSD 后可通过并结算
  const sellOrder = makeOrder(w.vault, {
    nowSec: Number(w.getTimestamp()),
    sellToken: APX_USD,
    buyToken: USDC,
    sellAmount: 1_000n * 10n ** 18n,
    buyAmount: 960_000_000n, // 0.96 >= max(0.90, ceil(0.9896 * 0.95) = 0.94012)
  });
  const signedSell = buildSignedVaultOrder(w.vault, sellOrder, 1n, OPERATOR_WALLET.privateKey);
  assert.equal((await w.inspectOrder(w.vault, signedSell.orderDigest, signedSell.signature)).reasonCode, REASON.SELL_DISABLED);
  assert.equal((await w.isValidSig(w.vault, signedSell.orderDigest, signedSell.signature)).data.slice(0, 10), ERC1271_INVALID);

  assert.ok((await w.call(OWNER, w.vault, encodeSetGuardConfigCall({
    ...DEFAULT_VAULT_GUARD_CONFIG,
    allowSellOrders: true,
  }))).ok);
  assert.ok((await w.call(OWNER, w.vault, encodeApproveRelayerCall('apxUSD', 0n, 2_000n * 10n ** 18n))).ok);
  assert.equal((await w.isValidSig(w.vault, signedSell.orderDigest, signedSell.signature)).data.slice(0, 10), ERC1271_MAGIC);

  const settleSell = await w.call(
    STRANGER,
    SETTLEMENT,
    mockSettlementIface.encodeFunctionData('settleEip1271Order', [
      orderToTuple(sellOrder),
      w.vault,
      signedSell.signature,
      960_000_000n,
    ]),
  );
  assert.ok(settleSell.ok, `Settlement 卖单结算失败：${settleSell.data}`);
  assert.equal(await w.balanceOf(APX_USD, w.vault), 105n * 10n ** 18n);
  assert.equal(await w.balanceOf(USDC, w.vault), 4_960_000_000n);
});

test('暂停、解停和更换 operator 后旧代次订单持续失效，冷钱包仍可撤权取回资产', async () => {
  const w = await createTestWorld();
  const order = makeOrder(w.vault, {});
  const sign = (epoch: bigint, key = OPERATOR_WALLET.privateKey) => buildSignedVaultOrder(w.vault, order, epoch, key);
  const check = async (signed: ReturnType<typeof sign>) =>
    (await w.inspectOrder(w.vault, signed.orderDigest, signed.signature)).reasonCode;

  for (const [caller, pauseCall] of [[OWNER, encodePauseCall()], [OPERATOR, encodeEmergencyPauseCall()]] as const) {
    const epoch = await w.readEpoch();
    const active = sign(epoch);
    assert.equal(await check(active), REASON.OK);
    assert.ok((await w.call(caller, w.vault, pauseCall)).ok);
    assert.equal(await w.readEpoch(), epoch + 1n);
    assert.equal(await check(active), REASON.PAUSED);
    const duringPause = sign(await w.readEpoch());
    assert.ok((await w.call(caller, w.vault, pauseCall)).ok);
    assert.equal(await w.readEpoch(), epoch + 1n);
    assert.ok((await w.call(OWNER, w.vault, encodeUnpauseCall())).ok);
    assert.ok((await w.call(OWNER, w.vault, encodeUnpauseCall())).ok);
    assert.equal(await w.readEpoch(), epoch + 2n);
    assert.equal(await check(active), REASON.EPOCH_MISMATCH);
    assert.equal(await check(duringPause), REASON.EPOCH_MISMATCH);
  }

  const epoch = await w.readEpoch();
  const beforeRotation = sign(epoch);
  assert.ok((await w.call(OWNER, w.vault, encodeSetOperatorCall(OPERATOR))).ok);
  assert.equal(await w.readEpoch(), epoch);
  assert.equal(await check(beforeRotation), REASON.OK);
  assert.ok((await w.call(OWNER, w.vault, encodeSetOperatorCall(OPERATOR2))).ok);
  assert.equal(await w.readEpoch(), epoch + 1n);
  assert.equal(await check(sign(epoch + 1n, OPERATOR2_WALLET.privateKey)), REASON.OK);
  assert.ok((await w.call(OWNER, w.vault, encodeSetOperatorCall(OPERATOR))).ok);
  assert.equal(await w.readEpoch(), epoch + 2n);
  assert.equal(await check(beforeRotation), REASON.EPOCH_MISMATCH);
  assert.equal(await check(sign(epoch + 2n)), REASON.OK);

  await w.mint(APX_USD, w.vault, 100n);
  assert.ok((await w.call(OWNER, w.vault, encodeApproveRelayerCall('apxUSD', 0n, 100n))).ok);
  await w.sendMock(USDC, mockErc20Iface, 'setPaused', [true]);
  assert.ok((await w.call(OPERATOR, w.vault, encodeEmergencyPauseCall())).ok);
  assert.ok((await w.call(OWNER, w.vault, encodeApproveRelayerCall('apxUSD', 0n, 0n))).ok);
  assert.equal(await w.allowanceOf(APX_USD, w.vault, RELAYER), 0n);
  assert.ok((await w.call(OWNER, w.vault, encodeRescueErc20Call(APX_USD, OWNER))).ok);
  assert.equal(await w.balanceOf(APX_USD, OWNER), 100n);
});

test('bumpOrderEpoch O(1) 全局作废与 invalidateCowOrders 同块成交竞态保护（#9/#10）', async () => {
  const w = await createTestWorld();
  await w.mint(USDC, w.vault, 5_000_000_000n);
  await w.mint(APX_USD, SETTLEMENT, 10_000n * 10n ** 18n);
  assert.ok((await w.call(OWNER, w.vault, encodeApproveRelayerCall('USDC', 0n, 5_000_000_000n))).ok);

  const nowSec = Number(w.getTimestamp());
  const o1 = makeOrder(w.vault, { nowSec, sellAmount: 500_000_000n, buyAmount: 560n * 10n ** 18n });
  const o2 = makeOrder(w.vault, { nowSec, sellAmount: 600_000_000n, buyAmount: 670n * 10n ** 18n });
  const s1 = buildSignedVaultOrder(w.vault, o1, 1n, OPERATOR_WALLET.privateKey);
  const s2 = buildSignedVaultOrder(w.vault, o2, 1n, OPERATOR_WALLET.privateKey);

  // o1 在同块先被 Solver 结算成交（filledAmount = 500_000_000）
  assert.ok((await w.call(STRANGER, SETTLEMENT, mockSettlementIface.encodeFunctionData('settleEip1271Order', [
    orderToTuple(o1), w.vault, s1.signature, 560n * 10n ** 18n,
  ]))).ok);
  assert.equal(await w.filledAmountOf(s1.orderUid), 500_000_000n);

  // 紧接着 operator 调用 invalidateCowOrders([o1.uid, o2.uid])：
  // o1 已成交必须跳过 invalidateOrder（保留 500_000_000n 链上证据），o2 未成交必须置为 2^256-1！
  const invRes = await w.call(OPERATOR, w.vault, encodeInvalidateCowOrdersCall([s1.orderUid, s2.orderUid]));
  assert.ok(invRes.ok, `invalidateCowOrders 失败：${invRes.data}`);
  assert.equal(await w.filledAmountOf(s1.orderUid), 500_000_000n, '已成交单 filledAmount 绝不能被 invalidateOrder 抹掉');
  assert.equal(await w.filledAmountOf(s2.orderUid), (1n << 256n) - 1n);

  // 核对事件：既有 CowOrderAlreadyFilled 又有 CowOrderInvalidated
  const filledTopic = vaultIface.getEvent('CowOrderAlreadyFilled')!.topicHash.toLowerCase();
  const invTopic = vaultIface.getEvent('CowOrderInvalidated')!.topicHash.toLowerCase();
  assert.ok(invRes.logs.some(l => l.address === w.vault && l.topics[0] === filledTopic));
  assert.ok(invRes.logs.some(l => l.address === w.vault && l.topics[0] === invTopic));

  // o2 重复作废不回滚且触发 CowOrderAlreadyInvalidated
  const invAgain = await w.call(OPERATOR, w.vault, encodeInvalidateCowOrderCall(s2.orderUid));
  assert.ok(invAgain.ok);
  const alreadyInvTopic = vaultIface.getEvent('CowOrderAlreadyInvalidated')!.topicHash.toLowerCase();
  assert.ok(invAgain.logs.some(l => l.address === w.vault && l.topics[0] === alreadyInvTopic));
  assert.equal((await w.inspectOrder(w.vault, s2.orderDigest, s2.signature)).reasonCode, REASON.INVALIDATED_ORDER);

  // 错误 orderUid（他人地址 / 长度不对）及非授权调用均拒绝
  const foreignUid = packCowOrderUid(Uint8Array.from(Buffer.from(s2.orderDigest.slice(2), 'hex')), STRANGER, o2.validTo);
  assert.equal(errorSelectorOf(await w.call(OPERATOR, w.vault, encodeInvalidateCowOrderCall(foreignUid))), selector('InvalidOrderUid()'));
  assert.equal(errorSelectorOf(await w.call(OPERATOR, w.vault, vaultIface.encodeFunctionData('invalidateCowOrder', ['0x1234']))), selector('InvalidOrderUid()'));
  assert.equal(errorSelectorOf(await w.call(STRANGER, w.vault, encodeInvalidateCowOrdersCall([s2.orderUid]))), selector('NotAuthorized()'));

  // bumpOrderEpoch O(1) 立即作废全部 epoch=1 订单，同时新 epoch=2 签单恢复正常
  const o3 = makeOrder(w.vault, { nowSec, sellAmount: 700_000_000n, buyAmount: 780n * 10n ** 18n });
  const s3Old = buildSignedVaultOrder(w.vault, o3, 1n, OPERATOR_WALLET.privateKey);
  assert.equal((await w.isValidSig(w.vault, s3Old.orderDigest, s3Old.signature)).data.slice(0, 10), ERC1271_MAGIC);

  assert.equal(errorSelectorOf(await w.call(STRANGER, w.vault, encodeBumpOrderEpochCall())), selector('NotAuthorized()'));
  assert.ok((await w.call(OPERATOR, w.vault, encodeBumpOrderEpochCall())).ok);
  assert.equal(await w.readEpoch(), 2n);

  assert.equal((await w.inspectOrder(w.vault, s3Old.orderDigest, s3Old.signature)).reasonCode, REASON.EPOCH_MISMATCH);
  // 企图用旧 epoch=1 的 operatorSig 冒充 epoch=2 提交
  const forgedEpochSig = encodeVaultEip1271Signature(o3, 2n, s3Old.operatorSig);
  assert.equal((await w.inspectOrder(w.vault, s3Old.orderDigest, forgedEpochSig)).reasonCode, REASON.WRONG_SIGNER);

  const s3New = buildSignedVaultOrder(w.vault, o3, 2n, OPERATOR_WALLET.privateKey);
  assert.equal((await w.isValidSig(w.vault, s3New.orderDigest, s3New.signature)).data.slice(0, 10), ERC1271_MAGIC);
});

test('恶意攻击 PoC 全覆盖：签名延展性/域混淆/字段篡改/预言机异常/1-wei 舍入绕过与溢出防护', async () => {
  const w = await createTestWorld({ crAnswer: 100_000_000n }); // CR = 1.00 => maxBuy = 0.92
  assert.ok((await w.call(OWNER, w.vault, encodeSetGuardConfigCall({
    ...DEFAULT_VAULT_GUARD_CONFIG,
    allowSellOrders: true,
    ownerMaxBuyPrice: 92_000_000n,
    minBuyDiscountBps: 800,
    ownerMinSellPrice: 95_000_000n,
    minSellCrRatioBps: 9_500,
  }))).ok);
  const nowSec = Number(w.getTimestamp());

  const validBuy = makeOrder(w.vault, {
    nowSec,
    sellAmount: 920_000_000n, // 正好 920 USDC
    buyAmount: 1_000n * 10n ** 18n, // 正好 1000 apxUSD => 0.92 边界
  });
  const signedValid = buildSignedVaultOrder(w.vault, validBuy, 1n, OPERATOR_WALLET.privateKey);
  assert.equal((await w.isValidSig(w.vault, signedValid.orderDigest, signedValid.signature)).data.slice(0, 10), ERC1271_MAGIC);

  // 1. 买单 1-wei 边界与尘埃绕过攻击
  const buy1WeiShort = makeOrder(w.vault, {
    nowSec,
    sellAmount: 920_000_000n,
    buyAmount: 1_000n * 10n ** 18n - 1n,
  });
  const s1WeiShort = buildSignedVaultOrder(w.vault, buy1WeiShort, 1n, OPERATOR_WALLET.privateKey);
  assert.equal((await w.inspectOrder(w.vault, s1WeiShort.orderDigest, s1WeiShort.signature)).reasonCode, REASON.PRICE_OUT_OF_BOUNDS);
  assert.equal((await w.isValidSig(w.vault, s1WeiShort.orderDigest, s1WeiShort.signature)).data.slice(0, 10), ERC1271_INVALID);

  const dustBuy = makeOrder(w.vault, { nowSec, sellAmount: 1n, buyAmount: 1n });
  const sDust = buildSignedVaultOrder(w.vault, dustBuy, 1n, OPERATOR_WALLET.privateKey);
  assert.equal((await w.inspectOrder(w.vault, sDust.orderDigest, sDust.signature)).reasonCode, REASON.PRICE_OUT_OF_BOUNDS);

  // 卖单 1-wei 边界
  const validSell = makeOrder(w.vault, {
    nowSec,
    sellToken: APX_USD,
    buyToken: USDC,
    sellAmount: 1_000n * 10n ** 18n,
    buyAmount: 950_000_000n, // 正好 0.95 边界
  });
  const sValidSell = buildSignedVaultOrder(w.vault, validSell, 1n, OPERATOR_WALLET.privateKey);
  assert.equal((await w.isValidSig(w.vault, sValidSell.orderDigest, sValidSell.signature)).data.slice(0, 10), ERC1271_MAGIC);

  const sell1WeiShort = makeOrder(w.vault, {
    nowSec,
    sellToken: APX_USD,
    buyToken: USDC,
    sellAmount: 1_000n * 10n ** 18n,
    buyAmount: 950_000_000n - 1n,
  });
  const sSellShort = buildSignedVaultOrder(w.vault, sell1WeiShort, 1n, OPERATOR_WALLET.privateKey);
  assert.equal((await w.inspectOrder(w.vault, sSellShort.orderDigest, sSellShort.signature)).reasonCode, REASON.PRICE_OUT_OF_BOUNDS);

  // 2. uint128 上界防溢出（返回 0xffffffff，不 panic）
  const hugeOrder = makeOrder(w.vault, {
    nowSec,
    sellAmount: (1n << 128n),
    buyAmount: (1n << 129n),
  });
  const sHuge = buildSignedVaultOrder(w.vault, hugeOrder, 1n, OPERATOR_WALLET.privateKey);
  assert.equal((await w.inspectOrder(w.vault, sHuge.orderDigest, sHuge.signature)).reasonCode, REASON.AMOUNT_BOUNDS);
  assert.equal((await w.isValidSig(w.vault, sHuge.orderDigest, sHuge.signature)).data.slice(0, 10), ERC1271_INVALID);

  // 3. 签名延展性（high-s、v=0/1、零 r/s、短签名、错误签名者、跨金库重放、EOA 域签名混淆、订单摘要不匹配）
  const sigBytes = Buffer.from(signedValid.operatorSig.slice(2), 'hex');
  const rHex = sigBytes.subarray(0, 32).toString('hex');
  const sVal = BigInt('0x' + sigBytes.subarray(32, 64).toString('hex'));
  const vVal = sigBytes[64]!;
  const malleatedS = (SECP256K1_N - sVal).toString(16).padStart(64, '0');
  const malleatedV = (vVal === 27 ? 28 : 27).toString(16).padStart(2, '0');
  const malleatedSig = encodeVaultEip1271Signature(validBuy, 1n, `0x${rHex}${malleatedS}${malleatedV}`);
  assert.equal((await w.inspectOrder(w.vault, signedValid.orderDigest, malleatedSig)).reasonCode, REASON.BAD_SIGNATURE);

  const vZeroSig = encodeVaultEip1271Signature(validBuy, 1n, `0x${sigBytes.subarray(0, 64).toString('hex')}00`);
  assert.equal((await w.inspectOrder(w.vault, signedValid.orderDigest, vZeroSig)).reasonCode, REASON.BAD_SIGNATURE);

  // 直接传 65 字节裸 ECDSA 签名或空字节 -> 返回 0xffffffff 不 panic
  assert.equal((await w.isValidSig(w.vault, signedValid.orderDigest, signedValid.operatorSig)).data.slice(0, 10), ERC1271_INVALID);
  assert.equal((await w.isValidSig(w.vault, signedValid.orderDigest, '0x')).data.slice(0, 10), ERC1271_INVALID);

  // 跨金库重放攻击（同一 operator 签给 vault1，重放到 vault2）：EIP-712 域隔离立即拦下
  const vault2 = await w.deployVault(OWNER, OPERATOR, DEFAULT_VAULT_GUARD_CONFIG);
  assert.equal((await w.inspectOrder(vault2, signedValid.orderDigest, signedValid.signature)).reasonCode, REASON.WRONG_SIGNER);
  // 即使 operator 用 vault2 的域对 receiver=vault1 的订单签名，也会被 receiver 白名单拦截
  const crossReceiverSig = buildSignedVaultOrder(vault2, validBuy, 1n, OPERATOR_WALLET.privateKey, {
    orderDigest: signedValid.orderDigest,
  });
  assert.equal((await w.inspectOrder(vault2, signedValid.orderDigest, crossReceiverSig.signature)).reasonCode, REASON.BAD_RECEIVER);
  const crossVaultOrder = makeOrder(vault2, { nowSec, sellAmount: 920_000_000n, buyAmount: 1_000n * 10n ** 18n });
  const digest2 = cowOrderDigestWithEthers(crossVaultOrder);
  const stolenSigFromVault1 = signVaultOrderApproval(w.vault, digest2, 1n, OPERATOR_WALLET.privateKey);
  assert.equal(
    (await w.inspectOrder(vault2, digest2, encodeVaultEip1271Signature(crossVaultOrder, 1n, stolenSigFromVault1))).reasonCode,
    REASON.WRONG_SIGNER,
  );

  // 畸形 >=576B ABI 动态指针由 abi.decode revert，GPv2Settlement 拒绝结算
  const badPointerSig = '0x' + Buffer.from(signedValid.signature.slice(2), 'hex').toString('hex').slice(0, 416 * 2)
    + '00000000000000000000000000000000000000000000000000000000deadbeef'
    + signedValid.signature.slice(2 + 448 * 2);
  assert.equal((await w.isValidSig(w.vault, signedValid.orderDigest, badPointerSig)).ok, false);

  // 非以太坊主网 chainId != 1 拒绝签单（即使代码部署在别链）
  const sepoliaCommon = new Common({ chain: Sepolia, hardfork: Hardfork.Cancun });
  const nonMainnetVm = await createVM({ common: sepoliaCommon });
  const nonMainnetMade = await nonMainnetVm.evm.runCall({
    caller: util.createAddressFromString(DEPLOYER),
    data: util.hexToBytes(encodeVaultDeploymentData(OWNER, OPERATOR, DEFAULT_VAULT_GUARD_CONFIG)),
    gasLimit: 30_000_000n,
    block: createBlock({ header: { number: 1n, timestamp: BigInt(nowSec) } }, { common: sepoliaCommon }),
  });
  assert.ok(nonMainnetMade.execResult.exceptionError === undefined && nonMainnetMade.createdAddress);
  const nonMainnetVault = String(nonMainnetMade.createdAddress).toLowerCase();
  const nonMainnetOrder = makeOrder(nonMainnetVault, { nowSec });
  const nonMainnetSig = buildSignedVaultOrder(nonMainnetVault, nonMainnetOrder, 1n, OPERATOR_WALLET.privateKey, {
    approvalChainId: 11155111n,
  });
  const nonMainnetInspect = await nonMainnetVm.evm.runCall({
    caller: util.createAddressFromString(STRANGER),
    to: util.createAddressFromString(nonMainnetVault),
    data: util.hexToBytes(encodeInspectOrderCall(nonMainnetSig.orderDigest, nonMainnetSig.signature)),
    isStatic: true,
    gasLimit: 5_000_000n,
    block: createBlock({ header: { number: 1n, timestamp: BigInt(nowSec) } }, { common: sepoliaCommon }),
  });
  assert.ok(nonMainnetInspect.execResult.exceptionError === undefined);
  const [nmValid, nmReason] = vaultIface.decodeFunctionResult('inspectOrder', util.bytesToHex(nonMainnetInspect.execResult.returnValue));
  assert.equal(Boolean(nmValid), false);
  assert.equal(Number(nmReason), REASON.WRONG_CHAIN);

  // 误用 CoW EOA 域直接签名 orderDigest（域混淆攻击）
  const eoaRawSig = await OPERATOR_WALLET.signTypedData(COW_DOMAIN, ORDER_TYPES, {
    sellToken: validBuy.sellToken,
    buyToken: validBuy.buyToken,
    receiver: validBuy.receiver,
    sellAmount: validBuy.sellAmount.toString(),
    buyAmount: validBuy.buyAmount.toString(),
    validTo: validBuy.validTo,
    appData: validBuy.appData,
    feeAmount: '0',
    kind: 'sell',
    partiallyFillable: false,
    sellTokenBalance: 'erc20',
    buyTokenBalance: 'erc20',
  });
  assert.equal(
    (await w.inspectOrder(w.vault, signedValid.orderDigest, encodeVaultEip1271Signature(validBuy, 1n, eoaRawSig))).reasonCode,
    REASON.WRONG_SIGNER,
  );

  // digest 与 order 不匹配
  assert.equal(
    (await w.inspectOrder(w.vault, '0x' + 'ff'.repeat(32), signedValid.signature)).reasonCode,
    REASON.DIGEST_MISMATCH,
  );

  // 4. 订单字段篡改（receiver 偷币、非法代币、fee!=0、kind=buy、partiallyFillable=true、非 erc20 balance、validTo 超时/等时/过期）
  const badFieldCases: Array<[Partial<VaultCowOrderStruct>, number, string]> = [
    [{ receiver: OPERATOR }, REASON.BAD_RECEIVER, 'receiver != vault'],
    [{ sellToken: APYX_CONTRACTS.apyUsd, buyToken: APX_USD }, REASON.BAD_TOKENS, '非白名单代币'],
    [{ sellToken: USDC, buyToken: USDC }, REASON.BAD_TOKENS, '相同代币'],
    [{ feeAmount: 1n }, REASON.BAD_FEE_OR_KIND, 'feeAmount != 0'],
    [{ kind: '0x6ed88e868af0a1983e3886d5f3e95a2fafbd6c3450bc229e27342283dc429ccc' }, REASON.BAD_FEE_OR_KIND, 'kind = buy'],
    [{ partiallyFillable: true }, REASON.BAD_PARTIAL_OR_BALANCE, 'partiallyFillable = true'],
    [{ sellTokenBalance: id('external').toLowerCase() }, REASON.BAD_PARTIAL_OR_BALANCE, 'sellTokenBalance != erc20'],
    [{ buyTokenBalance: id('internal').toLowerCase() }, REASON.BAD_PARTIAL_OR_BALANCE, 'buyTokenBalance != erc20'],
    [{ validTo: nowSec }, REASON.BAD_VALID_TO, 'validTo == block.timestamp'],
    [{ validTo: nowSec - 1 }, REASON.BAD_VALID_TO, 'validTo < block.timestamp'],
    [{ validTo: nowSec + 601 }, REASON.BAD_VALID_TO, 'validTo > block.timestamp + maxOrderDuration'],
  ];
  for (const [patch, expectedReason, label] of badFieldCases) {
    const tampered = makeOrder(w.vault, {
      nowSec,
      sellAmount: 920_000_000n,
      buyAmount: 1_000n * 10n ** 18n,
      ...patch,
    });
    const digestT = cowOrderDigestWithEthers({
      ...tampered,
      kindString: patch.kind ? 'buy' : 'sell',
      sellTokenBalanceString: patch.sellTokenBalance ? 'external' : 'erc20',
      buyTokenBalanceString: patch.buyTokenBalance ? 'internal' : 'erc20',
    });
    const sigT = buildSignedVaultOrder(w.vault, tampered, 1n, OPERATOR_WALLET.privateKey, { orderDigest: digestT });
    const insp = await w.inspectOrder(w.vault, digestT, sigT.signature);
    assert.equal(insp.reasonCode, expectedReason, `${label} 应触发 reasonCode ${expectedReason}，实际 ${insp.reasonCode}`);
  }

  // 5. Chainlink 预言机各种故障/越界/陈旧均安全返回 0xffffffff
  await w.setOracle(0n);
  assert.equal((await w.inspectOrder(w.vault, signedValid.orderDigest, signedValid.signature)).reasonCode, REASON.ORACLE_INVALID);
  await w.setOracle(-100n);
  assert.equal((await w.inspectOrder(w.vault, signedValid.orderDigest, signedValid.signature)).reasonCode, REASON.ORACLE_INVALID);
  await w.setOracle(100_000_000n, BigInt(nowSec - 10), 100n, 99n); // answeredInRound < roundId
  assert.equal((await w.inspectOrder(w.vault, signedValid.orderDigest, signedValid.signature)).reasonCode, REASON.ORACLE_INVALID);
  await w.setOracle(100_000_000n, BigInt(nowSec + 10)); // updatedAt > block.timestamp
  assert.equal((await w.inspectOrder(w.vault, signedValid.orderDigest, signedValid.signature)).reasonCode, REASON.ORACLE_INVALID);
  await w.setOracle(79_999_999n); // < minOracleCr (0.80)
  assert.equal((await w.inspectOrder(w.vault, signedValid.orderDigest, signedValid.signature)).reasonCode, REASON.ORACLE_BOUNDS);
  await w.setOracle(100_000_001n); // > maxOracleCr (1.00)
  assert.equal((await w.inspectOrder(w.vault, signedValid.orderDigest, signedValid.signature)).reasonCode, REASON.ORACLE_BOUNDS);
  await w.setOracle(100_000_000n, BigInt(nowSec - DEFAULT_VAULT_GUARD_CONFIG.maxOracleStaleSec - 1));
  assert.equal((await w.inspectOrder(w.vault, signedValid.orderDigest, signedValid.signature)).reasonCode, REASON.ORACLE_STALE);

  await w.sendMock(CR_ORACLE, mockOracleIface, 'setFaultMode', [true, false]);
  assert.equal((await w.inspectOrder(w.vault, signedValid.orderDigest, signedValid.signature)).reasonCode, REASON.ORACLE_INVALID);
  await w.sendMock(CR_ORACLE, mockOracleIface, 'setFaultMode', [false, true]);
  assert.equal((await w.inspectOrder(w.vault, signedValid.orderDigest, signedValid.signature)).reasonCode, REASON.ORACLE_INVALID);
  await w.sendMock(CR_ORACLE, mockOracleIface, 'setFaultMode', [false, false]);
  await w.setOracle(100_000_000n);

  // paused / operator == 0 拒绝签单
  assert.ok((await w.call(OPERATOR, w.vault, encodeEmergencyPauseCall())).ok);
  assert.equal((await w.inspectOrder(w.vault, signedValid.orderDigest, signedValid.signature)).reasonCode, REASON.PAUSED);
  assert.ok((await w.call(OWNER, w.vault, encodeUnpauseCall())).ok);
  assert.ok((await w.call(OWNER, w.vault, encodeSetOperatorCall('0x' + '00'.repeat(20)))).ok);
  assert.equal((await w.inspectOrder(w.vault, signedValid.orderDigest, signedValid.signature)).reasonCode, REASON.OPERATOR_UNSET);
});

test('[P0] 跨边价格隔离校验（allowSellOrders=true 时禁止买高卖低自融，allowSellOrders=false 时允许独立预设）', async () => {
  const w = await createTestWorld();
  const guardTuple = (cfg: VaultGuardConfig) => [
    cfg.minOracleCr,
    cfg.maxOracleCr,
    cfg.maxOracleStaleSec,
    cfg.ownerMaxBuyPrice,
    cfg.minBuyDiscountBps,
    cfg.maxOrderDuration,
    cfg.allowSellOrders,
    cfg.ownerMinSellPrice,
    cfg.minSellCrRatioBps,
  ];
  const rawDeployPayload = (cfg: VaultGuardConfig): string =>
    VAULT_CREATION_CODE + vaultIface.encodeDeploy([OWNER, OPERATOR, guardTuple(cfg)]).slice(2);
  const rawSetGuardPayload = (cfg: VaultGuardConfig): string =>
    vaultIface.encodeFunctionData('setGuardConfig', [guardTuple(cfg)]);
  const invalidGuardSelector = selector('InvalidGuardConfig()');

  // 1. allowSellOrders=true 下，所有跨边重叠或等值均须同时在 JS helper、合约构造函数与 setGuardConfig 被拒
  const overlappingCases: Array<{ label: string; cfg: VaultGuardConfig }> = [
    {
      label: 'ownerMinSellPrice == ownerMaxBuyPrice',
      cfg: {
        ...DEFAULT_VAULT_GUARD_CONFIG,
        allowSellOrders: true,
        ownerMaxBuyPrice: 92_000_000n,
        ownerMinSellPrice: 92_000_000n,
      },
    },
    {
      label: 'ownerMinSellPrice < ownerMaxBuyPrice',
      cfg: {
        ...DEFAULT_VAULT_GUARD_CONFIG,
        allowSellOrders: true,
        ownerMaxBuyPrice: 92_000_000n,
        ownerMinSellPrice: 90_000_000n,
      },
    },
    {
      label: 'minSellCrRatioBps == 10000 - minBuyDiscountBps',
      cfg: {
        ...DEFAULT_VAULT_GUARD_CONFIG,
        allowSellOrders: true,
        ownerMaxBuyPrice: 92_000_000n,
        ownerMinSellPrice: 94_000_000n,
        minBuyDiscountBps: 900,
        minSellCrRatioBps: 9_100,
      },
    },
    {
      label: 'minSellCrRatioBps < 10000 - minBuyDiscountBps',
      cfg: {
        ...DEFAULT_VAULT_GUARD_CONFIG,
        allowSellOrders: true,
        ownerMaxBuyPrice: 92_000_000n,
        ownerMinSellPrice: 94_000_000n,
        minBuyDiscountBps: 900,
        minSellCrRatioBps: 9_000,
      },
    },
  ];

  for (const { label, cfg } of overlappingCases) {
    assert.throws(() => validateGuardConfig(cfg), RangeError, `validateGuardConfig 应拒绝 ${label}`);
    assert.throws(() => encodeSetGuardConfigCall(cfg), RangeError, `encodeSetGuardConfigCall 应拒绝 ${label}`);
    const deployRes = await w.call(DEPLOYER, null, rawDeployPayload(cfg));
    assert.equal(deployRes.ok, false, `构造函数应拒绝 ${label}`);
    assert.equal(errorSelectorOf(deployRes), invalidGuardSelector, `构造函数应返回 InvalidGuardConfig(): ${label}`);
    const setRes = await w.call(OWNER, w.vault, rawSetGuardPayload(cfg));
    assert.equal(setRes.ok, false, `setGuardConfig 应拒绝 ${label}`);
    assert.equal(errorSelectorOf(setRes), invalidGuardSelector, `setGuardConfig 应返回 InvalidGuardConfig(): ${label}`);
  }

  // 2. allowSellOrders=true 下严格大于边界（含 minSellCrRatioBps=0 仅用绝对卖价下限）均须通过
  const boundaryOkCfg: VaultGuardConfig = {
    ...DEFAULT_VAULT_GUARD_CONFIG,
    allowSellOrders: true,
    ownerMaxBuyPrice: 92_000_000n,
    ownerMinSellPrice: 92_000_001n,
    minBuyDiscountBps: 900,
    minSellCrRatioBps: 9_101,
  };
  assert.doesNotThrow(() => validateGuardConfig(boundaryOkCfg));
  assert.ok((await w.call(OWNER, w.vault, encodeSetGuardConfigCall(boundaryOkCfg))).ok);

  const absFloorOnlyCfg: VaultGuardConfig = {
    ...DEFAULT_VAULT_GUARD_CONFIG,
    allowSellOrders: true,
    ownerMaxBuyPrice: 92_000_000n,
    ownerMinSellPrice: 92_000_001n,
    minBuyDiscountBps: 900,
    minSellCrRatioBps: 0,
  };
  assert.doesNotThrow(() => validateGuardConfig(absFloorOnlyCfg));
  assert.ok((await w.call(OWNER, w.vault, encodeSetGuardConfigCall(absFloorOnlyCfg))).ok);

  // 3. allowSellOrders=false 允许独立预设较低卖价字段，但若之后仅打开 allowSellOrders=true 仍须被拒
  const inactiveSellCfg: VaultGuardConfig = {
    ...DEFAULT_VAULT_GUARD_CONFIG,
    allowSellOrders: false,
    ownerMaxBuyPrice: 92_000_000n,
    ownerMinSellPrice: 88_000_000n,
    minBuyDiscountBps: 900,
    minSellCrRatioBps: 8_000,
  };
  assert.doesNotThrow(() => validateGuardConfig(inactiveSellCfg));
  assert.ok((await w.call(DEPLOYER, null, rawDeployPayload(inactiveSellCfg))).ok);
  assert.ok((await w.call(OWNER, w.vault, encodeSetGuardConfigCall(inactiveSellCfg))).ok);

  const flippedEnableCfg: VaultGuardConfig = { ...inactiveSellCfg, allowSellOrders: true };
  assert.throws(() => validateGuardConfig(flippedEnableCfg), RangeError);
  const flipRes = await w.call(OWNER, w.vault, rawSetGuardPayload(flippedEnableCfg));
  assert.equal(flipRes.ok, false);
  assert.equal(errorSelectorOf(flipRes), invalidGuardSelector);
});

test('确定性 Fuzz 测试（500 轮随机价格/精度边界/畸形签名输入，严格充要对照整数交叉相乘公式）', async () => {
  const w = await createTestWorld();
  let seed = 0x5eed1234;
  const rand = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const randInt = (min: number, max: number): number => Math.floor(rand() * (max - min + 1)) + min;

  // 400 轮随机买单与卖单边界 Fuzz（含 exact / +1 / -1 wei / 极端小数 + 跨边 effMax < effMin 不变量）
  for (let i = 0; i < 400; i++) {
    const cr = BigInt(randInt(80_000_000, 100_000_000));
    const minDiscount = randInt(100, 2500);
    const ownerMaxBuy = BigInt(randInt(50_000_000, 95_000_000));
    const ownerMinSell = ownerMaxBuy + BigInt(randInt(1, 20_000_000));
    const minSellCrRatio = randInt(0, 1) === 0 ? 0 : randInt(10_000 - minDiscount + 1, 10_500);
    const isBuy = i % 2 === 0;

    await w.setOracle(cr);
    assert.ok((await w.call(OWNER, w.vault, encodeSetGuardConfigCall({
      ...DEFAULT_VAULT_GUARD_CONFIG,
      ownerMaxBuyPrice: ownerMaxBuy,
      minBuyDiscountBps: minDiscount,
      allowSellOrders: true,
      ownerMinSellPrice: ownerMinSell,
      minSellCrRatioBps: minSellCrRatio,
    }))).ok);

    const oracleCap = (cr * BigInt(10_000 - minDiscount)) / 10_000n;
    const effMax = oracleCap < ownerMaxBuy ? oracleCap : ownerMaxBuy;
    const oracleFloor = minSellCrRatio === 0 ? 0n : (cr * BigInt(minSellCrRatio) + 9_999n) / 10_000n;
    const effMin = oracleFloor > ownerMinSell ? oracleFloor : ownerMinSell;
    assert.ok(effMax < effMin, `Fuzz #${i}: 跨边不变量失效 effMax=${effMax} >= effMin=${effMin}`);

    const nowSec = Number(w.getTimestamp());
    let sellAmount: bigint;
    let buyAmount: bigint;
    let expectedOk: boolean;

    if (isBuy) {
      sellAmount = BigInt(randInt(1, 5_000_000)) * 1_000_000n + BigInt(randInt(0, 999_999));
      const exactBuy = (sellAmount * 10n ** 20n + effMax - 1n) / effMax; // ceil
      const delta = BigInt(randInt(-5, 5));
      buyAmount = exactBuy + delta > 0n ? exactBuy + delta : 1n;
      expectedOk = sellAmount * 10n ** 20n <= buyAmount * effMax;
    } else {
      sellAmount = BigInt(randInt(1, 5_000_000)) * 10n ** 15n + BigInt(randInt(0, 10_000));
      const exactBuy = (sellAmount * effMin + 10n ** 20n - 1n) / (10n ** 20n);
      const delta = BigInt(randInt(-5, 5));
      buyAmount = exactBuy + delta > 0n ? exactBuy + delta : 1n;
      expectedOk = buyAmount * 10n ** 20n >= sellAmount * effMin;
    }

    const order = makeOrder(w.vault, {
      nowSec,
      sellToken: isBuy ? USDC : APX_USD,
      buyToken: isBuy ? APX_USD : USDC,
      sellAmount,
      buyAmount,
      validTo: nowSec + randInt(1, 600),
    });
    const signed = buildSignedVaultOrder(w.vault, order, 1n, OPERATOR_WALLET.privateKey);
    const res = await w.isValidSig(w.vault, signed.orderDigest, signed.signature);
    assert.ok(res.ok);
    assert.equal(
      res.data.slice(0, 10),
      expectedOk ? ERC1271_MAGIC : ERC1271_INVALID,
      `Fuzz #${i} (${isBuy ? 'BUY' : 'SELL'}) 校验结论与精确整数交叉相乘不一致`,
    );
  }

  // 100 轮任意长度/随机字节畸形签名 Fuzz：绝不可返回 ERC1271_MAGIC
  const sampleOrder = makeOrder(w.vault, { nowSec: Number(w.getTimestamp()) });
  const sampleDigest = cowOrderDigestWithEthers(sampleOrder);
  for (let i = 0; i < 100; i++) {
    const len = randInt(0, 700);
    const bytes = new Uint8Array(len);
    for (let j = 0; j < len; j++) bytes[j] = randInt(0, 255);
    const callDataHex = encodeIsValidSignatureCall(sampleDigest, hexOf(bytes));
    const res = await w.call(SETTLEMENT, w.vault, callDataHex, { isStatic: true });
    if (res.ok) {
      assert.notEqual(res.data.slice(0, 10), ERC1271_MAGIC);
    }
  }
});

test('状态机 Invariant 测试：多步交错操作后守恒与冷热隔离不变量恒成立', async () => {
  const w = await createTestWorld({ crAnswer: 98_000_000n });
  await w.mint(APX_USD, SETTLEMENT, 1_000_000n * 10n ** 18n);
  await w.mint(USDC, SETTLEMENT, 1_000_000n * 1_000_000n);

  let currentOwner = OWNER;
  let currentOwnerKey = OWNER_WALLET;
  let currentOp = OPERATOR;
  let currentOpKey = OPERATOR_WALLET;
  let totalMintedUsdc = 0n;
  let totalMintedApx = 0n;
  let withdrawnUsdc = 0n;
  let withdrawnApx = 0n;
  let isPaused = false;
  let epoch = 1n;

  const deposit = async (usdcAmt: bigint, apxAmt: bigint) => {
    if (usdcAmt > 0n) {
      await w.mint(USDC, w.vault, usdcAmt);
      totalMintedUsdc += usdcAmt;
    }
    if (apxAmt > 0n) {
      await w.mint(APX_USD, w.vault, apxAmt);
      totalMintedApx += apxAmt;
    }
  };
  await deposit(10_000_000_000n, 0n);

  const checkInvariants = async (stepLabel: string) => {
    const st = decodeVaultState((await w.call(DEPLOYER, w.vault, encodeGetVaultStateCall(), { isStatic: true })).data);
    assert.notEqual(st.owner, '0x' + '00'.repeat(20), `${stepLabel}: owner 不得为零`);
    assert.notEqual(st.owner, st.operator, `${stepLabel}: owner 与 operator 绝不能重合`);
    assert.equal(st.paused, isPaused, `${stepLabel}: paused 状态一致`);
    assert.equal(st.orderEpoch, epoch, `${stepLabel}: orderEpoch 一致`);

    // 资金守恒与热钱包/陌生人零资金泄露
    assert.equal(await w.balanceOf(USDC, OPERATOR), 0n, `${stepLabel}: operator 不得持有 USDC`);
    assert.equal(await w.balanceOf(USDC, OPERATOR2), 0n, `${stepLabel}: operator2 不得持有 USDC`);
    assert.equal(await w.balanceOf(USDC, STRANGER), 0n, `${stepLabel}: stranger 不得持有 USDC`);
    assert.equal(await w.balanceOf(APX_USD, OPERATOR), 0n, `${stepLabel}: operator 不得持有 apxUSD`);
    assert.equal(await w.balanceOf(APX_USD, OPERATOR2), 0n, `${stepLabel}: operator2 不得持有 apxUSD`);
    assert.equal(await w.balanceOf(APX_USD, STRANGER), 0n, `${stepLabel}: stranger 不得持有 apxUSD`);

    const vaultUsdc = await w.balanceOf(USDC, w.vault);
    const settUsdc = await w.balanceOf(USDC, SETTLEMENT);
    assert.equal(vaultUsdc + settUsdc + withdrawnUsdc, 1_000_000n * 1_000_000n + totalMintedUsdc, `${stepLabel}: USDC 总量守恒`);

    const vaultApx = await w.balanceOf(APX_USD, w.vault);
    const settApx = await w.balanceOf(APX_USD, SETTLEMENT);
    assert.equal(vaultApx + settApx + withdrawnApx, 1_000_000n * 10n ** 18n + totalMintedApx, `${stepLabel}: apxUSD 总量守恒`);

    // 授权有界且从不授权给 operator/stranger
    assert.ok((await w.allowanceOf(USDC, w.vault, RELAYER)) <= VAULT_MAX_USDC_APPROVAL);
    assert.ok((await w.allowanceOf(APX_USD, w.vault, RELAYER)) <= VAULT_MAX_APX_APPROVAL);
    assert.equal(await w.allowanceOf(USDC, w.vault, currentOp), 0n);
    assert.equal(await w.allowanceOf(USDC, w.vault, STRANGER), 0n);
    assert.equal(await w.allowanceOf(APX_USD, w.vault, currentOp), 0n);
    assert.equal(await w.allowanceOf(APX_USD, w.vault, STRANGER), 0n);
  };

  await checkInvariants('init');

  // Step 1: owner 授权 Relayer + 完成一笔买单结算
  assert.ok((await w.call(currentOwner, w.vault, encodeApproveRelayerCall('USDC', 0n, 3_000_000_000n))).ok);
  let nowSec = Number(w.getTimestamp());
  const o1 = makeOrder(w.vault, { nowSec, sellAmount: 1_000_000_000n, buyAmount: 1_200n * 10n ** 18n });
  const s1 = buildSignedVaultOrder(w.vault, o1, epoch, currentOpKey.privateKey);
  assert.ok((await w.call(STRANGER, SETTLEMENT, mockSettlementIface.encodeFunctionData('settleEip1271Order', [
    orderToTuple(o1), w.vault, s1.signature, 1_200n * 10n ** 18n,
  ]))).ok);
  await checkInvariants('after buy settle');

  // Step 2: operator 触发 emergencyPause，暂停态所有签名拒签
  assert.ok((await w.call(currentOp, w.vault, encodeEmergencyPauseCall())).ok);
  epoch += 1n;
  isPaused = true;
  const o2 = makeOrder(w.vault, { nowSec, sellAmount: 1_000_000_000n, buyAmount: 1_200n * 10n ** 18n });
  const s2 = buildSignedVaultOrder(w.vault, o2, epoch, currentOpKey.privateKey);
  assert.equal((await w.isValidSig(w.vault, s2.orderDigest, s2.signature)).data.slice(0, 10), ERC1271_INVALID);
  await checkInvariants('after emergencyPause');

  // Step 3: owner unpause + 更换 operator + bumpOrderEpoch
  assert.ok((await w.call(currentOwner, w.vault, encodeUnpauseCall())).ok);
  epoch += 1n;
  isPaused = false;
  assert.ok((await w.call(currentOwner, w.vault, encodeSetOperatorCall(OPERATOR2))).ok);
  epoch += 1n;
  currentOp = OPERATOR2;
  currentOpKey = OPERATOR2_WALLET;
  assert.ok((await w.call(currentOp, w.vault, encodeBumpOrderEpochCall())).ok);
  epoch += 1n;
  await checkInvariants('after operator rotation & epoch bump');

  // Step 4: owner 开启卖单并结算卖出一半 apxUSD
  assert.ok((await w.call(currentOwner, w.vault, encodeSetGuardConfigCall({
    ...DEFAULT_VAULT_GUARD_CONFIG,
    allowSellOrders: true,
  }))).ok);
  assert.ok((await w.call(currentOwner, w.vault, encodeApproveRelayerCall('apxUSD', 0n, 1_000n * 10n ** 18n))).ok);
  const o3 = makeOrder(w.vault, {
    nowSec,
    sellToken: APX_USD,
    buyToken: USDC,
    sellAmount: 600n * 10n ** 18n,
    buyAmount: 580_000_000n, // ~0.9667 >= 0.931
  });
  const s3 = buildSignedVaultOrder(w.vault, o3, epoch, currentOpKey.privateKey);
  assert.ok((await w.call(STRANGER, SETTLEMENT, mockSettlementIface.encodeFunctionData('settleEip1271Order', [
    orderToTuple(o3), w.vault, s3.signature, 580_000_000n,
  ]))).ok);
  await checkInvariants('after sell settle');

  // Step 5: Ownable2Step 换新 Owner + 提币到新 Owner
  assert.ok((await w.call(currentOwner, w.vault, encodeTransferOwnershipCall(NEW_OWNER))).ok);
  assert.ok((await w.call(NEW_OWNER, w.vault, encodeAcceptOwnershipCall())).ok);
  currentOwner = NEW_OWNER;
  currentOwnerKey = NEW_OWNER_WALLET;
  void currentOwnerKey;

  assert.ok((await w.call(currentOwner, w.vault, encodeWithdrawTokenCall(USDC, currentOwner, 2_000_000_000n))).ok);
  withdrawnUsdc += 2_000_000_000n;
  assert.ok((await w.call(currentOwner, w.vault, encodeRescueErc20Call(APX_USD, currentOwner))).ok);
  withdrawnApx += 600n * 10n ** 18n;
  assert.ok((await w.call(currentOwner, w.vault, encodeRevokeRelayerApprovalsCall())).ok);
  await checkInvariants('final after ownership transfer & withdrawals');
});

test('金库当前区块的高度与可信时钟边界', () => {
  const now = 1_800_000_000_000;
  assert.equal(vaultHeadIsCurrent(10, now - 120_000, now, 10), true);
  assert.equal(vaultHeadIsCurrent(11, now + 30_000, now, 10), true);
  assert.equal(vaultHeadIsCurrent(10, now - 120_001, now, 10), false);
  assert.equal(vaultHeadIsCurrent(10, now + 30_001, now, 10), false);
  assert.equal(vaultHeadIsCurrent(9, now, now, 10), false);
  assert.equal(vaultHeadIsCurrent(Number.NaN, now, now, 10), false);
});

test('离线部署/运维脚本 scripts/deploy-apyx-vault.ts：仅生成离线载荷与只读核验，绝不碰私钥', async t => {
  const helpOut = await runVaultCli(['--help']);
  assert.ok(helpOut.includes(OFFLINE_ONLY_NOTICE));

  // --encode-deploy
  const deployJson = JSON.parse(await runVaultCli([
    '--encode-deploy',
    '--owner', OWNER,
    '--operator', OPERATOR,
    '--min-buy-discount-bps', '900',
    '--allow-sell-orders', 'true',
  ]));
  assert.equal(deployJson.notice, OFFLINE_ONLY_NOTICE);
  assert.equal(deployJson.chainId, 1);
  assert.equal(deployJson.to, null);
  assert.equal(deployJson.value, '0');
  assert.equal(deployJson.sourceSha256, VAULT_SOURCE_SHA256);
  assert.equal(deployJson.guardConfig.minBuyDiscountBps, 900);
  assert.equal(deployJson.guardConfig.allowSellOrders, true);
  assert.equal(
    deployJson.data,
    encodeVaultDeploymentData(OWNER, OPERATOR, {
      ...DEFAULT_VAULT_GUARD_CONFIG,
      minBuyDiscountBps: 900,
      allowSellOrders: true,
    }),
  );

  // --encode-owner-call
  const w = await createTestWorld({ crAnswer: 98_960_000n });
  await w.mint(USDC, w.vault, 2_500_000_000n);
  await w.mint(APX_USD, w.vault, 120n * 10n ** 18n);
  assert.ok((await w.call(OWNER, w.vault, encodeApproveRelayerCall('USDC', 0n, 1_500_000_000n))).ok);

  const legacyRevoke = ['--encode-owner-call', '--action', 'approveRelayer', '--vault', w.vault, '--token', 'USDC', '--legacy'];
  const legacyZero = JSON.parse(await runVaultCli([...legacyRevoke, '--amount', '0']));
  assert.equal(legacyZero.data, new Interface(['function approveRelayer(address,uint256)'])
    .encodeFunctionData('approveRelayer', [USDC, 0n]));
  await assert.rejects(runVaultCli([...legacyRevoke, '--amount', '1', '--expected-allowance-raw', '0']), /仅支持撤销/);

  // 拒绝未知私钥参数与不安全 RPC URL
  await assert.rejects(() => runVaultCli(['--encode-deploy', '--owner', OWNER, '--operator', OPERATOR, '--private-key', '0x11']));
  await assert.rejects(() => runVaultCli(['--inspect', '--vault', w.vault, '--rpc', 'http://public-node.example.com']));
  await assert.rejects(() => runVaultCli(['--encode-deploy', '--owner', OWNER, '--operator', OWNER]), /冷热分权/);

  // --inspect 逻辑（inspectVaultOnchain 直连进程内 EVM 状态核验）
  const creationHash = '0x' + '43'.repeat(32);
  const inclusion = { blockNumber: '0x1955e78', blockHash: '0x' + '64'.repeat(32), transactionIndex: '0x0' };
  const trustedTime = w.getTimestamp();
  t.mock.method(Date, 'now', () => Number(trustedTime) * 1000);
  const validHead = { number: inclusion.blockNumber, timestamp: '0x' + trustedTime.toString(16) };
  let latestHead: { number: string; timestamp: string } | null = validHead;
  let stateBlockTag: unknown;
  const handleRpcCall = async (callReq: RpcCall): Promise<unknown> => {
    if (callReq.method === 'eth_chainId') return '0x1';
    if (callReq.method === 'eth_getTransactionByHash') {
      if (callReq.params[0] !== creationHash) return null;
      return { ...inclusion, from: DEPLOYER, to: null, value: '0x0', nonce: '0x' + w.creationNonce.toString(16),
        hash: creationHash, input: encodeVaultDeploymentData(OWNER, OPERATOR) };
    }
    if (callReq.method === 'eth_getTransactionReceipt') {
      if (callReq.params[0] !== creationHash) return null;
      return { ...inclusion, from: DEPLOYER, to: null, status: '0x1', transactionHash: creationHash, contractAddress: w.vault };
    }
    if (callReq.method === 'eth_getBlockByNumber') {
      if (callReq.params[0] === 'latest') return latestHead;
      return { number: inclusion.blockNumber, hash: inclusion.blockHash, transactions: [creationHash],
        timestamp: '0x' + w.getTimestamp().toString(16) };
    }
    if (callReq.method === 'eth_getCode') {
      return await w.codeOf(String(callReq.params[0]));
    }
    if (callReq.method === 'eth_getBalance') {
      return '0x' + (await w.ethBalance(String(callReq.params[0]))).toString(16);
    }
    if (callReq.method === 'eth_call') {
      const tx = callReq.params[0] as { to: string; data: string };
      if (tx.to === w.vault && tx.data === encodeGetVaultStateCall()) stateBlockTag = callReq.params[1];
      const res = await w.call(DEPLOYER, tx.to, tx.data, { isStatic: true });
      if (!res.ok) throw new Error('eth_call reverted');
      return res.data;
    }
    throw new Error(`unexpected rpc method ${callReq.method}`);
  };
  const vmRpc: RpcClient = {
    async request(method, params) {
      return handleRpcCall({ method, params });
    },
    async batch(calls) {
      const out: RpcOutcome[] = [];
      for (const c of calls) {
        try {
          out.push({ ok: true, result: await handleRpcCall(c) });
        } catch (err) {
          out.push({ ok: false, error: err as any });
        }
      }
      return out;
    },
  };

  const report = await inspectVaultOnchain(vmRpc, w.vault, 'vm-mainnet-test');
  assert.equal(report.notice, OFFLINE_ONLY_NOTICE);
  assert.equal(report.chainId, 1);
  assert.equal(report.vaultAddress, w.vault);
  assert.equal(report.codeVerified, false);
  assert.equal(report.runtimeVersion, 'current');
  assert.equal(report.creationProof, null);
  assert.equal(report.codeHashMismatch, false);
  assert.equal(report.state?.owner, OWNER);
  assert.equal(report.state?.operator, OPERATOR);
  assert.equal(report.state?.orderEpoch, 1n);
  assert.equal(report.balances.usdc, '2500');
  assert.equal(report.balances.apxUsd, '120');
  assert.equal(report.relayerAllowances.usdc, '1500');
  assert.equal(report.oracle.crRaw, '98960000');
  assert.equal(report.oracle.valid, true);
  assert.ok(report.warnings.some(msg => msg.includes('创建来源待核验')));

  const rpcArgs = ['--vault', w.vault, '--rpc', 'http://127.0.0.1:8545'];
  const identityArgs = ['--owner', OWNER, '--operator', OPERATOR, '--creation-tx-hash', creationHash];
  const approveArgs = [
    '--encode-owner-call',
    '--action', 'approveRelayer',
    ...rpcArgs,
    '--token', 'USDC',
    '--amount', '1500',
    '--expected-allowance-raw', '1500000000',
  ];
  await assert.rejects(runVaultCli(approveArgs), /creation-tx-hash/);
  const ownerCallJson = JSON.parse(await runVaultCli([...approveArgs, ...identityArgs], () => vmRpc));
  assert.equal(ownerCallJson.notice, OFFLINE_ONLY_NOTICE);
  assert.equal(ownerCallJson.chainId, 1);
  assert.equal(ownerCallJson.to, w.vault);
  assert.equal(ownerCallJson.value, '0');
  assert.equal(ownerCallJson.data, encodeApproveRelayerCall('USDC', 1_500_000_000n, 1_500_000_000n));
  const proven = JSON.parse(await runVaultCli(['--inspect', ...rpcArgs, ...identityArgs, '--guard-config', '{}'], () => vmRpc));
  assert.equal(proven.codeVerified, true);
  assert.equal(proven.headCurrent, true);
  assert.equal(stateBlockTag, validHead.number);
  assert.equal(proven.currentRolesMatch, true);
  assert.equal(proven.currentGuardsMatch, true);
  assert.equal(proven.creationProof.hash, creationHash);
  assert.equal(proven.warnings.length, 0);

  const depositArgs = ['--encode-owner-call', '--action', 'depositUsdc', '--amount', '1.25', ...rpcArgs];
  await assert.rejects(runVaultCli(depositArgs, () => vmRpc), /creation-tx-hash/);
  const deposit = JSON.parse(await runVaultCli([...depositArgs, ...identityArgs], () => vmRpc));
  assert.equal(deposit.to, USDC);
  assert.equal(deposit.value, '0');
  assert.equal(deposit.data, mockErc20Iface.encodeFunctionData('transfer', [w.vault, 1_250_000n]));
  await assert.rejects(runVaultCli([...depositArgs, '--owner', NEW_OWNER, '--operator', OPERATOR,
    '--creation-tx-hash', creationHash], () => vmRpc), /核验/);
  await assert.rejects(runVaultCli([...depositArgs, ...identityArgs, '--max-order-duration', '360'], () => vmRpc), /核验/);
  assert.ok((await w.call(OWNER, w.vault, encodeTransferOwnershipCall(NEW_OWNER))).ok);
  await assert.rejects(runVaultCli([...depositArgs, ...identityArgs], () => vmRpc), /核验/);
  assert.ok((await w.call(OWNER, w.vault, encodeCancelOwnershipTransferCall())).ok);

  const unpauseArgs = ['--encode-owner-call', '--action', 'unpause', ...rpcArgs];
  await assert.rejects(runVaultCli(unpauseArgs), /creation-tx-hash/);
  assert.ok((await w.call(OWNER, w.vault, encodePauseCall())).ok);
  await assert.rejects(runVaultCli([...depositArgs, ...identityArgs], () => vmRpc), /暂停/);
  await assert.rejects(runVaultCli([...approveArgs, ...identityArgs], () => vmRpc), /暂停/);
  const unlock = JSON.parse(await runVaultCli([...unpauseArgs, ...identityArgs], () => vmRpc));
  assert.equal(unlock.data, encodeUnpauseCall());
  const guardArgs = ['--encode-owner-call', '--action', 'setGuardConfig', ...rpcArgs, '--max-order-duration', '360'];
  assert.ok((await w.call(OWNER, w.vault, encodeSetGuardConfigCall({ ...DEFAULT_VAULT_GUARD_CONFIG, minBuyDiscountBps: 901 }))).ok);
  const guardChange = JSON.parse(await runVaultCli([...guardArgs, ...identityArgs], () => vmRpc));
  assert.equal(guardChange.guardConfig.minBuyDiscountBps, DEFAULT_VAULT_GUARD_CONFIG.minBuyDiscountBps);
  assert.equal(Object.keys(guardChange.guardConfig).length, 9);
  assert.equal(guardChange.data, encodeSetGuardConfigCall({ ...DEFAULT_VAULT_GUARD_CONFIG, maxOrderDuration: 360 }));
  assert.ok((await w.call(OWNER, w.vault, encodeSetGuardConfigCall(DEFAULT_VAULT_GUARD_CONFIG))).ok);
  assert.ok((await w.call(OWNER, w.vault, encodeUnpauseCall())).ok);

  for (const head of [
    { ...validHead, timestamp: '0x' + (trustedTime - 121n).toString(16) },
    { ...validHead, timestamp: '0x' + (trustedTime + 31n).toString(16) },
    { ...validHead, number: '0x' + (BigInt(inclusion.blockNumber) - 1n).toString(16) },
    null,
  ]) {
    latestHead = head;
    const stale = JSON.parse(await runVaultCli(['--inspect', ...rpcArgs, ...identityArgs], () => vmRpc));
    assert.equal(stale.creationProof.hash, creationHash);
    assert.equal(stale.runtimeVersion, 'current');
    assert.equal(stale.headCurrent, false);
    assert.equal(stale.codeVerified, false);
    assert.equal(stale.oracle.valid, false);
    assert.equal(stale.currentRolesMatch, null);
    assert.ok(stale.warnings.some((message: string) => message.includes('最新区块')));
    for (const args of [depositArgs, approveArgs, unpauseArgs, guardArgs]) {
      await assert.rejects(runVaultCli([...args, ...identityArgs], () => vmRpc), /最新区块/);
    }
    const recovery = JSON.parse(await runVaultCli(['--encode-owner-call', '--action', 'revokeRelayerApprovals',
      ...rpcArgs], () => assert.fail('撤权应支持离线编码')));
    assert.equal(recovery.data, encodeRevokeRelayerApprovalsCall());
  }
  latestHead = validHead;

  const zeroOperator = '0x' + '00'.repeat(20);
  const emptyRole = ['--owner', OWNER, '--operator', zeroOperator, '--creation-tx-hash', creationHash];
  const appoint = ['--encode-owner-call', '--action', 'setOperator', ...rpcArgs, ...emptyRole, '--new-operator'];
  await assert.rejects(runVaultCli([...appoint, OPERATOR2], () => vmRpc), /核验/);
  assert.ok((await w.call(OWNER, w.vault, encodeSetOperatorCall(zeroOperator))).ok);
  await assert.rejects(runVaultCli([...depositArgs, ...emptyRole], () => vmRpc), /只有任命新 Operator/);
  await assert.rejects(runVaultCli([...appoint, OWNER], () => vmRpc), /独立于.*Owner/);
  assert.ok((await w.call(OWNER, w.vault, encodeTransferOwnershipCall(NEW_OWNER))).ok);
  await assert.rejects(runVaultCli([...appoint, OPERATOR2], () => vmRpc), /核验/);
  assert.ok((await w.call(OWNER, w.vault, encodeCancelOwnershipTransferCall())).ok);
  latestHead = { ...validHead, timestamp: '0x' + (trustedTime - 121n).toString(16) };
  await assert.rejects(runVaultCli([...appoint, OPERATOR2], () => vmRpc), /最新区块/);
  latestHead = validHead;
  const restored = JSON.parse(await runVaultCli([...appoint, OPERATOR2], () => vmRpc));
  assert.equal(restored.to, w.vault);
  assert.equal(restored.data, encodeSetOperatorCall(OPERATOR2));
  assert.ok((await w.call(OWNER, w.vault, restored.data)).ok);

  // [P1] inspectVaultOnchain 预言机失效/陈旧/越界/故障对齐合约校验，必须显式返回 boolean false + 告警
  const nowTs = w.getTimestamp();
  await w.setOracle(98_960_000n, nowTs - BigInt(DEFAULT_VAULT_GUARD_CONFIG.maxOracleStaleSec) - 1n);
  const staleReport = await inspectVaultOnchain(vmRpc, w.vault, 'vm-mainnet-test');
  assert.strictEqual(staleReport.oracle.valid, false);
  assert.ok(staleReport.warnings.some(msg => msg.includes('已陈旧')));

  await w.setOracle(DEFAULT_VAULT_GUARD_CONFIG.minOracleCr - 1n);
  const lowCrReport = await inspectVaultOnchain(vmRpc, w.vault, 'vm-mainnet-test');
  assert.strictEqual(lowCrReport.oracle.valid, false);
  assert.ok(lowCrReport.warnings.some(msg => msg.includes('超出合约护栏区间')));

  await w.setOracle(DEFAULT_VAULT_GUARD_CONFIG.maxOracleCr + 1n);
  const highCrReport = await inspectVaultOnchain(vmRpc, w.vault, 'vm-mainnet-test');
  assert.strictEqual(highCrReport.oracle.valid, false);
  assert.ok(highCrReport.warnings.some(msg => msg.includes('超出合约护栏区间')));

  await w.setOracle(0n);
  const zeroCrReport = await inspectVaultOnchain(vmRpc, w.vault, 'vm-mainnet-test');
  assert.strictEqual(zeroCrReport.oracle.valid, false);
  assert.ok(zeroCrReport.warnings.some(msg => msg.includes('轮次数据无效')));

  await w.setOracle(-500n);
  const negCrReport = await inspectVaultOnchain(vmRpc, w.vault, 'vm-mainnet-test');
  assert.strictEqual(negCrReport.oracle.valid, false);
  assert.ok(negCrReport.warnings.some(msg => msg.includes('轮次数据无效')));

  await w.setOracle(98_960_000n, nowTs - 10n, 100n, 99n);
  const incompleteRoundReport = await inspectVaultOnchain(vmRpc, w.vault, 'vm-mainnet-test');
  assert.strictEqual(incompleteRoundReport.oracle.valid, false);
  assert.ok(incompleteRoundReport.warnings.some(msg => msg.includes('轮次数据无效')));

  await w.sendMock(CR_ORACLE, mockOracleIface, 'setFaultMode', [true, false]);
  const revertOracleReport = await inspectVaultOnchain(vmRpc, w.vault, 'vm-mainnet-test');
  assert.strictEqual(revertOracleReport.oracle.valid, false);
  assert.ok(revertOracleReport.warnings.some(msg => msg.includes('读取 Chainlink Capped CR 预言机失败')));
  await w.sendMock(CR_ORACLE, mockOracleIface, 'setFaultMode', [false, false]);
  await w.setOracle(98_960_000n);

  // 非金库地址（如 EOA）应告警 codeVerified = false，且未能读取护栏时 oracle.valid 保守为 false
  const eoaReport = await inspectVaultOnchain(vmRpc, STRANGER, 'vm-mainnet-test');
  assert.equal(eoaReport.codeVerified, false);
  assert.equal(eoaReport.codeBytes, 0);
  assert.strictEqual(eoaReport.oracle.valid, false);
  assert.ok(eoaReport.warnings.some(msg => msg.includes('eth_getCode 为空')));
});
