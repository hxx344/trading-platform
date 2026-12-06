import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { AbiCoder, Interface, Transaction, TypedDataEncoder, Wallet, id } from 'ethers';
import { compile, VAULT_MOCKS_SOURCE, VAULT_SOURCE } from '../scripts/apyx-compile.ts';
import { APYX_CONTRACTS, COW_CONTRACTS, ETH_MAINNET_CHAIN_ID } from '../src/apyx/contracts.ts';
import { createCowClient } from '../src/apyx/cow-client.ts';
import {
  COW_DEFAULT_APP_DATA,
  COW_DEFAULT_APP_DATA_HASH,
  COW_DOMAIN_NAME,
  COW_DOMAIN_VERSION,
  COW_MAINNET_DOMAIN_SEPARATOR_HEX,
  COW_ORDER_CANCELLATIONS_TYPEHASH,
  COW_ORDER_TYPEHASH,
  computeAppDataHash,
  encodeCowFilledAmountCall,
  signCowCancellations,
  signCowOrder,
  signVaultCowOrder,
  unpackCowOrderUid,
} from '../src/apyx/cow-eip712.ts';
import {
  computeBuyOrderAmounts,
  computeConservativeAnchor,
  computeSellOrderAmounts,
  computeStrcHedgeQty,
  computeVaultEffectiveMaxBuy1e8,
  computeVaultEffectiveMinSell1e8,
  DEFAULT_APYX_EXEC_CONFIG,
  priceAtOffsetBps,
  sanitizeExecError,
  validateApyxExecConfig,
  vaultBuyOrderSatisfiesGuard,
  vaultSellOrderSatisfiesGuard,
} from '../src/apyx/exec-types.ts';
import {
  DEFAULT_VAULT_GUARD_CONFIG,
  encodeGetVaultStateCall,
  encodeInspectOrderCall,
  encodeIsValidSignatureCall,
  encodeVaultDeploymentData,
  VAULT_MAX_USDC_APPROVAL,
} from '../src/apyx/vault-deploy.ts';
import {
  buildVaultOwnerCalldata,
  MAX_APPROVE_FEE_WEI,
  MAX_APPROVE_GAS_LIMIT,
  MAX_APPROVE_USDC_RAW,
  parseApyxWalletSetup,
  signApproveTransaction,
  signVaultOperatorTx,
  type PlannedApproveTx,
  type PlannedVaultOperatorTx,
} from '../src/apyx/wallet.ts';
import { hexOf } from '../src/mev/codec.ts';

const require = createRequire(import.meta.url);
const fromVm = createRequire(require.resolve('@ethereumjs/vm'));
/* eslint-disable @typescript-eslint/no-explicit-any */
const { createVM } = require('@ethereumjs/vm') as any;
const util = fromVm('@ethereumjs/util') as any;
const { createBlock } = fromVm('@ethereumjs/block') as any;
const { Common, Mainnet, Hardfork } = fromVm('@ethereumjs/common') as any;

const TEST_PK = '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_WALLET = new Wallet(TEST_PK);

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

const CANCEL_TYPES = {
  OrderCancellations: [
    { name: 'orderUids', type: 'bytes[]' },
  ],
};

