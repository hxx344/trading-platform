import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { AbiCoder, id, Interface, keccak256 } from 'ethers';
import {
  ABI_SELECTORS,
  borrowRatePerSecondToApy,
  computeAdaptiveCurveBorrowRatePerSecond,
  computeMorphoSupplyApy,
  decodeAdaptiveCurveBorrowRateView,
  decodeAdaptiveCurveRateAtTarget,
  decodeAggregate3,
  decodeCurveRouterExchange,
  decodeCurveTokenExchangeLog,
  decodeMorphoMarket,
  decodeRoundData,
  encodeAdaptiveCurveBorrowRateView,
  encodeAdaptiveCurveRateAtTarget,
  encodeAddress,
  encodeAggregate3,
  encodeBytes32,
  encodeCall,
  encodeCurveA,
  encodeCurveBalances,
  encodeCurveCoins,
  encodeCurveFee,
  encodeCurveGetDy,
  encodeCurveOffpegFeeMultiplier,
  encodeCurveRouterExchange,
  encodeCurveRouterGetDy,
  encodeInt128,
  encodeUint256,
  parseRawBigInt,
  scaleBigInt,
  ZERO_ADDRESS,
} from '../src/apyx/abi.ts';
import {
  ADAPTIVE_CURVE_IRM,
  APYX_CONTRACTS,
  CURVE_ROUTER_NG,
  CURVE_TOKEN_EXCHANGE_TOPIC,
  isFlashLoopRecoveryAction,
  MORPHO_APY_APX_MARKET_ID,
  MORPHO_APY_APX_MARKET_PARAMS,
  MORPHO_APY_USDC_MARKET_ID,
  MORPHO_APY_USDC_MARKET_PARAMS,
  MORPHO_CORE_MARKETS,
} from '../src/apyx/contracts.ts';
import {
  closeSharedKeepAlivePool,
  createKeepAliveFetch,
  createKeepAlivePool,
  fetchWithKeepAlive,
  getSharedKeepAlivePool,
} from '../src/apyx/http-pool.ts';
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
    curveA: 'A()',
    curveFee: 'fee()',
    curveOffpegFeeMultiplier: 'offpeg_fee_multiplier()',
    curveRouterExchange: 'exchange(address[11],uint256[5][5],uint256,uint256,address[5],address)',
    curveRouterGetDy: 'get_dy(address[11],uint256[5][5],uint256,address[5])',
    morphoMarket: 'market(bytes32)',
    morphoIdToMarketParams: 'idToMarketParams(bytes32)',
    morphoOraclePrice: 'price()',
    irmBorrowRateView: 'borrowRateView((address,address,address,address,uint256),(uint128,uint128,uint128,uint128,uint128,uint128))',
    irmRateAtTarget: 'rateAtTarget(bytes32)',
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

