import assert from 'node:assert/strict';
import test from 'node:test';
import { AbiCoder, Interface, SigningKey, Transaction, TypedDataEncoder, Wallet, computeAddress, id } from 'ethers';
import { APYX_CONTRACTS, COW_CONTRACTS, ETH_MAINNET_CHAIN_ID } from '../src/apyx/contracts.ts';
import { createCowClient, apyxCowApproval, parseVaultCowCertificate } from '../src/apyx/cow-client.ts';
import {
  COW_DEFAULT_APP_DATA,
  COW_DEFAULT_APP_DATA_HASH,
  COW_DOMAIN_NAME,
  COW_DOMAIN_VERSION,
  COW_LEGACY_APP_DATA_HASH,
  COW_MAINNET_DOMAIN_SEPARATOR_HEX,
  COW_ORDER_CANCELLATIONS_TYPEHASH,
  COW_ORDER_TYPEHASH,
  computeAppDataHash,
  encodeCowFilledAmountCall,
  isKnownCowAppDataHash,
  signCowCancellations,
  signCowOrder,
  signVaultCowOrder,
  unpackCowOrderUid,
} from '../src/apyx/cow-eip712.ts';
import {
  anchorStrcRef,
  APYX_MAX_CAPPED_CR_STALE_MS,
  computeBuyOrderAmounts,
  computeConservativeAnchor,
  computeEffectiveHedgeRatio,
  computeNetCarryDailyBps,
  computeSellOrderAmounts,
  computeStrcHedgeQty,
  DEFAULT_APYX_EXEC_CONFIG,
  evaluateProtocolFundamentals,
  priceAtOffsetBps,
  sanitizeExecError,
  validateApyxExecConfig,
  vaultBuyOrderSatisfiesGuard,
  vaultSellOrderSatisfiesGuard,
} from '../src/apyx/exec-types.ts';
import {
  DEFAULT_VAULT_GUARD_CONFIG,
  EMPTY_BYTECODE_HASH,
  VAULT_MAX_USDC_APPROVAL,
  ZERO_BYTES32,
  computeRuntimeCodeHash,
  computeVaultDomainSeparator,
  computeVaultOrderApprovalDigest,
  computeVaultV1OrderApprovalDigest,
  decodeVaultState,
  encodeGetStateCall,
  encodeInvalidateOrdersCall,
  encodeIsValidSignatureCall,
  encodeSetGuardConfigCall,
  encodeVaultV1Eip1271Signature,
  isValidExpectedCodeHash,
} from '../src/apyx/vault-codec.ts';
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
    strcRefUsd: 100,
    strcLiveUsd: 95, // -5%, beta 0.8 => -4% => 0.99 * 0.96 = 0.9504
    minCappedCr: 0.85,
  });
  assert.equal(down.ok, true);
  assert.equal(down.anchorCr, 0.9504);
  assert.equal(down.strcAdjusted, true);

  const up = computeConservativeAnchor({
    cappedCr: 0.99,
    cappedCrOffHours: false,
    strcRefUsd: 100,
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
    strcRefUsd: 100,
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

test('通用金库 vault-codec 编解码、自定义 EIP-712 域隔离签名与 ethers v6 逐字节一致', async () => {
  const OWNER_ADDR = new Wallet('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa').address.toLowerCase();
  const OP_PK = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const opWallet = new Wallet(OP_PK);
  const opAddr = opWallet.address.toLowerCase();
  const vaultAddr = '0x7777777777777777777777777777777777777777';
  const nowSec = 1_800_000_000;
  const domainName = 'VaultCore';
  const domainVersion = '1';

  // 1) 自定义 EIP-712 Domain Separator 与 Approval Digest 与 ethers v6 逐字节一致
  const expectedDomainSep = TypedDataEncoder.hashDomain({
    name: domainName,
    version: domainVersion,
    chainId: 1,
    verifyingContract: vaultAddr,
  }).toLowerCase();
  assert.equal(hexOf(computeVaultDomainSeparator(vaultAddr, domainName, domainVersion)).toLowerCase(), expectedDomainSep);

  const validFrom = nowSec - 15;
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
    validFrom,
    domainName,
    domainVersion,
    nowSec,
  });

  assert.equal(signed.signingScheme, 'eip1271');
  assert.equal(signed.owner, vaultAddr);
  assert.equal(signed.signer, opAddr);
  assert.equal(signed.vaultEpoch, 1n);
  assert.equal(signed.validFrom, validFrom);
  assert.equal(signed.payload.from, vaultAddr);
  assert.equal(signed.payload.receiver, vaultAddr);
  assert.equal(signed.payload.signingScheme, 'eip1271');
  assert.equal(unpackCowOrderUid(signed.orderUid).owner, vaultAddr);

  const approvalDigest = hexOf(computeVaultOrderApprovalDigest(vaultAddr, signed.orderDigest, 1n, domainName, domainVersion, 1n, validFrom)).toLowerCase();
  const ethersApprovalDigest = TypedDataEncoder.hash(
    { name: domainName, version: domainVersion, chainId: 1, verifyingContract: vaultAddr },
    {
      VaultOrderApproval: [
        { name: 'orderDigest', type: 'bytes32' },
        { name: 'epoch', type: 'uint256' },
        { name: 'validFrom', type: 'uint32' },
      ],
    },
    { orderDigest: signed.orderDigest, epoch: 1n, validFrom },
  ).toLowerCase();
  assert.equal(approvalDigest, ethersApprovalDigest);

  // 解包 v2 EIP-1271 签名体（608 字节，含 uint32 validFrom）并校验 ECDSA 恢复地址 == Operator
  assert.equal((signed.signature.length - 2) / 2, 608);
  const abiCoder = AbiCoder.defaultAbiCoder();
  const [, decodedEpoch, decodedValidFrom, decodedSig] = abiCoder.decode(
    [
      'tuple(address,address,address,uint256,uint256,uint32,bytes32,uint256,bytes32,bool,bytes32,bytes32)',
      'uint256',
      'uint32',
      'bytes',
    ],
    signed.signature,
  ) as unknown as [unknown, bigint, bigint, string];
  assert.equal(decodedEpoch, 1n);
  assert.equal(Number(decodedValidFrom), validFrom);
  const recoveredAddr = computeAddress(SigningKey.recoverPublicKey(approvalDigest, decodedSig)).toLowerCase();
  assert.equal(recoveredAddr, opAddr);

  // 更换 domainName 必须产生不同签名（严格域隔离）
  const altDomainSigned = signVaultCowOrder({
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
    domainName: 'OtherCore',
    domainVersion,
    nowSec,
  });
  assert.notEqual(altDomainSigned.signature, signed.signature);

  // 2) getState() 17 项定长结构体解码 + 异常长度/布尔值拒绝
  const encodedState = abiCoder.encode(
    [
      'address', 'address', 'address', 'bool', 'uint256',
      'address', 'address', 'address', 'address', 'uint8', 'uint8',
      'uint256', 'uint256', 'uint16', 'bool',
      'bytes32', 'bytes32',
    ],
    [
      OWNER_ADDR,
      '0x0000000000000000000000000000000000000000',
      opAddr,
      false,
      7n,
      COW_CONTRACTS.settlement,
      COW_CONTRACTS.vaultRelayer,
      APYX_CONTRACTS.usdc,
      APYX_CONTRACTS.apxUsd,
      6,
      18,
      92_000_000n,
      94_000_000n,
      600,
      true,
      expectedDomainSep,
      COW_MAINNET_DOMAIN_SEPARATOR_HEX,
    ],
  );
  const decoded = decodeVaultState(encodedState);
  assert.equal(decoded.owner, OWNER_ADDR);
  assert.equal(decoded.operator, opAddr);
  assert.equal(decoded.paused, false);
  assert.equal(decoded.orderEpoch, 7n);
  assert.equal(decoded.settlement, COW_CONTRACTS.settlement.toLowerCase());
  assert.equal(decoded.vaultRelayer, COW_CONTRACTS.vaultRelayer.toLowerCase());
  assert.equal(decoded.quoteToken, APYX_CONTRACTS.usdc.toLowerCase());
  assert.equal(decoded.baseToken, APYX_CONTRACTS.apxUsd.toLowerCase());
  assert.equal(decoded.quoteDecimals, 6);
  assert.equal(decoded.baseDecimals, 18);
  assert.equal(decoded.maxBuyPrice, 92_000_000n);
  assert.equal(decoded.minSellPrice, 94_000_000n);
  assert.equal(decoded.maxOrderDuration, 600);
  assert.equal(decoded.allowSellOrders, true);
  assert.equal(decoded.domainSeparator, expectedDomainSep);
  assert.equal(decoded.cowDomainSeparator, COW_MAINNET_DOMAIN_SEPARATOR_HEX.toLowerCase());
  assert.throws(() => decodeVaultState('0x1234'), /长度无效/);

  // 3) ABI 编码与 ethers Interface 逐字节一致 + codeHash 校验
  const genericIface = new Interface([
    'function getState()',
    'function isValidSignature(bytes32,bytes)',
    'function setGuardConfig((uint256,uint256,uint16,bool))',
    'function invalidateOrders(bytes[])',
    'function approveRelayer(address,uint256,uint256)',
  ]);
  assert.equal(encodeGetStateCall(), genericIface.encodeFunctionData('getState').toLowerCase());
  assert.equal(
    encodeIsValidSignatureCall(signed.orderDigest, signed.signature),
    genericIface.encodeFunctionData('isValidSignature', [signed.orderDigest, signed.signature]).toLowerCase(),
  );
  assert.equal(
    encodeSetGuardConfigCall(DEFAULT_VAULT_GUARD_CONFIG),
    genericIface.encodeFunctionData('setGuardConfig', [[
      DEFAULT_VAULT_GUARD_CONFIG.maxBuyPrice,
      DEFAULT_VAULT_GUARD_CONFIG.minSellPrice,
      DEFAULT_VAULT_GUARD_CONFIG.maxOrderDuration,
      DEFAULT_VAULT_GUARD_CONFIG.allowSellOrders,
    ]]).toLowerCase(),
  );
  assert.equal(
    encodeInvalidateOrdersCall([signed.orderUid]),
    genericIface.encodeFunctionData('invalidateOrders', [[signed.orderUid]]).toLowerCase(),
  );

  const sampleCodeHash = computeRuntimeCodeHash('0x600160005260206000f3');
  assert.equal(isValidExpectedCodeHash(sampleCodeHash), true);
  assert.equal(isValidExpectedCodeHash(ZERO_BYTES32), false);
  assert.equal(isValidExpectedCodeHash(EMPTY_BYTECODE_HASH), false);
  assert.equal(isValidExpectedCodeHash('0x1234'), false);

  // 4) 白名单拦截越权 Vault 订单（receiver != vault / operator == vault / epoch <= 0 / 空域名）
  assert.throws(() => signVaultCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: opAddr,
    sellAmount: buy.sellAmountRaw,
    buyAmount: buy.buyAmountRaw,
    validTo: nowSec + 180,
  }, { vaultAddress: vaultAddr, operatorPrivateKey: OP_PK, orderEpoch: 1n, domainName, domainVersion, nowSec }), /收款地址/);
  assert.throws(() => signVaultCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: opAddr,
    sellAmount: buy.sellAmountRaw,
    buyAmount: buy.buyAmountRaw,
    validTo: nowSec + 180,
  }, { vaultAddress: opAddr, operatorPrivateKey: OP_PK, orderEpoch: 1n, domainName, domainVersion, nowSec }), /操作员热钱包地址不能与金库地址相同/);
  assert.throws(() => signVaultCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: vaultAddr,
    sellAmount: buy.sellAmountRaw,
    buyAmount: buy.buyAmountRaw,
    validTo: nowSec + 180,
  }, { vaultAddress: vaultAddr, operatorPrivateKey: OP_PK, orderEpoch: 0n, domainName, domainVersion, nowSec }), /orderEpoch/);
  assert.throws(() => signVaultCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: vaultAddr,
    sellAmount: buy.sellAmountRaw,
    buyAmount: buy.buyAmountRaw,
    validTo: nowSec + 180,
  }, { vaultAddress: vaultAddr, operatorPrivateKey: OP_PK, orderEpoch: 1n, domainName: '', domainVersion, nowSec }), /domainName/);
});