test('CoW GPv2 Domain Separator、Order TypeHash 与 ethers v6 逐字节一致', async () => {
  assert.equal(
    COW_MAINNET_DOMAIN_SEPARATOR_HEX,
    TypedDataEncoder.hashDomain(COW_DOMAIN).toLowerCase(),
  );
  assert.equal(
    hexOf(COW_ORDER_TYPEHASH),
    '0xd5a25ba2e97094ad7d83dc28a6572da797d6b3e7fc6663bd93efb789fc17e489',
  );
  assert.equal(
    hexOf(COW_ORDER_CANCELLATIONS_TYPEHASH),
    id('OrderCancellations(bytes[] orderUids)').toLowerCase(),
  );

  const nowSec = 1_800_000_000;
  const validTo = nowSec + 180;
  const sellAmount = 1_000_000_000n; // 1000 USDC
  const buyAmount = 1_090_000_000_000_000_000_000n; // 1090 apxUSD

  const signed = signCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: TEST_WALLET.address,
    sellAmount,
    buyAmount,
    validTo,
  }, TEST_PK, nowSec);

  const message = {
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: TEST_WALLET.address,
    sellAmount: sellAmount.toString(),
    buyAmount: buyAmount.toString(),
    validTo,
    appData: COW_DEFAULT_APP_DATA_HASH,
    feeAmount: '0',
    kind: 'sell',
    partiallyFillable: false,
    sellTokenBalance: 'erc20',
    buyTokenBalance: 'erc20',
  };
  const ethersDigest = TypedDataEncoder.hash(COW_DOMAIN, ORDER_TYPES, message).toLowerCase();
  const ethersSig = (await TEST_WALLET.signTypedData(COW_DOMAIN, ORDER_TYPES, message)).toLowerCase();

  assert.equal(signed.orderDigest, ethersDigest);
  assert.equal(signed.signature, ethersSig);
  assert.equal(signed.payload.appData, COW_DEFAULT_APP_DATA);
  assert.equal(signed.payload.appDataHash, computeAppDataHash(COW_DEFAULT_APP_DATA));

  const unpacked = unpackCowOrderUid(signed.orderUid);
  assert.equal(unpacked.orderDigest, ethersDigest);
  assert.equal(unpacked.owner, TEST_WALLET.address.toLowerCase());
  assert.equal(unpacked.validTo, validTo);
  assert.equal(signed.orderUid.length, 2 + 56 * 2);

  // GPv2Settlement.filledAmount(bytes) calldata 与 ethers Interface 逐字节一致
  const iface = new Interface(['function filledAmount(bytes orderUid) view returns (uint256)']);
  assert.equal(
    encodeCowFilledAmountCall(signed.orderUid),
    iface.encodeFunctionData('filledAmount', [signed.orderUid]).toLowerCase(),
  );
});

test('CoW OrderCancellations 批量撤单 EIP-712 签名与 ethers v6 逐字节一致', async () => {
  const nowSec = 1_800_000_000;
  const o1 = signCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: TEST_WALLET.address,
    sellAmount: 500_000_000n,
    buyAmount: 550_000_000_000_000_000_000n,
    validTo: nowSec + 180,
  }, TEST_PK, nowSec);
  const o2 = signCowOrder({
    sellToken: APYX_CONTRACTS.apxUsd,
    buyToken: APYX_CONTRACTS.usdc,
    receiver: TEST_WALLET.address,
    sellAmount: 550_000_000_000_000_000_000n,
    buyAmount: 540_000_000n,
    validTo: nowSec + 240,
  }, TEST_PK, nowSec);

  const uids = [o1.orderUid, o2.orderUid];
  const cancelSigned = signCowCancellations(uids, TEST_PK);
  const ethersDigest = TypedDataEncoder.hash(COW_DOMAIN, CANCEL_TYPES, { orderUids: uids }).toLowerCase();
  const ethersSig = (await TEST_WALLET.signTypedData(COW_DOMAIN, CANCEL_TYPES, { orderUids: uids })).toLowerCase();

  assert.equal(cancelSigned.digest, ethersDigest);
  assert.equal(cancelSigned.signature, ethersSig);
  assert.deepEqual(cancelSigned.payload.orderUids, uids);
});