test('Morpho 核心两池 MarketParams keccak256 哈希、AdaptiveCurveIrm 编解码与年化计算精确对齐', () => {
  const coder = AbiCoder.defaultAbiCoder();
  // 验证两池市场参数常量与链上 bytes32 marketId 100% 一致
  const usdcId = keccak256(coder.encode(
    ['address', 'address', 'address', 'address', 'uint256'],
    [
      MORPHO_APY_USDC_MARKET_PARAMS.loanToken,
      MORPHO_APY_USDC_MARKET_PARAMS.collateralToken,
      MORPHO_APY_USDC_MARKET_PARAMS.oracle,
      MORPHO_APY_USDC_MARKET_PARAMS.irm,
      MORPHO_APY_USDC_MARKET_PARAMS.lltv,
    ],
  ));
  assert.equal(usdcId.toLowerCase(), MORPHO_APY_USDC_MARKET_ID.toLowerCase());

  const apxId = keccak256(coder.encode(
    ['address', 'address', 'address', 'address', 'uint256'],
    [
      MORPHO_APY_APX_MARKET_PARAMS.loanToken,
      MORPHO_APY_APX_MARKET_PARAMS.collateralToken,
      MORPHO_APY_APX_MARKET_PARAMS.oracle,
      MORPHO_APY_APX_MARKET_PARAMS.irm,
      MORPHO_APY_APX_MARKET_PARAMS.lltv,
    ],
  ));
  assert.equal(apxId.toLowerCase(), MORPHO_APY_APX_MARKET_ID.toLowerCase());
  assert.equal(APYX_CONTRACTS.curveRouterNg, CURVE_ROUTER_NG);
  assert.equal(APYX_CONTRACTS.adaptiveCurveIrm, ADAPTIVE_CURVE_IRM);

  const irmIface = new Interface([
    'function borrowRateView((address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) marketParams, (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee) market) view returns (uint256)',
    'function rateAtTarget(bytes32 id) view returns (int256)',
  ]);
  const market = {
    totalSupplyAssets: 25_000_000_000_000n,
    totalSupplyShares: 24_900_000_000_000n,
    totalBorrowAssets: 24_370_000_000_000n, // ~97.48% util
    totalBorrowShares: 24_200_000_000_000n,
    lastUpdate: 1_775_375_600n,
    fee: 0n,
  };
  const encodedView = encodeAdaptiveCurveBorrowRateView(MORPHO_APY_USDC_MARKET_PARAMS, market);
  const ethersView = irmIface.encodeFunctionData('borrowRateView', [
    MORPHO_APY_USDC_MARKET_PARAMS,
    market,
  ]).toLowerCase();
  assert.equal(encodedView, ethersView);
  assert.equal(decodeAdaptiveCurveBorrowRateView(coder.encode(['uint256'], [8_700_238_041n])), 8_700_238_041n);

  const encodedRat = encodeAdaptiveCurveRateAtTarget(MORPHO_APY_APX_MARKET_ID);
  assert.equal(encodedRat, irmIface.encodeFunctionData('rateAtTarget', [MORPHO_APY_APX_MARKET_ID]).toLowerCase());
  assert.equal(decodeAdaptiveCurveRateAtTarget(coder.encode(['int256'], [2_298_834_625n])), 2_298_834_625n);

  // 主网实证对拍：borrowRatePerSec = 8,700,238,041 (1e18/s) -> 约 31.5702% 连续复利 APY
  const apy = borrowRatePerSecondToApy(8_700_238_041n);
  assert.ok(apy !== null && Math.abs(apy - 0.315702) < 1e-5, `expected ~0.315702 got ${apy}`);
  assert.equal(borrowRatePerSecondToApy(0n), 0);
  assert.equal(borrowRatePerSecondToApy(-1n), null);

  // 离线 AdaptiveCurveIrm 公式（同块 rateAtTarget）对拍
  const calcRate = computeAdaptiveCurveBorrowRatePerSecond(market, 2_678_897_465n, 1_775_375_660n);
  assert.ok(calcRate !== null && calcRate > 8_000_000_000n && calcRate < 9_500_000_000n);
  // rateAtTarget=0 时采用 4% 初始目标利率
  const initRate = computeAdaptiveCurveBorrowRatePerSecond(
    { ...market, totalBorrowAssets: 22_500_000_000_000n }, // 正好 90% 目标利用率
    0n,
    1_775_375_660n,
  );
  const initApy = initRate !== null ? borrowRatePerSecondToApy(initRate) : null;
  assert.ok(initApy !== null && Math.abs(initApy - Math.expm1(0.04)) < 1e-4);

  const supplyApy = computeMorphoSupplyApy(0.32, 0.9, 100_000_000_000_000_000n); // 10% fee
  assert.equal(supplyApy, 0.2592);
});

