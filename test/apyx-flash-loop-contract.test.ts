// ApyxFlashLoopVault 合约与编译产物一致性 + @ethereumjs/vm 全量护栏、路由、回调锁、零闪贷平仓、解锁闭环与确定性 Fuzz 测试。
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { AbiCoder, Interface, Wallet, keccak256 } from 'ethers';
import {
  FLASH_LOOP_ARTIFACT_FILE,
  FLASH_LOOP_MOCKS_SOURCE,
  FLASH_LOOP_SOURCE,
  compile,
  readSource,
  sourceHash,
} from '../scripts/apyx-flash-loop-compile.ts';
import {
  DEFAULT_FLASH_LOOP_GUARD_CONFIG,
  FLASH_LOOP_ABI,
  FLASH_LOOP_CONTRACTS,
  FLASH_LOOP_CREATION_CODE,
  FLASH_LOOP_GUARD_BOUNDS,
  FLASH_LOOP_IMMUTABLE_OFFSETS,
  FLASH_LOOP_IMMUTABLE_REFERENCES,
  FLASH_LOOP_ROUTER_DIRECT_AUTO,
  FLASH_LOOP_ROUTER_PARASWAP,
  FLASH_LOOP_ROUTER_PENDLE,
  FLASH_LOOP_RUNTIME_CODE,
  FLASH_LOOP_SOURCE_SHA256,
  decodeFlashLoopPositionState,
  decodeFlashLoopVaultState,
  encodeAcceptOwnershipCall,
  encodeCancelOwnershipTransferCall,
  encodeEmergencyPauseCall,
  encodeExecuteDeLoopCall,
  encodeExecuteFlashLoopCall,
  encodeGetGuardConfigCall,
  encodeGetPositionStateCall,
  encodeGetVaultStateCall,
  encodeOwnerClaimUnlockCall,
  encodeOwnerDeLoopCall,
  encodeOwnerRepayCall,
  encodeOwnerStartUnlockCall,
  encodeOwnerWithdrawCollateralCall,
  encodePauseCall,
  encodeRescueErc20Call,
  encodeSetGuardConfigCall,
  encodeSetOperatorCall,
  encodeSetRouterEnabledCall,
  encodeTransferOwnershipCall,
  encodeUnpauseCall,
  encodeWithdrawEthCall,
  encodeWithdrawTokenCall,
  encodeFlashLoopDeployData,
  validateFlashLoopGuardConfig,
  type FlashLoopGuardConfig,
} from '../src/apyx/flash-loop-deploy.ts';
import { AbiReader, selector } from '../src/mev/codec.ts';

const require = createRequire(import.meta.url);
const fromVm = createRequire(require.resolve('@ethereumjs/vm'));
/* eslint-disable @typescript-eslint/no-explicit-any */
const { createVM } = require('@ethereumjs/vm') as any;
const util = fromVm('@ethereumjs/util') as any;
const { createBlock } = fromVm('@ethereumjs/block') as any;
const { Common, Mainnet, Sepolia, Hardfork } = fromVm('@ethereumjs/common') as any;

const compiled = compile([FLASH_LOOP_SOURCE, FLASH_LOOP_MOCKS_SOURCE]);
const vaultIface = new Interface(FLASH_LOOP_ABI as unknown as any[]);
const mockErc20Iface = new Interface(compiled.get('MockFlashERC20')!.abi as unknown as any[]);
const mockApyIface = new Interface(compiled.get('MockApyUsd')!.abi as unknown as any[]);
const mockReceiptIface = new Interface(compiled.get('MockUnlockReceipt')!.abi as unknown as any[]);
const mockFakeNftIface = new Interface(compiled.get('MockFakeNft')!.abi as unknown as any[]);
const mockCrIface = new Interface(compiled.get('MockFlashChainlinkCrOracle')!.abi as unknown as any[]);
const mockMorphoOracleIface = new Interface(compiled.get('MockMorphoOracle')!.abi as unknown as any[]);
const mockMorphoIface = new Interface(compiled.get('MockMorphoBlue')!.abi as unknown as any[]);
const mockCurveIface = new Interface(compiled.get('MockCurvePool')!.abi as unknown as any[]);
const mockRouterIface = new Interface(compiled.get('MockAggregatorRouter')!.abi as unknown as any[]);
const abiCoder = AbiCoder.defaultAbiCoder();

const DEPLOYER = '0x' + '11'.repeat(20);
const OWNER = new Wallet('0x1111111111111111111111111111111111111111111111111111111111111111').address.toLowerCase();
const NEW_OWNER = new Wallet('0x2222222222222222222222222222222222222222222222222222222222222222').address.toLowerCase();
const OPERATOR = new Wallet('0x3333333333333333333333333333333333333333333333333333333333333333').address.toLowerCase();
const OPERATOR2 = new Wallet('0x4444444444444444444444444444444444444444444444444444444444444444').address.toLowerCase();
const STRANGER = new Wallet('0x5555555555555555555555555555555555555555555555555555555555555555').address.toLowerCase();

const USDC = FLASH_LOOP_CONTRACTS.usdc.toLowerCase();
const APX_USD = FLASH_LOOP_CONTRACTS.apxUsd.toLowerCase();
const APY_USD = FLASH_LOOP_CONTRACTS.apyUsd.toLowerCase();
const UNLOCK_RECEIPT = FLASH_LOOP_CONTRACTS.unlockReceipt.toLowerCase();
const CR_ORACLE = FLASH_LOOP_CONTRACTS.crOracle.toLowerCase();
const MORPHO = FLASH_LOOP_CONTRACTS.morpho.toLowerCase();
const MORPHO_ORACLE = FLASH_LOOP_CONTRACTS.morphoOracle.toLowerCase();
const MORPHO_IRM = FLASH_LOOP_CONTRACTS.morphoIrm.toLowerCase();
const MORPHO_LLTV = FLASH_LOOP_CONTRACTS.morphoLltv;
const MORPHO_MARKET_ID = FLASH_LOOP_CONTRACTS.morphoMarketId.toLowerCase();
const CURVE_APX_USDC = FLASH_LOOP_CONTRACTS.curveApxUsdc.toLowerCase();
const CURVE_APY_APX = FLASH_LOOP_CONTRACTS.curveApyApx.toLowerCase();
const PARASWAP_V62 = FLASH_LOOP_CONTRACTS.paraswapV62.toLowerCase();
const PENDLE_V4 = FLASH_LOOP_CONTRACTS.pendleV4.toLowerCase();

const E6 = 1_000_000n;
const E18 = 10n ** 18n;
const MARKET_PARAMS_TUPLE = [USDC, APY_USD, MORPHO_ORACLE, MORPHO_IRM, MORPHO_LLTV];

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

function guardConfigToTuple(cfg: FlashLoopGuardConfig): unknown[] {
  return [
    cfg.minOracleCr,
    cfg.maxOracleCr,
    BigInt(cfg.maxOracleStaleSec),
    cfg.ownerMaxBuyPrice,
    BigInt(cfg.minBuyDiscountBps),
    BigInt(cfg.ownerMaxLtvBps),
    cfg.ownerMaxTotalDebtUsdc,
    cfg.maxEquityPerTxUsdc,
    cfg.allowOperatorDeLoop,
    cfg.ownerMinSellPrice,
    BigInt(cfg.minSellCrRatioBps),
    cfg.maxEquityTopUpPerTxUsdc,
    cfg.allowParaswapRouter,
    cfg.allowPendleRouter,
    cfg.maxVaultRate,
  ];
}

function mulDivDown(x: bigint, y: bigint, d: bigint): bigint {
  return (x * y) / d;
}

function mulDivUp(x: bigint, y: bigint, d: bigint): bigint {
  return (x * y + d - 1n) / d;
}

