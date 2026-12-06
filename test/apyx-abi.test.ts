import assert from 'node:assert/strict';
import test from 'node:test';
import { AbiCoder, id, Interface } from 'ethers';
import {
  ABI_SELECTORS,
  decodeAggregate3,
  decodeCurveTokenExchangeLog,
  decodeMorphoMarket,
  decodeRoundData,
  encodeAddress,
  encodeAggregate3,
  encodeBytes32,
  encodeCall,
  encodeInt128,
  encodeUint256,
  parseRawBigInt,
  scaleBigInt,
} from '../src/apyx/abi.ts';
import { APYX_CONTRACTS, CURVE_TOKEN_EXCHANGE_TOPIC, MORPHO_CORE_MARKETS } from '../src/apyx/contracts.ts';
import { computeMorphoOraclePrice } from '../src/apyx/model.ts';

test('ABI_SELECTORS 与 ethers.id 逐字节一致', () => {
  const expected: Record<keyof typeof ABI_SELECTORS, string> = {
    totalSupply: 'totalSupply()',
    totalAssets: 'totalAssets()',
    balanceOf: 'balanceOf(address)',
    allowance: 'allowance(address,address)',
    approve: 'approve(address,uint256)',
    transfer: 'transfer(address,uint256)',
    convertToAssets: 'convertToAssets(uint256)',
    latestRoundData: 'latestRoundData()',
    getRoundData: 'getRoundData(uint80)',
    coins: 'coins(uint256)',
    balances: 'balances(uint256)',
    getDyInt128: 'get_dy(int128,int128,uint256)',
    morphoMarket: 'market(bytes32)',
    aggregate3: 'aggregate3((address,bool,bytes)[])',
    getBlockNumber: 'getBlockNumber()',
    getCurrentBlockTimestamp: 'getCurrentBlockTimestamp()',
    getEthBalance: 'getEthBalance(address)',
  };
  for (const [key, sig] of Object.entries(expected)) {
    const actual = ABI_SELECTORS[key as keyof typeof ABI_SELECTORS];
    assert.equal(actual, id(sig).slice(0, 10), `${key} (${sig})`);
  }
});

test('Multicall3 aggregate3 编解码与 ethers Interface 逐字节一致', () => {
  const mc3 = new Interface([
    'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])',
  ]);
  const calls = [
    { target: APYX_CONTRACTS.multicall3, allowFailure: false, callData: encodeCall(ABI_SELECTORS.getBlockNumber) },
    {
      target: APYX_CONTRACTS.curveApxUsdc,
      allowFailure: true,
      callData: encodeCall(ABI_SELECTORS.getDyInt128, [encodeInt128(1n), encodeInt128(0n), encodeUint256(10_000_000_000n)]),
    },
    {
      target: APYX_CONTRACTS.morphoBlue,
      allowFailure: true,
      callData: encodeCall(ABI_SELECTORS.morphoMarket, [encodeBytes32(MORPHO_CORE_MARKETS[0].marketId)]),
    },
    {
      target: APYX_CONTRACTS.apyUsd,
      allowFailure: true,
      callData: encodeCall(ABI_SELECTORS.balanceOf, [encodeAddress(APYX_CONTRACTS.morphoBlue)]),
    },
  ];
  const encoded = encodeAggregate3(calls);
  const ethersEncoded = mc3.encodeFunctionData('aggregate3', [calls]).toLowerCase();
  assert.equal(encoded, ethersEncoded);

  const encodedRet = mc3.encodeFunctionResult('aggregate3', [[
    { success: true, returnData: '0x' + encodeUint256(24_811_595n) },
    { success: false, returnData: '0x' },
    { success: true, returnData: '0x08c379a0' + encodeUint256(32n) },
  ]]);
  const decoded = decodeAggregate3(encodedRet);
  assert.deepEqual(decoded, [
    { success: true, returnData: '0x' + encodeUint256(24_811_595n) },
    { success: false, returnData: '0x' },
    { success: true, returnData: '0x08c379a0' + encodeUint256(32n) },
  ]);
});