test('Curve StableSwap-NG 读取与 Curve Router NG exchange/get_dy 编解码与 ethers 逐字节一致', () => {
  const poolIface = new Interface([
    'function A() view returns (uint256)',
    'function fee() view returns (uint256)',
    'function offpeg_fee_multiplier() view returns (uint256)',
    'function coins(uint256) view returns (address)',
    'function balances(uint256) view returns (uint256)',
    'function get_dy(int128,int128,uint256) view returns (uint256)',
  ]);
  assert.equal(encodeCurveA(), poolIface.encodeFunctionData('A').toLowerCase());
  assert.equal(encodeCurveFee(), poolIface.encodeFunctionData('fee').toLowerCase());
  assert.equal(encodeCurveOffpegFeeMultiplier(), poolIface.encodeFunctionData('offpeg_fee_multiplier').toLowerCase());
  assert.equal(encodeCurveCoins(1), poolIface.encodeFunctionData('coins', [1]).toLowerCase());
  assert.equal(encodeCurveBalances(0), poolIface.encodeFunctionData('balances', [0]).toLowerCase());
  assert.equal(encodeCurveGetDy(1, 0, 1_000_000_000n), poolIface.encodeFunctionData('get_dy', [1, 0, 1_000_000_000n]).toLowerCase());

  const routerIface = new Interface([
    'function exchange(address[11] _route, uint256[5][5] _swap_params, uint256 _amount, uint256 _min_dy, address[5] _pools, address _receiver) payable returns (uint256)',
    'function get_dy(address[11] _route, uint256[5][5] _swap_params, uint256 _amount, address[5] _pools) view returns (uint256)',
  ]);
  const vault = '0x2222222222222222222222222222222222222222';
  const shortRoute = [
    APYX_CONTRACTS.usdc,
    APYX_CONTRACTS.curveApxUsdc,
    APYX_CONTRACTS.apxUsd,
    APYX_CONTRACTS.apyUsd,
    APYX_CONTRACTS.apyUsd,
  ];
  const shortParams = [
    [1n, 0n, 1n, 1n, 2n],
    [0n, 0n, 8n, 0n, 0n],
  ] as const;
  const amount = 50_000_000_000n;
  const minDy = 34_000n * 10n ** 18n;

  const encodedEx = encodeCurveRouterExchange({
    route: shortRoute,
    swapParams: shortParams,
    amount,
    minDy,
    receiver: vault,
  });
  const paddedRoute = [...shortRoute, ...Array(11 - shortRoute.length).fill(ZERO_ADDRESS)];
  const paddedParams = [...shortParams.map(r => [...r]), [0n, 0n, 0n, 0n, 0n], [0n, 0n, 0n, 0n, 0n], [0n, 0n, 0n, 0n, 0n]];
  const paddedPools = Array(5).fill(ZERO_ADDRESS);
  const ethersEx = routerIface.encodeFunctionData('exchange', [
    paddedRoute,
    paddedParams,
    amount,
    minDy,
    paddedPools,
    vault,
  ]).toLowerCase();
  assert.equal(encodedEx, ethersEx);

  const decoded = decodeCurveRouterExchange(encodedEx);
  assert.ok(decoded !== null);
  assert.equal(decoded.receiver, vault);
  assert.equal(decoded.amount, amount);
  assert.equal(decoded.minDy, minDy);
  assert.equal(decoded.route[0], APYX_CONTRACTS.usdc.toLowerCase());
  assert.equal(decoded.route[10], ZERO_ADDRESS);
  assert.deepEqual(decoded.swapParams[0], [1n, 0n, 1n, 1n, 2n]);
  assert.deepEqual(decoded.swapParams[1], [0n, 0n, 8n, 0n, 0n]);

  // 严格拒绝错误选择器、截断或地址字高位非零污染
  assert.equal(decodeCurveRouterExchange('0xdeadbeef' + encodedEx.slice(10)), null);
  assert.equal(decodeCurveRouterExchange(encodedEx.slice(0, -2)), null);
  const dirtyReceiver = encodedEx.slice(0, -64) + '000000000000000000000001' + vault.slice(2);
  assert.equal(decodeCurveRouterExchange(dirtyReceiver), null);

  const encodedGetDy = encodeCurveRouterGetDy({ route: shortRoute, swapParams: shortParams, amount });
  const ethersGetDy = routerIface.encodeFunctionData('get_dy', [
    paddedRoute,
    paddedParams,
    amount,
    paddedPools,
  ]).toLowerCase();
  assert.equal(encodedGetDy, ethersGetDy);
});