test('CoW 白名单硬锁与 approve 交易白名单硬锁拦截一切越权请求', () => {
  const nowSec = 1_800_000_000;
  // 禁止 apyUSD 或任意第三方代币
  assert.throws(() => signCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apyUsd,
    receiver: TEST_WALLET.address,
    sellAmount: 100_000_000n,
    buyAmount: 100_000_000_000_000_000_000n,
    validTo: nowSec + 180,
  }, TEST_PK, nowSec), /白名单拦截/);

  // 禁止第三方 receiver
  assert.throws(() => signCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: '0x000000000000000000000000000000000000dead',
    sellAmount: 100_000_000n,
    buyAmount: 100_000_000_000_000_000_000n,
    validTo: nowSec + 180,
  }, TEST_PK, nowSec), /收款地址/);

  // 禁止过长有效期
  assert.throws(() => signCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: TEST_WALLET.address,
    sellAmount: 100_000_000n,
    buyAmount: 100_000_000_000_000_000_000n,
    validTo: nowSec + 3600,
  }, TEST_PK, nowSec), /有效期/);

  // 禁止 NaN nowSec 绕过 TTL 校验
  assert.throws(() => signCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: TEST_WALLET.address,
    sellAmount: 100_000_000n,
    buyAmount: 100_000_000_000_000_000_000n,
    validTo: nowSec + 180,
  }, TEST_PK, Number.NaN), /nowSec/);

  // 禁止撤他人的单
  const otherPk = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd';
  const otherOrder = signCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: new Wallet(otherPk).address,
    sellAmount: 100_000_000n,
    buyAmount: 100_000_000_000_000_000_000n,
    validTo: nowSec + 180,
  }, otherPk, nowSec);
  assert.throws(() => signCowCancellations([otherOrder.orderUid], TEST_PK), /不属于当前热钱包/);

  // EIP-1559 approve 交易签名与 ethers Transaction 解析一致
  const erc20 = new Interface(['function approve(address spender, uint256 amount)']);
  const data = erc20.encodeFunctionData('approve', [COW_CONTRACTS.vaultRelayer, 5_000_000_000n]).toLowerCase() as `0x${string}`;
  const plan: PlannedApproveTx = {
    token: 'USDC',
    tokenAddress: APYX_CONTRACTS.usdc.toLowerCase(),
    spender: COW_CONTRACTS.vaultRelayer.toLowerCase(),
    amountRaw: '5000000000',
    nonce: 7,
    gasLimit: '65000',
    maxFeePerGas: '20000000000',
    maxPriorityFeePerGas: '1500000000',
    worstFeeWei: (65_000n * 20_000_000_000n).toString(),
    tx: {
      chainId: 1n,
      nonce: 7n,
      maxPriorityFeePerGas: 1_500_000_000n,
      maxFeePerGas: 20_000_000_000n,
      gasLimit: 65_000n,
      to: APYX_CONTRACTS.usdc.toLowerCase(),
      value: 0n,
      data,
    },
  };
  const signedTx = signApproveTransaction(plan, TEST_PK);
  const parsed = Transaction.from(signedTx.raw);
  assert.equal(parsed.from?.toLowerCase(), TEST_WALLET.address.toLowerCase());
  assert.equal(parsed.to?.toLowerCase(), APYX_CONTRACTS.usdc.toLowerCase());
  assert.equal(parsed.chainId, 1n);
  assert.equal(parsed.nonce, 7);
  assert.equal(parsed.value, 0n);
  assert.equal(parsed.hash?.toLowerCase(), signedTx.hash);

  // 禁止超上限或篡改 spender/value
  assert.throws(() => signApproveTransaction({
    ...plan,
    amountRaw: (MAX_APPROVE_USDC_RAW + 1n).toString(),
    tx: { ...plan.tx, data: erc20.encodeFunctionData('approve', [COW_CONTRACTS.vaultRelayer, MAX_APPROVE_USDC_RAW + 1n]).toLowerCase() as `0x${string}` },
  }, TEST_PK), /超过安全硬上限/);
  assert.throws(() => signApproveTransaction({
    ...plan,
    tx: { ...plan.tx, value: 1n },
  }, TEST_PK), /value 必须为 0/);
  assert.throws(() => signApproveTransaction({
    ...plan,
    tx: { ...plan.tx, data: erc20.encodeFunctionData('approve', ['0x000000000000000000000000000000000000dead', 5_000_000_000n]).toLowerCase() as `0x${string}` },
  }, TEST_PK), /GPv2VaultRelayer/);
  // 禁止非主网 chainId、超限 gasLimit、超限费用；允许 approve(..., 0) 撤销授权
  assert.throws(() => signApproveTransaction({
    ...plan,
    tx: { ...plan.tx, chainId: 8453n },
  }, TEST_PK), /仅允许以太坊主网/);
  assert.throws(() => signApproveTransaction({
    ...plan,
    tx: { ...plan.tx, gasLimit: MAX_APPROVE_GAS_LIMIT + 1n },
  }, TEST_PK), /Gas 上限/);
  assert.throws(() => signApproveTransaction({
    ...plan,
    tx: { ...plan.tx, maxFeePerGas: MAX_APPROVE_FEE_WEI },
  }, TEST_PK), /0\.02 ETH/);
  const revokeData = erc20.encodeFunctionData('approve', [COW_CONTRACTS.vaultRelayer, 0n]).toLowerCase() as `0x${string}`;
  const revokeSigned = signApproveTransaction({
    ...plan,
    amountRaw: '0',
    tx: { ...plan.tx, data: revokeData },
  }, TEST_PK);
  assert.equal(Transaction.from(revokeSigned.raw).data.toLowerCase(), revokeData);
  void AbiCoder;
});