async function createWorld(options: {
  chain?: 'mainnet' | 'sepolia';
  owner?: string;
  operator?: string;
  guardConfig?: FlashLoopGuardConfig;
  timestamp?: bigint;
  blockNumber?: bigint;
  crAnswer?: bigint;
  vaultRate18?: bigint;
  morphoOraclePrice24?: bigint;
  usdcSilent?: boolean;
  usdcZeroReset?: boolean;
  morphoSupplyUsdc?: bigint;
  morphoInitialBorrowUsdc?: bigint;
} = {}) {
  const common = new Common({
    chain: options.chain === 'sepolia' ? Sepolia : Mainnet,
    hardfork: Hardfork.Cancun,
  });
  const vm = await createVM({ common });
  let blockNumber = options.blockNumber ?? 26_572_200n;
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
        topics: log[1].map((t: Uint8Array) => util.bytesToHex(t).toLowerCase()),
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

  const sendMock = async (to: string, iface: Interface, fn: string, args: readonly unknown[]) => {
    const res = await call(DEPLOYER, to, iface.encodeFunctionData(fn, args));
    assert.ok(res.ok, `${fn} 调用失败：${res.data}`);
    return res;
  };

  // 安装全部主网核心合约替身
  await putMockAt(USDC, 'MockFlashERC20');
  await putMockAt(APX_USD, 'MockFlashERC20');
  await putMockAt(APY_USD, 'MockApyUsd');
  await putMockAt(UNLOCK_RECEIPT, 'MockUnlockReceipt');
  await putMockAt(CR_ORACLE, 'MockFlashChainlinkCrOracle');
  await putMockAt(MORPHO_ORACLE, 'MockMorphoOracle');
  await putMockAt(MORPHO, 'MockMorphoBlue');
  await putMockAt(CURVE_APX_USDC, 'MockCurvePool');
  await putMockAt(CURVE_APY_APX, 'MockCurvePool');
  await putMockAt(PARASWAP_V62, 'MockAggregatorRouter');
  await putMockAt(PENDLE_V4, 'MockAggregatorRouter');

  for (const addr of [DEPLOYER, OWNER, NEW_OWNER, OPERATOR, OPERATOR2, STRANGER, PARASWAP_V62, PENDLE_V4]) {
    await fundEth(addr, 100n * E18);
  }

  const crAnswer = options.crAnswer ?? 90_000_000n; // 0.90e8
  const vaultRate18 = options.vaultRate18 ?? 1_500_000_000_000_000_000n; // 1.50e18
  // Morpho price = cr * vaultRate * 1e6 (scaled 1e24): 0.90 * 1.50 = 1.35e24
  const morphoOraclePrice24 = options.morphoOraclePrice24 ?? (crAnswer * vaultRate18) / 100n;

  await sendMock(USDC, mockErc20Iface, 'configure', [6, options.usdcSilent ?? false, options.usdcZeroReset ?? false]);
  await sendMock(APX_USD, mockErc20Iface, 'configure', [18, false, false]);
  await sendMock(UNLOCK_RECEIPT, mockReceiptIface, 'init', [APX_USD, APY_USD, 3n * 86_400n, 100n]); // 3d lock, 1% claim fee
  await sendMock(APY_USD, mockApyIface, 'init', [APX_USD, UNLOCK_RECEIPT, vaultRate18, 10n]); // 0.10% unlocking fee

  const roundId = (1n << 64n) | 900n;
  await sendMock(CR_ORACLE, mockCrIface, 'setRoundData', [
    roundId,
    crAnswer,
    blockTimestamp - 60n,
    blockTimestamp - 30n,
    roundId,
  ]);
  await sendMock(MORPHO_ORACLE, mockMorphoOracleIface, 'setPrice', [morphoOraclePrice24]);

  const supplyUsdc = options.morphoSupplyUsdc ?? 2_000_000n * E6;
  const initBorrowUsdc = options.morphoInitialBorrowUsdc ?? 500_000n * E6;
  await sendMock(MORPHO, mockMorphoIface, 'initMarket', [
    MARKET_PARAMS_TUPLE,
    supplyUsdc,
    initBorrowUsdc,
    initBorrowUsdc * 1_000_000n,
  ]);

  // 给 Morpho 与各流动性池注入充裕测试库存
  await sendMock(USDC, mockErc20Iface, 'mint', [MORPHO, 20_000_000n * E6]);
  await sendMock(USDC, mockErc20Iface, 'mint', [CURVE_APX_USDC, 5_000_000n * E6]);
  await sendMock(APX_USD, mockErc20Iface, 'mint', [CURVE_APX_USDC, 10_000_000n * E18]);
  await sendMock(APY_USD, mockApyIface, 'mint', [CURVE_APY_APX, 5_000_000n * E18]);
  await sendMock(APX_USD, mockErc20Iface, 'mint', [CURVE_APY_APX, 10_000_000n * E18]);
  await sendMock(USDC, mockErc20Iface, 'mint', [PARASWAP_V62, 5_000_000n * E6]);
  await sendMock(APY_USD, mockApyIface, 'mint', [PARASWAP_V62, 5_000_000n * E18]);
  await sendMock(USDC, mockErc20Iface, 'mint', [PENDLE_V4, 5_000_000n * E6]);
  await sendMock(APY_USD, mockApyIface, 'mint', [PENDLE_V4, 5_000_000n * E18]);

  // 默认 Curve 价格：
  // Curve apxUSD/USDC (coin0=apxUSD 18d, coin1=USDC 6d):
  //   买 USDC -> apxUSD 在 $0.80 (相对 CR=0.90 折价 11.1%): 1 USDC -> 1.25 apxUSD (num1To0=125e12, den1To0=100)
  //   卖 apxUSD -> USDC 在 $0.96 (高于 ownerMinSellPrice=0.94 & 94%*0.90): 1 apxUSD -> 0.96 USDC (num0To1=96, den0To1=100e12)
  await sendMock(CURVE_APX_USDC, mockCurveIface, 'configure', [
    APX_USD,
    USDC,
    96n,
    100n * 10n ** 12n,
    125n * 10n ** 12n,
    100n,
  ]);
  // Curve apyUSD/apxUSD (coin0=apyUSD 18d, coin1=apxUSD 18d):
  //   买 apxUSD -> apyUSD 折价 2% 相对 1.50 NAV (1.47 apx/apy -> 100/147): 优于 deposit (100/150)
  //   卖 apyUSD -> apxUSD 在 1.49 apx/apy
  await sendMock(CURVE_APY_APX, mockCurveIface, 'configure', [
    APY_USD,
    APX_USD,
    149n,
    100n,
    100n,
    147n,
  ]);

  const deployVault = async (
    ownerAddr = options.owner ?? OWNER,
    operatorAddr = options.operator ?? OPERATOR,
    cfg = options.guardConfig ?? DEFAULT_FLASH_LOOP_GUARD_CONFIG,
  ): Promise<string> => {
    const made = await call(DEPLOYER, null, encodeFlashLoopDeployData(ownerAddr, operatorAddr, cfg));
    assert.ok(made.ok && made.created, `部署 ApyxFlashLoopVault 失败：${made.data}`);
    return made.created!;
  };

  const vault = await deployVault();

  const deployContract = async (name: string, argsData = '0x'): Promise<string> => {
    const creation = compiled.get(name)!.creation;
    const made = await call(DEPLOYER, null, creation + argsData.slice(2));
    assert.ok(made.ok && made.created, `部署 ${name} 失败：${made.data}`);
    return made.created!;
  };

  const balanceOf = async (token: string, account: string): Promise<bigint> => {
    const iface = token === APY_USD ? mockApyIface : mockErc20Iface;
    const res = await call(DEPLOYER, token, iface.encodeFunctionData('balanceOf', [account]), { isStatic: true });
    assert.ok(res.ok);
    return new AbiReader(res.data).uint(0);
  };

  const allowanceOf = async (token: string, ownerAddr: string, spender: string): Promise<bigint> => {
    const iface = token === APY_USD ? mockApyIface : mockErc20Iface;
    const res = await call(DEPLOYER, token, iface.encodeFunctionData('allowance', [ownerAddr, spender]), { isStatic: true });
    assert.ok(res.ok);
    return new AbiReader(res.data).uint(0);
  };

  const mint = async (token: string, to: string, amount: bigint): Promise<void> => {
    const iface = token === APY_USD ? mockApyIface : mockErc20Iface;
    await sendMock(token, iface, 'mint', [to, amount]);
  };

  const assertZeroAllowances = async (vaultAddr = vault): Promise<void> => {
    const spenders = [MORPHO, CURVE_APX_USDC, CURVE_APY_APX, APY_USD, PARASWAP_V62, PENDLE_V4];
    for (const token of [USDC, APX_USD, APY_USD]) {
      for (const spender of spenders) {
        if (token === spender) continue;
        const allow = await allowanceOf(token, vaultAddr, spender);
        assert.equal(allow, 0n, `存在残余授权 token=${token} spender=${spender} amount=${allow}`);
      }
    }
  };

  const readVaultState = async (vaultAddr = vault) => {
    const res = await call(DEPLOYER, vaultAddr, encodeGetVaultStateCall(), { isStatic: true });
    assert.ok(res.ok, `getVaultState 失败：${res.data}`);
    return decodeFlashLoopVaultState(res.data);
  };

  const readPositionState = async (vaultAddr = vault) => {
    const res = await call(DEPLOYER, vaultAddr, encodeGetPositionStateCall(), { isStatic: true });
    assert.ok(res.ok, `getPositionState 失败：${res.data}`);
    return decodeFlashLoopPositionState(res.data);
  };

  const codeOf = async (address: string): Promise<string> =>
    util.bytesToHex(await vm.stateManager.getCode(util.createAddressFromString(address))).toLowerCase();

  return {
    vm,
    vault,
    call,
    deployVault,
    deployContract,
    fundEth,
    ethBalance,
    balanceOf,
    allowanceOf,
    mint,
    sendMock,
    assertZeroAllowances,
    readVaultState,
    readPositionState,
    codeOf,
    getBlockNumber: () => blockNumber,
    setBlockNumber: (n: bigint) => {
      blockNumber = n;
    },
    getTimestamp: () => blockTimestamp,
    advanceTime: (deltaSec: bigint) => {
      blockTimestamp += deltaSec;
    },
    setCr: async (
      answer: bigint,
      updatedAt = blockTimestamp - 10n,
      rid = (1n << 64n) | 901n,
      answeredInRound = rid,
      startedAt = updatedAt - 10n,
    ) => {
      await sendMock(CR_ORACLE, mockCrIface, 'setRoundData', [rid, answer, startedAt, updatedAt, answeredInRound]);
    },
  };
}

