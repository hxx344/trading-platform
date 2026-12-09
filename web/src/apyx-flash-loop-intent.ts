// 通用无特征 MorphoLoopVault 前端本地意图编码、路由器 calldata 本地白名单解码、载荷逐字节核验与独立节点复核（零业务字节码、零合约名特征）。
import { AbiCoder, Interface } from 'ethers/abi';
import { keccak256 } from 'ethers/crypto';
import { computeAddress } from 'ethers/transaction';
import { formatUnits, parseUnits } from 'ethers/utils';
import { APYX_CONTRACTS, APYX_DECIMALS, vaultHeadIsCurrent } from '../../src/apyx/contracts.ts';
import type { FlashLoopOwnerCalldataReply, SerializedFlashLoopGuardConfig } from '../../src/apyx/flash-loop-wallet.ts';
import { normalizedApyxAddress, sameApyxAddress } from './apyx-address.ts';
import {
  CURVE_ROUTER_NG_ADDRESS,
  evaluateOwnerDeLoopOracleFloor,
  findFlashLoopMarketById,
  FLASH_LOOP_CONTRACTS,
  isZeroEthAddress,
  MORPHO_APY_USDC_LLTV_18,
  OWNER_DELOOP_CRITICAL_FLOOR_RATIO_BPS,
  OWNER_DELOOP_SAFE_FLOOR_RATIO_BPS,
  resolveKnownEscapeRouterLabel,
  shortHex,
  type FlashLoopVaultIntent,
  type OwnerDeLoopOracleReference,
} from './apyx-flash-loop-form.ts';

export {
  evaluateOwnerDeLoopOracleFloor,
  OWNER_DELOOP_CRITICAL_FLOOR_RATIO_BPS,
  OWNER_DELOOP_SAFE_FLOOR_RATIO_BPS,
  type OwnerDeLoopOracleReference,
};
import {
  hasPinnedPoolSwapAdapter,
  isFlashLoopRecoveryIntent,
  sameFlAddress,
  type FlashLoopVaultBinding,
} from './apyx-flash-loop-binding.ts';
import {
  assertStrictAbiWords,
  VaultIntentMismatchError,
  type StrictAbiWordType,
} from './apyx-vault-intent.ts';
import { normalizeChainIdHex, type Eip1193Provider } from './eth-browser-wallet.ts';

const UINT128_MAX = (1n << 128n) - 1n;
const UINT256_MAX = (1n << 256n) - 1n;

const MORPHO_LOOP_VAULT_ABI = [
  'function setGuardConfig((uint256 maxBuyPrice, uint256 minSellPrice, uint256 emergencyMinSellPrice, uint16 maxLtvBps, uint16 emergencyLtvBps, uint256 maxTotalDebt, uint256 maxDebtIncreasePerTx, uint256 maxEquityPerTx, uint256 maxEquityTopUpPerTx, uint256 maxBribeWei, bool allowOperatorDeLoop) newConfig)',
  'function setRemainingEquityBudget(uint256 expectedBudget, uint256 newBudget)',
  'function addEquityBudget(uint256 delta)',
  'function setRouter(address router, bool allowed)',
  'function setMarket((address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) newMarket, (uint256 maxBuyPrice, uint256 minSellPrice, uint256 emergencyMinSellPrice, uint16 maxLtvBps, uint16 emergencyLtvBps, uint256 maxTotalDebt, uint256 maxDebtIncreasePerTx, uint256 maxEquityPerTx, uint256 maxEquityTopUpPerTx, uint256 maxBribeWei, bool allowOperatorDeLoop) newGuard)',
  'function setOperator(address newOperator)',
  'function pause()',
  'function unpause()',
  'function emergencyPause()',
  'function ownerDeLoop(uint256 repayShares, uint256 withdrawCollateral, uint256 minLoanOut, address router, bytes routerData, uint256 deadlineBlock) returns (uint256 repayAssets, uint256 loanFromSwap)',
  'function ownerRepay(uint256 assets, uint256 shares) returns (uint256, uint256)',
  'function ownerWithdrawCollateral(uint256 assets, address to)',
  'function withdrawToken(address token, address to, uint256 amount)',
  'function rescueERC20(address token, address to)',
  'function withdrawETH(address to, uint256 amount)',
  'function transferOwnership(address newOwner)',
  'function acceptOwnership()',
  'function cancelOwnershipTransfer()',
  'function isRouterAllowed(address router) view returns (bool)',
  'function getState() view returns (address owner, address pendingOwner, address operator, bool paused, address morpho, bytes32 marketId, address loanToken, address collateralToken, uint8 loanDecimals, uint8 collateralDecimals, uint256 lltv, uint256 maxBuyPrice, uint256 minSellPrice, uint256 emergencyMinSellPrice, uint16 maxLtvBps, uint16 emergencyLtvBps, uint256 maxTotalDebt, uint256 maxDebtIncreasePerTx, uint256 maxEquityPerTx, uint256 maxEquityTopUpPerTx, uint256 remainingEquityBudget, uint256 maxBribeWei, bool allowOperatorDeLoop)',
  'function getPositionState() view returns (uint256 collateral, uint256 borrowShares, uint256 debt, uint256 oraclePrice, uint256 ltvBps, uint256 healthFactor1e4, uint256 loanBalance, uint256 collateralBalance, uint256 morphoAvailableLoan)',
] as const;

const loopVaultIface = new Interface(MORPHO_LOOP_VAULT_ABI);
const erc20Iface = new Interface(['function transfer(address,uint256)']);
const defaultAbiCoder = AbiCoder.defaultAbiCoder();

/** MorphoLoopVault v2 getState() 精确 23 个固定 32 字节字（736 字节）。 */
const FL_GET_STATE_WORD_TYPES: readonly StrictAbiWordType[] = [
  'address', // 0 owner
  'address', // 1 pendingOwner
  'address', // 2 operator
  'bool',    // 3 paused
  'address', // 4 morpho
  'bytes32', // 5 marketId
  'address', // 6 loanToken
  'address', // 7 collateralToken
  'uint8',   // 8 loanDecimals
  'uint8',   // 9 collateralDecimals
  'uint256', // 10 lltv
  'uint256', // 11 maxBuyPrice
  'uint256', // 12 minSellPrice
  'uint256', // 13 emergencyMinSellPrice
  'uint16',  // 14 maxLtvBps
  'uint16',  // 15 emergencyLtvBps
  'uint256', // 16 maxTotalDebt
  'uint256', // 17 maxDebtIncreasePerTx
  'uint256', // 18 maxEquityPerTx
  'uint256', // 19 maxEquityTopUpPerTx
  'uint256', // 20 remainingEquityBudget
  'uint256', // 21 maxBribeWei
  'bool',    // 22 allowOperatorDeLoop
];

const FL_GET_POSITION_WORD_TYPES: readonly StrictAbiWordType[] = [
  'uint256', // 0 collateral
  'uint256', // 1 borrowShares
  'uint256', // 2 debt
  'uint256', // 3 oraclePrice
  'uint256', // 4 ltvBps
  'uint256', // 5 healthFactor1e4
  'uint256', // 6 loanBalance
  'uint256', // 7 collateralBalance
  'uint256', // 8 morphoAvailableLoan
];

// ---- P0-1：冷钱包 ownerDeLoop 路由器 calldata 本地白名单解码与收款人/零分账强校验 ----

// ParaSwap V6.2：仅放行显式暴露 srcToken / destToken / beneficiary / partnerAndFee / permit 的 4 个函数；
// 明确排除 swapExactAmountInOnBalancerV2（其代币地址藏于不透明 bytes data 中且含高位混合标志位，无法安全本地核对）。
const PARASWAP_V62_IFACE = new Interface([
  'function swapExactAmountIn(address executor, (address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) swapData, uint256 partnerAndFee, bytes permit, bytes executorData)',
  'function swapExactAmountInOnCurveV1((uint256 curveData, uint256 curveAssets, address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) curveV1Data, uint256 partnerAndFee, bytes permit)',
  'function swapExactAmountInOnCurveV2((uint256 curveData, uint256 i, uint256 j, address poolAddress, address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) curveV2Data, uint256 partnerAndFee, bytes permit)',
  'function swapExactAmountInOnUniswapV3((address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary, bytes pools) uniData, uint256 partnerAndFee, bytes permit)',
]);

/** 以太坊主网 Pendle 官方 PendleSwap 合约白名单（P0-1：严禁 calldata 传入任意攻击者 pendleSwap 地址）。 */
export const PENDLE_OFFICIAL_SWAP_ADDRESSES: ReadonlySet<string> = new Set([
  '0x633120f8a18e074b66280e92373e8c6b03953e06', // PendleSwap V3/V4 (Ethereum Mainnet)
  '0xd1101d3b549a0c8922c62939c722457054a97d72', // PendleSwap V2 (Ethereum Mainnet)
]);

const PENDLE_V4_IFACE = new Interface([
  'function swapTokenToToken(address receiver, uint256 minTokenOut, (address tokenIn, uint256 netTokenIn, address tokenMintSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) input, (address tokenOut, uint256 minTokenOut, address tokenRedeemSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) output)',
  'function swapTokenToTokenViaSy(address receiver, address SY, (address tokenIn, uint256 netTokenIn, address tokenMintSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) input, (address tokenOut, uint256 minTokenOut, address tokenRedeemSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) output)',
  'function swapTokensToTokens(address pendleSwap, (address tokenIn, address tokenOut, uint256 minOut, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData)[] swaps, uint256[] netSwaps)',
]);

const CURVE_ROUTER_NG_IFACE = new Interface([
  'function exchange(address[11] _route, uint256[5][5] _swap_params, uint256 _amount, uint256 _expected, address[5] _pools, address _receiver)',
  'function exchange(address[11] _route, uint256[5][5] _swap_params, uint256 _amount, uint256 _expected, address[5] _pools)',
  'function exchange(address[11] _route, uint256[5][5] _swap_params, uint256 _amount, uint256 _expected)',
]);

const POOL_SWAP_ADAPTER_IFACE = new Interface([
  'function swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut, (uint8 kind, address pool, address tokenIn, address tokenOut, int128 i, int128 j, uint256 minOut)[] steps)',
  'function swapSplit(address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut, (uint256 amountIn, (uint8 kind, address pool, address tokenIn, address tokenOut, int128 i, int128 j, uint256 minOut)[] steps)[] branches)',
]);

/**
 * 以太坊主网 Apyx 循环贷已知中间流动性池 / ERC-4626 合约白名单（P1 #7）：
 * - Curve Router NG、PoolSwapAdapter 与 ParaSwap CurveV2 显式暴露中间池时必须命中此白名单；
 * - 任何未知中间池或未解码的不透明执行器一律拒签或明确标注「未证明」，严禁误报「分账/费率=0」。
 */
export const OWNER_DELOOP_KNOWN_POOL_LABELS: Readonly<Record<string, string>> = {
  [APYX_CONTRACTS.curveApyApx.toLowerCase()]: 'Curve apyUSD/apxUSD',
  [APYX_CONTRACTS.curveApxUsdc.toLowerCase()]: 'Curve apxUSD/USDC',
  [APYX_CONTRACTS.apyUsd.toLowerCase()]: 'apyUSD(ERC-4626)',
};

export const OWNER_DELOOP_KNOWN_POOLS: ReadonlySet<string> = new Set(
  Object.keys(OWNER_DELOOP_KNOWN_POOL_LABELS),
);

export function resolveKnownOwnerDeLoopPoolLabel(pool: string | null | undefined): string | null {
  if (!pool) return null;
  return OWNER_DELOOP_KNOWN_POOL_LABELS[pool.trim().toLowerCase()] ?? null;
}

export type OwnerDeLoopRouterKind = 'paraswap_v62' | 'pendle_v4' | 'curve_ng' | 'pool_adapter';