test('保守定价锚、BigInt 舍入精度、STRC 对冲换算与配置硬边界', () => {
  // 1) STRC 盘中下跌时立即压低定价锚；STRC 上涨时不高于官方 CR
  const down = computeConservativeAnchor({
    cappedCr: 0.99,
    cappedCrOffHours: false,
    strcOracleUsd: 100,
    strcLiveUsd: 95, // -5%, beta 0.8 => -4% => 0.99 * 0.96 = 0.9504
    minCappedCr: 0.85,
  });
  assert.equal(down.ok, true);
  assert.equal(down.anchorCr, 0.9504);
  assert.equal(down.strcAdjusted, true);

  const up = computeConservativeAnchor({
    cappedCr: 0.99,
    cappedCrOffHours: false,
    strcOracleUsd: 100,
    strcLiveUsd: 105,
    minCappedCr: 0.85,
  });
  assert.equal(up.ok, true);
  assert.equal(up.anchorCr, 0.99);
  assert.equal(up.strcAdjusted, false);

  // 2) 美股休市且缺少 STRC 永续现价时 fail-closed
  const offMissing = computeConservativeAnchor({
    cappedCr: 0.99,
    cappedCrOffHours: true,
    strcOracleUsd: 100,
    strcLiveUsd: null,
    minCappedCr: 0.85,
  });
  assert.equal(offMissing.ok, false);
  assert.match(offMissing.reason ?? '', /fail-closed/);

  // 3) 买单与卖单 BigInt 保守舍入（L208）
  const buy = computeBuyOrderAmounts(1000, 0.91);
  assert.equal(buy.sellAmountRaw, 1_000_000_000n);
  // sellAmount * 1e12 / buyAmount <= 0.91
  assert.ok(buy.sellAmountRaw * 10n ** 20n <= buy.buyAmountRaw * 91_000_000n);

  const sell = computeSellOrderAmounts(1_100_000_000_000_000_000_000n, 0.975);
  // buyAmount * 1e12 / sellAmount >= 0.975
  assert.ok(sell.buyAmountRaw * 10n ** 20n >= sell.sellAmountRaw * 97_500_000n);

  // 4) STRC 对冲数量换算与纯 BigInt priceAtOffsetBps
  const hedge = computeStrcHedgeQty({
    filledApxRaw: 1_100_000_000_000_000_000_000n,
    anchorCr: 0.99,
    hedgeRatio: 0.8,
    strcRefPrice: '98.50',
    qtyStep: '0.1',
  });
  assert.equal(hedge.qty, '8.8');
  assert.ok(Math.abs(hedge.targetNotionalUsd - 871.2) < 0.01);
  assert.equal(computeStrcHedgeQty({
    filledApxRaw: 1_000_000_000_000_000_000_000n,
    anchorCr: Number.NaN,
    hedgeRatio: 0.8,
    strcRefPrice: '100',
    qtyStep: '0.1',
  }).qty, '0');
  assert.equal(priceAtOffsetBps('100.01', 20, '0.01', 'ceil'), '100.22');
  assert.equal(priceAtOffsetBps('100.00', 20, '0.01', 'ceil'), '100.2');
  assert.equal(priceAtOffsetBps('100.01', -20, '0.01', 'floor'), '99.8');

  // 5) 配置校验强制折价 >= 8%
  assert.deepEqual(validateApyxExecConfig(DEFAULT_APYX_EXEC_CONFIG).tiers.length, 3);
  assert.throws(() => validateApyxExecConfig({
    ...DEFAULT_APYX_EXEC_CONFIG,
    tiers: [{ discountPct: 7.5, amountUsdc: 500, enabled: true }],
  }), /8/);

  // 6) 错误脱敏
  const redacted = sanitizeExecError(new Error(`failed https://eth-mainnet.g.alchemy.com/v2/secretKey123 pk=${TEST_PK}`));
  assert.ok(!redacted.includes('secretKey123'));
  assert.ok(!redacted.includes('0123456789abcdef'));
  assert.ok(redacted.includes('eth-mainnet.g.alchemy.com/***'));
});