test('编译产物与源码一致、零 immutable、满足 EIP-170 字节码上限，且全部编码器与 ethers 逐字节一致', async () => {
  const built = compiled.get('ApyxFlashLoopVault')!;
  assert.equal(
    FLASH_LOOP_SOURCE_SHA256,
    sourceHash(readSource(FLASH_LOOP_SOURCE)),
    `${FLASH_LOOP_ARTIFACT_FILE} 源码哈希不符`,
  );
  assert.equal(FLASH_LOOP_CREATION_CODE, built.creation);
  assert.equal(FLASH_LOOP_RUNTIME_CODE, built.runtime);
  assert.deepEqual([...FLASH_LOOP_IMMUTABLE_OFFSETS], built.immutables);
  assert.deepEqual(FLASH_LOOP_IMMUTABLE_REFERENCES, built.immutableReferences);
  assert.equal(FLASH_LOOP_IMMUTABLE_OFFSETS.length, 0);
  assert.ok((FLASH_LOOP_RUNTIME_CODE.length - 2) / 2 <= 24_576, 'runtime 字节码超出 EIP-170 24576 上限');

  // 校验 MarketId 常量哈希与构造一致
  const expectedMarketId = keccak256(
    abiCoder.encode(['address', 'address', 'address', 'address', 'uint256'], MARKET_PARAMS_TUPLE),
  ).toLowerCase();
  assert.equal(expectedMarketId, MORPHO_MARKET_ID);

  const w = await createWorld();
  assert.equal(await w.codeOf(w.vault), FLASH_LOOP_RUNTIME_CODE);

  // 校验部署 calldata 与 ethers 一致
  const cfgTuple = guardConfigToTuple(DEFAULT_FLASH_LOOP_GUARD_CONFIG);
  const cfgType = 'tuple(uint256,uint256,uint256,uint256,uint16,uint16,uint256,uint256,bool,uint256,uint16,uint256,bool,bool,uint256)';
  assert.equal(
    encodeFlashLoopDeployData(OWNER, OPERATOR, DEFAULT_FLASH_LOOP_GUARD_CONFIG),
    (FLASH_LOOP_CREATION_CODE + abiCoder.encode(['address', 'address', cfgType], [OWNER, OPERATOR, cfgTuple]).slice(2)).toLowerCase(),
  );

  // 校验全部 21+ 个编码器与 ethers Interface 逐字节一致
  const sampleRouterData = '0xe3ead59e' + '12'.repeat(32);
  assert.equal(
    encodeExecuteFlashLoopCall({
      equityUsdc: 2_000n * E6,
      flashAmountUsdc: 4_000n * E6,
      minApyOut: 4_500n * E18,
      routerMode: 'paraswap',
      routerData: sampleRouterData,
      deadlineBlock: 26_572_210n,
    }),
    vaultIface.encodeFunctionData('executeFlashLoop', [
      2_000n * E6,
      4_000n * E6,
      4_500n * E18,
      FLASH_LOOP_ROUTER_PARASWAP,
      sampleRouterData,
      26_572_210n,
    ]).toLowerCase(),
  );
  assert.equal(
    encodeExecuteDeLoopCall({
      repayShares: 123_456_789n,
      withdrawCollateralApy: 2_000n * E18,
      minUsdcOut: 2_500n * E6,
      routerMode: 'pendle',
      routerData: sampleRouterData,
      deadlineBlock: 26_572_215n,
    }),
    vaultIface.encodeFunctionData('executeDeLoop', [
      123_456_789n,
      2_000n * E18,
      2_500n * E6,
      FLASH_LOOP_ROUTER_PENDLE,
      sampleRouterData,
      26_572_215n,
    ]).toLowerCase(),
  );
  assert.equal(
    encodeOwnerDeLoopCall({
      repayShares: 0n,
      withdrawCollateralApy: 1_000n * E18,
      minUsdcOut: 900n * E6,
      routerMode: 'direct',
      routerData: '0x',
      deadlineBlock: 26_572_220n,
    }),
    vaultIface.encodeFunctionData('ownerDeLoop', [
      0n,
      1_000n * E18,
      900n * E6,
      FLASH_LOOP_ROUTER_DIRECT_AUTO,
      '0x',
      26_572_220n,
    ]).toLowerCase(),
  );
  assert.equal(encodeOwnerRepayCall(500n * E6, 0n), vaultIface.encodeFunctionData('ownerRepay', [500n * E6, 0n]).toLowerCase());
  assert.equal(encodeOwnerWithdrawCollateralCall(10n * E18, OWNER), vaultIface.encodeFunctionData('ownerWithdrawCollateral', [10n * E18, OWNER]).toLowerCase());
  assert.equal(encodeOwnerStartUnlockCall(20n * E18), vaultIface.encodeFunctionData('ownerStartUnlock', [20n * E18]).toLowerCase());
  assert.equal(encodeOwnerClaimUnlockCall(7n, OWNER), vaultIface.encodeFunctionData('ownerClaimUnlock', [7n, OWNER]).toLowerCase());
  assert.equal(encodeSetGuardConfigCall(DEFAULT_FLASH_LOOP_GUARD_CONFIG), vaultIface.encodeFunctionData('setGuardConfig', [cfgTuple]).toLowerCase());
  assert.equal(encodeSetRouterEnabledCall(true, false), vaultIface.encodeFunctionData('setRouterEnabled', [true, false]).toLowerCase());
  assert.equal(encodeSetOperatorCall(OPERATOR2), vaultIface.encodeFunctionData('setOperator', [OPERATOR2]).toLowerCase());
  assert.equal(encodePauseCall(), vaultIface.encodeFunctionData('pause').toLowerCase());
  assert.equal(encodeUnpauseCall(), vaultIface.encodeFunctionData('unpause').toLowerCase());
  assert.equal(encodeEmergencyPauseCall(), vaultIface.encodeFunctionData('emergencyPause').toLowerCase());
  assert.equal(encodeWithdrawTokenCall(USDC, OWNER, 1_000n), vaultIface.encodeFunctionData('withdrawToken', [USDC, OWNER, 1_000n]).toLowerCase());
  assert.equal(encodeRescueErc20Call(APX_USD, OWNER), vaultIface.encodeFunctionData('rescueERC20', [APX_USD, OWNER]).toLowerCase());
  assert.equal(encodeWithdrawEthCall(OWNER, 12345n), vaultIface.encodeFunctionData('withdrawETH', [OWNER, 12345n]).toLowerCase());
  assert.equal(encodeTransferOwnershipCall(NEW_OWNER), vaultIface.encodeFunctionData('transferOwnership', [NEW_OWNER]).toLowerCase());
  assert.equal(encodeAcceptOwnershipCall(), vaultIface.encodeFunctionData('acceptOwnership').toLowerCase());
  assert.equal(encodeCancelOwnershipTransferCall(), vaultIface.encodeFunctionData('cancelOwnershipTransfer').toLowerCase());
  assert.equal(encodeGetVaultStateCall(), vaultIface.encodeFunctionData('getVaultState').toLowerCase());
  assert.equal(encodeGetPositionStateCall(), vaultIface.encodeFunctionData('getPositionState').toLowerCase());
  assert.equal(encodeGetGuardConfigCall(), vaultIface.encodeFunctionData('getGuardConfig').toLowerCase());

  // 校验状态与仓位解码
  const vs = await w.readVaultState();
  assert.equal(vs.owner, OWNER);
  assert.equal(vs.operator, OPERATOR);
  assert.equal(vs.paused, false);
  assert.equal(vs.ownerMaxLtvBps, 6_800);
  assert.equal(vs.ownerMaxTotalDebtUsdc, 50_000n * E6);
  assert.equal(vs.allowParaswapRouter, true);
  assert.equal(vs.allowPendleRouter, true);
  assert.equal(vs.maxVaultRate, 3n * E18);

  const ps = await w.readPositionState();
  assert.equal(ps.collateralApy, 0n);
  assert.equal(ps.borrowShares, 0n);
  assert.equal(ps.debtUsdc, 0n);
  assert.equal(ps.cr, 90_000_000n);
  assert.equal(ps.crValid, true);
  assert.equal(ps.vaultRate, 1_500_000_000_000_000_000n);
  assert.equal(ps.ltvBps, 0n);
  assert.equal(ps.healthFactor1e4, (1n << 256n) - 1n);
  assert.equal(ps.morphoAvailableUsdc, 1_500_000n * E6);

  // ERC-165 / ERC-721Receiver 支持
  for (const [iid, expectTrue] of [['0x150b7a02', 1n], ['0x01ffc9a7', 1n], ['0xdeadbeef', 0n]] as const) {
    const res = await w.call(DEPLOYER, w.vault, vaultIface.encodeFunctionData('supportsInterface', [iid]), { isStatic: true });
    assert.ok(res.ok);
    assert.equal(new AbiReader(res.data).uint(0), expectTrue);
  }

  // TypeScript 离线护栏边界校验
  assert.throws(() => validateFlashLoopGuardConfig({ ...DEFAULT_FLASH_LOOP_GUARD_CONFIG, ownerMaxLtvBps: 8_201 }));
  assert.throws(() => validateFlashLoopGuardConfig({ ...DEFAULT_FLASH_LOOP_GUARD_CONFIG, ownerMaxLtvBps: 999 }));
  assert.throws(() => validateFlashLoopGuardConfig({ ...DEFAULT_FLASH_LOOP_GUARD_CONFIG, maxVaultRate: FLASH_LOOP_GUARD_BOUNDS.maxVaultRateMax + 1n }));
  assert.throws(() => validateFlashLoopGuardConfig({ ...DEFAULT_FLASH_LOOP_GUARD_CONFIG, ownerMinSellPrice: DEFAULT_FLASH_LOOP_GUARD_CONFIG.ownerMaxBuyPrice }));
  assert.throws(() => validateFlashLoopGuardConfig({ ...DEFAULT_FLASH_LOOP_GUARD_CONFIG, minSellCrRatioBps: 9_200 }));
  assert.throws(() => encodeFlashLoopDeployData(OWNER, OWNER));
});