test('Vault 钱包校验、静态护栏算术、minEthGas=0、Owner calldata、Operator 交易白名单与 CoW eip1271 撤单拦截', async () => {
  const OWNER_ADDR = new Wallet('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa').address.toLowerCase();
  const OP_PK = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
  const VAULT_ADDR = '0x9999999999999999999999999999999999999999';
  const OTHER_VAULT = '0x8888888888888888888888888888888888888888';
  const CODE_HASH = computeRuntimeCodeHash('0x600160005260206000f3');
  const DOMAIN_NAME = 'VaultCore';
  const DOMAIN_VERSION = '1';

  // 1) Vault 静态护栏交叉相乘与 minEthGas = 0 配置边界
  const maxBuy1e8 = 91_080_000n;
  const okBuy = computeBuyOrderAmounts(1000, 0.9107);
  assert.equal(vaultBuyOrderSatisfiesGuard(okBuy.sellAmountRaw, okBuy.buyAmountRaw, maxBuy1e8), true);
  const badBuy = computeBuyOrderAmounts(1000, 0.92);
  assert.equal(vaultBuyOrderSatisfiesGuard(badBuy.sellAmountRaw, badBuy.buyAmountRaw, maxBuy1e8), false);
  const minSell1e8 = 98_010_000n;
  const okSell = computeSellOrderAmounts(1000n * 10n ** 18n, 0.985);
  assert.equal(vaultSellOrderSatisfiesGuard(okSell.sellAmountRaw, okSell.buyAmountRaw, minSell1e8), true);
  const badSell = computeSellOrderAmounts(1000n * 10n ** 18n, 0.975);
  assert.equal(vaultSellOrderSatisfiesGuard(badSell.sellAmountRaw, badSell.buyAmountRaw, minSell1e8), false);
  assert.equal(validateApyxExecConfig({ ...DEFAULT_APYX_EXEC_CONFIG, minEthGas: 0 }).minEthGas, 0);

  // 2) parseApyxWalletSetup：兼容 EOA，支持通用 Vault（强制 expectedCodeHash/domainName/domainVersion）并拦截冷热地址混淆及跨模块复用
  const compatEoa = parseApyxWalletSetup({ privateKey: TEST_PK }, []);
  assert.equal(compatEoa.mode, 'eoa');
  assert.equal(compatEoa.tradingAddress, TEST_WALLET.address.toLowerCase());
  const parsedVault = parseApyxWalletSetup({
    mode: 'vault',
    operatorPrivateKey: OP_PK,
    vaultAddress: VAULT_ADDR,
    expectedCodeHash: CODE_HASH,
    domainName: DOMAIN_NAME,
    domainVersion: DOMAIN_VERSION,
    expectedOwner: OWNER_ADDR,
  }, [TEST_WALLET.address]);
  assert.equal(parsedVault.mode, 'vault');
  assert.equal(parsedVault.operatorAddress, OP_ADDR);
  assert.equal(parsedVault.tradingAddress, VAULT_ADDR);
  assert.throws(() => parseApyxWalletSetup({
    mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: VAULT_ADDR, expectedCodeHash: ZERO_BYTES32, domainName: DOMAIN_NAME, domainVersion: DOMAIN_VERSION, expectedOwner: OWNER_ADDR,
  }, []), /expectedCodeHash/);
  assert.throws(() => parseApyxWalletSetup({
    mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: VAULT_ADDR, expectedCodeHash: EMPTY_BYTECODE_HASH, domainName: DOMAIN_NAME, domainVersion: DOMAIN_VERSION, expectedOwner: OWNER_ADDR,
  }, []), /expectedCodeHash/);
  assert.throws(() => parseApyxWalletSetup({
    mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: VAULT_ADDR, expectedCodeHash: CODE_HASH, domainName: '', domainVersion: DOMAIN_VERSION, expectedOwner: OWNER_ADDR,
  }, []), /domainName/);
  assert.throws(() => parseApyxWalletSetup({
    mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: VAULT_ADDR, expectedCodeHash: CODE_HASH, domainName: DOMAIN_NAME, domainVersion: DOMAIN_VERSION,
  }, []), /expectedOwner/);
  assert.throws(() => parseApyxWalletSetup({
    mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: OP_ADDR, expectedCodeHash: CODE_HASH, domainName: DOMAIN_NAME, domainVersion: DOMAIN_VERSION, expectedOwner: OWNER_ADDR,
  }, []), /Operator/);
  assert.throws(() => parseApyxWalletSetup({
    mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: VAULT_ADDR, expectedCodeHash: CODE_HASH, domainName: DOMAIN_NAME, domainVersion: DOMAIN_VERSION, expectedOwner: OP_ADDR,
  }, []), /Owner/);
  assert.throws(() => parseApyxWalletSetup({
    mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: VAULT_ADDR, expectedCodeHash: CODE_HASH, domainName: DOMAIN_NAME, domainVersion: DOMAIN_VERSION, expectedOwner: VAULT_ADDR,
  }, []), /Owner/);
  assert.throws(() => parseApyxWalletSetup({
    mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: VAULT_ADDR, expectedCodeHash: CODE_HASH, domainName: DOMAIN_NAME, domainVersion: DOMAIN_VERSION, expectedOwner: OWNER_ADDR,
  }, [OP_ADDR]), /已被本平台其他模块/);
  assert.throws(() => parseApyxWalletSetup({
    mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: VAULT_ADDR, expectedCodeHash: CODE_HASH, domainName: DOMAIN_NAME, domainVersion: DOMAIN_VERSION, expectedOwner: OWNER_ADDR,
  }, [VAULT_ADDR]), /Vault 金库地址不能与本平台其他模块地址冲突/);

  // 3) Owner 冷钱包 calldata 生成器（只读、零私钥、严禁 deploy、三参 approveRelayer CAS）
  assert.throws(() => buildVaultOwnerCalldata({ action: 'deploy', vaultAddress: VAULT_ADDR }), /不支持/);
  assert.throws(() => buildVaultOwnerCalldata({
    action: 'approveRelayer',
    vaultAddress: VAULT_ADDR,
    token: 'USDC',
    amount: '500000',
  }), /expectedAllowanceRaw/);
  const approveCall = buildVaultOwnerCalldata({
    action: 'approveRelayer',
    vaultAddress: VAULT_ADDR,
    token: 'USDC',
    amount: '500000',
    expectedAllowanceRaw: '123456',
  });
  assert.equal(approveCall.to, VAULT_ADDR);
  assert.equal(approveCall.method, 'approveRelayer(address,uint256,uint256)');
  const approveIface = new Interface(['function approveRelayer(address,uint256,uint256)']);
  assert.equal(
    approveCall.data,
    approveIface.encodeFunctionData('approveRelayer', [APYX_CONTRACTS.usdc, 123456n, 500_000_000_000n]).toLowerCase(),
  );
  const revokeSingleCall = buildVaultOwnerCalldata({
    action: 'approveRelayer',
    vaultAddress: VAULT_ADDR,
    token: 'apxUSD',
    amount: '0',
  });
  assert.equal(revokeSingleCall.method, 'approveRelayer(address,uint256,uint256)');
  assert.equal(
    revokeSingleCall.data,
    approveIface.encodeFunctionData('approveRelayer', [APYX_CONTRACTS.apxUsd, 0n, 0n]).toLowerCase(),
  );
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
  const guardCall = buildVaultOwnerCalldata({
    action: 'setGuardConfig',
    vaultAddress: VAULT_ADDR,
    guardConfig: { maxBuyPrice: '90000000', minSellPrice: '95000000', maxOrderDuration: 300, allowSellOrders: true },
  });
  assert.equal(guardCall.to, VAULT_ADDR);
  assert.equal(guardCall.method, 'setGuardConfig((uint256,uint256,uint16,bool))');

  // 4) Operator 链上交易白名单硬锁（新签名 invalidateOrders(bytes[])）
  const fakeOrder = signVaultCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: VAULT_ADDR,
    sellAmount: okBuy.sellAmountRaw,
    buyAmount: okBuy.buyAmountRaw,
    validTo: 1_800_000_180,
  }, { vaultAddress: VAULT_ADDR, operatorPrivateKey: OP_PK, orderEpoch: 1n, domainName: DOMAIN_NAME, domainVersion: DOMAIN_VERSION, nowSec: 1_800_000_000 });
  const vaultIface = new Interface(['function invalidateOrders(bytes[])', 'function transfer(address,uint256)']);
  const invData = vaultIface.encodeFunctionData('invalidateOrders', [[fakeOrder.orderUid]]).toLowerCase() as `0x${string}`;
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
  }, OP_PK), /invalidateOrders/);
  const foreignOrder = signVaultCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: OTHER_VAULT,
    sellAmount: okBuy.sellAmountRaw,
    buyAmount: okBuy.buyAmountRaw,
    validTo: 1_800_000_180,
  }, { vaultAddress: OTHER_VAULT, operatorPrivateKey: OP_PK, orderEpoch: 1n, domainName: DOMAIN_NAME, domainVersion: DOMAIN_VERSION, nowSec: 1_800_000_000 });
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
    /eip1271|eip712/,
  );
});

