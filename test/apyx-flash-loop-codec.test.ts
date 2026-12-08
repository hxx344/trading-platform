// MorphoLoopVault v2 / PoolSwapAdapter / Curve Router NG 纯 ABI 编解码、11 项静态护栏校验、P2-12 与前端本地意图核验单元测试（R3，零字节码依赖）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { AbiCoder, Interface, keccak256 } from 'ethers';
import { APYX_CONTRACTS } from '../src/apyx/contracts.ts';
import {
  APYX_MORPHO_APY_APX_MARKET_PARAMS,
  APYX_MORPHO_MARKET_PARAMS,
  DEFAULT_FLASH_LOOP_GUARD_CONFIG,
  defaultFlashLoopGuardConfigForMarket,
  MORPHO_LOOP_NOT_AUTHORIZED_SELECTOR,
  MORPHO_LOOP_POSITION_ADJUSTED_TOPIC,
  MORPHO_LOOP_UINT256_MAX,
  computeMorphoMarketId,
  computeRuntimeCodeHash,
  decodeBoolResult,
  decodeFlashLoopPositionState,
  decodeFlashLoopVaultState,
  decodeMorphoMarketParams,
  decodePositionAdjustedLog,
  encodeAcceptOwnershipCall,
  encodeAddEquityBudgetCall,
  encodeCancelOwnershipTransferCall,
  encodeCurveRouterNgExchangeCall,
  encodeEmergencyPauseCall,
  encodeExecuteDeLoopCall,
  encodeExecuteFlashLoopCall,
  encodeGetMarketParamsCall,
  encodeGetPositionStateCall,
  encodeGetStateCall,
  encodeIsRouterAllowedCall,
  encodeOperatorRepayCall,
  encodeOwnerDeLoopCall,
  encodeOwnerRepayCall,
  encodeOwnerWithdrawCollateralCall,
  encodePauseCall,
  encodePoolSwapAdapterSplitCall,
  encodePoolSwapAdapterSwapCall,
  encodeRescueErc20Call,
  encodeSetGuardConfigCall,
  encodeSetMarketCall,
  encodeSetOperatorCall,
  encodeSetRemainingEquityBudgetCall,
  encodeSetRouterCall,
  encodeTransferOwnershipCall,
  encodeUnpauseCall,
  encodeWithdrawEthCall,
  encodeWithdrawTokenCall,
  validateFlashLoopGuardConfig,
} from '../src/apyx/flash-loop-codec.ts';
import { FLASH_LOOP_CONTRACTS, MORPHO_APY_USDC_LLTV_18 } from '../src/apyx/flash-loop-types.ts';
import { buildFlashLoopOwnerCalldata, parseFlashLoopGuardConfigInput } from '../src/apyx/flash-loop-wallet.ts';
import {
  encodeFlashLoopVaultIntent,
  inspectOwnerDeLoopRouterData,
  verifyFlashLoopVaultIntent,
  verifyFlashLoopWalletVault,
} from '../web/src/apyx-flash-loop-intent.ts';
import {
  DEFAULT_FLASH_LOOP_GUARD_DRAFT,
  FLASH_LOOP_OWNER_ACTIONS,
  buildFlashLoopOwnerCalldataRequest,
  parseFlashLoopProfileJson,
  type FlashLoopOwnerCalldataDraft,
} from '../web/src/apyx-flash-loop-form.ts';
import type { Eip1193Provider } from '../web/src/eth-browser-wallet.ts';

const VAULT_ADDR = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OWNER_ADDR = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const OP_ADDR = '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a';
const NEW_OWNER_ADDR = '0xcccccccccccccccccccccccccccccccccccccccc';
const ADAPTER_ADDR = '0xdddddddddddddddddddddddddddddddddddddddd';
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const MOCK_CODE = '0x600360005260206000f3';
const MOCK_CODE_HASH = computeRuntimeCodeHash(MOCK_CODE);

const MORPHO_LOOP_IFACE = new Interface([
  'function getState() view returns (address,address,address,bool,address,bytes32,address,address,uint8,uint8,uint256,uint256,uint256,uint256,uint16,uint16,uint256,uint256,uint256,uint256,uint256,uint256,bool)',
  'function getPositionState() view returns (uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256)',
  'function getMarketParams() view returns (address,address,address,address,uint256)',
  'function isRouterAllowed(address) view returns (bool)',
  'function executeFlashLoop(uint256,uint256,uint256,address,bytes,uint256)',
  'function executeDeLoop(uint256,uint256,uint256,address,bytes,uint256)',
  'function operatorRepay(uint256,uint256,uint256)',
  'function ownerDeLoop(uint256,uint256,uint256,address,bytes,uint256)',
  'function setGuardConfig((uint256,uint256,uint256,uint16,uint16,uint256,uint256,uint256,uint256,uint256,bool))',
  'function setRemainingEquityBudget(uint256,uint256)',
  'function addEquityBudget(uint256)',
  'function setRouter(address,bool)',
  'function setMarket((address,address,address,address,uint256),(uint256,uint256,uint256,uint16,uint16,uint256,uint256,uint256,uint256,uint256,bool))',
  'function ownerRepay(uint256,uint256)',
  'function ownerWithdrawCollateral(uint256,address)',
  'function pause()',
  'function unpause()',
  'function emergencyPause()',
  'function setOperator(address)',
  'function withdrawToken(address,address,uint256)',
  'function rescueERC20(address,address)',
  'function withdrawETH(address,uint256)',
  'function transferOwnership(address)',
  'function acceptOwnership()',
  'function cancelOwnershipTransfer()',
]);

const POOL_SWAP_ADAPTER_IFACE = new Interface([
  'function swap(address,address,uint256,uint256,(uint8,address,address,address,int128,int128,uint256)[])',
  'function swapSplit(address,address,uint256,uint256,(uint256,(uint8,address,address,address,int128,int128,uint256)[])[])',
]);

const CURVE_ROUTER_NG_IFACE = new Interface([
  'function exchange(address[11],uint256[5][5],uint256,uint256,address[5],address)',
]);

function encodeMockV2State(opts: {
  owner?: string;
  pendingOwner?: string;
  operator?: string;
  paused?: boolean;
  lltv?: bigint;
  remainingEquityBudget?: bigint;
} = {}): string {
  const g = DEFAULT_FLASH_LOOP_GUARD_CONFIG;
  return MORPHO_LOOP_IFACE.encodeFunctionResult('getState', [
    opts.owner ?? OWNER_ADDR,
    opts.pendingOwner ?? ZERO_ADDR,
    opts.operator ?? OP_ADDR,
    opts.paused ?? false,
    APYX_CONTRACTS.morphoBlue,
    FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId,
    APYX_CONTRACTS.usdc,
    APYX_CONTRACTS.apyUsd,
    6,
    18,
    opts.lltv ?? MORPHO_APY_USDC_LLTV_18,
    g.maxBuyPrice,
    g.minSellPrice,
    g.emergencyMinSellPrice,
    g.maxLtvBps,
    g.emergencyLtvBps,
    g.maxTotalDebt,
    g.maxDebtIncreasePerTx,
    g.maxEquityPerTx,
    g.maxEquityTopUpPerTx,
    opts.remainingEquityBudget ?? 100_000_000_000n,
    g.maxBribeWei,
    g.allowOperatorDeLoop,
  ]);
}