test('冷热分权、Ownable2Step（禁 renounceOwnership）、ETH 拒收与提币抗重入', async () => {
  const w = await createWorld({ usdcSilent: true, usdcZeroReset: true });
  await w.mint(USDC, w.vault, 10_000n * E6);
  await w.mint(APX_USD, w.vault, 500n * E18);

  // 禁止 owner == 0 或 owner == operator 部署
  const cfgTuple = guardConfigToTuple(DEFAULT_FLASH_LOOP_GUARD_CONFIG);
  const cfgType = 'tuple(uint256,uint256,uint256,uint256,uint16,uint16,uint256,uint256,bool,uint256,uint16,uint256,bool,bool,uint256)';
  assert.equal((await w.call(DEPLOYER, null, FLASH_LOOP_CREATION_CODE + abiCoder.encode(['address', 'address', cfgType], ['0x' + '00'.repeat(20), OPERATOR, cfgTuple]).slice(2))).ok, false);
  assert.equal((await w.call(DEPLOYER, null, FLASH_LOOP_CREATION_CODE + abiCoder.encode(['address', 'address', cfgType], [OWNER, OWNER, cfgTuple]).slice(2))).ok, false);

  // operator / stranger 无法调用任何 owner 专属函数
  for (const caller of [OPERATOR, STRANGER]) {
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodeWithdrawTokenCall(USDC, caller, 1n))), selector('NotOwner()'));
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodeRescueErc20Call(APX_USD, caller))), selector('NotOwner()'));
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodeWithdrawEthCall(caller, 1n))), selector('NotOwner()'));
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodeSetGuardConfigCall(DEFAULT_FLASH_LOOP_GUARD_CONFIG))), selector('NotOwner()'));
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodeSetRouterEnabledCall(false, false))), selector('NotOwner()'));
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodeSetOperatorCall(OPERATOR2))), selector('NotOwner()'));
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodePauseCall())), selector('NotOwner()'));
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodeUnpauseCall())), selector('NotOwner()'));
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodeTransferOwnershipCall(NEW_OWNER))), selector('NotOwner()'));
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodeOwnerRepayCall(100n, 0n))), selector('NotOwner()'));
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodeOwnerWithdrawCollateralCall(100n, caller))), selector('NotOwner()'));
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodeOwnerStartUnlockCall(100n))), selector('NotOwner()'));
    assert.equal(errorSelectorOf(await w.call(caller, w.vault, encodeOwnerClaimUnlockCall(1n, caller))), selector('NotOwner()'));
    assert.equal(
      errorSelectorOf(await w.call(caller, w.vault, encodeOwnerDeLoopCall({
        repayShares: 0n,
        withdrawCollateralApy: 1n,
        minUsdcOut: 0n,
        routerMode: 'direct',
        deadlineBlock: w.getBlockNumber() + 5n,
      }))),
      selector('NotOwner()'),
    );
  }

  // owner / stranger 无法调用 operator 专属 executeFlashLoop / executeDeLoop
  for (const caller of [OWNER, STRANGER]) {
    assert.equal(
      errorSelectorOf(await w.call(caller, w.vault, encodeExecuteFlashLoopCall({
        equityUsdc: 1_000n * E6,
        flashAmountUsdc: 1_000n * E6,
        minApyOut: 1n,
        routerMode: 'direct',
        deadlineBlock: w.getBlockNumber() + 5n,
      }))),
      selector('NotOperator()'),
    );
    assert.equal(
      errorSelectorOf(await w.call(caller, w.vault, encodeExecuteDeLoopCall({
        repayShares: 0n,
        withdrawCollateralApy: 1n,
        minUsdcOut: 1n,
        routerMode: 'direct',
        deadlineBlock: w.getBlockNumber() + 5n,
      }))),
      selector('NotOperator()'),
    );
  }

  // operator 可 emergencyPause 但无权 unpause；owner 可 unpause
  assert.ok((await w.call(OPERATOR, w.vault, encodeEmergencyPauseCall())).ok);
  assert.equal((await w.readVaultState()).paused, true);
  assert.equal(errorSelectorOf(await w.call(OPERATOR, w.vault, encodeUnpauseCall())), selector('NotOwner()'));
  assert.ok((await w.call(OWNER, w.vault, encodeUnpauseCall())).ok);
  assert.equal((await w.readVaultState()).paused, false);

  // renounceOwnership 永久禁用
  assert.equal(errorSelectorOf(await w.call(OWNER, w.vault, vaultIface.encodeFunctionData('renounceOwnership'))), selector('OwnershipRenounceDisabled()'));

  // Ownable2Step 完整交接与冷热互斥校验
  assert.equal(errorSelectorOf(await w.call(OWNER, w.vault, encodeTransferOwnershipCall(OPERATOR))), selector('InvalidAddress()'));
  assert.ok((await w.call(OWNER, w.vault, encodeTransferOwnershipCall(NEW_OWNER))).ok);
  assert.equal(errorSelectorOf(await w.call(OWNER, w.vault, encodeSetOperatorCall(NEW_OWNER))), selector('InvalidAddress()'));
  assert.equal(errorSelectorOf(await w.call(STRANGER, w.vault, encodeAcceptOwnershipCall())), selector('NotPendingOwner()'));
  assert.ok((await w.call(OWNER, w.vault, encodeCancelOwnershipTransferCall())).ok);
  assert.equal(errorSelectorOf(await w.call(NEW_OWNER, w.vault, encodeAcceptOwnershipCall())), selector('NotPendingOwner()'));

  assert.ok((await w.call(OWNER, w.vault, encodeTransferOwnershipCall(NEW_OWNER))).ok);
  assert.ok((await w.call(NEW_OWNER, w.vault, encodeAcceptOwnershipCall())).ok);
  assert.equal((await w.readVaultState()).owner, NEW_OWNER);

  // ETH 拒收与强制注入后救援
  assert.equal(errorSelectorOf(await w.call(STRANGER, w.vault, '0x', { value: E18 })), selector('EthNotAccepted()'));
  assert.equal(errorSelectorOf(await w.call(STRANGER, w.vault, '0xdeadbeef', { value: E18 })), selector('EthNotAccepted()'));
  await w.fundEth(w.vault, 2n * E18);
  const beforeEth = await w.ethBalance(NEW_OWNER);
  assert.ok((await w.call(NEW_OWNER, w.vault, encodeWithdrawEthCall(NEW_OWNER, 2n * E18))).ok);
  assert.equal((await w.ethBalance(NEW_OWNER)) - beforeEth, 2n * E18);

  // silent ERC-20 withdrawToken 抗重入校验
  const reenterPayload = encodeWithdrawTokenCall(USDC, NEW_OWNER, 100n * E6);
  await w.sendMock(USDC, mockErc20Iface, 'setReenterHook', [w.vault, reenterPayload]);
  assert.ok((await w.call(NEW_OWNER, w.vault, encodeWithdrawTokenCall(USDC, NEW_OWNER, 1_000n * E6))).ok);
  const attempted = await w.call(DEPLOYER, USDC, mockErc20Iface.encodeFunctionData('reenterAttempted'), { isStatic: true });
  const succeeded = await w.call(DEPLOYER, USDC, mockErc20Iface.encodeFunctionData('reenterSucceeded'), { isStatic: true });
  assert.equal(new AbiReader(attempted.data).uint(0), 1n);
  assert.equal(new AbiReader(succeeded.data).uint(0), 0n);

  // rescueERC20
  assert.ok((await w.call(NEW_OWNER, w.vault, encodeRescueErc20Call(APX_USD, NEW_OWNER))).ok);
  assert.equal(await w.balanceOf(APX_USD, NEW_OWNER), 500n * E18);
});

test('Direct Auto（ROUTER_DIRECT_AUTO=0）：自动比价择优（Curve 折价胜 deposit 与反之）、零杠杆与直连平仓', async () => {
  const w = await createWorld({ usdcZeroReset: true });
  await w.mint(USDC, w.vault, 20_000n * E6);

  // 场景 A：Curve apyUSD/apxUSD (100/147) 优于 deposit (100/150) -> 应自动选 Curve
  const openA = await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
    equityUsdc: 3_000n * E6,
    flashAmountUsdc: 6_000n * E6,
    minApyOut: 7_500n * E18,
    routerMode: 'direct',
    deadlineBlock: w.getBlockNumber() + 2n,
  }));
  assert.ok(openA.ok, `Direct Auto 选 Curve 开仓失败：${openA.data}`);
  const [colA, debtA] = vaultIface.decodeFunctionResult('executeFlashLoop', openA.data);
  // 9,000 USDC -> 11,250 apxUSD -> 11,250 * 100 / 147 = 7,653.0612... apyUSD
  assert.ok(colA > 7_650n * E18 && colA < 7_660n * E18);
  assert.ok(debtA >= 6_000n * E6 && debtA <= 6_000n * E6 + 2n);

  const curveCount1 = new AbiReader((await w.call(DEPLOYER, CURVE_APY_APX, mockCurveIface.encodeFunctionData('exchangeCount'), { isStatic: true })).data).uint(0);
  const depCount1 = new AbiReader((await w.call(DEPLOYER, APY_USD, mockApyIface.encodeFunctionData('depositCount'), { isStatic: true })).data).uint(0);
  assert.equal(curveCount1, 1n);
  assert.equal(depCount1, 0n);
  await w.assertZeroAllowances();

  // 场景 B：调差 Curve apyUSD/apxUSD 报价至 100/155（劣于 deposit 100/150）-> 应自动切换 apyUSD.deposit()
  await w.sendMock(CURVE_APY_APX, mockCurveIface, 'configure', [APY_USD, APX_USD, 149n, 100n, 100n, 155n]);
  const openB = await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
    equityUsdc: 2_000n * E6,
    flashAmountUsdc: 4_000n * E6,
    minApyOut: 4_900n * E18,
    routerMode: 'direct',
    deadlineBlock: w.getBlockNumber() + 2n,
  }));
  assert.ok(openB.ok, `Direct Auto 选 deposit 开仓失败：${openB.data}`);
  const [colB] = vaultIface.decodeFunctionResult('executeFlashLoop', openB.data);
  // 6,000 USDC -> 7,500 apxUSD -> deposit @ 1.50 = 5,000 apyUSD
  assert.equal(colB, 5_000n * E18);

  const curveCount2 = new AbiReader((await w.call(DEPLOYER, CURVE_APY_APX, mockCurveIface.encodeFunctionData('exchangeCount'), { isStatic: true })).data).uint(0);
  const depCount2 = new AbiReader((await w.call(DEPLOYER, APY_USD, mockApyIface.encodeFunctionData('depositCount'), { isStatic: true })).data).uint(0);
  assert.equal(curveCount2, 1n);
  assert.equal(depCount2, 1n);

  // 场景 C：Curve get_dy 回滚时仍优雅回退 deposit()，且支持 flashAmountUsdc = 0 零杠杆开仓
  await w.sendMock(CURVE_APY_APX, mockCurveIface, 'setRevertGetDy', [true]);
  const openC = await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
    equityUsdc: 1_200n * E6,
    flashAmountUsdc: 0n,
    minApyOut: 1_000n * E18,
    routerMode: 'direct',
    deadlineBlock: w.getBlockNumber() + 2n,
  }));
  assert.ok(openC.ok, `零杠杆回退 deposit 失败：${openC.data}`);
  const [colC, debtC] = vaultIface.decodeFunctionResult('executeFlashLoop', openC.data);
  assert.equal(colC, 1_000n * E18);
  assert.equal(debtC, 0n);

  // 场景 D：Direct Auto 零闪电贷平仓全额还清债务
  await w.sendMock(CURVE_APY_APX, mockCurveIface, 'setRevertGetDy', [false]);
  const posBeforeClose = await w.readPositionState();
  assert.ok(posBeforeClose.borrowShares > 0n);
  const closeRes = await w.call(OPERATOR, w.vault, encodeExecuteDeLoopCall({
    repayShares: posBeforeClose.borrowShares,
    withdrawCollateralApy: posBeforeClose.collateralApy,
    minUsdcOut: 18_000n * E6,
    routerMode: 'direct',
    deadlineBlock: w.getBlockNumber() + 2n,
  }));
  assert.ok(closeRes.ok, `Direct Auto 平仓失败：${closeRes.data}`);
  const posAfterClose = await w.readPositionState();
  assert.equal(posAfterClose.collateralApy, 0n);
  assert.equal(posAfterClose.borrowShares, 0n);
  assert.equal(posAfterClose.debtUsdc, 0n);
  // 买入 0.80 折价、回归 0.96 卖出，盈利落入 vault USDC 余额
  assert.ok(posAfterClose.usdcBalance > 20_000n * E6);
  await w.assertZeroAllowances();
});