export interface DecodedOwnerDeLoopRoute {
  routerKind: OwnerDeLoopRouterKind;
  routerLabel: string;
  routerAddress: string;
  selector: string;
  method: string;
  beneficiary: string;
  /** 仅当路由器 ABI 显式含顶层分账/费率参数（ParaSwap partnerAndFee）且核验为 0 时为 '0'；其余为 null。 */
  partnerFeeRaw: '0' | null;
  /** 是否从解码 calldata 证明了全部中间跳命中主网白名单池且无外部分账/不透明执行器载荷。 */
  zeroFeeSplitProven: boolean;
  /** 全部中间池/跳是否已完整解码并全部命中 OWNER_DELOOP_KNOWN_POOLS 白名单。 */
  intermediateHopsVerified: boolean;
  /** 在 calldata 中解码出的中间池 / 中间合约地址（小写去重）。 */
  intermediatePools: string[];
  /** 解码出但不在主网池白名单内的中间池 / 执行器 / 合约地址（小写去重）。 */
  unknownPools: string[];
  /** 本次本地解码实际已证明的安全属性。 */
  provenChecks: string[];
  /** 本次本地解码无法证明的风险盲区（为空表示全部中间跳已白名单核实）。 */
  unprovenAspects: string[];
  tokenIn: string | null;
  tokenOut: string | null;
  routerAmountInRaw?: string | null;
  routerMinOutRaw: string | null;
  hopDetail: string | null;
  dataHash: string;
  byteLength: number;
  summary: string;
}

export interface InspectOwnerDeLoopRouterInput {
  router: string;
  routerData: string;
  vaultAddress: string;
  collateralToken?: string | null;
  loanToken?: string | null;
  adapterAddress?: string | null;
  /** P1-19：若传入，强校 routerData 编码输入量必须严格等于该值。 */
  expectedAmountInRaw?: bigint | null;
  /** P1-19：若传入，强校 routerData 编码最低产出必须不低于该滑点底线。 */
  expectedMinOutRaw?: bigint | null;
}

function verifyRouterAmountAndMinOut(
  amountIn: bigint,
  minOut: bigint,
  input: InspectOwnerDeLoopRouterInput,
  routerLabel: string,
): string | null {
  if (amountIn <= 0n) {
    return `高危拦截：${routerLabel} calldata 编码输入量须严格大于 0`;
  }
  if (minOut <= 0n) {
    return `高危拦截：${routerLabel} calldata 编码最低产出须严格大于 0（禁止零滑点保护盲签）`;
  }
  if (input.expectedAmountInRaw !== undefined && input.expectedAmountInRaw !== null) {
    if (input.expectedAmountInRaw <= 0n || amountIn !== input.expectedAmountInRaw) {
      return `高危拦截：${routerLabel} calldata 输入量（${amountIn.toString()}）与当前撤押数量（${input.expectedAmountInRaw.toString()}）不一致，已拒绝盲签`;
    }
  }
  if (input.expectedMinOutRaw !== undefined && input.expectedMinOutRaw !== null) {
    if (minOut < input.expectedMinOutRaw) {
      return `高危拦截：${routerLabel} calldata 最低产出（${minOut.toString()}）低于预期滑点底线 minLoanOut（${input.expectedMinOutRaw.toString()}），已拒绝盲签`;
    }
  }
  return null;
}

function checkWhitelistedCurveNgHop(
  hopIdx: number,
  pool: string,
  hopIn: string,
  hopOut: string,
  sp: readonly [bigint, bigint, bigint, bigint, bigint],
  basePool: string,
): string | null {
  const usdc = APYX_CONTRACTS.usdc.toLowerCase();
  const apx = APYX_CONTRACTS.apxUsd.toLowerCase();
  const apy = APYX_CONTRACTS.apyUsd.toLowerCase();
  const poolApxUsdc = APYX_CONTRACTS.curveApxUsdc.toLowerCase();
  const poolApyApx = APYX_CONTRACTS.curveApyApx.toLowerCase();
  const [i, j, swapType, poolType, nCoins] = sp;
  if (!isZeroEthAddress(basePool)) {
    return `高危拦截：Curve Router NG 第 ${hopIdx + 1} 跳要求 _pools 全零，拒绝非零 base pool ${basePool}`;
  }
  if (pool === poolApxUsdc) {
    const validDir = (hopIn === usdc && hopOut === apx && i === 1n && j === 0n)
      || (hopIn === apx && hopOut === usdc && i === 0n && j === 1n);
    if (!validDir || swapType !== 1n || poolType !== 10n || nCoins !== 2n) {
      return `高危拦截：Curve Router NG 第 ${hopIdx + 1} 跳 apxUSD/USDC 池方向或 _swap_params 无效`;
    }
    return null;
  }
  if (pool === poolApyApx) {
    const validDir = (hopIn === apx && hopOut === apy && i === 1n && j === 0n)
      || (hopIn === apy && hopOut === apx && i === 0n && j === 1n);
    if (!validDir || swapType !== 1n || poolType !== 10n || nCoins !== 2n) {
      return `高危拦截：Curve Router NG 第 ${hopIdx + 1} 跳 apyUSD/apxUSD 池方向或 _swap_params 无效`;
    }
    return null;
  }
  if (pool === apy) {
    const validDir = (hopIn === apx && hopOut === apy && i === 0n && j === 0n)
      || (hopIn === apy && hopOut === apx && i === 1n && j === 0n);
    if (!validDir || swapType !== 9n || poolType !== 0n || nCoins !== 0n) {
      return `高危拦截：Curve Router NG 第 ${hopIdx + 1} 跳 apyUSD ERC-4626 _swap_params 参数无效`;
    }
    return null;
  }
  return `高危拦截：Curve Router NG 第 ${hopIdx + 1} 跳中间池 ${pool} 不在主网白名单池清单内（仅允许 Curve apyUSD/apxUSD、Curve apxUSD/USDC、apyUSD ERC-4626），禁止盲签`;
}

function assertCanonicalReencode(iface: Interface, fnName: string, selectorHex: string, args: readonly unknown[], originalLower: string): void {
  const fn = iface.getFunction(selectorHex);
  if (!fn) throw new Error(`未知选择器 ${selectorHex}`);
  const reencoded = iface.encodeFunctionData(fn, args).toLowerCase();
  if (reencoded !== originalLower) {
    throw new Error(`${fnName} calldata 非规范 ABI 编码（存在尾部多余字节、非规范偏移或高位脏位），已拒绝盲签`);
  }
}

function verifyTokenMatch(
  actual: string | null,
  expected: string | null | undefined,
  label: string,
): string | null {
  if (!actual || !expected) return null;
  if (actual.toLowerCase() !== expected.trim().toLowerCase()) {
    return `路由器 ${label}（${actual}）与当前市场代币（${expected.trim().toLowerCase()}）不一致`;
  }
  return null;
}

function verifyTokenPair(
  tokenIn: string | null,
  expectedCollateral: string | null | undefined,
  inLabel: string,
  tokenOut: string | null,
  expectedLoan: string | null | undefined,
  outLabel: string,
): {
  error: string | null;
  inVerified: boolean;
  outVerified: boolean;
  bothVerified: boolean;
  provenTokenLabels: string[];
  summaryTokenTag: string | null;
  unprovenTokenNote: string | null;
} {
  const inErr = verifyTokenMatch(tokenIn, expectedCollateral, inLabel);
  if (inErr) {
    return { error: inErr, inVerified: false, outVerified: false, bothVerified: false, provenTokenLabels: [], summaryTokenTag: null, unprovenTokenNote: null };
  }
  const outErr = verifyTokenMatch(tokenOut, expectedLoan, outLabel);
  if (outErr) {
    return { error: outErr, inVerified: false, outVerified: false, bothVerified: false, provenTokenLabels: [], summaryTokenTag: null, unprovenTokenNote: null };
  }
  const inVerified = Boolean(tokenIn && !isZeroEthAddress(tokenIn) && expectedCollateral && expectedCollateral.trim().length > 0);
  const outVerified = Boolean(tokenOut && !isZeroEthAddress(tokenOut) && expectedLoan && expectedLoan.trim().length > 0);
  const bothVerified = inVerified && outVerified;
  if (bothVerified) {
    return {
      error: null,
      inVerified: true,
      outVerified: true,
      bothVerified: true,
      provenTokenLabels: ['起止代币一致'],
      summaryTokenTag: '起止代币',
      unprovenTokenNote: null,
    };
  }
  const provenTokenLabels: string[] = [];
  if (inVerified) provenTokenLabels.push('输入代币一致');
  if (outVerified) provenTokenLabels.push('输出代币一致');
  const summaryTokenTag = inVerified ? '输入代币' : outVerified ? '输出代币' : null;
  const missingParts = [
    ...(!inVerified ? ['输入代币'] : []),
    ...(!outVerified ? ['输出代币'] : []),
  ];
  return {
    error: null,
    inVerified,
    outVerified,
    bothVerified: false,
    provenTokenLabels,
    summaryTokenTag,
    unprovenTokenNote: `未传入完整市场参考代币，未核对${missingParts.join('与')}`,
  };
}

function formatAdapterStepLabel(step: { kind: bigint | number; pool: string }): string {
  const k = Number(step.kind);
  const tag = k === 1 ? 'Curve(int128)' : k === 2 ? 'Curve(uint256)' : k === 3 ? 'ERC4626.deposit' : k === 4 ? 'ERC4626.redeem' : `kind=${k}`;
  const poolLower = String(step.pool).toLowerCase();
  const known = resolveKnownOwnerDeLoopPoolLabel(poolLower);
  return `${tag}@${known ? `${known}(${shortHex(poolLower, 6, 4)})` : shortHex(poolLower, 6, 4)}`;
}

function validateAdapterSteps(
  steps: readonly { kind: bigint | number; pool: string; tokenIn: string; tokenOut: string; i: bigint | number; j: bigint | number; minOut: bigint }[],
  expectedIn: string,
  expectedOut: string,
): { ok: true; detail: string; pools: string[] } | { ok: false; error: string } {
  if (steps.length < 1 || steps.length > 4) {
    return { ok: false, error: `PoolSwapAdapter steps 跳数（${steps.length}）超出合约允许范围 1..4` };
  }
  const pools: string[] = [];
  for (let idx = 0; idx < steps.length; idx++) {
    const s = steps[idx]!;
    const kind = Number(s.kind);
    if (!Number.isInteger(kind) || kind < 1 || kind > 4) {
      return { ok: false, error: `PoolSwapAdapter 第 ${idx + 1} 跳 kind=${kind} 无效（仅支持 1..4）` };
    }
    const pool = String(s.pool).toLowerCase();
    const sIn = String(s.tokenIn).toLowerCase();
    const sOut = String(s.tokenOut).toLowerCase();
    if (isZeroEthAddress(pool) || isZeroEthAddress(sIn) || isZeroEthAddress(sOut)) {
      return { ok: false, error: `PoolSwapAdapter 第 ${idx + 1} 跳包含零地址` };
    }
    if (!OWNER_DELOOP_KNOWN_POOLS.has(pool)) {
      return {
        ok: false,
        error: `PoolSwapAdapter 第 ${idx + 1} 跳中间池 ${pool} 不在主网白名单池清单内（仅允许 Curve apyUSD/apxUSD、Curve apxUSD/USDC、apyUSD ERC-4626），禁止盲签`,
      };
    }
    if (sIn === sOut) {
      return { ok: false, error: `PoolSwapAdapter 第 ${idx + 1} 跳 tokenIn 与 tokenOut 不能相同` };
    }
    if (kind === 1 || kind === 2) {
      if (BigInt(s.i) < 0n || BigInt(s.j) < 0n || BigInt(s.i) === BigInt(s.j)) {
        return { ok: false, error: `PoolSwapAdapter 第 ${idx + 1} 跳 Curve 币种索引 (i, j) 无效` };
      }
    } else if (kind === 3 || kind === 4) {
      if (BigInt(s.i) !== 0n || BigInt(s.j) !== 0n) {
        return { ok: false, error: `PoolSwapAdapter 第 ${idx + 1} 跳 ERC4626 步骤要求 i=0 且 j=0` };
      }
      if (kind === 3 && pool !== sOut) {
        return { ok: false, error: `PoolSwapAdapter 第 ${idx + 1} 跳 ERC4626 deposit 要求 pool === tokenOut` };
      }
      if (kind === 4 && pool !== sIn) {
        return { ok: false, error: `PoolSwapAdapter 第 ${idx + 1} 跳 ERC4626 redeem 要求 pool === tokenIn` };
      }
    }
    if (idx === 0 && sIn !== expectedIn) {
      return { ok: false, error: 'PoolSwapAdapter 首跳 tokenIn 与顶层 tokenIn 不一致' };
    }
    if (idx > 0 && sIn !== String(steps[idx - 1]!.tokenOut).toLowerCase()) {
      return { ok: false, error: `PoolSwapAdapter 第 ${idx + 1} 跳 tokenIn 与上一跳 tokenOut 断链` };
    }
    if (idx === steps.length - 1 && sOut !== expectedOut) {
      return { ok: false, error: 'PoolSwapAdapter 末跳 tokenOut 与顶层 tokenOut 不一致' };
    }
    pools.push(pool);
  }
  return { ok: true, detail: steps.map(formatAdapterStepLabel).join(' → '), pools };
}