test('signVaultCowOrder（eip1271）与真实 @ethereumjs/vm ApyxCowVault.isValidSignature / inspectOrder 逐字节贯通', async () => {
  const OWNER_PK = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const OP_PK = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const ownerAddr = new Wallet(OWNER_PK).address.toLowerCase();
  const opAddr = new Wallet(OP_PK).address.toLowerCase();
  const nowSec = 1_800_000_000;

  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  const compiled = compile([VAULT_SOURCE, VAULT_MOCKS_SOURCE]);
  const block = createBlock({ header: { number: 26_600_000n, timestamp: BigInt(nowSec) } }, { common });

  const oracleIface = new Interface(compiled.get('MockChainlinkCrOracle')!.abi as unknown as any[]);
  const settlementIface = new Interface(compiled.get('MockGPv2Settlement')!.abi as unknown as any[]);
  await vm.stateManager.putCode(
    util.createAddressFromString(APYX_CONTRACTS.crOracle),
    util.hexToBytes(compiled.get('MockChainlinkCrOracle')!.runtime),
  );
  await vm.stateManager.putCode(
    util.createAddressFromString(COW_CONTRACTS.settlement),
    util.hexToBytes(compiled.get('MockGPv2Settlement')!.runtime),
  );
  await vm.evm.runCall({
    caller: util.createAddressFromString(ownerAddr),
    to: util.createAddressFromString(APYX_CONTRACTS.crOracle),
    data: util.hexToBytes(oracleIface.encodeFunctionData('setRoundData', [1n, 99_000_000n, BigInt(nowSec - 20), BigInt(nowSec - 10), 1n])),
    gasLimit: 5_000_000n,
    block,
  });
  await vm.evm.runCall({
    caller: util.createAddressFromString(ownerAddr),
    to: util.createAddressFromString(COW_CONTRACTS.settlement),
    data: util.hexToBytes(settlementIface.encodeFunctionData('init', [COW_CONTRACTS.vaultRelayer])),
    gasLimit: 5_000_000n,
    block,
  });

  const deployRes = await vm.evm.runCall({
    caller: util.createAddressFromString(ownerAddr),
    data: util.hexToBytes(encodeVaultDeploymentData(ownerAddr, opAddr, DEFAULT_VAULT_GUARD_CONFIG)),
    gasLimit: 10_000_000n,
    block,
  });
  assert.equal(deployRes.execResult.exceptionError, undefined);
  const vaultAddr = String(deployRes.createdAddress).toLowerCase();

  // 使用 backend-dev 的 signVaultCowOrder 签发 CoW 买单（0.99 CR * 0.90 = 0.891 <= 8% 折价上限）
  const buy = computeBuyOrderAmounts(1000, 0.891);
  const signed = signVaultCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: vaultAddr,
    sellAmount: buy.sellAmountRaw,
    buyAmount: buy.buyAmountRaw,
    validTo: nowSec + 180,
  }, {
    vaultAddress: vaultAddr,
    operatorPrivateKey: OP_PK,
    orderEpoch: 1n,
    nowSec,
  });

  assert.equal(signed.signingScheme, 'eip1271');
  assert.equal(signed.owner, vaultAddr);
  assert.equal(signed.signer, opAddr);
  assert.equal(signed.vaultEpoch, 1n);
  assert.equal(signed.payload.from, vaultAddr);
  assert.equal(signed.payload.receiver, vaultAddr);
  assert.equal(signed.payload.signingScheme, 'eip1271');
  assert.equal(unpackCowOrderUid(signed.orderUid).owner, vaultAddr);

  const validRes = await vm.evm.runCall({
    to: util.createAddressFromString(vaultAddr),
    data: util.hexToBytes(encodeIsValidSignatureCall(signed.orderDigest, signed.signature)),
    isStatic: true,
    gasLimit: 5_000_000n,
    block,
  });
  assert.equal(validRes.execResult.exceptionError, undefined);
  assert.equal(AbiCoder.defaultAbiCoder().decode(['bytes4'], util.bytesToHex(validRes.execResult.returnValue))[0], '0x1626ba7e');

  const inspectRes = await vm.evm.runCall({
    to: util.createAddressFromString(vaultAddr),
    data: util.hexToBytes(encodeInspectOrderCall(signed.orderDigest, signed.signature)),
    isStatic: true,
    gasLimit: 5_000_000n,
    block,
  });
  assert.equal(inspectRes.execResult.exceptionError, undefined);
  const [okFlag, reasonCode] = AbiCoder.defaultAbiCoder().decode(['bool', 'uint8'], util.bytesToHex(inspectRes.execResult.returnValue));
  assert.equal(okFlag, true);
  assert.equal(reasonCode, 0n);

  const stateRes = await vm.evm.runCall({
    to: util.createAddressFromString(vaultAddr),
    data: util.hexToBytes(encodeGetVaultStateCall()),
    isStatic: true,
    gasLimit: 5_000_000n,
    block,
  });
  assert.equal(stateRes.execResult.exceptionError, undefined);

  // 白名单拦截越权 Vault 订单（receiver != vault / operator == vault / epoch <= 0）
  assert.throws(() => signVaultCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: opAddr,
    sellAmount: buy.sellAmountRaw,
    buyAmount: buy.buyAmountRaw,
    validTo: nowSec + 180,
  }, { vaultAddress: vaultAddr, operatorPrivateKey: OP_PK, orderEpoch: 1n, nowSec }), /收款地址/);
  assert.throws(() => signVaultCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: opAddr,
    sellAmount: buy.sellAmountRaw,
    buyAmount: buy.buyAmountRaw,
    validTo: nowSec + 180,
  }, { vaultAddress: opAddr, operatorPrivateKey: OP_PK, orderEpoch: 1n, nowSec }), /操作员热钱包地址不能与金库地址相同/);
  assert.throws(() => signVaultCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: vaultAddr,
    sellAmount: buy.sellAmountRaw,
    buyAmount: buy.buyAmountRaw,
    validTo: nowSec + 180,
  }, { vaultAddress: vaultAddr, operatorPrivateKey: OP_PK, orderEpoch: 0n, nowSec }), /orderEpoch/);
});