test('缺 STRC 基准价与跨场所基准：非休市退回官方 CR，休市拒挂', () => {
  // 非休市缺基准：不外推，锚等于官方 CR
  const noRef = computeConservativeAnchor({ cappedCr: 0.93, cappedCrOffHours: false, strcRefUsd: null, strcLiveUsd: 88, minCappedCr: 0.85 });
  assert.equal(noRef.ok, true);
  assert.equal(noRef.anchorCr, 0.93);
  assert.equal(noRef.liveEstimatedCr, null);
  assert.equal(noRef.strcAdjusted, false);
  // 休市缺基准：即使有新鲜现价也拒挂
  const offNoRef = computeConservativeAnchor({ cappedCr: 0.93, cappedCrOffHours: true, strcRefUsd: null, strcLiveUsd: 88, minCappedCr: 0.85 });
  assert.equal(offNoRef.ok, false);
  assert.equal(offNoRef.anchorCr, null);

  // 现价来自 Binance 连接器时不接受 Hyperliquid K 线基准；现价来自聚合快照时 K 线基准来源须与主场所匹配
  const hl = { strcRefUsd: 92.1, strcRefSource: 'hyperliquid_kline' as const };
  const bn = { strcRefUsd: 91.5, strcRefSource: 'binance_kline' as const };
  assert.equal(anchorStrcRef(hl, true), null);
  assert.equal(anchorStrcRef(hl, false), 92.1);
  assert.equal(anchorStrcRef(hl, false, 'hyperliquid'), 92.1);
  assert.equal(anchorStrcRef(hl, false, 'binance'), null);
  assert.equal(anchorStrcRef(bn, true), 91.5);
  assert.equal(anchorStrcRef(bn, false, 'binance'), 91.5);
  assert.equal(anchorStrcRef(bn, false, 'hyperliquid'), null);
  assert.equal(anchorStrcRef({ strcRefUsd: 90, strcRefSource: 'chainlink' }, true), 90);
  assert.equal(anchorStrcRef({ strcRefUsd: 90, strcRefSource: 'chainlink' }, false, 'hyperliquid'), 90);
  assert.equal(anchorStrcRef({ strcRefUsd: null, strcRefSource: null }, true), null);
  // 跨场所基准在休市时同样落到拒挂
  const offCross = computeConservativeAnchor({ cappedCr: 0.93, cappedCrOffHours: true, strcRefUsd: anchorStrcRef(hl, true), strcLiveUsd: 91.7, minCappedCr: 0.85 });
  assert.equal(offCross.ok, false);
});