/**
 * 浏览器本地按选择器白名单严格解码 ownerDeLoop 路由器 calldata（P0-1）：
 * - 覆盖 ParaSwap V6.2、Pendle Router V4、Curve Router NG 与无状态通用 PoolSwapAdapter；
 * - 硬校验规范 ABI 重编码无尾脏字、收款人 beneficiary/receiver === vaultAddress、partnerAndFee === 0、无 permit；
 * - 任一未知路由、未知选择器、畸形载荷或收款人/分账异常一律高危拒签。
 */
export function inspectOwnerDeLoopRouterData(
  input: InspectOwnerDeLoopRouterInput,
): { ok: true; decoded: DecodedOwnerDeLoopRoute } | { ok: false; error: string } {
  const routerAddr = normalizedApyxAddress(input.router);
  if (!routerAddr) return { ok: false, error: '路由器地址格式或 EIP-55 校验和无效' };
  const vaultAddr = normalizedApyxAddress(input.vaultAddress);
  if (!vaultAddr) return { ok: false, error: '金库地址格式或 EIP-55 校验和无效' };

  const rawTrim = input.routerData.trim();
  if (!/^0x[0-9a-fA-F]{8,}$/.test(rawTrim) || rawTrim.length % 2 !== 0) {
    return { ok: false, error: 'routerData 不是有效的十六进制 calldata（至少 4 字节）' };
  }
  const dataLower = rawTrim.toLowerCase();
  const selectorHex = dataLower.slice(0, 10);
  const dataHash = keccak256(dataLower).toLowerCase();
  const byteLength = (dataLower.length - 2) / 2;

  const isParaswap = routerAddr === FLASH_LOOP_CONTRACTS.paraswapV62.toLowerCase();
  const isPendle = routerAddr === FLASH_LOOP_CONTRACTS.pendleV4.toLowerCase();
  const isCurveNg = routerAddr === CURVE_ROUTER_NG_ADDRESS.toLowerCase();
  const adapterNorm = input.adapterAddress ? normalizedApyxAddress(input.adapterAddress) : null;
  const isAdapter = Boolean(adapterNorm && routerAddr === adapterNorm);

  if (!isParaswap && !isPendle && !isCurveNg && !isAdapter) {
    return {
      ok: false,
      error: `高危拦截：路由器 ${routerAddr} 不在本地白名单解码器清单（ParaSwap V6.2 / Pendle V4 / Curve Router NG / PoolSwapAdapter），禁止盲签`,
    };
  }

  try {
    if (isParaswap) {
      const parsed = PARASWAP_V62_IFACE.parseTransaction({ data: dataLower });
      if (!parsed) {
        return { ok: false, error: `高危拦截：ParaSwap V6.2 未知或非白名单选择器 ${selectorHex}，禁止盲签` };
      }
      assertCanonicalReencode(PARASWAP_V62_IFACE, parsed.name, selectorHex, parsed.args, dataLower);
      const partnerAndFee = BigInt(parsed.args.partnerAndFee);
      if (partnerAndFee !== 0n) {
        return { ok: false, error: `高危拦截：ParaSwap calldata 携带非零 partnerAndFee（0x${partnerAndFee.toString(16)}），禁止分账/抽佣盲签` };
      }
      const permitHex = String(parsed.args.permit).toLowerCase();
      if (permitHex !== '0x') {
        return { ok: false, error: '高危拦截：ParaSwap calldata 包含非空 permit 载荷，已拒绝' };
      }

      const sData = (parsed.args.swapData ?? parsed.args.curveV1Data ?? parsed.args.curveV2Data ?? parsed.args.uniData) as {
        srcToken: string;
        destToken: string;
        fromAmount: bigint;
        toAmount: bigint;
        beneficiary: string;
      };
      const beneficiary = String(sData.beneficiary).toLowerCase();
      const tokenIn = String(sData.srcToken).toLowerCase();
      const tokenOut = String(sData.destToken).toLowerCase();
      const fromAmount = BigInt(sData.fromAmount);
      const toAmount = BigInt(sData.toAmount);
      const routerAmountInRaw = fromAmount.toString();
      const routerMinOutRaw = toAmount.toString();

      if (beneficiary !== vaultAddr) {
        return {
          ok: false,
          error: `高危拦截：ParaSwap 收款人 beneficiary（${beneficiary}）不等于本机固定金库地址（${vaultAddr}），疑似诱导盗币！`,
        };
      }
      const tokenCheck = verifyTokenPair(tokenIn, input.collateralToken, 'srcToken', tokenOut, input.loanToken, 'destToken');
      if (tokenCheck.error) return { ok: false, error: `高危拦截：${tokenCheck.error}` };
      const amtErr = verifyRouterAmountAndMinOut(fromAmount, toAmount, input, 'ParaSwap V6.2');
      if (amtErr) return { ok: false, error: amtErr };

      let intermediatePools: string[] = [];
      const unknownPools: string[] = [];
      let intermediateHopsVerified = false;
      let zeroFeeSplitProven = false;
      const provenChecks = [
        `收款人=金库(${shortHex(beneficiary, 6, 4)})`,
        ...tokenCheck.provenTokenLabels,
        '顶层 partnerAndFee=0',
        '无 permit',
      ];
      let unprovenAspects: string[] = tokenCheck.unprovenTokenNote ? [tokenCheck.unprovenTokenNote] : [];
      let hopDetail: string | null = null;

      if (parsed.name === 'swapExactAmountInOnCurveV2') {
        const poolAddr = String((parsed.args.curveV2Data as { poolAddress: string }).poolAddress).toLowerCase();
        const poolLabel = resolveKnownOwnerDeLoopPoolLabel(poolAddr);
        if (!poolLabel) {
          return {
            ok: false,
            error: `高危拦截：ParaSwap CurveV2 目标池 ${poolAddr} 不在主网白名单池清单内（仅允许 Curve apyUSD/apxUSD、Curve apxUSD/USDC、apyUSD ERC-4626），禁止盲签`,
          };
        }
        intermediatePools = [poolAddr];
        intermediateHopsVerified = true;
        zeroFeeSplitProven = true;
        provenChecks.push(`单跳白名单池=${poolLabel}`);
        hopDetail = `pool=${poolLabel}(${shortHex(poolAddr, 6, 4)})`;
      } else if (parsed.name === 'swapExactAmountIn') {
        const executor = String(parsed.args.executor).toLowerCase();
        if (!OWNER_DELOOP_KNOWN_POOLS.has(executor)) {
          return {
            ok: false,
            error: `高危拦截：ParaSwap swapExactAmountIn 执行器 executor（${executor}）不在主网白名单内且 executorData 不透明，默认拒签（请改用 Curve Router NG / PoolSwapAdapter / CurveV2 白名单池）`,
          };
        }
        intermediatePools = [executor];
        hopDetail = `白名单执行器 executor=${shortHex(executor, 6, 4)}（executorData 不透明）`;
        unprovenAspects = [
          ...unprovenAspects,
          `未证明执行器内部载荷（executor=${shortHex(executor, 6, 4)}，executorData 不透明），仅靠链上 minLoanOut 兜底`,
        ];
      } else if (parsed.name === 'swapExactAmountInOnCurveV1') {
        return {
          ok: false,
          error: '高危拦截：ParaSwap swapExactAmountInOnCurveV1 未解码打包目标池地址与中间跳，默认拒签（请改用 Curve Router NG / PoolSwapAdapter / CurveV2 白名单池）',
        };
      } else {
        return {
          ok: false,
          error: '高危拦截：ParaSwap swapExactAmountInOnUniswapV3 未解码目标池白名单，默认拒签（请改用 Curve Router NG / PoolSwapAdapter / CurveV2 白名单池）',
        };
      }

      const psProvenSummary = [
        `收款人=金库(${shortHex(beneficiary, 6, 4)})`,
        ...(tokenCheck.summaryTokenTag ? [tokenCheck.summaryTokenTag] : []),
        ...(zeroFeeSplitProven && intermediateHopsVerified ? ['白名单池', '顶层 partnerAndFee=0（仅池原生费率）'] : ['顶层 partnerAndFee=0']),
      ].join('、');
      const summary = zeroFeeSplitProven && intermediateHopsVerified
        ? [
          `ParaSwap V6.2 · ${parsed.name}`,
          `已证：${psProvenSummary}`,
          ...(tokenCheck.unprovenTokenNote ? [`未证：${tokenCheck.unprovenTokenNote}`] : []),
          ...(hopDetail ? [hopDetail] : []),
          `keccak256=${shortHex(dataHash, 10, 6)} (${byteLength}B)`,
        ].join(' · ')
        : [
          `ParaSwap V6.2 · ${parsed.name}`,
          `已证：${psProvenSummary}`,
          `未证：中间跳与内部费率${hopDetail ? `（${hopDetail}）` : '（中间池未核验）'}`,
          `keccak256=${shortHex(dataHash, 10, 6)} (${byteLength}B)`,
        ].join(' · ');
      return {
        ok: true,
        decoded: {
          routerKind: 'paraswap_v62',
          routerLabel: 'ParaSwap V6.2',
          routerAddress: routerAddr,
          selector: selectorHex,
          method: parsed.name,
          beneficiary,
          partnerFeeRaw: '0',
          zeroFeeSplitProven,
          intermediateHopsVerified,
          intermediatePools,
          unknownPools,
          provenChecks,
          unprovenAspects,
          tokenIn,
          tokenOut,
          routerAmountInRaw,
          routerMinOutRaw,
          hopDetail,
          dataHash,
          byteLength,
          summary,
        },
      };
    }

    if (isPendle) {
      const parsed = PENDLE_V4_IFACE.parseTransaction({ data: dataLower });
      if (!parsed) {
        return { ok: false, error: `高危拦截：Pendle V4 未知或非白名单选择器 ${selectorHex}（禁止 redeemSyToToken/callAndReflect/multicall 等盲签）` };
      }
      assertCanonicalReencode(PENDLE_V4_IFACE, parsed.name, selectorHex, parsed.args, dataLower);

      const verifyPendleSwapData = (
        pendleSwapRaw: string,
        swapData: { swapType: bigint; extRouter: string; extCalldata: string },
        label: string,
        requireNonZeroPendleSwap = false,
      ): string | null => {
        const pSwap = String(pendleSwapRaw).toLowerCase();
        const swapType = Number(swapData.swapType);
        const extRouter = String(swapData.extRouter).toLowerCase();
        const extCalldata = String(swapData.extCalldata).toLowerCase();
        if (!Number.isInteger(swapType) || swapType < 0 || swapType > 5) {
          return `高危拦截：Pendle ${label}.swapData.swapType=${String(swapData.swapType)} 超出有效范围`;
        }
        const isZeroPSwap = isZeroEthAddress(pSwap);
        const isOfficialPSwap = PENDLE_OFFICIAL_SWAP_ADDRESSES.has(pSwap);
        if (requireNonZeroPendleSwap ? !isOfficialPSwap : (!isZeroPSwap && !isOfficialPSwap)) {
          return `高危拦截：Pendle ${label} pendleSwap（${pSwap}）不在官方白名单内，疑似诱导调用恶意合约！`;
        }
        // P0-1：swapType !== 0 会将外部聚合器不透明 extCalldata 透传至 extRouter（可隐含抽佣/改收款人），绝不可标为「分账/费率=0」放行
        if (swapType !== 0) {
          return `高危拦截：Pendle V4 ${label}.swapData.swapType=${swapType} 嵌套了外部聚合器不透明 extCalldata（extRouter=${extRouter}），无法在浏览器本地证明零抽佣与收款人安全，禁止冷钱包盲签（请改用 Curve Router NG / PoolSwapAdapter 或直连 ParaSwap V6.2）`;
        }
        if (!isZeroEthAddress(extRouter) || extCalldata !== '0x') {
          return `高危拦截：Pendle V4 ${label} 在 swapType=0 下仍携带非空 extRouter/extCalldata，已拒绝盲签`;
        }
        return null;
      };

      let beneficiary = vaultAddr;
      let tokenIn: string | null = null;
      let tokenOut: string | null = null;
      let amountIn = 0n;
      let minOut = 0n;
      let hopDetail: string | null = null;
      let syRaw: string | null = null;

      if (parsed.name === 'swapTokensToTokens') {
        const swaps = parsed.args.swaps as readonly {
          tokenIn: string;
          tokenOut: string;
          minOut: bigint;
          swapData: { swapType: bigint; extRouter: string; extCalldata: string };
        }[];
        const netSwaps = parsed.args.netSwaps as readonly bigint[];
        // P0-1：swapTokensToTokens 的 swaps[] 是并行批量数组而非串联跳，严格限定 swaps.length === 1 防多条目走私抵押品
        if (!Array.isArray(swaps) || swaps.length !== 1 || netSwaps.length !== 1) {
          return { ok: false, error: '高危拦截：Pendle swapTokensToTokens 仅允许单条兑换（swaps.length === 1），禁止多条并行批量盲签' };
        }
        amountIn = BigInt(netSwaps[0]!);
        if (amountIn <= 0n) {
          return { ok: false, error: '高危拦截：Pendle swapTokensToTokens netSwaps[0] 须严格大于 0' };
        }
        const swapErr = verifyPendleSwapData(String(parsed.args.pendleSwap), swaps[0]!.swapData, 'swaps[0]', true);
        if (swapErr) return { ok: false, error: swapErr };
        tokenIn = String(swaps[0]!.tokenIn).toLowerCase();
        tokenOut = String(swaps[0]!.tokenOut).toLowerCase();
        minOut = BigInt(swaps[0]!.minOut);
        hopDetail = `pendleSwap=${shortHex(String(parsed.args.pendleSwap).toLowerCase(), 6, 4)} · 直兑 (swapType=0, 收款=msg.sender)`;
      } else {
        beneficiary = String(parsed.args.receiver).toLowerCase();
        if (beneficiary !== vaultAddr) {
          return {
            ok: false,
            error: `高危拦截：Pendle V4 收款人 receiver（${beneficiary}）不等于本机固定金库地址（${vaultAddr}），疑似诱导盗币！`,
          };
        }
        const inp = parsed.args.input as {
          tokenIn: string;
          netTokenIn: bigint;
          tokenMintSy: string;
          pendleSwap: string;
          swapData: { swapType: bigint; extRouter: string; extCalldata: string };
        };
        const output = parsed.args.output as {
          tokenOut: string;
          minTokenOut: bigint;
          tokenRedeemSy: string;
          pendleSwap: string;
          swapData: { swapType: bigint; extRouter: string; extCalldata: string };
        };
        amountIn = BigInt(inp.netTokenIn);
        if (amountIn <= 0n) {
          return { ok: false, error: `高危拦截：Pendle V4 ${parsed.name} 的 input.netTokenIn 须严格大于 0` };
        }
        const inSwapErr = verifyPendleSwapData(inp.pendleSwap, inp.swapData, 'input', false);
        if (inSwapErr) return { ok: false, error: inSwapErr };
        const outSwapErr = verifyPendleSwapData(output.pendleSwap, output.swapData, 'output', false);
        if (outSwapErr) return { ok: false, error: outSwapErr };
        tokenIn = String(inp.tokenIn).toLowerCase();
        tokenOut = String(output.tokenOut).toLowerCase();
        const tokenMintSy = String(inp.tokenMintSy).toLowerCase();
        const tokenRedeemSy = String(output.tokenRedeemSy).toLowerCase();
        if (isZeroEthAddress(tokenMintSy) || tokenMintSy !== tokenIn) {
          return { ok: false, error: `高危拦截：Pendle V4 ${parsed.name} 在 swapType=0 下要求 input.tokenMintSy（${tokenMintSy}）等于 tokenIn（${tokenIn}）` };
        }
        if (isZeroEthAddress(tokenRedeemSy) || tokenRedeemSy !== tokenOut) {
          return { ok: false, error: `高危拦截：Pendle V4 ${parsed.name} 在 swapType=0 下要求 output.tokenRedeemSy（${tokenRedeemSy}）等于 tokenOut（${tokenOut}）` };
        }
        const outMinOut = BigInt(output.minTokenOut);
        if (parsed.name === 'swapTokenToToken') {
          const topMinOut = BigInt(parsed.args.minTokenOut);
          minOut = topMinOut < outMinOut ? topMinOut : outMinOut;
        } else {
          minOut = outMinOut;
          syRaw = parsed.args.SY ? String(parsed.args.SY).toLowerCase() : null;
          if (!syRaw || isZeroEthAddress(syRaw)) {
            return { ok: false, error: '高危拦截：Pendle V4 swapTokenToTokenViaSy 的 SY 地址为零地址' };
          }
          if (!OWNER_DELOOP_KNOWN_POOLS.has(syRaw)) {
            return {
              ok: false,
              error: `高危拦截：Pendle V4 swapTokenToTokenViaSy 的 SY（${syRaw}）不在主网白名单池清单内，默认拒签`,
            };
          }
        }
        const syPart = syRaw ? ` · SY=${shortHex(syRaw, 6, 4)}` : '';
        hopDetail = `pendleSwap=${shortHex(String(output.pendleSwap).toLowerCase(), 6, 4)}${syPart} · swapType=0(零外部聚合器)`;
      }

      const tokenCheck = verifyTokenPair(
        tokenIn,
        input.collateralToken,
        'tokenIn',
        tokenOut,
        input.loanToken,
        'tokenOut',
      );
      if (tokenCheck.error) return { ok: false, error: `高危拦截：${tokenCheck.error}` };
      const amtErr = verifyRouterAmountAndMinOut(amountIn, minOut, input, 'Pendle V4');
      if (amtErr) return { ok: false, error: amtErr };

      const pendleIntermediatePools: string[] = syRaw ? [syRaw] : [];
      const provenChecks = [
        `收款人=金库(${shortHex(beneficiary, 6, 4)})`,
        ...tokenCheck.provenTokenLabels,
        '官方 pendleSwap 白名单',
        'swapType=0(无外部聚合器载荷)',
        ...(syRaw ? [`白名单 SY=${resolveKnownOwnerDeLoopPoolLabel(syRaw) ?? shortHex(syRaw, 6, 4)}`] : []),
      ];
      const unprovenAspects = [
        ...(tokenCheck.unprovenTokenNote ? [tokenCheck.unprovenTokenNote] : []),
        '未证明 Pendle 内部路由跳与协议内部费率，仅靠链上 minLoanOut 兜底',
      ];
      const pdProvenSummary = [
        `收款人=金库(${shortHex(beneficiary, 6, 4)})`,
        ...(tokenCheck.summaryTokenTag ? [tokenCheck.summaryTokenTag] : []),
        '官方 pendleSwap',
        'swapType=0',
      ].join('、');
      const summary = [
        `Pendle V4 · ${parsed.name}`,
        `已证：${pdProvenSummary}`,
        '未证：内部路由跳与协议费率',
        ...(hopDetail ? [hopDetail] : []),
        `keccak256=${shortHex(dataHash, 10, 6)} (${byteLength}B)`,
      ].join(' · ');
      return {
        ok: true,
        decoded: {
          routerKind: 'pendle_v4',
          routerLabel: 'Pendle Router V4',
          routerAddress: routerAddr,
          selector: selectorHex,
          method: parsed.name,
          beneficiary,
          partnerFeeRaw: null,
          zeroFeeSplitProven: false,
          intermediateHopsVerified: false,
          intermediatePools: pendleIntermediatePools,
          unknownPools: [],
          provenChecks,
          unprovenAspects,
          tokenIn,
          tokenOut,
          routerAmountInRaw: amountIn.toString(),
          routerMinOutRaw: minOut.toString(),
          hopDetail,
          dataHash,
          byteLength,
          summary,
        },
      };
    }

    if (isCurveNg) {
      const parsed = CURVE_ROUTER_NG_IFACE.parseTransaction({ data: dataLower });
      if (!parsed) {
        return { ok: false, error: `高危拦截：Curve Router NG 未知选择器 ${selectorHex}，禁止盲签` };
      }
      assertCanonicalReencode(CURVE_ROUTER_NG_IFACE, parsed.name, selectorHex, parsed.args, dataLower);

      const route = (parsed.args._route as readonly string[]).map(a => String(a).toLowerCase());
      const swapParamsRaw = parsed.args._swap_params as readonly (readonly bigint[])[];
      const basePools = parsed.args.length >= 5 && Array.isArray(parsed.args._pools)
        ? (parsed.args._pools as readonly string[]).map(a => String(a).toLowerCase())
        : Array.from({ length: 5 }, () => '0x0000000000000000000000000000000000000000');
      const receiverArg = parsed.args.length >= 6 ? String(parsed.args._receiver).toLowerCase() : vaultAddr;
      if (receiverArg !== vaultAddr) {
        return {
          ok: false,
          error: `高危拦截：Curve Router NG 收款人 _receiver（${receiverArg}）不等于本机固定金库地址（${vaultAddr}），疑似诱导盗币！`,
        };
      }
      if (isZeroEthAddress(route[0])) {
        return { ok: false, error: '高危拦截：Curve Router NG _route[0] 为零地址' };
      }
      let hops = 0;
      let lastToken = route[0]!;
      const poolLabels: string[] = [];
      const intermediatePoolSet = new Set<string>();
      let ended = false;
      for (let k = 0; k < 5; k++) {
        const pool = route[2 * k + 1]!;
        const nextToken = route[2 * k + 2]!;
        const spRow = swapParamsRaw[k]!;
        const sp: [bigint, bigint, bigint, bigint, bigint] = [
          BigInt(spRow[0]!),
          BigInt(spRow[1]!),
          BigInt(spRow[2]!),
          BigInt(spRow[3]!),
          BigInt(spRow[4]!),
        ];
        const basePool = basePools[k]!;
        if (isZeroEthAddress(pool) && isZeroEthAddress(nextToken)) {
          if (sp.some(v => v !== 0n) || !isZeroEthAddress(basePool)) {
            return { ok: false, error: `高危拦截：Curve Router NG 第 ${k + 1} 空跳残留非零 _swap_params 或 _pools` };
          }
          ended = true;
          continue;
        }
        if (ended || isZeroEthAddress(pool) || isZeroEthAddress(nextToken)) {
          return { ok: false, error: `高危拦截：Curve Router NG _route 第 ${k + 1} 跳格式不连续或存在空洞` };
        }
        const hopErr = checkWhitelistedCurveNgHop(k, pool, lastToken, nextToken, sp, basePool);
        if (hopErr) return { ok: false, error: hopErr };
        const knownPoolLabel = resolveKnownOwnerDeLoopPoolLabel(pool)!;
        hops += 1;
        intermediatePoolSet.add(pool);
        poolLabels.push(`${knownPoolLabel}(${shortHex(pool, 6, 4)})`);
        lastToken = nextToken;
      }
      if (hops === 0) {
        return { ok: false, error: '高危拦截：Curve Router NG _route 至少须包含 1 跳池路径' };
      }
      const tokenIn = route[0]!;
      const tokenOut = lastToken;
      const tokenCheck = verifyTokenPair(tokenIn, input.collateralToken, '_route[0]', tokenOut, input.loanToken, '_route 输出代币');
      if (tokenCheck.error) return { ok: false, error: `高危拦截：${tokenCheck.error}` };

      const amountIn = BigInt(parsed.args._amount);
      const minDy = BigInt(parsed.args._expected);
      const amtErr = verifyRouterAmountAndMinOut(amountIn, minDy, input, 'Curve Router NG');
      if (amtErr) return { ok: false, error: amtErr };
      const routerMinOutRaw = minDy.toString();
      const hopDetail = `${hops} 跳白名单池 (${poolLabels.join(' → ')})`;
      const provenChecks = [
        `收款人=金库(${shortHex(receiverArg, 6, 4)})`,
        ...tokenCheck.provenTokenLabels,
        '全部中间池与 _swap_params 命中主网白名单',
        '无路由器分账（仅池原生费率）',
      ];
      const unprovenAspects = tokenCheck.unprovenTokenNote ? [tokenCheck.unprovenTokenNote] : [];
      const curveProvenSummary = [
        `收款人=金库(${shortHex(receiverArg, 6, 4)})`,
        ...(tokenCheck.summaryTokenTag ? [tokenCheck.summaryTokenTag] : []),
        '全跳白名单池',
        '无路由器分账（仅池原生费率）',
      ].join('、');
      const summary = [
        `Curve Router NG · exchange(${parsed.args.length}参)`,
        `已证：${curveProvenSummary}`,
        ...(tokenCheck.unprovenTokenNote ? [`未证：${tokenCheck.unprovenTokenNote}`] : []),
        hopDetail,
        `keccak256=${shortHex(dataHash, 10, 6)} (${byteLength}B)`,
      ].join(' · ');
      return {
        ok: true,
        decoded: {
          routerKind: 'curve_ng',
          routerLabel: 'Curve Router NG',
          routerAddress: routerAddr,
          selector: selectorHex,
          method: `exchange(${parsed.args.length})`,
          beneficiary: receiverArg,
          partnerFeeRaw: null,
          zeroFeeSplitProven: true,
          intermediateHopsVerified: true,
          intermediatePools: Array.from(intermediatePoolSet),
          unknownPools: [],
          provenChecks,
          unprovenAspects,
          tokenIn,
          tokenOut,
          routerAmountInRaw: amountIn.toString(),
          routerMinOutRaw,
          hopDetail,
          dataHash,
          byteLength,
          summary,
        },
      };
    }

    // 无状态通用 PoolSwapAdapter（链上无 recipient 参数，100% 强制归还 msg.sender 且零分账）
    const parsed = POOL_SWAP_ADAPTER_IFACE.parseTransaction({ data: dataLower });
    if (!parsed) {
      return { ok: false, error: `高危拦截：PoolSwapAdapter 未知选择器 ${selectorHex}（仅允许 swap 0xca644cbb / swapSplit 0x096deee6）` };
    }
    assertCanonicalReencode(POOL_SWAP_ADAPTER_IFACE, parsed.name, selectorHex, parsed.args, dataLower);

    const tokenIn = String(parsed.args.tokenIn).toLowerCase();
    const tokenOut = String(parsed.args.tokenOut).toLowerCase();
    const amountIn = BigInt(parsed.args.amountIn);
    const minAmountOut = BigInt(parsed.args.minAmountOut);
    if (isZeroEthAddress(tokenIn) || isZeroEthAddress(tokenOut) || tokenIn === tokenOut || amountIn <= 0n) {
      return { ok: false, error: '高危拦截：PoolSwapAdapter tokenIn/tokenOut/amountIn 参数无效' };
    }
    const tokenCheck = verifyTokenPair(tokenIn, input.collateralToken, 'tokenIn', tokenOut, input.loanToken, 'tokenOut');
    if (tokenCheck.error) return { ok: false, error: `高危拦截：${tokenCheck.error}` };
    const amtErr = verifyRouterAmountAndMinOut(amountIn, minAmountOut, input, 'PoolSwapAdapter');
    if (amtErr) return { ok: false, error: amtErr };

    let hopDetail: string;
    const adapterPoolSet = new Set<string>();
    if (parsed.name === 'swap') {
      const checked = validateAdapterSteps(parsed.args.steps, tokenIn, tokenOut);
      if (!checked.ok) return { ok: false, error: `高危拦截：${checked.error}` };
      for (const p of checked.pools) adapterPoolSet.add(p);
      hopDetail = checked.detail;
    } else {
      const branches = parsed.args.branches as readonly {
        amountIn: bigint;
        steps: readonly { kind: bigint; pool: string; tokenIn: string; tokenOut: string; i: bigint; j: bigint; minOut: bigint }[];
      }[];
      if (!Array.isArray(branches) || branches.length < 1 || branches.length > 4) {
        return { ok: false, error: '高危拦截：PoolSwapAdapter swapSplit 分支数须在 1..4 之间' };
      }
      let sumIn = 0n;
      const parts: string[] = [];
      for (let b = 0; b < branches.length; b++) {
        const br = branches[b]!;
        if (BigInt(br.amountIn) <= 0n) {
          return { ok: false, error: `高危拦截：PoolSwapAdapter 第 ${b + 1} 分支 amountIn 须大于 0` };
        }
        sumIn += BigInt(br.amountIn);
        const checked = validateAdapterSteps(br.steps, tokenIn, tokenOut);
        if (!checked.ok) return { ok: false, error: `高危拦截：分支 #${b + 1} ${checked.error}` };
        for (const p of checked.pools) adapterPoolSet.add(p);
        parts.push(`[#${b + 1}: ${checked.detail}]`);
      }
      if (sumIn !== amountIn) {
        return { ok: false, error: '高危拦截：PoolSwapAdapter swapSplit 分支输入之和不等于顶层 amountIn' };
      }
      hopDetail = parts.join(' + ');
    }

    const provenChecks = [
      `收款人=链上硬锁金库(${shortHex(vaultAddr, 6, 4)})`,
      ...tokenCheck.provenTokenLabels,
      '全部中间池命中主网白名单',
      '无外部分账（仅池原生费率）',
    ];
    const unprovenAspects = tokenCheck.unprovenTokenNote ? [tokenCheck.unprovenTokenNote] : [];
    const adapterProvenSummary = [
      `收款人=链上硬锁金库(${shortHex(vaultAddr, 6, 4)})`,
      ...(tokenCheck.summaryTokenTag ? [tokenCheck.summaryTokenTag] : []),
      '全跳白名单池',
      '无外部分账（仅池原生费率）',
    ].join('、');
    const summary = [
      `PoolSwapAdapter · ${parsed.name}`,
      `已证：${adapterProvenSummary}`,
      ...(tokenCheck.unprovenTokenNote ? [`未证：${tokenCheck.unprovenTokenNote}`] : []),
      hopDetail,
      `keccak256=${shortHex(dataHash, 10, 6)} (${byteLength}B)`,
    ].join(' · ');
    return {
      ok: true,
      decoded: {
        routerKind: 'pool_adapter',
        routerLabel: 'PoolSwapAdapter',
        routerAddress: routerAddr,
        selector: selectorHex,
        method: parsed.name,
        beneficiary: vaultAddr,
        partnerFeeRaw: null,
        zeroFeeSplitProven: true,
        intermediateHopsVerified: true,
        intermediatePools: Array.from(adapterPoolSet),
        unknownPools: [],
        provenChecks,
        unprovenAspects,
        tokenIn,
        tokenOut,
        routerAmountInRaw: amountIn.toString(),
        routerMinOutRaw: minAmountOut.toString(),
        hopDetail,
        dataHash,
        byteLength,
        summary,
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : '高危拦截：路由器 calldata 本地解码失败，禁止盲签',
    };
  }
}

export function flOperatorAddressFromKey(key: string): string {
  try { return computeAddress(key).toLowerCase(); }
  catch { throw new Error('Operator 代理热私钥不在有效范围内'); }
}

/** P1-3：全量 v2 11 项护栏确认摘要，按市场真实 loanDecimals/loanSymbol 格式化，绝不省略任何资金/降杠杆/贿赂硬顶字段。 */
export function flGuardIntentSummary(
  g: SerializedFlashLoopGuardConfig,
  loanDecimals: number = APYX_DECIMALS.usdc,
  loanSymbol: string = loanDecimals === APYX_DECIMALS.apxUsd ? 'apxUSD' : 'USDC',
): string {
  return [
    `最高买价 $${formatUnits(g.maxBuyPrice, 8)}`,
    `最低卖价 $${formatUnits(g.minSellPrice, 8)}`,
    `紧急卖价 ≥ $${formatUnits(g.emergencyMinSellPrice, 8)}`,
    `LTV ≤ ${(g.maxLtvBps / 100).toFixed(2)}%`,
    `紧急 LTV ${g.emergencyLtvBps === 0 ? '关闭(0)' : `${(g.emergencyLtvBps / 100).toFixed(2)}%`}`,
    `总债 ≤ ${formatUnits(g.maxTotalDebt, loanDecimals)} ${loanSymbol}`,
    `单笔债增 ≤ ${formatUnits(g.maxDebtIncreasePerTx, loanDecimals)} ${loanSymbol}`,
    `单笔本金 ≤ ${formatUnits(g.maxEquityPerTx, loanDecimals)} ${loanSymbol}`,
    `单笔补债 ≤ ${formatUnits(g.maxEquityTopUpPerTx, loanDecimals)} ${loanSymbol}`,
    `贿赂顶 ≤ ${formatUnits(g.maxBribeWei, 18)} ETH`,
    `${g.allowOperatorDeLoop ? '允许' : '禁止'}热钱包平仓`,
  ].join('，');
}

function toGuardTuple(g: SerializedFlashLoopGuardConfig) {
  return {
    maxBuyPrice: BigInt(g.maxBuyPrice),
    minSellPrice: BigInt(g.minSellPrice),
    emergencyMinSellPrice: BigInt(g.emergencyMinSellPrice),
    maxLtvBps: g.maxLtvBps,
    emergencyLtvBps: g.emergencyLtvBps,
    maxTotalDebt: BigInt(g.maxTotalDebt),
    maxDebtIncreasePerTx: BigInt(g.maxDebtIncreasePerTx),
    maxEquityPerTx: BigInt(g.maxEquityPerTx),
    maxEquityTopUpPerTx: BigInt(g.maxEquityTopUpPerTx),
    maxBribeWei: BigInt(g.maxBribeWei),
    allowOperatorDeLoop: g.allowOperatorDeLoop,
  };
}

function parseUintOrMax(raw: string, label: string): bigint {
  const trimmed = raw.trim();
  if (trimmed.toLowerCase() === 'max') return UINT256_MAX;
  if (!/^\d+$/.test(trimmed)) throw new Error(`${label} 须为非负整数或 max`);
  const v = BigInt(trimmed);
  if (v < 0n || v > UINT256_MAX) throw new Error(`${label} 超出 uint256 范围`);
  return v;
}

function parseUint128(raw: string, label: string): bigint {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) throw new Error(`${label} 须为非负整数（拒绝 max）`);
  const v = BigInt(trimmed);
  if (v < 0n || v > UINT128_MAX) throw new Error(`${label} 超出 uint128 上限`);
  return v;
}