test('ParaSwap V6.2 与 Pendle V4 聚合路由开平仓、路由独立开关与链/过期/预言机护栏', async () => {
  const w = await createWorld();
  await w.mint(USDC, w.vault, 20_000n * E6);

  // ParaSwap V6.2 开仓：花 10,000 USDC（自有 4,000 + 闪贷 6,000）买 8,500 apyUSD（均价 1.176 < 1.242 上限）
  const psBuyData = mockRouterIface.encodeFunctionData('swapExactIn', [
    USDC,
    APY_USD,
    10_000n * E6,
    8_500n * E18,
    w.vault,
  ]);
  const psOpen = await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
    equityUsdc: 4_000n * E6,
    flashAmountUsdc: 6_000n * E6,
    minApyOut: 8_500n * E18,
    routerMode: 'paraswap',
    routerData: psBuyData,
    deadlineBlock: w.getBlockNumber() + 2n,
  }));
  assert.ok(psOpen.ok, `ParaSwap 开仓失败：${psOpen.data}`);
  await w.assertZeroAllowances();

  // Pendle V4 平仓：卖 4,000 apyUSD 换 5,800 USDC（均价 1.45 > 1.41 卖价下限）并还一半债务
  const posMid = await w.readPositionState();
  const halfShares = posMid.borrowShares / 2n;
  const pdSellData = mockRouterIface.encodeFunctionData('swapExactIn', [
    APY_USD,
    USDC,
    4_000n * E18,
    5_800n * E6,
    w.vault,
  ]);
  const pdClose = await w.call(OPERATOR, w.vault, encodeExecuteDeLoopCall({
    repayShares: halfShares,
    withdrawCollateralApy: 4_000n * E18,
    minUsdcOut: 5_800n * E6,
    routerMode: 'pendle',
    routerData: pdSellData,
    deadlineBlock: w.getBlockNumber() + 2n,
  }));
  assert.ok(pdClose.ok, `Pendle 平仓失败：${pdClose.data}`);
  await w.assertZeroAllowances();

  // 护栏 5：owner 独立关闭 Pendle 后再调 Pendle 必须回滚 RouterDisabled()，而 ParaSwap 仍正常
  assert.ok((await w.call(OWNER, w.vault, encodeSetRouterEnabledCall(true, false))).ok);
  assert.equal(
    errorSelectorOf(await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
      equityUsdc: 2_000n * E6,
      flashAmountUsdc: 3_000n * E6,
      minApyOut: 4_200n * E18,
      routerMode: 'pendle',
      routerData: psBuyData,
      deadlineBlock: w.getBlockNumber() + 2n,
    }))),
    selector('RouterDisabled()'),
  );
  // 同样阻断 ownerDeLoop 误用已关闭的可升级代理路由
  assert.equal(
    errorSelectorOf(await w.call(OWNER, w.vault, encodeOwnerDeLoopCall({
      repayShares: 0n,
      withdrawCollateralApy: 100n * E18,
      minUsdcOut: 100n * E6,
      routerMode: 'pendle',
      routerData: pdSellData,
      deadlineBlock: w.getBlockNumber() + 2n,
    }))),
    selector('RouterDisabled()'),
  );

  // 非法路由模式 / direct 非空 routerData / 外部路由过短 calldata
  const rawInvalidMode = vaultIface.encodeFunctionData('executeFlashLoop', [
    1_000n * E6, 1_000n * E6, 1_000n * E18, 3, '0x12345678', w.getBlockNumber() + 2n,
  ]);
  assert.equal(errorSelectorOf(await w.call(OPERATOR, w.vault, rawInvalidMode)), selector('InvalidRouterMode()'));
  const rawDirectNonEmpty = vaultIface.encodeFunctionData('executeFlashLoop', [
    1_000n * E6, 1_000n * E6, 1_000n * E18, 0, '0x12345678', w.getBlockNumber() + 2n,
  ]);
  assert.equal(errorSelectorOf(await w.call(OPERATOR, w.vault, rawDirectNonEmpty)), selector('InvalidRouterMode()'));
  const rawShortData = vaultIface.encodeFunctionData('executeFlashLoop', [
    1_000n * E6, 1_000n * E6, 1_000n * E18, 1, '0x1234', w.getBlockNumber() + 2n,
  ]);
  assert.equal(errorSelectorOf(await w.call(OPERATOR, w.vault, rawShortData)), selector('InvalidRouterMode()'));

  // 区块过期与暂停拦截
  assert.equal(
    errorSelectorOf(await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
      equityUsdc: 1_000n * E6,
      flashAmountUsdc: 0n,
      minApyOut: 1n,
      routerMode: 'direct',
      deadlineBlock: w.getBlockNumber() - 1n,
    }))),
    selector('DeadlineExpired()'),
  );

  // CR 过期 / 越界 / 故障 + vaultRate 越界 + Morpho 预言机为 0 全部拦截，且 getPositionState 不回滚
  await w.setCr(90_000_000n, w.getTimestamp() - BigInt(DEFAULT_FLASH_LOOP_GUARD_CONFIG.maxOracleStaleSec) - 1n);
  assert.equal((await w.readPositionState()).crValid, false);
  assert.equal(
    errorSelectorOf(await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
      equityUsdc: 1_000n * E6, flashAmountUsdc: 0n, minApyOut: 1n, routerMode: 'direct', deadlineBlock: w.getBlockNumber() + 2n,
    }))),
    selector('OracleStale()'),
  );

  await w.setCr(69_999_999n); // < minOracleCr (70_000_000)
  assert.equal((await w.readPositionState()).crValid, false);
  assert.equal(
    errorSelectorOf(await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
      equityUsdc: 1_000n * E6, flashAmountUsdc: 0n, minApyOut: 1n, routerMode: 'direct', deadlineBlock: w.getBlockNumber() + 2n,
    }))),
    selector('OracleOutOfBounds()'),
  );

  await w.setCr(90_000_000n);
  await w.sendMock(APY_USD, mockApyIface, 'setVaultRate', [3_000_000_000_000_000_001n]); // > maxVaultRate (3e18)
  assert.equal(
    errorSelectorOf(await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
      equityUsdc: 1_000n * E6, flashAmountUsdc: 0n, minApyOut: 1n, routerMode: 'direct', deadlineBlock: w.getBlockNumber() + 2n,
    }))),
    selector('VaultRateOutOfBounds()'),
  );
  await w.sendMock(APY_USD, mockApyIface, 'setVaultRate', [1_500_000_000_000_000_000n]);
  await w.sendMock(MORPHO_ORACLE, mockMorphoOracleIface, 'setPrice', [0n]);
  assert.equal(
    errorSelectorOf(await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
      equityUsdc: 1_000n * E6, flashAmountUsdc: 0n, minApyOut: 1n, routerMode: 'direct', deadlineBlock: w.getBlockNumber() + 2n,
    }))),
    selector('MorphoOracleInvalid()'),
  );

  // 非以太坊主网（Sepolia）拒绝 executeFlashLoop / executeDeLoop
  const sep = await createWorld({ chain: 'sepolia' });
  await sep.mint(USDC, sep.vault, 5_000n * E6);
  assert.equal(
    errorSelectorOf(await sep.call(OPERATOR, sep.vault, encodeExecuteFlashLoopCall({
      equityUsdc: 1_000n * E6, flashAmountUsdc: 0n, minApyOut: 1n, routerMode: 'direct', deadlineBlock: sep.getBlockNumber() + 2n,
    }))),
    selector('WrongChain()'),
  );
});