test('方案 A 无特征 appData 隐私红线、v1/v2 Vault 证书双兼容、getQuote 与 P0-5/S5 纯公式回归', async () => {
  // 1) 方案 A 无特征隐私红线：默认 appData 严禁含 trading-platform / apyx / appCode 链上恒定指纹
  assert.doesNotMatch(COW_DEFAULT_APP_DATA, /trading-platform|apyx|appCode/i);
  assert.equal(isKnownCowAppDataHash(COW_DEFAULT_APP_DATA_HASH), true);
  assert.equal(isKnownCowAppDataHash(COW_LEGACY_APP_DATA_HASH), true);
  assert.equal(isKnownCowAppDataHash('0x' + '99'.repeat(32)), false);

  // 2) CowSignerVault v2 validFrom 边界校验 + v1 历史证书兼容解析
  const OP_PK = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const vaultAddr = '0x7777777777777777777777777777777777777777';
  const nowSec = 1_800_000_000;
  const buy = computeBuyOrderAmounts(1000, 0.9);
  assert.throws(() => signVaultCowOrder({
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
    validFrom: nowSec + 180,
    domainName: 'VaultCore',
    domainVersion: '1',
    nowSec,
  }), /validFrom/);

  const v2Order = signVaultCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: vaultAddr,
    sellAmount: buy.sellAmountRaw,
    buyAmount: buy.buyAmountRaw,
    validTo: nowSec + 180,
  }, {
    vaultAddress: vaultAddr,
    operatorPrivateKey: OP_PK,
    orderEpoch: 2n,
    validFrom: nowSec - 15,
    domainName: 'VaultCore',
    domainVersion: '1',
    nowSec,
  });
  const baseRemote = {
    uid: v2Order.orderUid,
    owner: vaultAddr,
    receiver: vaultAddr,
    sellToken: APYX_CONTRACTS.usdc.toLowerCase(),
    buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
    sellAmount: buy.sellAmountRaw.toString(),
    buyAmount: buy.buyAmountRaw.toString(),
    executedSellAmount: '0',
    executedBuyAmount: '0',
    executedSellAmountBeforeFees: '0',
    executedFeeAmount: '0',
    validTo: nowSec + 180,
    kind: 'sell' as const,
    partiallyFillable: false,
    feeAmount: '0',
    signingScheme: 'eip1271',
    signature: v2Order.signature,
    sellTokenBalance: 'erc20',
    buyTokenBalance: 'erc20',
    settlementContract: COW_CONTRACTS.settlement.toLowerCase(),
    appDataHash: COW_DEFAULT_APP_DATA_HASH,
    status: 'open' as const,
    creationDate: null,
  };
  const parsedV2 = parseVaultCowCertificate(baseRemote);
  assert.equal(parsedV2.certVersion, 2);
  assert.equal(parsedV2.epoch, 2n);
  assert.equal(parsedV2.validFrom, nowSec - 15);
  const v2Appr = apyxCowApproval(baseRemote, { domainName: 'VaultCore', domainVersion: '1' });
  assert.equal(v2Appr.epoch, 2n);

  // 历史 v1 576B 证书兼容解析
  const v1Digest = computeVaultV1OrderApprovalDigest(vaultAddr, v2Order.orderDigest, 1n, 'VaultCore', '1');
  const v1OpSig = new Wallet(OP_PK).signingKey.sign(hexOf(v1Digest)).serialized;
  const v1SigHex = encodeVaultV1Eip1271Signature({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: vaultAddr,
    sellAmount: buy.sellAmountRaw,
    buyAmount: buy.buyAmountRaw,
    validTo: nowSec + 180,
    appData: COW_DEFAULT_APP_DATA_HASH,
  }, 1n, v1OpSig);
  const parsedV1 = parseVaultCowCertificate({ ...baseRemote, signature: v1SigHex });
  assert.equal(parsedV1.certVersion, 1);
  assert.equal(parsedV1.epoch, 1n);
  assert.equal(parsedV1.validFrom, 0);
  const v1Appr = apyxCowApproval({ ...baseRemote, signature: v1SigHex }, { domainName: 'VaultCore', domainVersion: '1' });
  assert.equal(v1Appr.digest, hexOf(v1Digest));

  // 3) CoW getQuote 正常解析与失败返回 null
  const cowOk = createCowClient({
    fetchImpl: async () => new Response(JSON.stringify({
      quote: {
        sellToken: APYX_CONTRACTS.apxUsd,
        buyToken: APYX_CONTRACTS.usdc,
        sellAmount: (1000n * 10n ** 18n).toString(),
        buyAmount: (990n * 10n ** 6n).toString(),
        feeAmount: '0',
        validTo: nowSec + 120,
      },
      verified: true,
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  const q = await cowOk.getQuote!({
    sellToken: APYX_CONTRACTS.apxUsd,
    buyToken: APYX_CONTRACTS.usdc,
    from: vaultAddr,
    receiver: vaultAddr,
    sellAmountBeforeFee: (1000n * 10n ** 18n).toString(),
    signingScheme: 'eip1271',
  });
  assert.ok(q && q.buyAmount === (990n * 10n ** 6n).toString() && q.verified === true);

  // 4) P0-5 保守锚：7 天绝对陈旧上限 + STRC/CR 异步错位校验 + v0.203.1 K 线对齐协同 + 协议基本面熔断
  const nowMs = nowSec * 1000;
  const staleCr = computeConservativeAnchor({
    cappedCr: 0.99,
    cappedCrOffHours: true,
    cappedCrUpdatedAt: nowMs - APYX_MAX_CAPPED_CR_STALE_MS - 60_000,
    strcRefUsd: 100,
    strcRefSource: 'chainlink',
    strcOracleUpdatedAt: nowMs - APYX_MAX_CAPPED_CR_STALE_MS - 60_000,
    strcLiveUsd: 100,
    minCappedCr: 0.88,
    nowMs,
  });
  assert.equal(staleCr.ok, false);
  assert.match(staleCr.reason ?? '', /7 天|陈旧/);

  // 盘中 STRC 预言机比 CR 晚更新 30 分钟且无 K 线基准/无 CR 基线价 -> 必须 fail-closed（防 β 保护归零）
  const skewNoBase = computeConservativeAnchor({
    cappedCr: 0.99,
    cappedCrOffHours: false,
    cappedCrUpdatedAt: nowMs - 40 * 60_000,
    strcRefUsd: 90,
    strcRefSource: 'chainlink',
    strcOracleUpdatedAt: nowMs - 60_000,
    strcLiveUsd: 90,
    minCappedCr: 0.88,
    nowMs,
  });
  assert.equal(skewNoBase.ok, false);
  assert.equal(skewNoBase.oracleSkewDetected, true);
  assert.match(skewNoBase.reason ?? '', /晚于 Capped CR|β 保护/);

  // 提供 CR 更新时刻基线价 $100 后，盘中 STRC 跌至 $90 仍完整触发 β=0.8 下调保护（anchorCr = 0.99 * (1 - 0.08) = 0.9108）
  const skewWithBase = computeConservativeAnchor({
    cappedCr: 0.99,
    cappedCrOffHours: false,
    cappedCrUpdatedAt: nowMs - 40 * 60_000,
    strcRefUsd: 90,
    strcRefSource: 'chainlink',
    strcOracleUpdatedAt: nowMs - 60_000,
    strcLiveUsd: 90,
    strcPriceAtCrUpdate: 100,
    minCappedCr: 0.88,
    nowMs,
  });
  assert.equal(skewWithBase.ok, true);
  assert.ok(Math.abs((skewWithBase.anchorCr ?? 0) - 0.9108) < 1e-4);

  // v0.203.1 Binance 1m K 线已精确对齐到 CR 更新时刻（$100）：即使 Chainlink STRC 晚更新且带有更高的历史噪声 strcPriceAtCrUpdate，仍直接采用精确 K 线基准
  const skewWithBinanceKline = computeConservativeAnchor({
    cappedCr: 0.99,
    cappedCrOffHours: false,
    cappedCrUpdatedAt: nowMs - 40 * 60_000,
    strcRefUsd: 100,
    strcRefSource: 'binance_kline',
    strcOracleUpdatedAt: nowMs - 60_000,
    strcLiveUsd: 90,
    strcPriceAtCrUpdate: 115,
    minCappedCr: 0.88,
    nowMs,
  });
  assert.equal(skewWithBinanceKline.ok, true);
  assert.equal(skewWithBinanceKline.oracleSkewDetected, false);
  assert.ok(Math.abs((skewWithBinanceKline.anchorCr ?? 0) - 0.9108) < 1e-4, `kline 基准不得被噪声 strcPriceAtCrUpdate 覆盖，实际 ${skewWithBinanceKline.anchorCr}`);

  // 跨场所 Hyperliquid K 线被 anchorStrcRef 过滤为空 + Chainlink STRC 晚于 CR 更新且无基线 -> 必须 fail-closed 不得退回未折算 cappedCr
  const skewCrossVenue = computeConservativeAnchor({
    cappedCr: 0.99,
    cappedCrOffHours: false,
    cappedCrUpdatedAt: nowMs - 40 * 60_000,
    strcRefUsd: anchorStrcRef({ strcRefUsd: 100, strcRefSource: 'hyperliquid_kline' }, true),
    strcRefSource: null,
    strcOracleUpdatedAt: nowMs - 60_000,
    strcLiveUsd: 90,
    minCappedCr: 0.88,
    nowMs,
  });
  assert.equal(skewCrossVenue.ok, false);
  assert.equal(skewCrossVenue.oracleSkewDetected, true);

  // 协议基本面防接飞刀
  const rateDrawdown = evaluateProtocolFundamentals({
    apyVaultRate: 1.448,
    peakApyVaultRate: 1.45,
    apxTotalSupply: 70_000_000,
    baselineApxTotalSupply: 70_000_000,
    apyToVault: 0.99,
  });
  assert.ok(rateDrawdown.haltReason && /金库净值汇率回撤|净值.*回撤/.test(rateDrawdown.haltReason));

  const supplySpike = evaluateProtocolFundamentals({
    apyVaultRate: 1.45,
    peakApyVaultRate: 1.45,
    apxTotalSupply: 90_000_000,
    baselineApxTotalSupply: 70_000_000,
    apyToVault: 0.99,
  });
  assert.ok(supplySpike.haltReason && /增发/.test(supplySpike.haltReason));

  const apyNormalDepeg = evaluateProtocolFundamentals({
    apyVaultRate: 1.45,
    peakApyVaultRate: 1.45,
    apxTotalSupply: 70_000_000,
    baselineApxTotalSupply: 70_000_000,
    apyToVault: 0.90,
  });
  assert.equal(apyNormalDepeg.haltReason, null);
  assert.equal(apyNormalDepeg.blockReason, null, 'apyToVault=0.90 高于 0.75 新阈值不应误拦 -8%/-10% 挂单');

  const apyDepeg = evaluateProtocolFundamentals({
    apyVaultRate: 1.45,
    peakApyVaultRate: 1.45,
    apxTotalSupply: 70_000_000,
    baselineApxTotalSupply: 70_000_000,
    apyToVault: 0.70,
  });
  assert.equal(apyDepeg.haltReason, null);
  assert.ok(apyDepeg.blockReason && /apyUSD/.test(apyDepeg.blockReason));

  // 5) S5 动态对冲率（cappedCrAtCap 区间降负 Gamma）与净持仓 carry
  assert.equal(computeEffectiveHedgeRatio({ baseHedgeRatio: 0.8, cappedCrAtCap: false, cappedCr: 0.98, liveEstimatedCr: 0.98 }), 0.8);
  const cappedRatio = computeEffectiveHedgeRatio({ baseHedgeRatio: 0.8, cappedCrAtCap: true, cappedCr: 1.0, liveEstimatedCr: 1.04 });
  assert.ok(cappedRatio < 0.8 && cappedRatio >= 0.5);
  const negFundingCost = computeNetCarryDailyBps({ strcFundingAnnualized: -0.365, hedgeRatio: 0.8 });
  assert.ok(negFundingCost !== null && negFundingCost > 0, '负资金费率应体现为正向每日持仓成本 bps');
  const posFundingGain = computeNetCarryDailyBps({ strcFundingAnnualized: 0.365, hedgeRatio: 0.8 });
  assert.ok(posFundingGain !== null && posFundingGain < 0, '正资金费率应体现为负向每日持仓成本（净收益）');
});

test('审计 P1：signVaultCowOrder 默认拒绝 apyUSD，allowSecondaryBase=true 时允许 USDC<->apyUSD 且仍拦截 apxUSD<->apyUSD 与第三方代币', async () => {
  const nowSec = 1_800_000_000;
  const validTo = nowSec + 180;
  const vaultAddr = '0x5555555555555555555555555555555555555555';
  const vaultOpts = {
    vaultAddress: vaultAddr,
    operatorPrivateKey: TEST_PK,
    orderEpoch: 1n,
    domainName: 'CowSignerVault',
    domainVersion: '3',
    nowSec,
  };

  // 1) EOA signCowOrder 始终拒绝 apyUSD（双向）
  assert.throws(() => signCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apyUsd,
    receiver: TEST_WALLET.address,
    sellAmount: 500_000_000n,
    buyAmount: 450_000_000_000_000_000_000n,
    validTo,
  }, TEST_PK, nowSec), /白名单拦截/);
  assert.throws(() => signCowOrder({
    sellToken: APYX_CONTRACTS.apyUsd,
    buyToken: APYX_CONTRACTS.usdc,
    receiver: TEST_WALLET.address,
    sellAmount: 450_000_000_000_000_000_000n,
    buyAmount: 490_000_000n,
    validTo,
  }, TEST_PK, nowSec), /白名单拦截/);

  // 2) signVaultCowOrder 默认（allowSecondaryBase 未启用/false）拒绝 USDC <-> apyUSD
  assert.throws(() => signVaultCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apyUsd,
    receiver: vaultAddr,
    sellAmount: 500_000_000n,
    buyAmount: 450_000_000_000_000_000_000n,
    validTo,
  }, vaultOpts), /白名单拦截/);
  assert.throws(() => signVaultCowOrder({
    sellToken: APYX_CONTRACTS.apyUsd,
    buyToken: APYX_CONTRACTS.usdc,
    receiver: vaultAddr,
    sellAmount: 450_000_000_000_000_000_000n,
    buyAmount: 490_000_000n,
    validTo,
  }, { ...vaultOpts, allowSecondaryBase: false }), /白名单拦截/);

  // 3) allowSecondaryBase: true 放行 USDC -> apyUSD 买单与 apyUSD -> USDC 卖单，且 EIP-712 摘要与 ethers v6 逐字节一致
  const buySigned = signVaultCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apyUsd,
    receiver: vaultAddr,
    sellAmount: 1_000_000_000n,
    buyAmount: 950_000_000_000_000_000_000n,
    validTo,
  }, { ...vaultOpts, allowSecondaryBase: true });
  const expectedBuyDigest = TypedDataEncoder.hash(COW_DOMAIN, ORDER_TYPES, {
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apyUsd,
    receiver: vaultAddr,
    sellAmount: '1000000000',
    buyAmount: '950000000000000000000',
    validTo,
    appData: COW_DEFAULT_APP_DATA_HASH,
    feeAmount: '0',
    kind: 'sell',
    partiallyFillable: false,
    sellTokenBalance: 'erc20',
    buyTokenBalance: 'erc20',
  }).toLowerCase();
  assert.equal(buySigned.orderDigest, expectedBuyDigest);
  assert.equal(buySigned.signingScheme, 'eip1271');
  assert.equal(buySigned.payload.from, vaultAddr);
  assert.equal(buySigned.payload.buyToken, APYX_CONTRACTS.apyUsd.toLowerCase());

  const sellSigned = signVaultCowOrder({
    sellToken: APYX_CONTRACTS.apyUsd,
    buyToken: APYX_CONTRACTS.usdc,
    receiver: vaultAddr,
    sellAmount: 950_000_000_000_000_000_000n,
    buyAmount: 1_020_000_000n,
    validTo,
  }, { ...vaultOpts, allowSecondaryBase: true });
  const expectedSellDigest = TypedDataEncoder.hash(COW_DOMAIN, ORDER_TYPES, {
    sellToken: APYX_CONTRACTS.apyUsd,
    buyToken: APYX_CONTRACTS.usdc,
    receiver: vaultAddr,
    sellAmount: '950000000000000000000',
    buyAmount: '1020000000',
    validTo,
    appData: COW_DEFAULT_APP_DATA_HASH,
    feeAmount: '0',
    kind: 'sell',
    partiallyFillable: false,
    sellTokenBalance: 'erc20',
    buyTokenBalance: 'erc20',
  }).toLowerCase();
  assert.equal(sellSigned.orderDigest, expectedSellDigest);
  assert.equal(sellSigned.payload.sellToken, APYX_CONTRACTS.apyUsd.toLowerCase());

  // 4) 开启 allowSecondaryBase 后仍严格拦截 apxUSD <-> apyUSD 与第三方代币
  assert.throws(() => signVaultCowOrder({
    sellToken: APYX_CONTRACTS.apxUsd,
    buyToken: APYX_CONTRACTS.apyUsd,
    receiver: vaultAddr,
    sellAmount: 100_000_000_000_000_000_000n,
    buyAmount: 90_000_000_000_000_000_000n,
    validTo,
  }, { ...vaultOpts, allowSecondaryBase: true }), /白名单拦截/);
  assert.throws(() => signVaultCowOrder({
    sellToken: APYX_CONTRACTS.apyUsd,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: vaultAddr,
    sellAmount: 90_000_000_000_000_000_000n,
    buyAmount: 100_000_000_000_000_000_000n,
    validTo,
  }, { ...vaultOpts, allowSecondaryBase: true }), /白名单拦截/);
  assert.throws(() => signVaultCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: '0x000000000000000000000000000000000000beef',
    receiver: vaultAddr,
    sellAmount: 100_000_000n,
    buyAmount: 100_000_000n,
    validTo,
  }, { ...vaultOpts, allowSecondaryBase: true }), /白名单拦截/);
});