function assertUint256(value: bigint, label: string): bigint {
  if (value < 0n || value > UINT256_MAX) throw new Error(`${label} 超出 uint256 范围`);
  return value;
}

/** 仅编码浏览器本地已确认的 MorphoLoopVault Owner 操作参数，不信任服务端返回的 calldata 字节。 */
export function encodeFlashLoopVaultIntent(
  intent: FlashLoopVaultIntent,
  options: {
    adapterAddress?: string | null;
    collateralToken?: string | null;
    loanToken?: string | null;
    loanDecimals?: number;
    allowMaxWithdrawWithOnchainVerify?: boolean;
  } = {},
): FlashLoopOwnerCalldataReply {
  const action = intent.action;
  const address = (input: string) => {
    const checked = normalizedApyxAddress(input);
    if (!checked) throw new Error('以太坊地址格式或 EIP-55 校验和不正确');
    return checked;
  };
  const loanTokenAddr = options.loanToken ?? APYX_CONTRACTS.usdc;
  const loanDecimals = options.loanDecimals ?? (sameApyxAddress(loanTokenAddr, APYX_CONTRACTS.apxUsd) ? APYX_DECIMALS.apxUsd : APYX_DECIMALS.usdc);
  const loanSymbol = loanDecimals === APYX_DECIMALS.apxUsd ? 'apxUSD' : 'USDC';
  let to: string = address(intent.vaultAddress);
  let description: string;
  let params: unknown[] = [];
  let abi = loopVaultIface;
  let method: string = action;
  const warnings: string[] = [];

  switch (intent.action) {
    case 'depositUsdc':
      abi = erc20Iface;
      method = 'transfer';
      to = APYX_CONTRACTS.usdc.toLowerCase();
      params = [address(intent.vaultAddress), assertUint256(parseUnits(intent.amount, APYX_DECIMALS.usdc), 'depositUsdc amount')];
      description = `从签名钱包向循环贷金库 ${intent.vaultAddress} 转入 ${intent.amount} USDC`;
      break;
    case 'depositApxUsd':
      abi = erc20Iface;
      method = 'transfer';
      to = APYX_CONTRACTS.apxUsd.toLowerCase();
      params = [address(intent.vaultAddress), assertUint256(parseUnits(intent.amount, APYX_DECIMALS.apxUsd), 'depositApxUsd amount')];
      description = `从签名钱包向循环贷金库 ${intent.vaultAddress} 转入 ${intent.amount} apxUSD`;
      break;
    case 'setGuardConfig':
      params = [toGuardTuple(intent.guardConfig)];
      description = `更新循环贷金库 11 项静态护栏：${flGuardIntentSummary(intent.guardConfig, loanDecimals, loanSymbol)}`;
      break;
    case 'setRemainingEquityBudget': {
      const expectedBudget = parseUint128(intent.expectedBudget, 'expectedBudget');
      const newBudget = parseUint128(intent.newBudget, 'newBudget');
      params = [expectedBudget, newBudget];
      if (newBudget === 0n) {
        warnings.push('将 remainingEquityBudget 设为 0 将立即禁止热钱包开新循环贷仓位（绕过 expectedBudget CAS）');
      }
      description = newBudget === 0n
        ? '清零金库累计自有本金预算（remainingEquityBudget -> 0，立即停开新仓）'
        : `按 CAS 更新累计自有本金预算（${formatUnits(expectedBudget, loanDecimals)} -> ${formatUnits(newBudget, loanDecimals)} ${loanSymbol}）`;
      break;
    }
    case 'addEquityBudget': {
      const delta = parseUint128(intent.delta, 'delta');
      if (delta <= 0n) throw new Error('addEquityBudget delta 须严格大于 0');
      params = [delta];
      description = `累充金库累计自有本金预算 +${formatUnits(delta, loanDecimals)} ${loanSymbol}`;
      break;
    }
    case 'setRouter': {
      const router = address(intent.router);
      params = [router, intent.allowed];
      const label = resolveKnownEscapeRouterLabel(router, options.adapterAddress) ?? router;
      if (intent.allowed && sameApyxAddress(router, FLASH_LOOP_CONTRACTS.pendleV4)) {
        warnings.push('Pendle Router V4 为可升级代理合约，可随时由 Owner 调用 setRouter(pendle, false) 立即熔断');
      }
      if (intent.allowed && sameApyxAddress(router, CURVE_ROUTER_NG_ADDRESS)) {
        warnings.push('Curve Router NG 支持自定义 receiver，冷钱包执行 ownerDeLoop 前须完成本地 calldata 收款人校验');
      }
      description = `${intent.allowed ? '启用' : '禁用'}路由器白名单：${label}（${router}）`;
      break;
    }
    case 'setMarket': {
      const mp = {
        loanToken: address(intent.marketParams.loanToken),
        collateralToken: address(intent.marketParams.collateralToken),
        oracle: address(intent.marketParams.oracle),
        irm: address(intent.marketParams.irm),
        lltv: BigInt(intent.marketParams.lltv),
      };
      if (mp.loanToken === mp.collateralToken) {
        throw new Error('setMarket marketParams.loanToken 与 collateralToken 不能相同');
      }
      if (mp.lltv <= 0n || mp.lltv >= 10n ** 18n) {
        throw new Error('setMarket marketParams.lltv 须严格满足 0 < lltv < 1e18');
      }
      const marketId = keccak256(
        defaultAbiCoder.encode(
          ['address', 'address', 'address', 'address', 'uint256'],
          [mp.loanToken, mp.collateralToken, mp.oracle, mp.irm, mp.lltv],
        ),
      ).toLowerCase();
      const nextLoanDecimals = sameApyxAddress(mp.loanToken, APYX_CONTRACTS.apxUsd) ? APYX_DECIMALS.apxUsd : APYX_DECIMALS.usdc;
      const nextLoanSymbol = nextLoanDecimals === APYX_DECIMALS.apxUsd ? 'apxUSD' : 'USDC';
      params = [mp, toGuardTuple(intent.guardConfig)];
      warnings.push('setMarket 仅在金库 Morpho 仓位完全归零时允许执行');
      // P1-3：确认摘要完整展示全部 5 项 marketParams、本地计算出的 marketId 与全量护栏（按目标市场 loanDecimals 格式化）
      description = [
        `切换金库 Morpho 市场（marketId=${marketId}）`,
        `loanToken=${mp.loanToken}`,
        `collateralToken=${mp.collateralToken}`,
        `oracle=${mp.oracle}`,
        `irm=${mp.irm}`,
        `lltv=${(Number(mp.lltv) / 1e16).toFixed(2)}% (${mp.lltv.toString()})`,
        `静态护栏：${flGuardIntentSummary(intent.guardConfig, nextLoanDecimals, nextLoanSymbol)}`,
      ].join('；');
      break;
    }
    case 'setOperator':
      params = [address(intent.newOperator)];
      description = isZeroEthAddress(intent.newOperator)
        ? '撤销循环贷金库 Operator 权限（置零）'
        : `将循环贷金库 Operator 设置为 ${intent.newOperator}`;
      break;
    case 'ownerDeLoop': {
      const router = address(intent.router);
      const repayShares = parseUintOrMax(intent.repayShares, 'repayShares');
      const withdrawCollateral = parseUintOrMax(intent.withdrawCollateral, 'withdrawCollateral');
      if (withdrawCollateral <= 0n) {
        throw new Error('ownerDeLoop 撤出抵押数量须严格大于 0');
      }
      if (withdrawCollateral === UINT256_MAX && !options.allowMaxWithdrawWithOnchainVerify) {
        throw new Error("高危拦截：离线编码 ownerDeLoop 不支持 withdrawCollateral='max'，必须填入与路由器卖出数量精确一致的数量或经独立节点全仓核验");
      }
      const minLoanOut = assertUint256(BigInt(intent.minLoanOut), 'minLoanOut');
      const deadlineBlock = assertUint256(BigInt(intent.deadlineBlock), 'deadlineBlock');
      if (minLoanOut <= 0n) {
        throw new Error('高危拦截：ownerDeLoop 最低收回数量 minLoanOut 必须严格大于 0，禁止零下限盲签');
      }
      const routerData = intent.routerData.trim().toLowerCase();
      const inspected = inspectOwnerDeLoopRouterData({
        router,
        routerData,
        vaultAddress: intent.vaultAddress,
        collateralToken: options.collateralToken ?? APYX_CONTRACTS.apyUsd,
        loanToken: loanTokenAddr,
        adapterAddress: options.adapterAddress,
        expectedAmountInRaw: withdrawCollateral === UINT256_MAX ? null : withdrawCollateral,
        expectedMinOutRaw: minLoanOut,
      });
      if (!inspected.ok) {
        throw new Error(inspected.error);
      }
      params = [repayShares, withdrawCollateral, minLoanOut, router, routerData, deadlineBlock];
      warnings.push('ownerDeLoop 将绕过 paused 与最低卖价护栏，仅守 minLoanOut 与路由器白名单，请核对独立预言机折价、模拟净收回、收款人与截止块高');
      if (!inspected.decoded.intermediateHopsVerified || !inspected.decoded.zeroFeeSplitProven) {
        warnings.push(
          `本地解码尚未证明全部中间跳与内部费率（${inspected.decoded.unprovenAspects.join('；')}），仅靠链上 minLoanOut 兜底，建议优先选用 Curve Router NG 或 PoolSwapAdapter`,
        );
      }
      // P0-1：全量展示 router、repayShares、withdrawCollateral、minLoanOut、deadlineBlock、routerData 解码摘要与 keccak256
      description = [
        '冷钱包应急单块平仓',
        `router=${inspected.decoded.routerLabel}(${router})`,
        `repayShares=${repayShares === UINT256_MAX ? 'MAX(全还)' : repayShares.toString()}`,
        `withdrawCollateral=${withdrawCollateral === UINT256_MAX ? 'MAX(全撤)' : `${formatUnits(withdrawCollateral, APYX_DECIMALS.apyUsd)} apyUSD`}`,
        `minLoanOut=${formatUnits(minLoanOut, loanDecimals)} ${loanSymbol}`,
        `deadlineBlock=#${deadlineBlock.toString()}`,
        `路由解析：${inspected.decoded.summary}`,
      ].join('；');
      break;
    }
    case 'ownerRepay': {
      const assets = parseUintOrMax(intent.assets, 'assets');
      const shares = parseUintOrMax(intent.shares, 'shares');
      params = [assets, shares];
      description = assets > 0n
        ? `用金库余额向 Morpho 直接还债 ${assets === UINT256_MAX ? 'MAX(全还)' : `${formatUnits(assets, loanDecimals)} ${loanSymbol}`}`
        : `用金库余额向 Morpho 直接偿还 ${shares === UINT256_MAX ? 'MAX(全部 borrowShares)' : `${shares.toString()} borrowShares`}`;
      break;
    }
    case 'ownerWithdrawCollateral': {
      const receiver = address(intent.to);
      const provided = Number(Boolean(intent.withdrawAll))
        + Number(intent.amount !== undefined && intent.amount !== '')
        + Number(intent.amountRaw !== undefined && intent.amountRaw !== '');
      if (provided !== 1) {
        throw new Error('ownerWithdrawCollateral 须且仅能指定 withdrawAll / amount / amountRaw 其中之一（P2-12）');
      }
      const assets = intent.withdrawAll
        ? UINT256_MAX
        : intent.amount !== undefined
          ? (intent.amount.trim().toLowerCase() === 'max' ? UINT256_MAX : assertUint256(parseUnits(intent.amount.trim(), APYX_DECIMALS.apyUsd), 'ownerWithdrawCollateral amount'))
          : parseUintOrMax(intent.amountRaw!, 'amountRaw');
      params = [assets, receiver];
      description = assets === UINT256_MAX
        ? `从 Morpho 实时全额提取全部抵押品(type(uint256).max)至 ${receiver}`
        : `从 Morpho 提取 ${formatUnits(assets, APYX_DECIMALS.apyUsd)} apyUSD 抵押品至 ${receiver}`;
      break;
    }
    case 'withdrawToken':
    case 'rescueERC20': {
      const token = address(intent.tokenAddress);
      const receiver = address(intent.to);
      const symbol = sameApyxAddress(token, APYX_CONTRACTS.usdc)
        ? 'USDC'
        : sameApyxAddress(token, APYX_CONTRACTS.apyUsd)
          ? 'apyUSD'
          : sameApyxAddress(token, APYX_CONTRACTS.apxUsd)
            ? 'apxUSD'
            : null;
      const decimals = symbol === 'USDC' ? APYX_DECIMALS.usdc : APYX_DECIMALS.apyUsd;
      params = [token, receiver];
      let qty = '全部';
      if (intent.action === 'withdrawToken') {
        if (intent.amountRaw === undefined && !symbol) {
          throw new Error('自定义代币请提供最小整数单位数量（amountRaw）');
        }
        const raw = intent.amountRaw !== undefined
          ? assertUint256(BigInt(intent.amountRaw), 'withdrawToken amountRaw')
          : assertUint256(parseUnits(intent.amount!, decimals), 'withdrawToken amount');
        params.push(raw);
        qty = symbol ? formatUnits(raw, decimals) : `${raw.toString()} 最小单位`;
      }
      description = `从循环贷金库提取 ${qty} ${symbol ?? token} 至 ${receiver}`;
      break;
    }
    case 'withdrawETH': {
      const receiver = address(intent.to);
      const wei = intent.amountWei !== undefined
        ? assertUint256(BigInt(intent.amountWei), 'withdrawETH amountWei')
        : assertUint256(parseUnits(intent.amountEth!, 18), 'withdrawETH amountEth');
      params = [receiver, wei];
      description = `从循环贷金库提取 ${formatUnits(wei, 18)} ETH 至 ${receiver}`;
      break;
    }
    case 'transferOwnership':
      params = [address(intent.newOwner)];
      description = `发起循环贷金库所有权移交至 ${intent.newOwner}`;
      break;
    case 'pause': description = '暂停循环贷金库 Operator 开平仓'; break;
    case 'unpause': description = '恢复循环贷金库运行'; break;
    case 'emergencyPause': description = '紧急锁定循环贷金库'; break;
    case 'acceptOwnership': description = '接受待移交的循环贷金库所有权'; break;
    case 'cancelOwnershipTransfer': description = '取消尚未完成的循环贷金库所有权移交'; break;
  }

  const fn = abi.getFunction(method)!;
  return {
    action,
    to,
    value: '0',
    data: abi.encodeFunctionData(fn, params) as `0x${string}`,
    method: fn.format(),
    description,
    warnings,
  };
}