test('flash-loop-codec：全部 MorphoLoopVault v2 / PoolSwapAdapter / Curve Router NG 编码器与 ethers.Interface 逐字节一致且双市场 MarketId 精确匹配', () => {
  assert.equal(computeMorphoMarketId(APYX_MORPHO_MARKET_PARAMS), FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase());
  assert.equal(computeMorphoMarketId(APYX_MORPHO_APY_APX_MARKET_PARAMS), FLASH_LOOP_CONTRACTS.morphoApyApxMarketId.toLowerCase());
  assert.equal(MORPHO_LOOP_NOT_AUTHORIZED_SELECTOR, '0xea8e4eb5');

  assert.equal(encodeGetStateCall(), MORPHO_LOOP_IFACE.encodeFunctionData('getState').toLowerCase());
  assert.equal(encodeGetPositionStateCall(), MORPHO_LOOP_IFACE.encodeFunctionData('getPositionState').toLowerCase());
  assert.equal(encodeGetMarketParamsCall(), MORPHO_LOOP_IFACE.encodeFunctionData('getMarketParams').toLowerCase());
  assert.equal(
    encodeIsRouterAllowedCall(FLASH_LOOP_CONTRACTS.paraswapV62),
    MORPHO_LOOP_IFACE.encodeFunctionData('isRouterAllowed', [FLASH_LOOP_CONTRACTS.paraswapV62]).toLowerCase(),
  );

  assert.equal(
    encodeExecuteFlashLoopCall({
      equityLoan: 2_000_000_000n,
      flashAmountLoan: 4_800_000_000n,
      minColOut: 5_200n * 10n ** 18n,
      router: FLASH_LOOP_CONTRACTS.paraswapV62,
      routerData: '0xe3ead59e11223344',
      deadlineBlock: 25_000_123n,
    }),
    MORPHO_LOOP_IFACE.encodeFunctionData('executeFlashLoop', [
      2_000_000_000n,
      4_800_000_000n,
      5_200n * 10n ** 18n,
      FLASH_LOOP_CONTRACTS.paraswapV62,
      '0xe3ead59e11223344',
      25_000_123n,
    ]).toLowerCase(),
  );

  assert.equal(
    encodeExecuteDeLoopCall({
      repayShares: 123_456_789n,
      withdrawCollateral: 1_000n * 10n ** 18n,
      minLoanOut: 1_200_000_000n,
      router: FLASH_LOOP_CONTRACTS.pendleV4,
      routerData: '0xa373cf1a5566',
      deadlineBlock: 25_000_124n,
    }),
    MORPHO_LOOP_IFACE.encodeFunctionData('executeDeLoop', [
      123_456_789n,
      1_000n * 10n ** 18n,
      1_200_000_000n,
      FLASH_LOOP_CONTRACTS.pendleV4,
      '0xa373cf1a5566',
      25_000_124n,
    ]).toLowerCase(),
  );

  // v2 新增：operatorRepay (0x8cc8624b)
  const opRepayHex = encodeOperatorRepayCall({ repayAssets: 5_000_000_000n, repayShares: 0n, maxAssetsIn: 5_000_000_000n });
  assert.ok(opRepayHex.startsWith('0x8cc8624b'));
  assert.equal(opRepayHex, MORPHO_LOOP_IFACE.encodeFunctionData('operatorRepay', [5_000_000_000n, 0n, 5_000_000_000n]).toLowerCase());
  const opRepayMaxShares = encodeOperatorRepayCall({ repayAssets: 0n, repayShares: MORPHO_LOOP_UINT256_MAX, maxAssetsIn: 10_000_000_000n });
  assert.equal(
    opRepayMaxShares,
    MORPHO_LOOP_IFACE.encodeFunctionData('operatorRepay', [0n, MORPHO_LOOP_UINT256_MAX, 10_000_000_000n]).toLowerCase(),
  );

  assert.equal(
    encodeOwnerDeLoopCall({
      repayShares: 0n,
      withdrawCollateral: 500n * 10n ** 18n,
      minLoanOut: 600_000_000n,
      router: FLASH_LOOP_CONTRACTS.pendleV4,
      routerData: '0xa373cf1a9988',
      deadlineBlock: 25_000_125n,
    }),
    MORPHO_LOOP_IFACE.encodeFunctionData('ownerDeLoop', [
      0n,
      500n * 10n ** 18n,
      600_000_000n,
      FLASH_LOOP_CONTRACTS.pendleV4,
      '0xa373cf1a9988',
      25_000_125n,
    ]).toLowerCase(),
  );

  // v2 11 字段 setGuardConfig (0x1f118080) 与 setMarket (0xa67f2a50)
  const g = DEFAULT_FLASH_LOOP_GUARD_CONFIG;
  const gTuple = [
    g.maxBuyPrice,
    g.minSellPrice,
    g.emergencyMinSellPrice,
    g.maxLtvBps,
    g.emergencyLtvBps,
    g.maxTotalDebt,
    g.maxDebtIncreasePerTx,
    g.maxEquityPerTx,
    g.maxEquityTopUpPerTx,
    g.maxBribeWei,
    g.allowOperatorDeLoop,
  ];
  const setGuardHex = encodeSetGuardConfigCall(g);
  assert.ok(setGuardHex.startsWith('0x1f118080'));
  assert.equal(setGuardHex, MORPHO_LOOP_IFACE.encodeFunctionData('setGuardConfig', [gTuple]).toLowerCase());

  // v2 新增：setRemainingEquityBudget (0xfcd0715a) 与 addEquityBudget (0xf1ff8ad1)
  const setBudgetHex = encodeSetRemainingEquityBudgetCall(20_000_000_000n, 50_000_000_000n);
  assert.ok(setBudgetHex.startsWith('0xfcd0715a'));
  assert.equal(setBudgetHex, MORPHO_LOOP_IFACE.encodeFunctionData('setRemainingEquityBudget', [20_000_000_000n, 50_000_000_000n]).toLowerCase());
  const addBudgetHex = encodeAddEquityBudgetCall(15_000_000_000n);
  assert.ok(addBudgetHex.startsWith('0xf1ff8ad1'));
  assert.equal(addBudgetHex, MORPHO_LOOP_IFACE.encodeFunctionData('addEquityBudget', [15_000_000_000n]).toLowerCase());

  assert.equal(
    encodeSetRouterCall(FLASH_LOOP_CONTRACTS.pendleV4, true),
    MORPHO_LOOP_IFACE.encodeFunctionData('setRouter', [FLASH_LOOP_CONTRACTS.pendleV4, true]).toLowerCase(),
  );
  const setMarketHex = encodeSetMarketCall(APYX_MORPHO_MARKET_PARAMS, g);
  assert.ok(setMarketHex.startsWith('0xa67f2a50'));
  assert.equal(
    setMarketHex,
    MORPHO_LOOP_IFACE.encodeFunctionData('setMarket', [[
      APYX_MORPHO_MARKET_PARAMS.loanToken,
      APYX_MORPHO_MARKET_PARAMS.collateralToken,
      APYX_MORPHO_MARKET_PARAMS.oracle,
      APYX_MORPHO_MARKET_PARAMS.irm,
      APYX_MORPHO_MARKET_PARAMS.lltv,
    ], gTuple]).toLowerCase(),
  );
  assert.equal(encodeOwnerRepayCall(1_000_000n, 0n), MORPHO_LOOP_IFACE.encodeFunctionData('ownerRepay', [1_000_000n, 0n]).toLowerCase());
  assert.equal(
    encodeOwnerWithdrawCollateralCall(50n * 10n ** 18n, OWNER_ADDR),
    MORPHO_LOOP_IFACE.encodeFunctionData('ownerWithdrawCollateral', [50n * 10n ** 18n, OWNER_ADDR]).toLowerCase(),
  );
  assert.equal(
    encodeOwnerWithdrawCollateralCall(MORPHO_LOOP_UINT256_MAX, OWNER_ADDR),
    MORPHO_LOOP_IFACE.encodeFunctionData('ownerWithdrawCollateral', [MORPHO_LOOP_UINT256_MAX, OWNER_ADDR]).toLowerCase(),
  );
  assert.equal(encodePauseCall(), MORPHO_LOOP_IFACE.encodeFunctionData('pause').toLowerCase());
  assert.equal(encodeUnpauseCall(), MORPHO_LOOP_IFACE.encodeFunctionData('unpause').toLowerCase());
  assert.equal(encodeEmergencyPauseCall(), MORPHO_LOOP_IFACE.encodeFunctionData('emergencyPause').toLowerCase());
  assert.equal(encodeSetOperatorCall(OP_ADDR), MORPHO_LOOP_IFACE.encodeFunctionData('setOperator', [OP_ADDR]).toLowerCase());
  assert.equal(
    encodeWithdrawTokenCall(APYX_CONTRACTS.usdc, OWNER_ADDR, 1_500_000n),
    MORPHO_LOOP_IFACE.encodeFunctionData('withdrawToken', [APYX_CONTRACTS.usdc, OWNER_ADDR, 1_500_000n]).toLowerCase(),
  );
  assert.equal(
    encodeRescueErc20Call(APYX_CONTRACTS.apyUsd, OWNER_ADDR),
    MORPHO_LOOP_IFACE.encodeFunctionData('rescueERC20', [APYX_CONTRACTS.apyUsd, OWNER_ADDR]).toLowerCase(),
  );
  assert.equal(
    encodeWithdrawEthCall(OWNER_ADDR, 10n ** 17n),
    MORPHO_LOOP_IFACE.encodeFunctionData('withdrawETH', [OWNER_ADDR, 10n ** 17n]).toLowerCase(),
  );
  assert.equal(
    encodeTransferOwnershipCall(NEW_OWNER_ADDR),
    MORPHO_LOOP_IFACE.encodeFunctionData('transferOwnership', [NEW_OWNER_ADDR]).toLowerCase(),
  );
  assert.equal(encodeAcceptOwnershipCall(), MORPHO_LOOP_IFACE.encodeFunctionData('acceptOwnership').toLowerCase());
  assert.equal(encodeCancelOwnershipTransferCall(), MORPHO_LOOP_IFACE.encodeFunctionData('cancelOwnershipTransfer').toLowerCase());

  // 零 API 本地路由器编码器：PoolSwapAdapter (0xca644cbb / 0x096deee6) 与 Curve Router NG v1.1 (0xc872a3c5)
  const swapSteps = [
    {
      kind: 1 as const, // Curve exchange(int128)
      pool: APYX_CONTRACTS.curveApxUsdc,
      tokenIn: APYX_CONTRACTS.usdc,
      tokenOut: APYX_CONTRACTS.apxUsd,
      i: 1,
      j: 0,
      minOut: 10_000n * 10n ** 18n,
    },
    {
      kind: 3 as const, // ERC4626.deposit
      pool: APYX_CONTRACTS.apyUsd,
      tokenIn: APYX_CONTRACTS.apxUsd,
      tokenOut: APYX_CONTRACTS.apyUsd,
      i: 0,
      j: 0,
      minOut: 9_500n * 10n ** 18n,
    },
  ];
  const adapterSwapHex = encodePoolSwapAdapterSwapCall({
    tokenIn: APYX_CONTRACTS.usdc,
    tokenOut: APYX_CONTRACTS.apyUsd,
    amountIn: 10_000_000_000n,
    minAmountOut: 9_500n * 10n ** 18n,
    steps: swapSteps,
  });
  assert.ok(adapterSwapHex.startsWith('0xca644cbb'));
  assert.equal(
    adapterSwapHex,
    POOL_SWAP_ADAPTER_IFACE.encodeFunctionData('swap', [
      APYX_CONTRACTS.usdc,
      APYX_CONTRACTS.apyUsd,
      10_000_000_000n,
      9_500n * 10n ** 18n,
      swapSteps.map(s => [s.kind, s.pool, s.tokenIn, s.tokenOut, s.i, s.j, s.minOut]),
    ]).toLowerCase(),
  );

  const adapterSplitHex = encodePoolSwapAdapterSplitCall({
    tokenIn: APYX_CONTRACTS.usdc,
    tokenOut: APYX_CONTRACTS.apyUsd,
    amountIn: 10_000_000_000n,
    minAmountOut: 9_500n * 10n ** 18n,
    branches: [
      { amountIn: 6_000_000_000n, steps: swapSteps },
      {
        amountIn: 4_000_000_000n,
        steps: [
          {
            kind: 1 as const,
            pool: APYX_CONTRACTS.curveApxUsdc,
            tokenIn: APYX_CONTRACTS.usdc,
            tokenOut: APYX_CONTRACTS.apxUsd,
            i: 1,
            j: 0,
            minOut: 0n,
          },
          {
            kind: 1 as const,
            pool: APYX_CONTRACTS.curveApyApx,
            tokenIn: APYX_CONTRACTS.apxUsd,
            tokenOut: APYX_CONTRACTS.apyUsd,
            i: 1,
            j: 0,
            minOut: 0n,
          },
        ],
      },
    ],
  });
  assert.ok(adapterSplitHex.startsWith('0x096deee6'));
  assert.equal(
    adapterSplitHex,
    POOL_SWAP_ADAPTER_IFACE.encodeFunctionData('swapSplit', [
      APYX_CONTRACTS.usdc,
      APYX_CONTRACTS.apyUsd,
      10_000_000_000n,
      9_500n * 10n ** 18n,
      [
        [6_000_000_000n, swapSteps.map(s => [s.kind, s.pool, s.tokenIn, s.tokenOut, s.i, s.j, s.minOut])],
        [4_000_000_000n, [
          [1, APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc, APYX_CONTRACTS.apxUsd, 1, 0, 0n],
          [1, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.apyUsd, 1, 0, 0n],
        ]],
      ],
    ]).toLowerCase(),
  );

  // Curve Router NG v1.1 exchange (0xc872a3c5)：含 swap_type=1 StableSwap-NG 与 swap_type=9 ERC-4626 deposit
  const curveRoute = [
    APYX_CONTRACTS.usdc, APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.apyUsd,
    ZERO_ADDR, ZERO_ADDR, ZERO_ADDR, ZERO_ADDR, ZERO_ADDR, ZERO_ADDR,
  ];
  const curveParams: [number, number, number, number, number][] = [
    [1, 0, 1, 10, 2],
    [0, 0, 9, 0, 0],
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
  ];
  const curvePools = [ZERO_ADDR, ZERO_ADDR, ZERO_ADDR, ZERO_ADDR, ZERO_ADDR];
  const curveNgHex = encodeCurveRouterNgExchangeCall({
    route: curveRoute,
    swapParams: curveParams,
    amountIn: 10_000_000_000n,
    minDy: 9_500n * 10n ** 18n,
    pools: curvePools,
    receiver: VAULT_ADDR,
  });
  assert.ok(curveNgHex.startsWith('0xc872a3c5'));
  assert.equal(
    curveNgHex,
    CURVE_ROUTER_NG_IFACE.encodeFunctionData('exchange', [
      curveRoute,
      curveParams,
      10_000_000_000n,
      9_500n * 10n ** 18n,
      curvePools,
      VAULT_ADDR,
    ]).toLowerCase(),
  );
});