test('6 大零信任防逃逸安全验证：边际 LTV 隔离、跨边防对敲、回调锁抗重入、防伪造 NFT 注入、残余授权检测', async () => {
  const w = await createWorld();
  await w.mint(USDC, w.vault, 30_000n * E6);
  await w.mint(APX_USD, w.vault, 1_000n * E18);

  // ---- 安全校验 1：严防借既有存量抵押品 LTV 空间盗刷（边际 LTV 护栏） ----
  // 先无杠杆存入 10,000 apyUSD 作为存量抵押（oracle 价值 13,500 USDC，0 负债）
  await w.mint(APY_USD, MORPHO, 10_000n * E18);
  await w.sendMock(MORPHO, mockMorphoIface, 'setPosition', [MORPHO_MARKET_ID, w.vault, 10_000n * E18, 0n]);

  // 试图只新增 1,000 apyUSD 抵押（68% 边际上限仅 918 USDC），但借 1,100 USDC（全仓 LTV 仅 1100/14850 = 7.4% < 68%，
  // 且单价 1100 / 1000 = $1.10 < effectiveMaxBuyApy $1.242，唯有边际 LTV 护栏能精准拦截！）
  const overMarginalBuyData = mockRouterIface.encodeFunctionData('swapExactIn', [
    USDC,
    APY_USD,
    1_100n * E6,
    1_000n * E18,
    w.vault,
  ]);
  assert.equal(
    errorSelectorOf(await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
      equityUsdc: 0n,
      flashAmountUsdc: 1_100n * E6,
      minApyOut: 1_000n * E18,
      routerMode: 'paraswap',
      routerData: overMarginalBuyData,
      deadlineBlock: w.getBlockNumber() + 2n,
    }))),
    selector('MarginalLtvExceeded()'),
  );

  // 单笔 1-wei 超买价护栏拦截（cr=0.90, disc=8% -> effectiveMaxBuyApx=0.828, vaultRate=1.5 -> effectiveMaxBuyApy=1.242e8）
  // 买 1,000 apyUSD 最多可花 1,242.000000 USDC；花 1,242.000001 USDC 必须回滚 PriceOutOfBounds()
  const oneWeiTooExpensiveData = mockRouterIface.encodeFunctionData('swapExactIn', [
    USDC,
    APY_USD,
    1_242n * E6 + 1n,
    1_000n * E18,
    w.vault,
  ]);
  assert.equal(
    errorSelectorOf(await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
      equityUsdc: 1_242n * E6 + 1n,
      flashAmountUsdc: 0n,
      minApyOut: 1_000n * E18,
      routerMode: 'paraswap',
      routerData: oneWeiTooExpensiveData,
      deadlineBlock: w.getBlockNumber() + 2n,
    }))),
    selector('PriceOutOfBounds()'),
  );

  // 全仓总债上限拦截（ownerMaxTotalDebtUsdc = 50_000e6，设低为 2_000e6 后借 2_500e6 必须回滚）
  assert.ok((await w.call(OWNER, w.vault, encodeSetGuardConfigCall({
    ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
    ownerMaxTotalDebtUsdc: 2_000n * E6,
  }))).ok);
  const overDebtCapData = mockRouterIface.encodeFunctionData('swapExactIn', [
    USDC,
    APY_USD,
    4_000n * E6,
    3_500n * E18,
    w.vault,
  ]);
  assert.equal(
    errorSelectorOf(await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
      equityUsdc: 1_500n * E6,
      flashAmountUsdc: 2_500n * E6,
      minApyOut: 3_500n * E18,
      routerMode: 'paraswap',
      routerData: overDebtCapData,
      deadlineBlock: w.getBlockNumber() + 2n,
    }))),
    selector('DebtLimitExceeded()'),
  );
  assert.ok((await w.call(OWNER, w.vault, encodeSetGuardConfigCall(DEFAULT_FLASH_LOOP_GUARD_CONFIG))).ok);

  // 试图少花 USDC 并借钱留作 U1 > U0（违反余额单调守恒 U1 <= U0）
  const partialSpendData = mockRouterIface.encodeFunctionData('swapExactIn', [
    USDC,
    APY_USD,
    2_000n * E6,
    4_000n * E18,
    w.vault,
  ]);
  assert.equal(
    errorSelectorOf(await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
      equityUsdc: 1_000n * E6,
      flashAmountUsdc: 3_000n * E6,
      minApyOut: 4_000n * E18,
      routerMode: 'paraswap',
      routerData: partialSpendData,
      deadlineBlock: w.getBlockNumber() + 2n,
    }))),
    selector('BalanceInvariantViolated()'),
  );

  // ---- 安全校验 2：跨边价格隔离（严防高买低卖对敲洗空；绕过 TS 校验直发链上验证合约拦截） ----
  assert.equal(
    errorSelectorOf(await w.call(OWNER, w.vault, vaultIface.encodeFunctionData('setGuardConfig', [guardConfigToTuple({
      ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
      ownerMinSellPrice: DEFAULT_FLASH_LOOP_GUARD_CONFIG.ownerMaxBuyPrice,
    })]))),
    selector('InvalidGuardConfig()'),
  );
  assert.equal(
    errorSelectorOf(await w.call(OWNER, w.vault, vaultIface.encodeFunctionData('setGuardConfig', [guardConfigToTuple({
      ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
      minSellCrRatioBps: 9_200, // == 10000 - 800
    })]))),
    selector('InvalidGuardConfig()'),
  );

  // 正常开一笔仓后，试图低于 effectiveMinSellApy (= 0.94 * 1.50 = 1.41) 1 wei 卖出平仓必须回滚
  const okBuyData = mockRouterIface.encodeFunctionData('swapExactIn', [
    USDC,
    APY_USD,
    5_000n * E6,
    4_500n * E18,
    w.vault,
  ]);
  assert.ok((await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
    equityUsdc: 2_000n * E6,
    flashAmountUsdc: 3_000n * E6,
    minApyOut: 4_500n * E18,
    routerMode: 'paraswap',
    routerData: okBuyData,
    deadlineBlock: w.getBlockNumber() + 2n,
  }))).ok);

  const posNow = await w.readPositionState();
  const oneWeiTooCheapSellData = mockRouterIface.encodeFunctionData('swapExactIn', [
    APY_USD,
    USDC,
    2_000n * E18,
    2_820n * E6 - 1n, // 2000 * 1.41 = 2820.000000 USDC
    w.vault,
  ]);
  assert.equal(
    errorSelectorOf(await w.call(OPERATOR, w.vault, encodeExecuteDeLoopCall({
      repayShares: posNow.borrowShares / 2n,
      withdrawCollateralApy: 2_000n * E18,
      minUsdcOut: 2_000n * E6,
      routerMode: 'paraswap',
      routerData: oneWeiTooCheapSellData,
      deadlineBlock: w.getBlockNumber() + 2n,
    }))),
    selector('PriceOutOfBounds()'),
  );

  // 补差额超过 maxEquityTopUpPerTxUsdc (2,000 USDC) 拦截：还 3,000 债只卖 500 apyUSD 换 750 USDC（需补 2,250 USDC）
  const overTopUpSellData = mockRouterIface.encodeFunctionData('swapExactIn', [
    APY_USD,
    USDC,
    500n * E18,
    750n * E6,
    w.vault,
  ]);
  assert.equal(
    errorSelectorOf(await w.call(OPERATOR, w.vault, encodeExecuteDeLoopCall({
      repayShares: posNow.borrowShares,
      withdrawCollateralApy: 500n * E18,
      minUsdcOut: 750n * E6,
      routerMode: 'paraswap',
      routerData: overTopUpSellData,
      deadlineBlock: w.getBlockNumber() + 2n,
    }))),
    selector('EquityLimitExceeded()'),
  );

  // 关闭 allowOperatorDeLoop 时拒绝热钱包平仓
  assert.ok((await w.call(OWNER, w.vault, encodeSetGuardConfigCall({
    ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
    allowOperatorDeLoop: false,
  }))).ok);
  assert.equal(
    errorSelectorOf(await w.call(OPERATOR, w.vault, encodeExecuteDeLoopCall({
      repayShares: posNow.borrowShares,
      withdrawCollateralApy: 3_000n * E18,
      minUsdcOut: 4_300n * E6,
      routerMode: 'direct',
      deadlineBlock: w.getBlockNumber() + 2n,
    }))),
    selector('OperatorDeLoopDisabled()'),
  );
  assert.ok((await w.call(OWNER, w.vault, encodeSetGuardConfigCall(DEFAULT_FLASH_LOOP_GUARD_CONFIG))).ok);

  // ---- 安全校验 3：回调锁与抗重入（直接调用、路由内重入、跳过回调、ETH 回流、非目标代币扣款） ----
  assert.equal(
    errorSelectorOf(await w.call(STRANGER, w.vault, vaultIface.encodeFunctionData('onMorphoFlashLoan', [100n, '0x']))),
    selector('InvalidCallback()'),
  );
  assert.equal(
    errorSelectorOf(await w.call(STRANGER, w.vault, vaultIface.encodeFunctionData('onMorphoRepay', [100n, '0x']))),
    selector('InvalidCallback()'),
  );
  // 若 Morpho 异常未触发回调，_expectedCallback 未清零必须回滚
  await w.sendMock(MORPHO, mockMorphoIface, 'setSkipCallback', [true]);
  assert.equal(
    (await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
      equityUsdc: 1_000n * E6,
      flashAmountUsdc: 1_000n * E6,
      minApyOut: 1_500n * E18,
      routerMode: 'direct',
      deadlineBlock: w.getBlockNumber() + 2n,
    }))).ok,
    false,
  );
  await w.sendMock(MORPHO, mockMorphoIface, 'setSkipCallback', [false]);

  // 路由内重入 onMorphoFlashLoan / onMorphoRepay / executeFlashLoop 全部失败（单次锁在回调首行已清零 + nonReentrant）
  for (const reenterCall of [
    vaultIface.encodeFunctionData('onMorphoFlashLoan', [100n, '0x']),
    vaultIface.encodeFunctionData('onMorphoRepay', [100n, '0x']),
    encodeExecuteFlashLoopCall({
      equityUsdc: 100n * E6,
      flashAmountUsdc: 0n,
      minApyOut: 1n,
      routerMode: 'direct',
      deadlineBlock: w.getBlockNumber() + 2n,
    }),
  ]) {
    const reenterRouterData = mockRouterIface.encodeFunctionData('swapAndReenter', [
      USDC,
      APY_USD,
      2_000n * E6,
      1_800n * E18,
      w.vault,
      reenterCall,
      true,
    ]);
    assert.equal(
      errorSelectorOf(await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
        equityUsdc: 1_000n * E6,
        flashAmountUsdc: 1_000n * E6,
        minApyOut: 1_800n * E18,
        routerMode: 'paraswap',
        routerData: reenterRouterData,
        deadlineBlock: w.getBlockNumber() + 2n,
      }))),
      selector('RouterCallFailed()'),
    );
  }

  // 即使路由吞掉重入回滚继续完成兑换，也记录 lastReenterSucceeded === false
  const silentReenterData = mockRouterIface.encodeFunctionData('swapAndReenter', [
    USDC,
    APY_USD,
    2_000n * E6,
    1_800n * E18,
    w.vault,
    vaultIface.encodeFunctionData('onMorphoFlashLoan', [100n, '0x']),
    false,
  ]);
  assert.ok((await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
    equityUsdc: 1_000n * E6,
    flashAmountUsdc: 1_000n * E6,
    minApyOut: 1_800n * E18,
    routerMode: 'paraswap',
    routerData: silentReenterData,
    deadlineBlock: w.getBlockNumber() + 2n,
  }))).ok);
  assert.equal(new AbiReader((await w.call(DEPLOYER, PARASWAP_V62, mockRouterIface.encodeFunctionData('lastReenterAttempted'), { isStatic: true })).data).uint(0), 1n);
  assert.equal(new AbiReader((await w.call(DEPLOYER, PARASWAP_V62, mockRouterIface.encodeFunctionData('lastReenterSucceeded'), { isStatic: true })).data).uint(0), 0n);

  // 路由试图退回 ETH 给金库必须被 receive() EthNotAccepted() 拦截
  const ethRefundData = mockRouterIface.encodeFunctionData('swapAndSendEth', [
    USDC,
    APY_USD,
    2_000n * E6,
    1_800n * E18,
    1n,
  ]);
  assert.equal(
    errorSelectorOf(await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
      equityUsdc: 1_000n * E6,
      flashAmountUsdc: 1_000n * E6,
      minApyOut: 1_800n * E18,
      routerMode: 'paraswap',
      routerData: ethRefundData,
      deadlineBlock: w.getBlockNumber() + 2n,
    }))),
    selector('RouterCallFailed()'),
  );

  // 路由试图顺手扣走非目标代币 apxUSD 失败（未授权）
  const extraDrainData = mockRouterIface.encodeFunctionData('swapWithExtraDrain', [
    USDC,
    APY_USD,
    2_000n * E6,
    1_800n * E18,
    APX_USD,
    1n * E18,
    STRANGER,
  ]);
  assert.equal(
    errorSelectorOf(await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
      equityUsdc: 1_000n * E6,
      flashAmountUsdc: 1_000n * E6,
      minApyOut: 1_800n * E18,
      routerMode: 'paraswap',
      routerData: extraDrainData,
      deadlineBlock: w.getBlockNumber() + 2n,
    }))),
    selector('RouterCallFailed()'),
  );

  // ---- 安全校验 4：严防伪造 NFT 注入 onERC721Received ----
  const fakeNft = await w.deployContract('MockFakeNft');
  assert.equal(
    (await w.call(STRANGER, fakeNft, mockFakeNftIface.encodeFunctionData('safeMintTo', [w.vault, 1n]))).ok,
    false,
  );
  // 即便是真实 UNLOCK_RECEIPT 地址，在非 ownerStartUnlock 窗口内主动推送 NFT 也必须拒绝
  assert.equal(
    (await w.call(STRANGER, UNLOCK_RECEIPT, mockReceiptIface.encodeFunctionData('mintFor', [w.vault, 100n * E18]))).ok,
    false,
  );

  // ---- 安全校验 6：残余授权零容忍断言（ResidualAllowance） ----
  // 模拟异常代币在 approve(router, 0) 后不归零授权 -> 交易必须整笔回滚 ResidualAllowance()
  await w.sendMock(USDC, mockErc20Iface, 'setStickyAllowance', [true]);
  const partialForStickyData = mockRouterIface.encodeFunctionData('swapExactIn', [
    USDC,
    APY_USD,
    900n * E6, // 仅消耗 900/1000，留 100 残余授权触发归零校验
    900n * E18,
    w.vault,
  ]);
  assert.equal(
    errorSelectorOf(await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
      equityUsdc: 1_000n * E6,
      flashAmountUsdc: 0n,
      minApyOut: 900n * E18,
      routerMode: 'paraswap',
      routerData: partialForStickyData,
      deadlineBlock: w.getBlockNumber() + 2n,
    }))),
    selector('ResidualAllowance()'),
  );
  await w.sendMock(USDC, mockErc20Iface, 'setStickyAllowance', [false]);
  await w.assertZeroAllowances();
});