/** 服务端返回的循环贷载荷与本地确认意图不一致时抛出；恢复通道降级严禁吞掉此异常。 */
export class FlashLoopIntentMismatchError extends VaultIntentMismatchError {
  constructor(message = '循环贷交易载荷与本地确认的目标、金额或完整调用数据不一致，已中止') {
    super(message);
    this.name = 'FlashLoopIntentMismatchError';
  }
}

/** 服务端网关可拒绝操作；任何可执行字段与本地编码不一致时一律中止，预览、签名、导出始终采用本地编码结果。 */
export function verifyFlashLoopVaultIntent(
  local: FlashLoopOwnerCalldataReply,
  remote: unknown,
): FlashLoopOwnerCalldataReply {
  const reply = remote as Partial<FlashLoopOwnerCalldataReply> | null;
  if (
    !reply
    || reply.action !== local.action
    || reply.value !== local.value
    || !sameApyxAddress(reply.to, local.to)
    || typeof reply.data !== 'string'
    || reply.data.toLowerCase() !== local.data.toLowerCase()
  ) {
    throw new FlashLoopIntentMismatchError();
  }
  return local;
}

export interface VerifiedFlashLoopPositionState {
  collateral: bigint;
  borrowShares: bigint;
  debt: bigint;
  oraclePrice: bigint;
  ltvBps: bigint;
  healthFactor1e4: bigint;
  loanBalance: bigint;
  collateralBalance: bigint;
  morphoAvailableLoan: bigint;
}