test('http-pool 60s Keep-Alive 复用底层连接并完整兼容自定义测试 fetchImpl 覆盖', async t => {
  // 1) 自定义 mock fetchImpl 直接透传，不附加 dispatcher
  let seenInit: RequestInit | null = null;
  const mockFetch = async (_url: string, init: RequestInit) => {
    seenInit = init;
    return new Response('mock-ok', { status: 200 });
  };
  const rMock = await fetchWithKeepAlive('https://mock.invalid/rpc', { method: 'POST', body: '{}' }, mockFetch);
  assert.equal(await rMock.text(), 'mock-ok');
  assert.equal('dispatcher' in (seenInit ?? {}), false);
  assert.equal(createKeepAliveFetch(mockFetch), mockFetch);

  // 2) 真实本地 HTTP 服务验证同连接池连续请求复用单一 TCP 连接
  let tcpConns = 0;
  const server = createServer((_req, res) => {
    res.setHeader('content-length', '2');
    res.end('ok');
  });
  server.keepAliveTimeout = 90_000;
  server.on('connection', () => { tcpConns++; });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const pool = createKeepAlivePool({ keepAliveTimeoutMs: 60_000, keepAliveMaxTimeoutMs: 60_000, connections: 4 });
  t.after(async () => {
    await pool.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ping`;
  for (let i = 0; i < 4; i++) {
    const res = await fetchWithKeepAlive(base, { method: 'GET' }, undefined, pool);
    assert.equal(await res.text(), 'ok');
    // 让出 I/O 回环使 undici 完成当前连接归还空闲池，模拟真实间隔请求复用
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.equal(tcpConns, 1, `60s Keep-Alive 连接池应复用同一 TCP 连接，实际建连 ${tcpConns}`);
});

test('isFlashLoopRecoveryAction 正确放行 setRemainingEquityBudget 规范零值并拦截非零/冲突参数', () => {
  // 规范零值（字符串、小数零、hex 零、0n、0 以及 newBudgetRaw）均允许走应急恢复通道
  assert.equal(isFlashLoopRecoveryAction({ action: 'setRemainingEquityBudget', newBudget: '0' }), true);
  assert.equal(isFlashLoopRecoveryAction({ action: 'setRemainingEquityBudget', newBudget: ' 0.000000 ' }), true);
  assert.equal(isFlashLoopRecoveryAction({ action: 'setRemainingEquityBudget', newBudget: '0x0' }), true);
  assert.equal(isFlashLoopRecoveryAction({ action: 'setRemainingEquityBudget', newBudget: 0n }), true);
  assert.equal(isFlashLoopRecoveryAction({ action: 'setRemainingEquityBudget', newBudget: 0 }), true);
  assert.equal(isFlashLoopRecoveryAction({ action: 'setRemainingEquityBudget', newBudgetRaw: '0' }), true);
  assert.equal(isFlashLoopRecoveryAction({ action: 'setRemainingEquityBudget', newBudgetRaw: 0n }), true);
  assert.equal(isFlashLoopRecoveryAction({ action: 'setRemainingEquityBudget', newBudget: '0', newBudgetRaw: '0' }), true);

  // 缺失、非零、NaN/非法字符串或双字段冲突一律拒绝（fail-closed）
  assert.equal(isFlashLoopRecoveryAction({ action: 'setRemainingEquityBudget' }), false);
  assert.equal(isFlashLoopRecoveryAction({ action: 'setRemainingEquityBudget', newBudget: '' }), false);
  assert.equal(isFlashLoopRecoveryAction({ action: 'setRemainingEquityBudget', newBudget: '1' }), false);
  assert.equal(isFlashLoopRecoveryAction({ action: 'setRemainingEquityBudget', newBudget: '0.000001' }), false);
  assert.equal(isFlashLoopRecoveryAction({ action: 'setRemainingEquityBudget', newBudget: 1n }), false);
  assert.equal(isFlashLoopRecoveryAction({ action: 'setRemainingEquityBudget', newBudget: Number.NaN }), false);
  assert.equal(isFlashLoopRecoveryAction({ action: 'setRemainingEquityBudget', newBudgetRaw: '100' }), false);
  assert.equal(isFlashLoopRecoveryAction({ action: 'setRemainingEquityBudget', newBudget: '0', newBudgetRaw: '1' }), false);
  assert.equal(isFlashLoopRecoveryAction({ action: 'setRemainingEquityBudget', newBudget: '1', newBudgetRaw: '0' }), false);
  assert.equal(isFlashLoopRecoveryAction({ action: 'setRemainingEquityBudget', newBudget: 'abc' }), false);
});

test('P2-3 decodeAggregate3 防别名偏移 OOM 放大并预检 expectedCount', () => {
  // 构造恶意 ABI 载荷：count=16 但全部 16 个元素 relOffset 指向同一份 512 字节 returnData，总字节 8192 > 载荷体长度
  const count = 16;
  const payloadBytes = 512;
  const arrayOffset = encodeUint256(32n);
  const countWord = encodeUint256(BigInt(count));
  // 单个共享 tuple 紧跟在 16 个偏移字（16 * 32 = 512 字节）之后
  const sharedTupleRelOffset = encodeUint256(BigInt(count * 32));
  const offsets = Array.from({ length: count }, () => sharedTupleRelOffset).join('');
  const sharedTuple = [
    encodeUint256(1n), // success = true
    encodeUint256(64n), // bytes offset = 64
    encodeUint256(BigInt(payloadBytes)),
    'aa'.repeat(payloadBytes),
  ].join('');
  const aliasedHex = `0x${arrayOffset}${countWord}${offsets}${sharedTuple}`;

  assert.throws(
    () => decodeAggregate3(aliasedHex),
    /累计字节长度超出载荷上限/,
    '别名偏移导致累计字节超载荷上限必须立即抛错拒绝 OOM 放大',
  );

  // expectedCount 不匹配时须在进入循环前立即拒绝
  const mc3 = new Interface([
    'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])',
  ]);
  const validHex = mc3.encodeFunctionResult('aggregate3', [[
    { success: true, returnData: '0x' + encodeUint256(1n) },
    { success: true, returnData: '0x' + encodeUint256(2n) },
  ]]);
  assert.equal(decodeAggregate3(validHex, 2).length, 2);
  assert.throws(
    () => decodeAggregate3(validHex, 3),
    /返回条数不匹配/,
  );
});

test('P3-2 closeSharedKeepAlivePool 追踪在途 closingPromise 确保并发 drain 真正等待关闭完成', async () => {
  const pool = getSharedKeepAlivePool();
  const disp = pool.dispatcher;
  assert.ok(disp, 'Node 24 环境应创建内置 undici dispatcher');
  const origDestroy = disp.destroy?.bind(disp);
  const origClose = disp.close?.bind(disp);
  let releaseClose!: () => void;
  const closeGate = new Promise<void>(resolve => { releaseClose = resolve; });
  let closeEntered = false;
  let closeFinished = false;
  const hook = async () => {
    closeEntered = true;
    await closeGate;
    disp.destroy = origDestroy;
    disp.close = origClose;
    if (origDestroy) await origDestroy();
    else await origClose?.();
    closeFinished = true;
  };
  if (origDestroy) disp.destroy = hook;
  else disp.close = hook;

  // 模拟 service/apyx.ts：close() 先 fire-and-forget 调用一次，随后 drain() 再 await closeSharedKeepAlivePool()
  const first = closeSharedKeepAlivePool();
  let secondSettled = false;
  const second = closeSharedKeepAlivePool().then(() => { secondSettled = true; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(closeEntered, true);
  assert.equal(closeFinished, false);
  assert.equal(secondSettled, false, '在途关闭未完成前，第二次 closeSharedKeepAlivePool() 绝不得提前返回');

  releaseClose();
  await Promise.all([first, second]);
  assert.equal(closeFinished, true);
  assert.equal(secondSettled, true);
});