test('Morpho 100% 利用率下 onMorphoRepay 零闪贷平仓、ownerDeLoop 危机逃生与 ownerStartUnlock/ownerClaimUnlock 闭环', async () => {
  const w = await createWorld();
  await w.mint(USDC, w.vault, 20_000n * E6);

  // 先正常开一笔循环贷仓位
  const buyData = mockRouterIface.encodeFunctionData('swapExactIn', [
    USDC,
    APY_USD,
    10_000n * E6,
    8_600n * E18,
    w.vault,
  ]);
  assert.ok((await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
    equityUsdc: 4_000n * E6,
    flashAmountUsdc: 6_000n * E6,
    minApyOut: 8_600n * E18,
    routerMode: 'paraswap',
    routerData: buyData,
    deadlineBlock: w.getBlockNumber() + 2n,
  }))).ok);

  // 将 Morpho 市场打到 100% 利用率（可用流动性 = 0，甚至把 Morpho 单例 USDC 清零）
  const marketRes = await w.call(DEPLOYER, MORPHO, mockMorphoIface.encodeFunctionData('market', [MORPHO_MARKET_ID]), { isStatic: true });
  const [, , totalBorrowAssets, totalBorrowShares] = mockMorphoIface.decodeFunctionResult('market', marketRes.data);
  await w.sendMock(MORPHO, mockMorphoIface, 'setMarketTotals', [
    MORPHO_MARKET_ID,
    totalBorrowAssets,
    totalBorrowAssets,
    totalBorrowShares,
  ]);
  const morphoBal = await w.balanceOf(USDC, MORPHO);
  await w.sendMock(USDC, mockErc20Iface, 'burn', [MORPHO, morphoBal]);

  const pos100 = await w.readPositionState();
  assert.equal(pos100.morphoAvailableUsdc, 0n);

  // 100% 利用率下，新借贷开仓必然因池子无 USDC 失败，但 executeDeLoop 靠原生 onMorphoRepay 照常平仓一半！
  const halfShares = pos100.borrowShares / 2n;
  const sellHalfData = mockRouterIface.encodeFunctionData('swapExactIn', [
    APY_USD,
    USDC,
    3_000n * E18,
    4_400n * E6,
    w.vault,
  ]);
  const deloop100 = await w.call(OPERATOR, w.vault, encodeExecuteDeLoopCall({
    repayShares: halfShares,
    withdrawCollateralApy: 3_000n * E18,
    minUsdcOut: 4_400n * E6,
    routerMode: 'pendle',
    routerData: sellHalfData,
    deadlineBlock: w.getBlockNumber() + 2n,
  }));
  assert.ok(deloop100.ok, `100% 利用率零闪贷平仓失败：${deloop100.data}`);
  await w.assertZeroAllowances();

  // ---- ownerDeLoop 极端危机逃生（paused + CR 失效 + 现货暴跌跌穿卖价护栏） ----
  assert.ok((await w.call(OWNER, w.vault, encodePauseCall())).ok);
  await w.sendMock(CR_ORACLE, mockCrIface, 'setFaultMode', [true, false]);

  const posCrisis = await w.readPositionState();
  assert.equal(posCrisis.crValid, false);

  // 极端崩盘：2,000 apyUSD 仅卖出 2,000 USDC（$1.00 << $1.41），且需要从金库补足剩余 ~1,000 USDC 还债
  const crashSellData = mockRouterIface.encodeFunctionData('swapExactIn', [
    APY_USD,
    USDC,
    2_000n * E18,
    2_000n * E6,
    w.vault,
  ]);
  // operator 在暂停与预言机故障下被完全阻断
  assert.equal(
    errorSelectorOf(await w.call(OPERATOR, w.vault, encodeExecuteDeLoopCall({
      repayShares: posCrisis.borrowShares,
      withdrawCollateralApy: 2_000n * E18,
      minUsdcOut: 2_000n * E6,
      routerMode: 'paraswap',
      routerData: crashSellData,
      deadlineBlock: w.getBlockNumber() + 2n,
    }))),
    selector('VaultPaused()'),
  );
  // ownerDeLoop 成功绕过 paused / CR / 卖价护栏 / 补差上限完成逃生清债
  const escapeRes = await w.call(OWNER, w.vault, encodeOwnerDeLoopCall({
    repayShares: posCrisis.borrowShares,
    withdrawCollateralApy: 2_000n * E18,
    minUsdcOut: 2_000n * E6,
    routerMode: 'paraswap',
    routerData: crashSellData,
    deadlineBlock: w.getBlockNumber() + 2n,
  }));
  assert.ok(escapeRes.ok, `ownerDeLoop 危机逃生失败：${escapeRes.data}`);
  const posAfterEscape = await w.readPositionState();
  assert.equal(posAfterEscape.borrowShares, 0n);
  assert.equal(posAfterEscape.debtUsdc, 0n);
  assert.equal(posAfterEscape.collateralApy, 3_600n * E18);

  // ---- ownerWithdrawCollateral -> ownerStartUnlock -> 等待 3 天 -> ownerClaimUnlock 全闭环 ----
  assert.ok((await w.call(OWNER, w.vault, encodeOwnerWithdrawCollateralCall(3_600n * E18, w.vault))).ok);
  assert.equal(await w.balanceOf(APY_USD, w.vault), 3_600n * E18);

  const unlockRes = await w.call(OWNER, w.vault, encodeOwnerStartUnlockCall(3_600n * E18));
  assert.ok(unlockRes.ok, `ownerStartUnlock 失败：${unlockRes.data}`);
  const [unlockAssets, tokenId] = vaultIface.decodeFunctionResult('ownerStartUnlock', unlockRes.data);
  assert.equal(tokenId, 1n);
  // 3,600 apyUSD * 1.50 = 5,400 apxUSD，扣 10 bps 预付费 = 5,394.6 apxUSD
  assert.equal(unlockAssets, 5_394_600_000_000_000_000_000n);
  assert.equal(await w.balanceOf(APY_USD, w.vault), 0n);

  // 未满 3 天硬锁期不可 claim
  assert.equal((await w.call(OWNER, w.vault, encodeOwnerClaimUnlockCall(tokenId, OWNER))).ok, false);

  // 推进 3 天后成功 claim，净 apxUSD 直达冷钱包 OWNER
  w.advanceTime(3n * 86_400n + 1n);
  const claimRes = await w.call(OWNER, w.vault, encodeOwnerClaimUnlockCall(tokenId, OWNER));
  assert.ok(claimRes.ok, `ownerClaimUnlock 失败：${claimRes.data}`);
  const [claimedAmount] = vaultIface.decodeFunctionResult('ownerClaimUnlock', claimRes.data);
  // 再扣 mock claimFee 100 bps (1%)
  const expectedNetApx = unlockAssets - (unlockAssets * 100n) / 10_000n;
  assert.equal(claimedAmount, expectedNetApx);
  assert.equal(await w.balanceOf(APX_USD, OWNER), expectedNetApx);

  // ---- 验证 ownerRepay（按资产与按份额） ----
  await w.sendMock(CR_ORACLE, mockCrIface, 'setFaultMode', [false, false]);
  assert.ok((await w.call(OWNER, w.vault, encodeUnpauseCall())).ok);
  await w.sendMock(USDC, mockErc20Iface, 'mint', [MORPHO, 1_000_000n * E6]);
  await w.sendMock(MORPHO, mockMorphoIface, 'setMarketTotals', [
    MORPHO_MARKET_ID,
    1_000_000n * E6,
    100_000n * E6,
    100_000n * E6 * 1_000_000n,
  ]);
  const buyAgainData = mockRouterIface.encodeFunctionData('swapExactIn', [
    USDC, APY_USD, 4_000n * E6, 3_600n * E18, w.vault,
  ]);
  assert.ok((await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
    equityUsdc: 1_500n * E6,
    flashAmountUsdc: 2_500n * E6,
    minApyOut: 3_600n * E18,
    routerMode: 'paraswap',
    routerData: buyAgainData,
    deadlineBlock: w.getBlockNumber() + 2n,
  }))).ok);
  assert.ok((await w.call(OWNER, w.vault, encodeOwnerRepayCall(500n * E6, 0n))).ok);
  const posAfterPartialRepay = await w.readPositionState();
  assert.ok((await w.call(OWNER, w.vault, encodeOwnerRepayCall(0n, posAfterPartialRepay.borrowShares))).ok);
  assert.equal((await w.readPositionState()).debtUsdc, 0n);
  await w.assertZeroAllowances();
});