export interface VerifiedOwnerDeLoopSimulation {
  repayAssets: bigint;
  loanFromSwap: bigint;
  /** 正值表示平仓净收回 loanToken 进金库，负值表示需金库垫付补债。 */
  netLoanDelta: bigint;
  decodedRoute: DecodedOwnerDeLoopRoute;
  /** 基于独立节点 getPositionState().oraclePrice 独立核算的理论参考产出与安全底线（P1 #7）。 */
  oracleFloor: OwnerDeLoopOracleReference;
}

export interface VerifiedFlashLoopWalletState {
  blockNumber?: number;
  onchainOwner: string;
  onchainPendingOwner: string;
  onchainOperator: string;
  onchainPaused: boolean;
  onchainLltv: bigint;
  onchainRemainingEquityBudget: bigint;
  onchainGuard: SerializedFlashLoopGuardConfig;
  onchainPosition?: VerifiedFlashLoopPositionState;
  deLoopSimulation?: VerifiedOwnerDeLoopSimulation;
}

export interface VerifyFlashLoopWalletOptions {
  allowZeroRepay?: boolean;
  /** 当 minLoanOut 低于独立预言机 90% 安全底线时，须显式传 true 放行（默认 fail-closed 拦截）。 */
  allowLowOracleFloor?: boolean;
  /** L054：交易确认后重读独立快照时指定最低规范块高，防止滞后节点返回确认前旧状态。 */
  minBlockNumber?: number;
  /** 强制校核最新区块新鲜度（vaultHeadIsCurrent）并将全部链上读取锁在同一块高（独立节点快照必开）。 */
  requireCurrentHead?: boolean;
  adapterAddress?: string | null;
}