test('Vault 钱包校验、Guard 护栏算术、minEthGas=0、Owner calldata、Operator 交易白名单与 CoW eip1271 撤单拦截', async () => {
  const OWNER_ADDR = new Wallet('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa').address.toLowerCase();
  const OP_PK = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
  const VAULT_ADDR = '0x9999999999999999999999999999999999999999';
  const OTHER_VAULT = '0x8888888888888888888888888888888888888888';

  // 1) Vault 护栏交叉相乘与 minEthGas = 0 配置边界
  const maxBuy1e8 = computeVaultEffectiveMaxBuy1e8(99_000_000n, 800, 95_000_000n);
  assert.equal(maxBuy1e8, 91_080_000n);
  const okBuy = computeBuyOrderAmounts(1000, 0.9107);
  assert.equal(vaultBuyOrderSatisfiesGuard(okBuy.sellAmountRaw, okBuy.buyAmountRaw, maxBuy1e8), true);
  const badBuy = computeBuyOrderAmounts(1000, 0.92);
  assert.equal(vaultBuyOrderSatisfiesGuard(badBuy.sellAmountRaw, badBuy.buyAmountRaw, maxBuy1e8), false);
  const minSell1e8 = computeVaultEffectiveMinSell1e8(99_000_000n, 9_900, 96_000_000n);
  assert.equal(minSell1e8, 98_010_000n);
  const okSell = computeSellOrderAmounts(1000n * 10n ** 18n, 0.985);
  assert.equal(vaultSellOrderSatisfiesGuard(okSell.sellAmountRaw, okSell.buyAmountRaw, minSell1e8), true);
  assert.equal(validateApyxExecConfig({ ...DEFAULT_APYX_EXEC_CONFIG, minEthGas: 0 }).minEthGas, 0);

  // 2) parseApyxWalletSetup：兼容 EOA，支持 Vault 并拦截冷热地址混淆及跨模块复用
  const compatEoa = parseApyxWalletSetup({ privateKey: TEST_PK }, []);
  assert.equal(compatEoa.mode, 'eoa');
  assert.equal(compatEoa.tradingAddress, TEST_WALLET.address.toLowerCase());
  const parsedVault = parseApyxWalletSetup({
    mode: 'vault',
    operatorPrivateKey: OP_PK,
    vaultAddress: VAULT_ADDR,
    expectedOwner: OWNER_ADDR,
  }, [TEST_WALLET.address]);
  assert.equal(parsedVault.mode, 'vault');
  assert.equal(parsedVault.operatorAddress, OP_ADDR);
  assert.equal(parsedVault.tradingAddress, VAULT_ADDR);
  assert.throws(() => parseApyxWalletSetup({
    mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: OP_ADDR,
  }, []), /Operator/);
  assert.throws(() => parseApyxWalletSetup({
    mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: VAULT_ADDR, expectedOwner: OP_ADDR,
  }, []), /Owner/);
  assert.throws(() => parseApyxWalletSetup({
    mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: VAULT_ADDR, expectedOwner: VAULT_ADDR,
  }, []), /Owner/);
  assert.throws(() => parseApyxWalletSetup({
    mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: VAULT_ADDR,
  }, [OP_ADDR]), /已被本平台其他模块/);
  assert.throws(() => parseApyxWalletSetup({
    mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: VAULT_ADDR,
  }, [VAULT_ADDR]), /Vault 金库地址不能与本平台其他模块地址冲突/);

  // 3) Owner 冷钱包 calldata 生成器（只读、零私钥）
  const deployCall = buildVaultOwnerCalldata({ action: 'deploy', owner: OWNER_ADDR, operator: OP_ADDR });
  assert.equal(deployCall.to, null);
  assert.equal(deployCall.value, '0');
  assert.ok(deployCall.data.startsWith('0x') && deployCall.data.length > 2000);
  const approveCall = buildVaultOwnerCalldata({
    action: 'approveRelayer',
    vaultAddress: VAULT_ADDR,
    token: 'USDC',
    amount: '500000',
    expectedAllowanceRaw: '15',
  });
  assert.equal(approveCall.to, VAULT_ADDR);
  assert.equal(approveCall.method, 'approveRelayer(address,uint256,uint256)');
  assert.throws(() => buildVaultOwnerCalldata({
    action: 'approveRelayer', vaultAddress: VAULT_ADDR, token: 'USDC', amount: '1',
  }), /expectedAllowanceRaw/);
  assert.throws(() => buildVaultOwnerCalldata({
    action: 'approveRelayer',
    vaultAddress: VAULT_ADDR,
    token: 'USDC',
    amount: (VAULT_MAX_USDC_APPROVAL / 1_000_000n + 1n).toString(),
    expectedAllowanceRaw: '0',
  }), /上限/);
  assert.throws(() => buildVaultOwnerCalldata({
    action: 'setOperator',
    vaultAddress: VAULT_ADDR,
    newOperator: VAULT_ADDR,
  }), /金库地址/);

  // 4) Operator 链上交易白名单硬锁
  const fakeOrder = signVaultCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: VAULT_ADDR,
    sellAmount: okBuy.sellAmountRaw,
    buyAmount: okBuy.buyAmountRaw,
    validTo: 1_800_000_180,
  }, { vaultAddress: VAULT_ADDR, operatorPrivateKey: OP_PK, orderEpoch: 1n, nowSec: 1_800_000_000 });
  const vaultIface = new Interface(['function invalidateCowOrders(bytes[])', 'function transfer(address,uint256)']);
  const invData = vaultIface.encodeFunctionData('invalidateCowOrders', [[fakeOrder.orderUid]]).toLowerCase() as `0x${string}`;
  const validPlan: PlannedVaultOperatorTx = {
    vaultAddress: VAULT_ADDR,
    operatorAddress: OP_ADDR,
    kind: 'invalidate_orders',
    orderUids: [fakeOrder.orderUid],
    nonce: 0,
    gasLimit: '180000',
    maxFeePerGas: '30000000000',
    maxPriorityFeePerGas: '1500000000',
    worstFeeWei: (180_000n * 30_000_000_000n).toString(),
    maxFeeWeiCap: (50_000_000_000_000_000n).toString(),
    maxGasLimitCap: '180000',
    tx: {
      chainId: 1n,
      nonce: 0n,
      maxPriorityFeePerGas: 1_500_000_000n,
      maxFeePerGas: 30_000_000_000n,
      gasLimit: 180_000n,
      to: VAULT_ADDR,
      value: 0n,
      data: invData,
    },
  };
  const signedOpTx = signVaultOperatorTx(validPlan, OP_PK);
  assert.ok(signedOpTx.hash.startsWith('0x') && signedOpTx.raw.startsWith('0x02'));
  assert.throws(() => signVaultOperatorTx({ ...validPlan, tx: { ...validPlan.tx, to: OTHER_VAULT } }, OP_PK), /Vault 合约/);
  assert.throws(() => signVaultOperatorTx({ ...validPlan, tx: { ...validPlan.tx, value: 1n } }, OP_PK), /value/);
  assert.throws(() => signVaultOperatorTx({
    ...validPlan,
    tx: { ...validPlan.tx, data: vaultIface.encodeFunctionData('transfer', [OP_ADDR, 1n]).toLowerCase() as `0x${string}` },
  }, OP_PK), /invalidateCowOrders/);
  const foreignOrder = signVaultCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: OTHER_VAULT,
    sellAmount: okBuy.sellAmountRaw,
    buyAmount: okBuy.buyAmountRaw,
    validTo: 1_800_000_180,
  }, { vaultAddress: OTHER_VAULT, operatorPrivateKey: OP_PK, orderEpoch: 1n, nowSec: 1_800_000_000 });
  assert.throws(() => signVaultOperatorTx({
    ...validPlan,
    orderUids: [foreignOrder.orderUid],
  }, OP_PK), /vault_uid_mismatch|不属于当前金库/);

  // 5) cow-client cancelOrders 运行时拦截 eip1271 离链撤单
  const cow = createCowClient({
    fetchImpl: async () => { throw new Error('network should not be called'); },
  });
  await assert.rejects(
    cow.cancelOrders({ orderUids: [fakeOrder.orderUid], signature: '0x1234', signingScheme: 'eip1271' as unknown as 'eip712' }),
    /eip712/,
  );
});