test('确定性 Fuzz 状态机不变量测试：多轮随机开平仓、路由切换与护栏边界全量守恒', async () => {
  const w = await createWorld();
  await w.mint(USDC, w.vault, 100_000n * E6);

  // 确定性 LCG PRNG（可完全复现）
  let seed = 0x5f3759dfn;
  const nextRand = (): bigint => {
    seed = (seed * 1664525n + 1013904223n) & 0xffffffffn;
    return seed;
  };
  const randRange = (min: bigint, max: bigint): bigint => min + (nextRand() % (max - min + 1n));

  let openSuccesses = 0;
  let closeSuccesses = 0;
  let rejectedInvalid = 0;

  for (let step = 0; step < 36; step++) {
    const state = await w.readVaultState();
    const posBefore = await w.readPositionState();

    // 每 6 步小幅扰动 CR 与 vaultRate（保持在合法区间内）
    if (step % 6 === 0) {
      const cr = randRange(82_000_000n, 98_000_000n);
      const rate = randRange(1_200_000_000_000_000_000n, 1_800_000_000_000_000_000n);
      const morphoPrice = (cr * rate) / 100n;
      await w.setCr(cr);
      await w.sendMock(APY_USD, mockApyIface, 'setVaultRate', [rate]);
      await w.sendMock(MORPHO_ORACLE, mockMorphoOracleIface, 'setPrice', [morphoPrice]);
    }

    const pos = await w.readPositionState();
    const oracleBuyCap = (pos.cr * BigInt(10_000 - state.minBuyDiscountBps)) / 10_000n;
    const effMaxBuyApx = oracleBuyCap < state.ownerMaxBuyPrice ? oracleBuyCap : state.ownerMaxBuyPrice;
    const effMaxBuyApy = mulDivDown(effMaxBuyApx, pos.vaultRate, E18);

    const oracleSellFloor = state.minSellCrRatioBps === 0
      ? 0n
      : mulDivUp(pos.cr, BigInt(state.minSellCrRatioBps), 10_000n);
    const effMinSellApx = oracleSellFloor > state.ownerMinSellPrice ? oracleSellFloor : state.ownerMinSellPrice;
    const effMinSellApy = mulDivUp(effMinSellApx, pos.vaultRate, E18);
    assert.ok(effMaxBuyApy < effMinSellApy, '跨边隔离不变量被破坏');

    const action = Number(nextRand() % 3n);
    if (action !== 2 || pos.collateralApy < 500n * E18) {
      // 尝试开仓（部分有意越界测试拒绝，大部分在合法护栏内执行）
      const equityUsdc = randRange(500n, 3_000n) * E6;
      const flashUsdc = randRange(0n, 4_000n) * E6;
      const totalUsdc = equityUsdc + flashUsdc;
      const injectViolation = step % 5 === 4;

      // 合法输出：折算价格比 effMaxBuyApy 再低 2%，违规输出则高 3%
      const targetPriceApy = injectViolation
        ? (effMaxBuyApy * 103n) / 100n
        : (effMaxBuyApy * 98n) / 100n;
      const apyOut = (totalUsdc * 10n ** 20n) / targetPriceApy + 1n;

      const mode = Number(nextRand() % 2n) === 0 ? FLASH_LOOP_ROUTER_PARASWAP : FLASH_LOOP_ROUTER_PENDLE;
      const routerData = mockRouterIface.encodeFunctionData('swapExactIn', [
        USDC, APY_USD, totalUsdc, apyOut, w.vault,
      ]);

      const res = await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
        equityUsdc,
        flashAmountUsdc: flashUsdc,
        minApyOut: apyOut,
        routerMode: mode,
        routerData,
        deadlineBlock: w.getBlockNumber() + 2n,
      }));

      if (injectViolation) {
        assert.equal(res.ok, false, `step=${step} 越界买价不应通过`);
        rejectedInvalid++;
      } else if (res.ok) {
        openSuccesses++;
        const posAfter = await w.readPositionState();
        const colAdded = posAfter.collateralApy - pos.collateralApy;
        const debtAdded = posAfter.debtUsdc - pos.debtUsdc;
        const equitySpent = pos.usdcBalance - posAfter.usdcBalance;
        assert.ok(equitySpent <= equityUsdc && equitySpent <= state.maxEquityPerTxUsdc);
        assert.ok((equitySpent + debtAdded) * 10n ** 20n <= colAdded * effMaxBuyApy);
        const maxMarginal = mulDivDown(mulDivDown(colAdded, pos.oraclePrice, 10n ** 36n), BigInt(state.ownerMaxLtvBps), 10_000n);
        assert.ok(debtAdded <= maxMarginal);
        assert.ok(posAfter.debtUsdc <= state.ownerMaxTotalDebtUsdc);
      } else {
        // 合法回滚仅可能源自边际 LTV / 全仓总债上限
        const sel = errorSelectorOf(res);
        assert.ok(
          sel === selector('MarginalLtvExceeded()') ||
          sel === selector('TotalLtvExceeded()') ||
          sel === selector('DebtLimitExceeded()'),
          `step=${step} 意外失败码 ${sel}`,
        );
        rejectedInvalid++;
      }
    } else {
      // 尝试平仓（按比例减仓并还对应份额债务）
      const withdrawApy = pos.collateralApy / 2n;
      const repayShares = pos.borrowShares / 2n;
      const injectViolation = step % 7 === 0;
      const sellPriceApy = injectViolation
        ? (effMinSellApy * 97n) / 100n
        : (effMinSellApy * 102n) / 100n;
      const usdcOut = mulDivUp(withdrawApy, sellPriceApy, 10n ** 20n);
      const routerData = mockRouterIface.encodeFunctionData('swapExactIn', [
        APY_USD, USDC, withdrawApy, usdcOut, w.vault,
      ]);

      const res = await w.call(OPERATOR, w.vault, encodeExecuteDeLoopCall({
        repayShares,
        withdrawCollateralApy: withdrawApy,
        minUsdcOut: usdcOut,
        routerMode: 'pendle',
        routerData,
        deadlineBlock: w.getBlockNumber() + 2n,
      }));

      if (injectViolation) {
        assert.equal(res.ok, false, `step=${step} 越界卖价不应通过`);
        rejectedInvalid++;
      } else if (res.ok) {
        closeSuccesses++;
        const posAfter = await w.readPositionState();
        assert.equal(pos.collateralApy - posAfter.collateralApy, withdrawApy);
        assert.ok(posAfter.apyBalance >= pos.apyBalance);
        assert.ok(posAfter.apxBalance >= pos.apxBalance);
        if (posAfter.debtUsdc > 0n) {
          const maxTotal = mulDivDown(mulDivDown(posAfter.collateralApy, pos.oraclePrice, 10n ** 36n), BigInt(state.ownerMaxLtvBps), 10_000n);
          assert.ok(posAfter.debtUsdc <= maxTotal);
        }
      } else {
        const sel = errorSelectorOf(res);
        assert.ok(
          sel === selector('TotalLtvExceeded()') || sel === selector('EquityLimitExceeded()'),
          `step=${step} 平仓意外失败码 ${sel}`,
        );
        rejectedInvalid++;
      }
    }

    // 每步后全量零残余授权 + 非目标代币余额不减少
    await w.assertZeroAllowances();
    const posEnd = await w.readPositionState();
    assert.ok(posEnd.apxBalance >= posBefore.apxBalance);
  }

  assert.ok(openSuccesses >= 8, `Fuzz 有效开仓次数过少：${openSuccesses}`);
  assert.ok(closeSuccesses >= 3, `Fuzz 有效平仓次数过少：${closeSuccesses}`);
  assert.ok(rejectedInvalid >= 4, `Fuzz 越界拦截次数过少：${rejectedInvalid}`);
});

test('Morpho 坏账尘埃市场回归（totalBorrowShares == 0 && totalBorrowAssets >= 3）：对齐 SharesMathLib.toAssetsUp 虚拟偏移不误触 DebtLimitExceeded', async () => {
  const w = await createWorld();
  await w.mint(USDC, w.vault, 20_000n * E6);

  // 构造全还后残留 100 wei 坏账尘埃的 Morpho 市场（totalBorrowShares == 0 && totalBorrowAssets == 100）
  await w.sendMock(MORPHO, mockMorphoIface, 'setMarketTotals', [
    MORPHO_MARKET_ID,
    1_000_000n * E6,
    100n,
    0n,
  ]);

  const equityUsdc = 3_000n * E6;
  const flashUsdc = 5_000n * E6;
  const buyData = mockRouterIface.encodeFunctionData('swapExactIn', [
    USDC,
    APY_USD,
    equityUsdc + flashUsdc,
    6_800n * E18,
    w.vault,
  ]);

  // 对齐虚拟偏移后，真实折算负债应为 flashUsdc..flashUsdc+1，不会把 100 wei 市场坏账尘埃误算进本笔 debtAdded
  const openRes = await w.call(OPERATOR, w.vault, encodeExecuteFlashLoopCall({
    equityUsdc,
    flashAmountUsdc: flashUsdc,
    minApyOut: 6_800n * E18,
    routerMode: 'paraswap',
    routerData: buyData,
    deadlineBlock: w.getBlockNumber() + 2n,
  }));
  assert.ok(openRes.ok, `坏账尘埃市场开仓不应误报 DebtLimitExceeded：${openRes.data}`);
  const [colAdded, debtAdded] = vaultIface.decodeFunctionResult('executeFlashLoop', openRes.data);
  assert.equal(colAdded, 6_800n * E18);
  assert.ok(debtAdded >= flashUsdc && debtAdded <= flashUsdc + 2n, `debtAdded=${debtAdded} 偏离 flashUsdc=${flashUsdc}`);

  const pos = await w.readPositionState();
  assert.equal(pos.debtUsdc, debtAdded);
  assert.ok(pos.borrowShares > 0n);

  // 全额平仓还清全部 borrowShares，残余授权归零且负债彻底清零
  const sellData = mockRouterIface.encodeFunctionData('swapExactIn', [
    APY_USD,
    USDC,
    colAdded,
    9_800n * E6,
    w.vault,
  ]);
  const closeRes = await w.call(OPERATOR, w.vault, encodeExecuteDeLoopCall({
    repayShares: pos.borrowShares,
    withdrawCollateralApy: colAdded,
    minUsdcOut: 9_800n * E6,
    routerMode: 'pendle',
    routerData: sellData,
    deadlineBlock: w.getBlockNumber() + 2n,
  }));
  assert.ok(closeRes.ok, `坏账尘埃市场平仓失败：${closeRes.data}`);
  const posAfter = await w.readPositionState();
  assert.equal(posAfter.borrowShares, 0n);
  assert.equal(posAfter.debtUsdc, 0n);
  assert.equal(posAfter.collateralApy, 0n);
  await w.assertZeroAllowances();
});