test('flash-loop-codec：解码 getState(23字/736B)/getPositionState(9字)/getMarketParams/PositionAdjusted(P2-12) 与 11 项护栏边界', () => {
  const coder = AbiCoder.defaultAbiCoder();
  const g = DEFAULT_FLASH_LOOP_GUARD_CONFIG;
  const rawState = encodeMockV2State({ remainingEquityBudget: 75_000_000_000n });
  const decodedState = decodeFlashLoopVaultState(rawState);
  assert.equal(decodedState.owner, OWNER_ADDR);
  assert.equal(decodedState.operator, OP_ADDR);
  assert.equal(decodedState.marketId, FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase());
  // 贴合当前主网 apyUSD 净值的 v2 默认护栏
  assert.equal(decodedState.maxBuyPrice, 126_000_000n);
  assert.equal(decodedState.minSellPrice, 128_000_000n);
  assert.equal(decodedState.emergencyMinSellPrice, 100_000_000n);
  assert.equal(decodedState.maxLtvBps, 6800);
  assert.equal(decodedState.emergencyLtvBps, 7500);
  assert.equal(decodedState.maxDebtIncreasePerTx, 25_000_000_000n);
  assert.equal(decodedState.remainingEquityBudget, 75_000_000_000n);
  assert.equal(decodedState.maxBribeWei, 0n);
  // 截断或旧版 22 字（704B）/ 18 字（576B）字节直接拒绝
  assert.throws(() => decodeFlashLoopVaultState(rawState.slice(0, -64)), /736 字节/);
  assert.throws(() => decodeFlashLoopVaultState(rawState.slice(0, -320)), /736 字节/);

  const rawPos = MORPHO_LOOP_IFACE.encodeFunctionResult('getPositionState', [
    4_000n * 10n ** 18n, 3_500n * 10n ** 12n, 3_500_000_000n,
    1_050_000_000_000_000_000_000_000n, 6700n, 12835n,
    8_000_000_000n, 100n * 10n ** 18n, 250_000_000_000n,
  ]);
  const decodedPos = decodeFlashLoopPositionState(rawPos);
  assert.equal(decodedPos.collateral, 4_000n * 10n ** 18n);
  assert.equal(decodedPos.debt, 3_500_000_000n);
  assert.equal(decodedPos.loanBalance, 8_000_000_000n);
  assert.equal(decodedPos.collateralBalance, 100n * 10n ** 18n);
  assert.equal(decodedPos.morphoAvailableLoan, 250_000_000_000n);
  assert.throws(() => decodeFlashLoopPositionState(rawPos.slice(0, -64)), /288 字节/);

  const rawMp = MORPHO_LOOP_IFACE.encodeFunctionResult('getMarketParams', [
    APYX_MORPHO_MARKET_PARAMS.loanToken,
    APYX_MORPHO_MARKET_PARAMS.collateralToken,
    APYX_MORPHO_MARKET_PARAMS.oracle,
    APYX_MORPHO_MARKET_PARAMS.irm,
    APYX_MORPHO_MARKET_PARAMS.lltv,
  ]);
  const mp = decodeMorphoMarketParams(rawMp);
  assert.equal(computeMorphoMarketId(mp), FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase());

  assert.equal(decodeBoolResult(coder.encode(['bool'], [true])), true);
  assert.equal(decodeBoolResult(coder.encode(['bool'], [false])), false);

  // PositionAdjusted 事件解析 + P2-12（!removed、topics.length===4、try/catch 防畸形 topic、支持 actionType=5 operatorRepay）
  const padAddr = (a: string) => `0x${a.replace(/^0x/, '').padStart(64, '0')}`;
  const padUint = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
  const validLog = {
    address: VAULT_ADDR,
    removed: false,
    topics: [MORPHO_LOOP_POSITION_ADJUSTED_TOPIC, padAddr(OP_ADDR), padUint(1), padAddr(FLASH_LOOP_CONTRACTS.paraswapV62)],
    data: coder.encode(['uint256', 'uint256'], [4_320n * 10n ** 18n, 3_620_000_000n]),
  };
  const ev = decodePositionAdjustedLog(validLog, VAULT_ADDR);
  assert.ok(ev);
  assert.equal(ev.actionType, 1);
  assert.equal(ev.caller, OP_ADDR);
  assert.equal(ev.router, FLASH_LOOP_CONTRACTS.paraswapV62.toLowerCase());
  assert.equal(ev.amount0, 4_320n * 10n ** 18n);
  assert.equal(ev.amount1, 3_620_000_000n);

  const evOpRepay = decodePositionAdjustedLog(
    {
      address: VAULT_ADDR,
      removed: false,
      topics: [MORPHO_LOOP_POSITION_ADJUSTED_TOPIC, padAddr(OP_ADDR), padUint(5), padAddr(ZERO_ADDR)],
      data: coder.encode(['uint256', 'uint256'], [5_000_000_000n, 4_800_000_000_000n]),
    },
    VAULT_ADDR,
  );
  assert.ok(evOpRepay);
  assert.equal(evOpRepay.actionType, 5);

  // P2-12 负例：reorg removed=true、topics 长度 !== 4、高位脏字节地址均静默返回 null 绝不崩溃
  assert.equal(decodePositionAdjustedLog({ ...validLog, removed: true }, VAULT_ADDR), null);
  assert.equal(decodePositionAdjustedLog({ ...validLog, topics: validLog.topics.slice(0, 3) }, VAULT_ADDR), null);
  assert.equal(decodePositionAdjustedLog({ ...validLog, topics: [...validLog.topics, padUint(0)] }, VAULT_ADDR), null);
  assert.equal(
    decodePositionAdjustedLog(
      {
        ...validLog,
        topics: [
          MORPHO_LOOP_POSITION_ADJUSTED_TOPIC,
          `0x000000000000000000000001${OP_ADDR.slice(2)}`,
          padUint(1),
          padAddr(FLASH_LOOP_CONTRACTS.paraswapV62),
        ],
      },
      VAULT_ADDR,
    ),
    null,
  );
  assert.equal(decodePositionAdjustedLog({ address: OWNER_ADDR, topics: [MORPHO_LOOP_POSITION_ADJUSTED_TOPIC] }, VAULT_ADDR), null);

  // 11 项护栏边界：支持高净值 apyUSD，强验 emergencyLtvBps 200bps 滞回带、emergencyMinSellPrice <= minSellPrice、uint128/uint96 上界与 < lltv
  const highPriceOk = validateFlashLoopGuardConfig({
    ...g,
    maxBuyPrice: 180_000_000n,
    minSellPrice: 220_000_000n,
    emergencyMinSellPrice: 150_000_000n,
    maxLtvBps: 8300,
    emergencyLtvBps: 8500,
    maxBribeWei: 5n * 10n ** 16n,
  });
  assert.equal(highPriceOk.maxLtvBps, 8300);
  assert.equal(highPriceOk.emergencyLtvBps, 8500);
  // 当 emergencyMinSellPrice == minSellPrice 时允许 emergencyLtvBps == 0 且 maxLtvBps 可贴近 lltv - 1
  const equalEmergencyOk = validateFlashLoopGuardConfig({
    ...g,
    emergencyMinSellPrice: g.minSellPrice,
    maxLtvBps: 8599,
    emergencyLtvBps: 0,
  });
  assert.equal(equalEmergencyOk.emergencyLtvBps, 0);
  assert.equal(equalEmergencyOk.maxLtvBps, 8599);
  assert.throws(() => validateFlashLoopGuardConfig({ ...g, maxLtvBps: 8600 }), /LLTV/);
  // emergencyMinSellPrice < minSellPrice 时，滞回带 < 200 bps 或 emergencyLtvBps >= LLTV 均拒绝（P0 防 12s 刷血）
  assert.throws(() => validateFlashLoopGuardConfig({ ...g, maxLtvBps: 8000, emergencyLtvBps: 8199 }), /200 bps/);
  assert.throws(() => validateFlashLoopGuardConfig({ ...g, maxLtvBps: 8000, emergencyLtvBps: 8600 }), /LLTV/);
  assert.throws(() => validateFlashLoopGuardConfig({ ...g, emergencyMinSellPrice: g.minSellPrice, maxLtvBps: 6800, emergencyLtvBps: 6799 }), /不得低于 maxLtvBps/);
  assert.throws(() => validateFlashLoopGuardConfig({ ...g, maxBuyPrice: 0n }), /maxBuyPrice/);
  assert.throws(() => validateFlashLoopGuardConfig({ ...g, emergencyMinSellPrice: 0n }), /emergencyMinSellPrice/);
  assert.throws(
    () => validateFlashLoopGuardConfig({ ...g, minSellPrice: 105_000_000n, emergencyMinSellPrice: 106_000_000n }),
    /emergencyMinSellPrice/,
  );
  assert.throws(() => validateFlashLoopGuardConfig({ ...g, maxDebtIncreasePerTx: 1n << 128n }), /maxDebtIncreasePerTx/);
  assert.throws(() => validateFlashLoopGuardConfig({ ...g, maxBribeWei: 1n << 96n }), /maxBribeWei/);
  assert.throws(
    () => validateFlashLoopGuardConfig({ ...g, allowOperatorDeLoop: true, maxBuyPrice: 105_000_000n, minSellPrice: 105_000_000n }),
    /严格高于/,
  );
  assert.doesNotThrow(() =>
    validateFlashLoopGuardConfig({
      ...g,
      allowOperatorDeLoop: false,
      maxBuyPrice: 110_000_000n,
      minSellPrice: 105_000_000n,
      emergencyMinSellPrice: 80_000_000n,
      maxLtvBps: 6800,
      emergencyLtvBps: 7500,
    }));
});