/** 通过冷钱包节点或独立只读主网 RPC 独立核对 MorphoLoopVault 代码指纹、市场参数、当前角色，并在 ownerDeLoop 时完成 getPositionState + eth_call 预演。 */
export async function verifyFlashLoopWalletVault(
  provider: Eip1193Provider,
  pin: FlashLoopVaultBinding | null,
  intent: FlashLoopVaultIntent,
  pendingOwner: string | null,
  options: VerifyFlashLoopWalletOptions = {},
): Promise<VerifiedFlashLoopWalletState> {
  if (!pin || !sameFlAddress(pin.vaultAddress, intent.vaultAddress)) {
    throw new Error('循环贷金库地址与本机记录不一致');
  }
  const rpc = (method: string, params: unknown[]) => provider.request({ method, params });
  const target = pin.vaultAddress.toLowerCase();
  const ownerFrom = pin.owner.toLowerCase();
  const stateData = loopVaultIface.encodeFunctionData('getState');
  const positive = !isFlashLoopRecoveryIntent(intent);
  const pinnedAdapter = hasPinnedPoolSwapAdapter(pin)
    ? { address: pin.adapterAddress.trim().toLowerCase(), codeHash: pin.adapterCodeHash.trim().toLowerCase() }
    : null;
  let checkRouter: string | null = null;
  if (intent.action === 'ownerDeLoop') {
    checkRouter = normalizedApyxAddress(intent.router);
    if (!checkRouter) throw new Error('ownerDeLoop 目标路由器地址格式或校验和无效');
  }
  const needAdapterCodeCheck = Boolean(
    pinnedAdapter && (
      (intent.action === 'setRouter' && intent.allowed && sameFlAddress(intent.router, pinnedAdapter.address))
      || (intent.action === 'ownerDeLoop' && checkRouter && sameFlAddress(checkRouter, pinnedAdapter.address))
    ),
  );

  const minHeight = options.minBlockNumber !== undefined && Number.isSafeInteger(options.minBlockNumber) && options.minBlockNumber > 0
    ? options.minBlockNumber
    : 0;
  const needLatestBlock = positive || intent.action === 'ownerDeLoop' || minHeight > 0 || Boolean(options.requireCurrentHead);
  const [chain, latest] = await Promise.all([
    rpc('eth_chainId', []),
    needLatestBlock ? rpc('eth_getBlockByNumber', ['latest', false]) : null,
  ]);
  if (normalizeChainIdHex(chain) !== '0x1') throw new Error('钱包节点须为以太坊主网');
  const head = latest as { number?: string; timestamp?: string } | null;
  const parseQty = (hex: unknown) => typeof hex === 'string' && /^0x[0-9a-f]+$/i.test(hex) ? Number(hex) : NaN;
  const height = parseQty(head?.number);
  const timestamp = parseQty(head?.timestamp) * 1000;
  const checkHead = () => {
    // P2-1 & L054：正向操作、ownerDeLoop、独立快照与确认后重读均须核实节点最新区块新鲜度及最低确认块高
    if (minHeight > 0 && (!Number.isSafeInteger(height) || height < minHeight)) {
      throw new Error(`独立节点当前块高 #${Number.isFinite(height) ? height : '?'} 落后于交易确认区块 #${minHeight}，已丢弃旧快照`);
    }
    if (needLatestBlock && (!Number.isSafeInteger(height) || height <= 0 || !vaultHeadIsCurrent(height, timestamp, Date.now(), minHeight))) {
      throw new Error('钱包节点最新区块过旧或超前，无法确认当前主网循环贷金库状态');
    }
  };
  checkHead();
  if (intent.action === 'ownerDeLoop') {
    if (!Number.isSafeInteger(height) || height <= 0 || BigInt(intent.deadlineBlock) <= BigInt(height)) {
      throw new Error(`ownerDeLoop 截止块高 deadlineBlock（#${intent.deadlineBlock}）已过期或不高于主网当前块高 #${Number.isFinite(height) ? height : '?'}，请更新截止块高后重试`);
    }
  }

  const block = needLatestBlock ? `0x${height.toString(16)}` : 'latest';
  const [code, rawState, rawRouterAllowed, adapterCode] = await Promise.all([
    rpc('eth_getCode', [target, block]),
    rpc('eth_call', [{ from: ownerFrom, to: target, data: stateData }, block]),
    checkRouter
      ? rpc('eth_call', [{ from: ownerFrom, to: target, data: loopVaultIface.encodeFunctionData('isRouterAllowed', [checkRouter]) }, block])
      : null,
    needAdapterCodeCheck && pinnedAdapter
      ? rpc('eth_getCode', [pinnedAdapter.address, block])
      : null,
  ]);
  checkHead();

  if (typeof code !== 'string' || !/^0x[0-9a-fA-F]+$/.test(code) || code.length <= 2 || code.length % 2 !== 0 || keccak256(code).toLowerCase() !== pin.expectedCodeHash.toLowerCase()) {
    throw new Error('钱包节点读取的循环贷金库代码指纹与本机核对的 expectedCodeHash 不一致');
  }
  if (needAdapterCodeCheck && pinnedAdapter) {
    if (
      typeof adapterCode !== 'string'
      || !/^0x[0-9a-fA-F]+$/.test(adapterCode)
      || adapterCode.length <= 2
      || adapterCode.length % 2 !== 0
      || keccak256(adapterCode).toLowerCase() !== pinnedAdapter.codeHash
    ) {
      throw new Error('钱包节点读取的 PoolSwapAdapter 代码指纹与本机固定的 adapterCodeHash 不一致，已阻断！');
    }
  }
  if (typeof rawState !== 'string' || rawState.length <= 2) {
    throw new Error('钱包节点未能以冷钱包 Owner 身份读取循环贷金库状态 getState()');
  }

  const strictStateHex = assertStrictAbiWords(rawState, FL_GET_STATE_WORD_TYPES, 'MorphoLoopVault.getState()');
  const state = loopVaultIface.decodeFunctionResult('getState', strictStateHex);
  const onchainOwner = String(state.owner).toLowerCase();
  const onchainPendingOwner = String(state.pendingOwner).toLowerCase();
  const onchainOperator = String(state.operator).toLowerCase();
  const onchainPaused = Boolean(state.paused);
  const onchainLltv = BigInt(state.lltv);
  const onchainRemainingEquityBudget = BigInt(state.remainingEquityBudget);
  const onchainGuard: SerializedFlashLoopGuardConfig = {
    maxBuyPrice: BigInt(state.maxBuyPrice).toString(),
    minSellPrice: BigInt(state.minSellPrice).toString(),
    emergencyMinSellPrice: BigInt(state.emergencyMinSellPrice).toString(),
    maxLtvBps: Number(state.maxLtvBps),
    emergencyLtvBps: Number(state.emergencyLtvBps),
    maxTotalDebt: BigInt(state.maxTotalDebt).toString(),
    maxDebtIncreasePerTx: BigInt(state.maxDebtIncreasePerTx).toString(),
    maxEquityPerTx: BigInt(state.maxEquityPerTx).toString(),
    maxEquityTopUpPerTx: BigInt(state.maxEquityTopUpPerTx).toString(),
    maxBribeWei: BigInt(state.maxBribeWei).toString(),
    allowOperatorDeLoop: Boolean(state.allowOperatorDeLoop),
  };

  const marketSpec = findFlashLoopMarketById(pin.marketId);
  if (!sameFlAddress(onchainOwner, pin.owner) || sameFlAddress(onchainOwner, target) || sameFlAddress(onchainOwner, onchainOperator)) {
    throw new Error('钱包节点读取的冷钱包 Owner 与本机身份不一致');
  }
  if (
    !marketSpec
    || !sameFlAddress(state.morpho, APYX_CONTRACTS.morphoBlue)
    || String(state.marketId).toLowerCase() !== pin.marketId.toLowerCase()
    || !sameFlAddress(state.loanToken, marketSpec.loanToken)
    || !sameFlAddress(state.collateralToken, marketSpec.collateralToken)
    || Number(state.loanDecimals) !== marketSpec.loanDecimals
    || Number(state.collateralDecimals) !== marketSpec.collateralDecimals
    || onchainLltv !== marketSpec.lltv18
  ) {
    throw new Error('钱包节点读取的循环贷金库 Morpho 市场参数（morpho / marketId / 币对 / lltv）与本机核对不一致');
  }
  if (intent.action === 'acceptOwnership') {
    if (
      isZeroEthAddress(onchainPendingOwner)
      || (pendingOwner && !sameFlAddress(onchainPendingOwner, pendingOwner))
      || sameFlAddress(onchainPendingOwner, onchainOperator)
      || sameFlAddress(onchainPendingOwner, target)
    ) {
      throw new Error('钱包节点未能核实待接收的新 Owner');
    }
  }
  if (positive && (!sameFlAddress(onchainOperator, pin.operator) || !isZeroEthAddress(onchainPendingOwner))) {
    throw new Error('钱包节点未能核实当前 Operator 或所有权移交状态');
  }
  if (positive && onchainPaused && (intent.action === 'depositUsdc' || intent.action === 'depositApxUsd')) {
    throw new Error('钱包节点显示循环贷金库已锁定');
  }
  if (intent.action === 'setRemainingEquityBudget' && positive) {
    const expectedBudget = parseUint128(intent.expectedBudget, 'expectedBudget');
    if (onchainRemainingEquityBudget !== expectedBudget) {
      throw new Error(
        `钱包节点读取的当前剩余本金预算（${formatUnits(onchainRemainingEquityBudget, marketSpec.loanDecimals)} ${marketSpec.loanSymbol}）与 CAS 预期值（${formatUnits(expectedBudget, marketSpec.loanDecimals)} ${marketSpec.loanSymbol}）不一致，请刷新独立节点后重试`,
      );
    }
  }

  let onchainPosition: VerifiedFlashLoopPositionState | undefined;
  let deLoopSimulation: VerifiedOwnerDeLoopSimulation | undefined;

  if (intent.action === 'ownerDeLoop' && checkRouter) {
    const strictAllowedHex = assertStrictAbiWords(rawRouterAllowed, ['bool'], 'MorphoLoopVault.isRouterAllowed()');
    const allowed = Boolean(loopVaultIface.decodeFunctionResult('isRouterAllowed', strictAllowedHex)[0]);
    if (!allowed) {
      throw new Error('钱包节点显示目标路由器尚未加入金库白名单，请先调用 setRouter 启用后再执行 ownerDeLoop');
    }
    // P0-2：PoolSwapAdapter 仅采信已在本机固定并通过 eth_getCode 指纹核验的 pinnedAdapter，绝不采信未固定地址
    const verifiedAdapterAddr = pinnedAdapter?.address ?? null;
    const requestedWithdrawInit = parseUintOrMax(intent.withdrawCollateral, 'withdrawCollateral');
    if (requestedWithdrawInit <= 0n) {
      throw new Error('ownerDeLoop 撤出抵押数量须严格大于 0');
    }
    const minLoanOutInit = assertUint256(BigInt(intent.minLoanOut), 'minLoanOut');
    const inspected = inspectOwnerDeLoopRouterData({
      router: intent.router,
      routerData: intent.routerData,
      vaultAddress: pin.vaultAddress,
      collateralToken: String(state.collateralToken),
      loanToken: String(state.loanToken),
      adapterAddress: verifiedAdapterAddr,
      expectedAmountInRaw: requestedWithdrawInit === UINT256_MAX ? null : requestedWithdrawInit,
      expectedMinOutRaw: minLoanOutInit,
    });
    if (!inspected.ok) {
      throw new Error(inspected.error);
    }
    const localCall = encodeFlashLoopVaultIntent(intent, {
      adapterAddress: verifiedAdapterAddr,
      collateralToken: String(state.collateralToken),
      loanToken: String(state.loanToken),
      loanDecimals: marketSpec.loanDecimals,
      allowMaxWithdrawWithOnchainVerify: true,
    });

    const [rawPosition, rawSim] = await Promise.all([
      rpc('eth_call', [{ from: ownerFrom, to: target, data: loopVaultIface.encodeFunctionData('getPositionState') }, block]),
      rpc('eth_call', [{ from: ownerFrom, to: target, data: localCall.data }, block]).catch(err => {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`钱包节点 eth_call(ownerDeLoop) 预演回滚，已中止签发：${msg.slice(0, 160)}`);
      }),
    ]);

    const strictPosHex = assertStrictAbiWords(rawPosition, FL_GET_POSITION_WORD_TYPES, 'MorphoLoopVault.getPositionState()');
    const pos = loopVaultIface.decodeFunctionResult('getPositionState', strictPosHex);
    onchainPosition = {
      collateral: BigInt(pos.collateral),
      borrowShares: BigInt(pos.borrowShares),
      debt: BigInt(pos.debt),
      oraclePrice: BigInt(pos.oraclePrice),
      ltvBps: BigInt(pos.ltvBps),
      healthFactor1e4: BigInt(pos.healthFactor1e4),
      loanBalance: BigInt(pos.loanBalance),
      collateralBalance: BigInt(pos.collateralBalance),
      morphoAvailableLoan: BigInt(pos.morphoAvailableLoan),
    };
    // P0-1：以钱包/独立节点实测 borrowShares 独立校验零还债护栏，绝不轻信后端 ps.borrowShares
    if (parseUintOrMax(intent.repayShares, 'repayShares') === 0n && onchainPosition.borrowShares > 0n && !options.allowZeroRepay) {
      throw new Error(
        `钱包节点实测当前存在未偿还负债（borrowShares=${onchainPosition.borrowShares.toString()}），禁止未经确认的 repayShares=0 零还债抽押`,
      );
    }

    const strictSimHex = assertStrictAbiWords(rawSim, ['uint256', 'uint256'], 'ownerDeLoop() 模拟返回');
    const simDecoded = loopVaultIface.decodeFunctionResult('ownerDeLoop', strictSimHex);
    const repayAssets = BigInt(simDecoded[0]);
    const loanFromSwap = BigInt(simDecoded[1]);
    const minLoanOutBig = BigInt(intent.minLoanOut);
    if (loanFromSwap < minLoanOutBig) {
      throw new Error(
        `钱包节点 eth_call(ownerDeLoop) 模拟收回 ${formatUnits(loanFromSwap, marketSpec.loanDecimals)} ${marketSpec.loanSymbol} 低于设定下限 ${formatUnits(minLoanOutBig, marketSpec.loanDecimals)} ${marketSpec.loanSymbol}，已拦截`,
      );
    }
    // P1 #7：直接用独立节点 getPositionState().oraclePrice 独立校验 minLoanOut 安全底线，防后端低报价引发三明治/MEV 夹击
    const requestedWithdraw = parseUintOrMax(intent.withdrawCollateral, 'withdrawCollateral');
    const effectiveWithdrawCollateral = requestedWithdraw === UINT256_MAX
      ? onchainPosition.collateral
      : requestedWithdraw;
    if (
      requestedWithdraw === UINT256_MAX
      && (!inspected.decoded.routerAmountInRaw || BigInt(inspected.decoded.routerAmountInRaw) !== effectiveWithdrawCollateral)
    ) {
      throw new Error(
        `高危拦截：routerData 编码输入量（${inspected.decoded.routerAmountInRaw ?? '缺失'}）与独立节点实测全仓抵押（${effectiveWithdrawCollateral.toString()}）不一致，已拒绝盲签`,
      );
    }
    const oracleFloor = evaluateOwnerDeLoopOracleFloor({
      withdrawCollateralRaw: effectiveWithdrawCollateral,
      oraclePriceRaw: onchainPosition.oraclePrice,
      quotedMinLoanOutRaw: minLoanOutBig,
      simLoanFromSwapRaw: loanFromSwap,
      loanDecimals: marketSpec.loanDecimals,
      loanSymbol: marketSpec.loanSymbol,
    });
    if (!oracleFloor) {
      throw new Error('高危拦截：独立节点读取的 Morpho 预言机价格或撤押数量无效，无法核验 ownerDeLoop 独立安全底线');
    }
    if (oracleFloor.belowSafeFloor && !options.allowLowOracleFloor) {
      throw new Error(
        `高危拦截：ownerDeLoop 最低收回 minLoanOut（${formatUnits(minLoanOutBig, marketSpec.loanDecimals)} ${marketSpec.loanSymbol}）仅为独立节点预言机参考值（${formatUnits(oracleFloor.oracleReferenceLoanOutRaw, marketSpec.loanDecimals)} ${marketSpec.loanSymbol}）的 ${(oracleFloor.minOutToOracleBps / 100).toFixed(2)}%（折价 ${oracleFloor.discountVsOraclePct.toFixed(2)}%），低于安全底线 ${(oracleFloor.safeFloorRatioBps / 100).toFixed(2)}%！若确属极端脱锚逃生，请先勾选显式确认低底线风险后再签发`,
      );
    }
    deLoopSimulation = {
      repayAssets,
      loanFromSwap,
      netLoanDelta: loanFromSwap - repayAssets,
      decodedRoute: inspected.decoded,
      oracleFloor,
    };
  }

  return {
    ...(Number.isSafeInteger(height) && height > 0 ? { blockNumber: height } : {}),
    onchainOwner,
    onchainPendingOwner,
    onchainOperator,
    onchainPaused,
    onchainLltv,
    onchainRemainingEquityBudget,
    onchainGuard,
    ...(onchainPosition ? { onchainPosition } : {}),
    ...(deLoopSimulation ? { deLoopSimulation } : {}),
  };
}