test('Chainlink RoundData 与 Morpho market 解码及大整数精度缩放', () => {
  const coder = AbiCoder.defaultAbiCoder();
  const roundId = (1n << 64n) | 791n;
  const roundHex = coder.encode(
    ['uint80', 'int256', 'uint256', 'uint256', 'uint80'],
    [roundId, 88_841_400n, 1_775_375_500n, 1_775_375_531n, roundId],
  );
  const rd = decodeRoundData(roundHex);
  assert.equal(rd.roundId, roundId);
  assert.equal(rd.answer, 88_841_400n);
  assert.equal(rd.updatedAt, 1_775_375_531n);
  assert.equal(scaleBigInt(rd.answer, 8, 8), 0.888414);

  const morphoHex = coder.encode(
    ['uint128', 'uint128', 'uint128', 'uint128', 'uint128', 'uint128'],
    [25_000_000_000_000n, 24_900_000_000_000n, 24_750_000_000_000n, 24_650_000_000_000n, 1_775_375_600n, 0n],
  );
  const m = decodeMorphoMarket(morphoHex);
  assert.equal(m.totalSupplyAssets, 25_000_000_000_000n);
  assert.equal(m.totalBorrowAssets, 24_750_000_000_000n);
  assert.equal(scaleBigInt(m.totalSupplyAssets, 6, 4), 25_000_000);

  // Morpho 预言机价：apyUSD(18)/USDC(6) 缩放 1e24，apyUSD(18)/apxUSD(18) 缩放 1e36
  assert.equal(computeMorphoOraclePrice(1_305_610_000_000_000_000_000_000n, 6, 18), 1.30561);
  assert.equal(computeMorphoOraclePrice(1_469_600_000_000_000_000_000_000_000_000_000_000n, 18, 18), 1.4696);

  // 超过 2^53 的 18 位精度整数保持准确
  const bigSupply = 70_123_456_789_012_345_678_901_234n;
  assert.equal(parseRawBigInt(bigSupply.toString()), bigSupply);
  assert.equal(parseRawBigInt(123456), 123456n);
  assert.equal(parseRawBigInt(12.34), null);
  assert.ok(Math.abs(scaleBigInt(bigSupply, 18, 6) - 70_123_456.789012) < 1e-6);
});

test('Curve TokenExchange topic0 与解码结果和 ethers 逐字节一致', () => {
  assert.equal(
    CURVE_TOKEN_EXCHANGE_TOPIC,
    id('TokenExchange(address,int128,uint256,int128,uint256)').toLowerCase(),
  );
  const coder = AbiCoder.defaultAbiCoder();
  const buyer = '0x1234567890abcdef1234567890abcdef12345678';
  const topicBuyer = `0x${encodeAddress(buyer)}`;
  const soldRaw = 150_000n * 10n ** 18n;
  const boughtRaw = 124_500n * 10n ** 6n;
  const data = coder.encode(['int128', 'uint256', 'int128', 'uint256'], [0n, soldRaw, 1n, boughtRaw]);

  const decoded = decodeCurveTokenExchangeLog([CURVE_TOKEN_EXCHANGE_TOPIC, topicBuyer], data, CURVE_TOKEN_EXCHANGE_TOPIC);
  assert.deepEqual(decoded, {
    buyer,
    soldId: 0,
    tokensSoldRaw: soldRaw,
    boughtId: 1,
    tokensBoughtRaw: boughtRaw,
  });

  // topic0 不匹配、data 截断、数量为 0 或非法 coinId 均返回 null
  assert.equal(decodeCurveTokenExchangeLog(['0x' + '11'.repeat(32), topicBuyer], data, CURVE_TOKEN_EXCHANGE_TOPIC), null);
  assert.equal(decodeCurveTokenExchangeLog([CURVE_TOKEN_EXCHANGE_TOPIC, topicBuyer], '0x1234', CURVE_TOKEN_EXCHANGE_TOPIC), null);
  const zeroData = coder.encode(['int128', 'uint256', 'int128', 'uint256'], [0n, 0n, 1n, boughtRaw]);
  assert.equal(decodeCurveTokenExchangeLog([CURVE_TOKEN_EXCHANGE_TOPIC, topicBuyer], zeroData, CURVE_TOKEN_EXCHANGE_TOPIC), null);
  const badIdData = coder.encode(['int128', 'uint256', 'int128', 'uint256'], [-1n, soldRaw, 1n, boughtRaw]);
  assert.equal(decodeCurveTokenExchangeLog([CURVE_TOKEN_EXCHANGE_TOPIC, topicBuyer], badIdData, CURVE_TOKEN_EXCHANGE_TOPIC), null);
});