test('前端本地意图编码、P0-1 路由器白名单解码、逐字节防篡改校验、profile.json 解析与钱包节点 { from: owner } 独立复核', async () => {
  // 1) profile.json 解析与安全拦截（拒绝私钥/助记词/错误 contractType/错误 marketId）
  const goodProfile = JSON.stringify({
    schemaVersion: 1,
    contractType: 'MorphoLoopVault',
    chainId: 1,
    vaultAddress: VAULT_ADDR,
    expectedCodeHash: MOCK_CODE_HASH,
    owner: OWNER_ADDR,
    operator: OP_ADDR,
    morpho: APYX_CONTRACTS.morphoBlue,
    marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId,
    marketParams: {
      loanToken: APYX_CONTRACTS.usdc,
      collateralToken: APYX_CONTRACTS.apyUsd,
      oracle: FLASH_LOOP_CONTRACTS.morphoApyUsdcOracle,
      irm: FLASH_LOOP_CONTRACTS.morphoApyUsdcIrm,
      lltv: MORPHO_APY_USDC_LLTV_18.toString(),
    },
  });
  const parsed = parseFlashLoopProfileJson(goodProfile);
  assert.equal(parsed.ok, true);
  assert.equal(parseFlashLoopProfileJson(JSON.stringify({ ...JSON.parse(goodProfile), privateKey: '0x11' })).ok, false);
  assert.equal(parseFlashLoopProfileJson(JSON.stringify({ ...JSON.parse(goodProfile), contractType: 'CowSignerVault' })).ok, false);
  assert.equal(parseFlashLoopProfileJson(JSON.stringify({ ...JSON.parse(goodProfile), marketId: '0x' + '11'.repeat(32) })).ok, false);

  // P0-1 规范平仓路由 calldata（Curve Router NG 2-hop apyUSD -> apxUSD -> USDC，收款人=VAULT_ADDR）
  const validCurveCloseRouterData = encodeCurveRouterNgExchangeCall({
    route: [
      APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc,
      ZERO_ADDR, ZERO_ADDR, ZERO_ADDR, ZERO_ADDR, ZERO_ADDR, ZERO_ADDR,
    ],
    swapParams: [
      [0, 1, 1, 10, 2],
      [0, 1, 1, 10, 2],
      [0, 0, 0, 0, 0],
      [0, 0, 0, 0, 0],
      [0, 0, 0, 0, 0],
    ],
    amountIn: 500n * 10n ** 18n,
    minDy: 600_000_000n,
    pools: [ZERO_ADDR, ZERO_ADDR, ZERO_ADDR, ZERO_ADDR, ZERO_ADDR],
    receiver: VAULT_ADDR,
  });

  // 同步验证 P0-1 本地解码器对 Curve Router NG 与 PoolSwapAdapter 均精确通过，且拒绝错误收款人与脏字节
  const curveInspect = inspectOwnerDeLoopRouterData({
    router: FLASH_LOOP_CONTRACTS.curveRouterNg,
    routerData: validCurveCloseRouterData,
    vaultAddress: VAULT_ADDR,
    collateralToken: APYX_CONTRACTS.apyUsd,
    loanToken: APYX_CONTRACTS.usdc,
  });
  assert.equal(curveInspect.ok, true);
  if (curveInspect.ok) {
    assert.equal(curveInspect.decoded.routerKind, 'curve_ng');
    assert.equal(curveInspect.decoded.beneficiary, VAULT_ADDR);
  }
  const badReceiverData = encodeCurveRouterNgExchangeCall({
    route: [
      APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc,
      ZERO_ADDR, ZERO_ADDR, ZERO_ADDR, ZERO_ADDR, ZERO_ADDR, ZERO_ADDR,
    ],
    swapParams: [
      [0, 1, 1, 10, 2],
      [0, 1, 1, 10, 2],
      [0, 0, 0, 0, 0],
      [0, 0, 0, 0, 0],
      [0, 0, 0, 0, 0],
    ],
    amountIn: 500n * 10n ** 18n,
    minDy: 600_000_000n,
    pools: [ZERO_ADDR, ZERO_ADDR, ZERO_ADDR, ZERO_ADDR, ZERO_ADDR],
    receiver: OWNER_ADDR, // 非金库地址！
  });
  assert.equal(
    inspectOwnerDeLoopRouterData({
      router: FLASH_LOOP_CONTRACTS.curveRouterNg,
      routerData: badReceiverData,
      vaultAddress: VAULT_ADDR,
      collateralToken: APYX_CONTRACTS.apyUsd,
      loanToken: APYX_CONTRACTS.usdc,
    }).ok,
    false,
  );
  const validAdapterCloseData = encodePoolSwapAdapterSwapCall({
    tokenIn: APYX_CONTRACTS.apyUsd,
    tokenOut: APYX_CONTRACTS.usdc,
    amountIn: 500n * 10n ** 18n,
    minAmountOut: 600_000_000n,
    steps: [
      {
        kind: 1 as const,
        pool: APYX_CONTRACTS.curveApyApx,
        tokenIn: APYX_CONTRACTS.apyUsd,
        tokenOut: APYX_CONTRACTS.apxUsd,
        i: 0,
        j: 1,
        minOut: 0n,
      },
      {
        kind: 1 as const,
        pool: APYX_CONTRACTS.curveApxUsdc,
        tokenIn: APYX_CONTRACTS.apxUsd,
        tokenOut: APYX_CONTRACTS.usdc,
        i: 0,
        j: 1,
        minOut: 600_000_000n,
      },
    ],
  });
  const adapterInspect = inspectOwnerDeLoopRouterData({
    router: ADAPTER_ADDR,
    routerData: validAdapterCloseData,
    vaultAddress: VAULT_ADDR,
    collateralToken: APYX_CONTRACTS.apyUsd,
    loanToken: APYX_CONTRACTS.usdc,
    adapterAddress: ADAPTER_ADDR,
  });
  assert.equal(adapterInspect.ok, true);
  if (adapterInspect.ok) {
    assert.equal(adapterInspect.decoded.routerKind, 'pool_adapter');
    assert.equal(adapterInspect.decoded.beneficiary, VAULT_ADDR);
  }
  // 占位脏字节立即拒绝
  assert.equal(
    inspectOwnerDeLoopRouterData({
      router: FLASH_LOOP_CONTRACTS.pendleV4,
      routerData: '0xa373cf1a11223344',
      vaultAddress: VAULT_ADDR,
      collateralToken: APYX_CONTRACTS.apyUsd,
      loanToken: APYX_CONTRACTS.usdc,
    }).ok,
    false,
  );

  // 2) 全部 20 项 v2 Owner 意图：前端本地编码与后端 buildFlashLoopOwnerCalldata 逐字节完全一致
  const baseDraft: FlashLoopOwnerCalldataDraft = {
    action: 'setGuardConfig',
    vaultAddress: VAULT_ADDR,
    newOperator: ZERO_ADDR,
    newOwner: NEW_OWNER_ADDR,
    depositUsdcAmount: '2500',
    depositApxAmount: '2500',
    expectedEquityBudget: '20000',
    newEquityBudget: '50000',
    addEquityBudgetDelta: '10000',
    routerAddress: FLASH_LOOP_CONTRACTS.curveRouterNg,
    routerAllowed: true,
    repayAssetsUsdc: '1000',
    repayShares: '500000000000',
    repayBy: 'assets',
    allowZeroRepay: false,
    withdrawCollateralApy: '500',
    withdrawAllCollateral: false,
    minUsdcOut: '600',
    routerData: validCurveCloseRouterData,
    deadlineBlock: '25000120',
    tokenAddress: APYX_CONTRACTS.usdc,
    to: OWNER_ADDR,
    amountRaw: '100000000',
    amountWei: '100000000000000000',
    marketLoanToken: APYX_CONTRACTS.usdc,
    marketCollateralToken: APYX_CONTRACTS.apyUsd,
    marketOracle: FLASH_LOOP_CONTRACTS.morphoApyUsdcOracle,
    marketIrm: FLASH_LOOP_CONTRACTS.morphoApyUsdcIrm,
    marketLltv: MORPHO_APY_USDC_LLTV_18.toString(),
    guard: DEFAULT_FLASH_LOOP_GUARD_DRAFT,
  };
  assert.equal(FLASH_LOOP_OWNER_ACTIONS.length, 20);
  for (const item of FLASH_LOOP_OWNER_ACTIONS) {
    const req = buildFlashLoopOwnerCalldataRequest({ ...baseDraft, action: item.id });
    assert.equal(req.ok, true, `action=${item.id} 应通过前端校验：${req.ok ? '' : req.error}`);
    if (req.ok) {
      const local = encodeFlashLoopVaultIntent(req.body);
      const remote = buildFlashLoopOwnerCalldata(req.body, { vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR });
      assert.equal(verifyFlashLoopVaultIntent(local, remote).data, local.data, `action=${item.id} 本地与后端逐字节一致`);
      // 篡改单字节立刻拦截
      assert.throws(
        () => verifyFlashLoopVaultIntent(local, { ...remote, data: `${remote.data}00` }),
        /不一致/,
      );
    }
  }

  // 3) 钱包节点独立复核：{ from: pin.owner } 隐私门禁、eth_getCode 代码指纹核验、ownerDeLoop 白名单 + 本地模拟复核
  const rawState = encodeMockV2State();
  const rawPos = MORPHO_LOOP_IFACE.encodeFunctionResult('getPositionState', [
    1_000n * 10n ** 18n, 500_000_000_000n, 500_000_000n,
    1_050_000_000_000_000_000_000_000n, 4761n, 18060n,
    8_000_000_000n, 0n, 250_000_000_000n,
  ]);
  const rawSimOk = AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [500_000_000n, 620_000_000n]);
  const seenFroms: string[] = [];
  let routerAllowedFlag = true;
  const makeProvider = (codeHex: string): Eip1193Provider => ({
    async request({ method, params = [] }) {
      const p = params as unknown[];
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_getBlockByNumber') {
        return { number: '0x17d7840', timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}` };
      }
      if (method === 'eth_getCode') return codeHex;
      if (method === 'eth_call') {
        const call = p[0] as { from?: string; data?: string };
        seenFroms.push((call.from ?? '').toLowerCase());
        if (call.from?.toLowerCase() !== OWNER_ADDR) throw new Error('NotAuthorized');
        const data = (call.data ?? '').toLowerCase();
        if (data.startsWith(encodeGetStateCall())) return rawState;
        if (data.startsWith(encodeGetPositionStateCall())) return rawPos;
        if (data.startsWith(encodeIsRouterAllowedCall(FLASH_LOOP_CONTRACTS.curveRouterNg).slice(0, 10))) {
          return AbiCoder.defaultAbiCoder().encode(['bool'], [routerAllowedFlag]);
        }
        return rawSimOk;
      }
      throw new Error(`unexpected ${method}`);
    },
  });

  const pin = {
    vaultAddress: VAULT_ADDR,
    owner: OWNER_ADDR,
    operator: OP_ADDR,
    expectedCodeHash: MOCK_CODE_HASH,
    marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase(),
  };

  const verified = await verifyFlashLoopWalletVault(
    makeProvider(MOCK_CODE),
    pin,
    { action: 'depositUsdc', vaultAddress: VAULT_ADDR, amount: '100' },
    null,
  );
  assert.equal(verified.onchainOwner, OWNER_ADDR);
  assert.equal(verified.onchainRemainingEquityBudget, 100_000_000_000n);
  assert.ok(seenFroms.every(f => f === OWNER_ADDR), '钱包节点须携带 from=pin.owner');

  // ownerDeLoop 全链路通过（白名单 + P0-1 本地解码 + eth_call 模拟收回复核）
  const verifiedDeLoop = await verifyFlashLoopWalletVault(
    makeProvider(MOCK_CODE),
    pin,
    {
      action: 'ownerDeLoop',
      vaultAddress: VAULT_ADDR,
      repayShares: '500000000000',
      withdrawCollateral: (500n * 10n ** 18n).toString(),
      minLoanOut: '600000000',
      router: FLASH_LOOP_CONTRACTS.curveRouterNg,
      routerData: validCurveCloseRouterData,
      deadlineBlock: '25000120',
    },
    null,
  );
  assert.equal(verifiedDeLoop.deLoopSimulation?.decodedRoute.routerKind, 'curve_ng');
  assert.equal(verifiedDeLoop.deLoopSimulation?.loanFromSwap, 620_000_000n);

  // 篡改字节码立即拒绝
  await assert.rejects(
    () => verifyFlashLoopWalletVault(makeProvider('0x609960005260206000f3'), pin, { action: 'pause', vaultAddress: VAULT_ADDR }, null),
    /expectedCodeHash 不一致/,
  );

  // ownerDeLoop 目标路由器未入白名单时立即拒绝
  routerAllowedFlag = false;
  await assert.rejects(
    () => verifyFlashLoopWalletVault(
      makeProvider(MOCK_CODE),
      pin,
      {
        action: 'ownerDeLoop',
        vaultAddress: VAULT_ADDR,
        repayShares: '500000000000',
        withdrawCollateral: (500n * 10n ** 18n).toString(),
        minLoanOut: '600000000',
        router: FLASH_LOOP_CONTRACTS.curveRouterNg,
        routerData: validCurveCloseRouterData,
        deadlineBlock: '25000120',
      },
      null,
    ),
    /尚未加入金库白名单/,
  );

  assert.equal(keccak256(MOCK_CODE).toLowerCase(), MOCK_CODE_HASH);
});

test('R3 Round-1 & v2 回归 [P2 #5 / P2-1 / P2-12 / P3 #7-#8]：verifyFlashLoopWalletVault 失败分支、profile.json 防护上限、guardConfig 别名冲突与 P2-12 互斥金额字段拒收', async () => {
  // 1) Backend P2-1: 同时传 maxBuyPrice 与 maxBuyPriceRaw 拒收；setGuardConfig / setMarket 缺省 guardConfig 拒收
  assert.throws(
    () => parseFlashLoopGuardConfigInput({ maxBuyPrice: '102000000', maxBuyPriceRaw: '102000000' }),
    /不能同时传入/,
  );
  assert.throws(
    () => buildFlashLoopOwnerCalldata({ action: 'setGuardConfig', vaultAddress: VAULT_ADDR }),
    /必须显式提供 guardConfig/,
  );
  assert.throws(
    () => buildFlashLoopOwnerCalldata({
      action: 'setMarket',
      vaultAddress: VAULT_ADDR,
      marketParams: {
        loanToken: APYX_MORPHO_MARKET_PARAMS.loanToken,
        collateralToken: APYX_MORPHO_MARKET_PARAMS.collateralToken,
        oracle: APYX_MORPHO_MARKET_PARAMS.oracle,
        irm: APYX_MORPHO_MARKET_PARAMS.irm,
        lltv: APYX_MORPHO_MARKET_PARAMS.lltv.toString(),
      },
    }),
    /必须显式提供 guardConfig/,
  );

  // 1b) Backend P2-12: ownerDeLoop 与 ownerWithdrawCollateral 拒收互斥同义金额字段
  assert.throws(
    () => buildFlashLoopOwnerCalldata({
      action: 'ownerDeLoop',
      vaultAddress: VAULT_ADDR,
      repayShares: '0',
      withdrawCollateral: '1000000000000000000',
      withdrawCollateralApy: '1000000000000000000',
      minLoanOut: '1000000',
      router: FLASH_LOOP_CONTRACTS.curveRouterNg,
      routerData: '0xc872a3c511223344',
      deadlineBlock: '25000120',
    }),
    /同义金额字段/,
  );
  assert.throws(
    () => buildFlashLoopOwnerCalldata({
      action: 'ownerWithdrawCollateral',
      vaultAddress: VAULT_ADDR,
      to: OWNER_ADDR,
      withdrawAll: true,
      amount: '10',
    }),
    /互斥金额字段/,
  );

  // 2) P3 #8: withdrawToken 对未知代币传十进制 amount 拒收（须传 amountRaw）
  const unknownToken = '0x7777777777777777777777777777777777777777';
  assert.throws(
    () => encodeFlashLoopVaultIntent({
      action: 'withdrawToken',
      vaultAddress: VAULT_ADDR,
      tokenAddress: unknownToken,
      to: OWNER_ADDR,
      amount: '10',
    }),
    /amountRaw/,
  );

  // 3) parseFlashLoopProfileJson 边界：超 64 KB、嵌套 >16 层、市场参数错配、冷热同址冲突
  assert.equal(parseFlashLoopProfileJson('{"pad":"' + 'a'.repeat(66_000) + '"}').ok, false);
  assert.equal(parseFlashLoopProfileJson('{"a":'.repeat(20) + '1' + '}'.repeat(20)).ok, false);
  const badMarketProfile = parseFlashLoopProfileJson(JSON.stringify({
    schemaVersion: 1,
    contractType: 'MorphoLoopVault',
    chainId: 1,
    vaultAddress: VAULT_ADDR,
    owner: OWNER_ADDR,
    operator: OP_ADDR,
    runtimeCodeHash: MOCK_CODE_HASH,
    marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId,
    marketParams: {
      loanToken: '0x0000000000000000000000000000000000000099',
      collateralToken: APYX_CONTRACTS.apyUsd,
      oracle: APYX_MORPHO_MARKET_PARAMS.oracle,
      irm: APYX_MORPHO_MARKET_PARAMS.irm,
      lltv: APYX_MORPHO_MARKET_PARAMS.lltv.toString(),
    },
  }));
  assert.equal(badMarketProfile.ok, false);

  const sameOwnerOpProfile = parseFlashLoopProfileJson(JSON.stringify({
    schemaVersion: 1,
    contractType: 'MorphoLoopVault',
    chainId: 1,
    vaultAddress: VAULT_ADDR,
    owner: OWNER_ADDR,
    operator: OWNER_ADDR,
    runtimeCodeHash: MOCK_CODE_HASH,
    marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId,
  }));
  assert.equal(sameOwnerOpProfile.ok, false);

  // 4) verifyFlashLoopWalletVault 失败路径全覆盖
  const CUSTOM_CODE = '0x600760005260206000f3';
  const pin = {
    vaultAddress: VAULT_ADDR,
    owner: OWNER_ADDR,
    operator: OP_ADDR,
    expectedCodeHash: computeRuntimeCodeHash(CUSTOM_CODE),
    marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase(),
  };
  const makeCustomProvider = (opts: {
    chainId?: string;
    tsOffsetSec?: number;
    pendingOwner?: string;
    paused?: boolean;
    lltv?: bigint;
  } = {}): Eip1193Provider => ({
    async request({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> {
      if (method === 'eth_chainId') return opts.chainId ?? '0x1';
      if (method === 'eth_getBlockByNumber') {
        const sec = Math.floor(Date.now() / 1000) + (opts.tsOffsetSec ?? 0);
        return { number: '0x17d7840', timestamp: `0x${sec.toString(16)}` };
      }
      if (method === 'eth_getCode') return CUSTOM_CODE;
      if (method === 'eth_call') {
        const callObj = (params?.[0] ?? {}) as { data?: string };
        const data = (callObj.data ?? '').toLowerCase();
        if (data === encodeGetStateCall().toLowerCase()) {
          return encodeMockV2State({
            pendingOwner: opts.pendingOwner,
            paused: opts.paused,
            lltv: opts.lltv,
          });
        }
      }
      throw new Error(`unexpected ${method}`);
    },
  });

  // 非主网 chainId
  await assert.rejects(
    () => verifyFlashLoopWalletVault(makeCustomProvider({ chainId: '0xaa36a7' }), pin, { action: 'pause', vaultAddress: VAULT_ADDR }, null),
    /以太坊主网/,
  );
  // 陈旧区块头（滞后 >120s）
  await assert.rejects(
    () => verifyFlashLoopWalletVault(makeCustomProvider({ tsOffsetSec: -180 }), pin, { action: 'depositUsdc', vaultAddress: VAULT_ADDR, amount: '10' }, null),
    /过旧或超前/,
  );
  // 错误 lltv
  await assert.rejects(
    () => verifyFlashLoopWalletVault(makeCustomProvider({ lltv: 915_000_000_000_000_000n }), pin, { action: 'pause', vaultAddress: VAULT_ADDR }, null),
    /市场参数/,
  );
  // paused 拦截 depositUsdc
  await assert.rejects(
    () => verifyFlashLoopWalletVault(makeCustomProvider({ paused: true }), pin, { action: 'depositUsdc', vaultAddress: VAULT_ADDR, amount: '10' }, null),
    /已锁定/,
  );
  // pendingOwner 非零拦截正向操作
  await assert.rejects(
    () => verifyFlashLoopWalletVault(
      makeCustomProvider({ pendingOwner: '0x6666666666666666666666666666666666666666' }),
      pin,
      { action: 'depositUsdc', vaultAddress: VAULT_ADDR, amount: '10' },
      null,
    ),
    /所有权移交状态/,
  );
  // acceptOwnership 零 pendingOwner 拒签
  await assert.rejects(
    () => verifyFlashLoopWalletVault(makeCustomProvider(), pin, { action: 'acceptOwnership', vaultAddress: VAULT_ADDR }, null),
    /待接收的新 Owner/,
  );
  // P3 #7: ownerDeLoop 非法路由器地址 fail-closed 抛错（绝不跳过白名单检查）
  await assert.rejects(
    () => verifyFlashLoopWalletVault(
      makeCustomProvider(),
      pin,
      {
        action: 'ownerDeLoop',
        vaultAddress: VAULT_ADDR,
        repayShares: '0',
        withdrawCollateral: '1000000000000000000',
        minLoanOut: '1000000',
        router: 'not-an-address',
        routerData: '0xc872a3c511223344',
        deadlineBlock: '25000120',
      },
      null,
    ),
    /目标路由器地址格式/,
  );
});

test('R3 回归 [P1-7 / P3-1]：18d apyusd-apxusd 护栏默认缩放与描述格式化、setMarket 自动推导 loanToken 精度及 Curve Router NG 跳数断言', () => {
  // 1) P3-1：encodeCurveRouterNgExchangeCall 强制 route.length === swapParams.length * 2 + 1 且 pools.length <= 5
  const ok1Hop = encodeCurveRouterNgExchangeCall({
    route: [APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apyUsd],
    swapParams: [[1, 0, 1, 10, 2]],
    amountIn: 100n * 10n ** 18n,
    minDy: 90n * 10n ** 18n,
    receiver: VAULT_ADDR,
  });
  assert.ok(ok1Hop.startsWith('0xc872a3c5'));

  assert.throws(
    () => encodeCurveRouterNgExchangeCall({
      route: [APYX_CONTRACTS.usdc, APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apyUsd],
      swapParams: [[1, 0, 1, 10, 2]], // 5 !== 1 * 2 + 1
      amountIn: 1_000_000n,
      minDy: 1n,
      receiver: VAULT_ADDR,
    }),
    /route\.length === swapParams\.length \* 2 \+ 1/,
  );
  assert.throws(
    () => encodeCurveRouterNgExchangeCall({
      route: [APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apyUsd],
      swapParams: [[1, 0, 1, 10, 2], [0, 0, 9, 0, 0]], // 3 !== 2 * 2 + 1
      amountIn: 10n ** 18n,
      minDy: 1n,
      receiver: VAULT_ADDR,
    }),
    /route\.length === swapParams\.length \* 2 \+ 1/,
  );
  assert.throws(
    () => encodeCurveRouterNgExchangeCall({
      route: [APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apyUsd],
      swapParams: [[1, 0, 1, 10, 2]],
      pools: [ZERO_ADDR, ZERO_ADDR, ZERO_ADDR, ZERO_ADDR, ZERO_ADDR, ZERO_ADDR],
      amountIn: 10n ** 18n,
      minDy: 1n,
      receiver: VAULT_ADDR,
    }),
    /pools 长度不能超过 5/,
  );

  // 2) P1-7：parseFlashLoopGuardConfigInput 按 loanDecimals 缩放缺省债务/本金上限默认值
  const d18 = parseFlashLoopGuardConfigInput({}, MORPHO_APY_USDC_LLTV_18, 18);
  assert.equal(d18.maxBuyPrice, 126_000_000n);
  assert.equal(d18.minSellPrice, 128_000_000n);
  assert.equal(d18.emergencyMinSellPrice, 100_000_000n);
  assert.equal(d18.maxTotalDebt, 50_000n * 10n ** 18n);
  assert.equal(d18.maxDebtIncreasePerTx, 25_000n * 10n ** 18n);
  assert.equal(d18.maxEquityPerTx, 20_000n * 10n ** 18n);
  assert.equal(d18.maxEquityTopUpPerTx, 2_000n * 10n ** 18n);
  assert.equal(d18.maxBribeWei, 0n);

  // 按市场默认静态护栏：apyusd-apxusd 使用 1.43/1.44/1.15 并自动缩放 18d 负债上限
  const mUsdc = defaultFlashLoopGuardConfigForMarket('apyusd-usdc');
  assert.equal(mUsdc.maxBuyPrice, 126_000_000n);
  assert.equal(mUsdc.minSellPrice, 128_000_000n);
  assert.equal(mUsdc.emergencyMinSellPrice, 100_000_000n);
  assert.equal(mUsdc.maxTotalDebt, 50_000n * 1_000_000n);
  const mApx = defaultFlashLoopGuardConfigForMarket('apyusd-apxusd');
  assert.equal(mApx.maxBuyPrice, 143_000_000n);
  assert.equal(mApx.minSellPrice, 144_000_000n);
  assert.equal(mApx.emergencyMinSellPrice, 115_000_000n);
  assert.equal(mApx.maxTotalDebt, 50_000n * 10n ** 18n);
  assert.ok(mApx.minSellPrice > mApx.maxBuyPrice && mApx.emergencyMinSellPrice <= mApx.minSellPrice);

  // 部分字段缺省时，maxDebtIncreasePerTx 随 18d maxTotalDebt 正确夹紧而非回退到 6d 常量
  const partial18 = parseFlashLoopGuardConfigInput(
    { maxTotalDebt: (10_000n * 10n ** 18n).toString() },
    MORPHO_APY_USDC_LLTV_18,
    18,
  );
  assert.equal(partial18.maxTotalDebt, 10_000n * 10n ** 18n);
  assert.equal(partial18.maxDebtIncreasePerTx, 10_000n * 10n ** 18n);
  assert.equal(partial18.maxEquityPerTx, 20_000n * 10n ** 18n);
  assert.equal(partial18.maxEquityTopUpPerTx, 2_000n * 10n ** 18n);

  assert.throws(() => parseFlashLoopGuardConfigInput({}, MORPHO_APY_USDC_LLTV_18, -1), /loanDecimals/);
  assert.throws(() => parseFlashLoopGuardConfigInput({}, MORPHO_APY_USDC_LLTV_18, 1.5), /loanDecimals/);

  // 3) P1-7：buildFlashLoopOwnerCalldata setGuardConfig（18d apxUSD vs 默认 6d USDC）
  const guard18 = buildFlashLoopOwnerCalldata(
    { action: 'setGuardConfig', vaultAddress: VAULT_ADDR, guardConfig: {} },
    { vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR, marketLltv: MORPHO_APY_USDC_LLTV_18, loanDecimals: 18, loanSymbol: 'apxUSD' },
  );
  const [decodedGuard18] = MORPHO_LOOP_IFACE.decodeFunctionData('setGuardConfig', guard18.data);
  assert.equal(BigInt(decodedGuard18[5]), 50_000n * 10n ** 18n);
  assert.equal(BigInt(decodedGuard18[6]), 25_000n * 10n ** 18n);
  assert.equal(BigInt(decodedGuard18[7]), 20_000n * 10n ** 18n);
  assert.equal(BigInt(decodedGuard18[8]), 2_000n * 10n ** 18n);
  assert.ok(guard18.description.includes('总债 ≤ 50000 apxUSD'), guard18.description);
  assert.ok(guard18.description.includes('单笔债增 ≤ 25000 apxUSD'), guard18.description);
  assert.ok(guard18.description.includes('单笔本金 ≤ 20000 apxUSD'), guard18.description);
  assert.ok(guard18.description.includes('补债顶 ≤ 2000 apxUSD'), guard18.description);
  assert.equal(guard18.description.includes('USDC'), false);

  const guardDefault6 = buildFlashLoopOwnerCalldata(
    { action: 'setGuardConfig', vaultAddress: VAULT_ADDR, guardConfig: {} },
    { vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR },
  );
  const [decodedGuard6] = MORPHO_LOOP_IFACE.decodeFunctionData('setGuardConfig', guardDefault6.data);
  assert.equal(BigInt(decodedGuard6[5]), 50_000n * 1_000_000n);
  assert.ok(guardDefault6.description.includes('总债 ≤ 50000 USDC'), guardDefault6.description);

  // 4) P1-7：buildFlashLoopOwnerCalldata setMarket 按目标 mp.loanToken 自动推导 18/'apxUSD' vs 6/'USDC'（覆盖旧市场 context）
  const setMarketToApx = buildFlashLoopOwnerCalldata(
    {
      action: 'setMarket',
      vaultAddress: VAULT_ADDR,
      marketParams: {
        loanToken: APYX_MORPHO_APY_APX_MARKET_PARAMS.loanToken,
        collateralToken: APYX_MORPHO_APY_APX_MARKET_PARAMS.collateralToken,
        oracle: APYX_MORPHO_APY_APX_MARKET_PARAMS.oracle,
        irm: APYX_MORPHO_APY_APX_MARKET_PARAMS.irm,
        lltv: APYX_MORPHO_APY_APX_MARKET_PARAMS.lltv.toString(),
      },
      guardConfig: {},
    },
    // 旧金库上下文为 6d USDC，切换至 18d apxUSD 市场时必须按目标 mp.loanToken 自动推导
    { vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR, loanDecimals: 6, loanSymbol: 'USDC' },
  );
  const [, decodedMarketGuard18] = MORPHO_LOOP_IFACE.decodeFunctionData('setMarket', setMarketToApx.data);
  assert.equal(BigInt(decodedMarketGuard18[5]), 50_000n * 10n ** 18n);
  assert.equal(BigInt(decodedMarketGuard18[6]), 25_000n * 10n ** 18n);
  assert.equal(BigInt(decodedMarketGuard18[7]), 20_000n * 10n ** 18n);
  assert.equal(BigInt(decodedMarketGuard18[8]), 2_000n * 10n ** 18n);
  assert.ok(setMarketToApx.description.includes('apxUSD/18d'), setMarketToApx.description);
  assert.ok(setMarketToApx.description.includes('总债 ≤ 50000 apxUSD'), setMarketToApx.description);
  assert.equal(setMarketToApx.description.includes('USDC'), false);

  const setMarketToUsdc = buildFlashLoopOwnerCalldata(
    {
      action: 'setMarket',
      vaultAddress: VAULT_ADDR,
      marketParams: {
        loanToken: APYX_MORPHO_MARKET_PARAMS.loanToken,
        collateralToken: APYX_MORPHO_MARKET_PARAMS.collateralToken,
        oracle: APYX_MORPHO_MARKET_PARAMS.oracle,
        irm: APYX_MORPHO_MARKET_PARAMS.irm,
        lltv: APYX_MORPHO_MARKET_PARAMS.lltv.toString(),
      },
      guardConfig: {},
    },
    // 旧金库上下文为 18d apxUSD，切换回 6d USDC 市场时必须按目标 mp.loanToken 自动推导
    { vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR, loanDecimals: 18, loanSymbol: 'apxUSD' },
  );
  const [, decodedMarketGuard6] = MORPHO_LOOP_IFACE.decodeFunctionData('setMarket', setMarketToUsdc.data);
  assert.equal(BigInt(decodedMarketGuard6[5]), 50_000n * 1_000_000n);
  assert.equal(BigInt(decodedMarketGuard6[6]), 25_000n * 1_000_000n);
  assert.ok(setMarketToUsdc.description.includes('USDC/6d'), setMarketToUsdc.description);
  assert.ok(setMarketToUsdc.description.includes('总债 ≤ 50000 USDC'), setMarketToUsdc.description);
  assert.equal(setMarketToUsdc.description.includes('apxUSD'), false);

  // 5) P1-7：buildFlashLoopOwnerCalldata ownerRepay 按真实 loanDecimals / loanSymbol 格式化
  const repayApx = buildFlashLoopOwnerCalldata(
    { action: 'ownerRepay', vaultAddress: VAULT_ADDR, assets: (1_234n * 10n ** 18n + 5n * 10n ** 17n).toString() },
    { vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR, loanDecimals: 18, loanSymbol: 'apxUSD' },
  );
  assert.ok(repayApx.description.includes('1234.5 apxUSD'), repayApx.description);
  assert.equal(repayApx.description.includes('USDC'), false);

  const repayUsdcDefault = buildFlashLoopOwnerCalldata(
    { action: 'ownerRepay', vaultAddress: VAULT_ADDR, assets: '1234500000' },
    { vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR },
  );
  assert.ok(repayUsdcDefault.description.includes('1234.5 USDC'), repayUsdcDefault.description);
});