export interface IndependentFlashLoopSnapshot {
  blockNumber?: number;
  onchainOwner: string;
  onchainPendingOwner: string;
  onchainOperator: string;
  onchainPaused: boolean;
  onchainRemainingEquityBudget: bigint;
  onchainGuard: SerializedFlashLoopGuardConfig;
  onchainPosition: VerifiedFlashLoopPositionState;
  routerAllowed: Record<string, boolean>;
  adapterCodeVerified: boolean;
}

/** 经冷钱包节点或独立只读主网 RPC 直接读取循环贷金库护栏、仓位与白名单路由状态（P1-3 / P1-4 / P2-7 / P0-2 / L054，不信任服务端缓存）。 */
export async function readFlashLoopIndependentSnapshot(
  provider: Eip1193Provider,
  pin: FlashLoopVaultBinding,
  routers: readonly string[],
  options: { minBlockNumber?: number } = {},
): Promise<IndependentFlashLoopSnapshot> {
  const verified = await verifyFlashLoopWalletVault(
    provider,
    pin,
    { action: 'pause', vaultAddress: pin.vaultAddress },
    null,
    {
      requireCurrentHead: true,
      ...(options.minBlockNumber !== undefined ? { minBlockNumber: options.minBlockNumber } : {}),
    },
  );
  if (verified.blockNumber === undefined || !Number.isSafeInteger(verified.blockNumber) || verified.blockNumber <= 0) {
    throw new Error('独立节点未返回有效区块号，已拒绝构建独立快照');
  }
  const blockTag = `0x${verified.blockNumber.toString(16)}`;
  const target = pin.vaultAddress.toLowerCase();
  const ownerFrom = pin.owner.toLowerCase();
  const pinnedAdapter = hasPinnedPoolSwapAdapter(pin)
    ? { address: pin.adapterAddress.trim().toLowerCase(), codeHash: pin.adapterCodeHash.trim().toLowerCase() }
    : null;
  const normalizedRouters = Array.from(new Set(
    [...routers, ...(pinnedAdapter ? [pinnedAdapter.address] : [])]
      .map(r => normalizedApyxAddress(r))
      .filter((r): r is string => Boolean(r)),
  ));

  const [rawPosition, adapterCode, ...rawRoutes] = await Promise.all([
    provider.request({
      method: 'eth_call',
      params: [{ from: ownerFrom, to: target, data: loopVaultIface.encodeFunctionData('getPositionState') }, blockTag],
    }),
    pinnedAdapter
      ? provider.request({ method: 'eth_getCode', params: [pinnedAdapter.address, blockTag] })
      : Promise.resolve(null),
    ...normalizedRouters.map(r =>
      provider.request({
        method: 'eth_call',
        params: [{ from: ownerFrom, to: target, data: loopVaultIface.encodeFunctionData('isRouterAllowed', [r]) }, blockTag],
      }),
    ),
  ]);

  let adapterCodeVerified = false;
  if (pinnedAdapter) {
    if (
      typeof adapterCode !== 'string'
      || !/^0x[0-9a-fA-F]+$/.test(adapterCode)
      || adapterCode.length <= 2
      || adapterCode.length % 2 !== 0
      || keccak256(adapterCode).toLowerCase() !== pinnedAdapter.codeHash
    ) {
      throw new Error('独立节点读取的 PoolSwapAdapter 字节码指纹与本机固定的 adapterCodeHash 不一致');
    }
    adapterCodeVerified = true;
  }

  const strictPosHex = assertStrictAbiWords(rawPosition, FL_GET_POSITION_WORD_TYPES, 'MorphoLoopVault.getPositionState()');
  const pos = loopVaultIface.decodeFunctionResult('getPositionState', strictPosHex);
  const onchainPosition: VerifiedFlashLoopPositionState = {
    collateral: BigInt(pos.collateral),
    borrowShares: BigInt(pos.borrowShares),
    debt: BigInt(pos.debt),
    oraclePrice: BigInt(pos.oraclePrice),
    ltvBps: BigInt(pos.ltvBps),
    healthFactor1e4: BigInt(pos.healthFactor1e4),
    loanBalance: BigInt(pos.loanBalance),
    collateralBalance: BigInt(pos.collateralBalance),
    morphoAvailableLoan: BigInt(pos.morphoAvailableLoan),
  };

  const routerAllowed: Record<string, boolean> = {};
  for (let i = 0; i < normalizedRouters.length; i++) {
    const strictBool = assertStrictAbiWords(rawRoutes[i], ['bool'], 'MorphoLoopVault.isRouterAllowed()');
    routerAllowed[normalizedRouters[i]!] = Boolean(loopVaultIface.decodeFunctionResult('isRouterAllowed', strictBool)[0]);
  }

  return {
    ...(verified.blockNumber !== undefined ? { blockNumber: verified.blockNumber } : {}),
    onchainOwner: verified.onchainOwner,
    onchainPendingOwner: verified.onchainPendingOwner,
    onchainOperator: verified.onchainOperator,
    onchainPaused: verified.onchainPaused,
    onchainRemainingEquityBudget: verified.onchainRemainingEquityBudget,
    onchainGuard: verified.onchainGuard,
    onchainPosition,
    routerAllowed,
    adapterCodeVerified,
  };
}
