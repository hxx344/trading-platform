// 以太坊主网 MEV 执行合约 V2（contracts/MevExecutor.sol）进程内 Cancun EVM 完整回归测试。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { ARTIFACT_FILE, EXECUTOR_SOURCE, MOCKS_SOURCE, compile, readSource, sourceHash } from '../scripts/mev-compile.ts';
import { EXECUTOR_CREATION_CODE, EXECUTOR_IMMUTABLE_OFFSETS, EXECUTOR_RUNTIME_CODE, EXECUTOR_SOURCE_SHA256 } from '../src/mev/executor-artifact.ts';
import { AbiReader, abiEncode, callData, eventTopic, selector, type AbiType, type AbiValue } from '../src/mev/codec.ts';
import {
  APPROVED_POOLS,
  FACTORIES,
  FLASH_BALANCER,
  FLASH_HOP0,
  FLASH_MORPHO,
  KIND_BALANCER_V2,
  KIND_CURVE_CRYPTO,
  KIND_CURVE_STABLE,
  KIND_V2,
  KIND_V3,
  KIND_V4,
  ZERO_ADDRESS,
  ZERO_BYTES32,
  encodeCurveExtra,
  encodeV4Extra,
} from '../src/mev/chain.ts';
import { deploymentData, expectedRuntimeCode } from '../src/mev/deploy-data.ts';

const require = createRequire(import.meta.url);
const fromVm = createRequire(require.resolve('@ethereumjs/vm'));
/* eslint-disable @typescript-eslint/no-explicit-any */
const { createVM } = require('@ethereumjs/vm') as any;
const util = fromVm('@ethereumjs/util') as any;
const { createBlock } = fromVm('@ethereumjs/block') as any;
const { Common, Mainnet, Hardfork } = fromVm('@ethereumjs/common') as any;

const compiled = compile([EXECUTOR_SOURCE, MOCKS_SOURCE]);
const DEPLOYER = '0x' + '11'.repeat(20);
const OWNER = '0x' + 'aa'.repeat(20);
const OPERATOR = '0x' + 'bb'.repeat(20);
const STRANGER = '0x' + 'cc'.repeat(20);
const BUILDER_COINBASE = '0x' + 'dd'.repeat(20);
const UNIT = 10n ** 18n;

const EXECUTE_SIG = 'execute((address,address,address,address,bytes32)[],(uint8,uint256,uint256,uint256,uint16,uint256))';
const EXECUTED_V2_TOPIC = eventTopic('Executed(address,uint256,uint256,uint256)');

type Hop = readonly [pool: string, factory: string, tokenIn: string, tokenOut: string, extra: string];
interface ExecOpts {
  flashSource?: number;
  amountIn: bigint;
  minProfit?: bigint;
  bribeWei?: bigint;
  bribeBps?: number;
  deadlineBlock?: bigint;
}
interface CallResult { ok: boolean; data: string; logs: { address: string; topics: string[]; data: string }[] }

async function world() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  let blockNumber = 22_000_000n;

  async function fundEth(address: string, wei: bigint): Promise<void> {
    const addr = util.createAddressFromString(address);
    const acc = (await vm.stateManager.getAccount(addr)) ?? new util.Account();
    acc.balance += wei;
    await vm.stateManager.putAccount(addr, acc);
  }
  const ethBalance = async (address: string): Promise<bigint> => {
    const acc = await vm.stateManager.getAccount(util.createAddressFromString(address));
    return acc?.balance ?? 0n;
  };
  await fundEth(DEPLOYER, 10_000n * UNIT);

  async function call(from: string, to: string | null, data: string, value = 0n): Promise<CallResult & { created: string | null }> {
    const result = await vm.evm.runCall({
      caller: util.createAddressFromString(from),
      ...(to ? { to: util.createAddressFromString(to) } : {}),
      data: util.hexToBytes(data),
      value,
      gasLimit: 30_000_000n,
      block: createBlock({ header: { number: blockNumber, coinbase: util.createAddressFromString(BUILDER_COINBASE), timestamp: 1_760_000_000n } }, { common }),
    });
    const exec = result.execResult;
    return {
      ok: exec.exceptionError === undefined,
      data: util.bytesToHex(exec.returnValue),
      created: result.createdAddress ? String(result.createdAddress) : null,
      logs: (exec.logs ?? []).map((log: [Uint8Array, Uint8Array[], Uint8Array]) => ({
        address: util.bytesToHex(log[0]),
        topics: log[1].map((t: Uint8Array) => util.bytesToHex(t)),
        data: util.bytesToHex(log[2]),
      })),
    };
  }
  async function deploy(name: string, types: readonly AbiType[] = [], values: readonly AbiValue[] = []): Promise<string> {
    const made = await call(DEPLOYER, null, compiled.get(name)!.creation + abiEncode(types, values).slice(2));
    assert.ok(made.ok && made.created, `部署 ${name} 失败：${made.data}`);
    return made.created!;
  }
  async function send(from: string, to: string, sig: string, types: readonly AbiType[] = [], values: readonly AbiValue[] = [], value = 0n): Promise<CallResult> {
    return call(from, to, callData(sig, types, values), value);
  }
  async function must(to: string, sig: string, types: readonly AbiType[] = [], values: readonly AbiValue[] = [], value = 0n): Promise<void> {
    const r = await send(DEPLOYER, to, sig, types, values, value);
    assert.ok(r.ok, `${sig} 失败：${r.data}`);
  }
  const balance = async (token: string, account: string): Promise<bigint> =>
    new AbiReader((await send(DEPLOYER, token, 'balanceOf(address)', ['address'], [account])).data).uint(0);
  const code = async (address: string): Promise<string> =>
    util.bytesToHex(await vm.stateManager.getCode(util.createAddressFromString(address)));

  // 核心代币：MockWETH（真实 ETH 支撑）+ MockToken(USDT 严苛模式：无返回值且非零覆写必回滚) + MockToken(USDC)
  const weth = await deploy('MockWETH');
  const usdt = await deploy('MockToken', ['bool', 'bool'], [true, true]);
  const usdc = await deploy('MockToken', ['bool', 'bool'], [false, false]);
  // 给 WETH 注入真实 ETH 储备以便 withdraw / V4 原生 ETH 池解包
  await fundEth(weth, 5_000n * UNIT);

  const v2Factory = await deploy('MockFactory');
  const pancakeV2Factory = await deploy('MockFactory');
  const v3Factory = await deploy('MockFactory');
  const pancakeV3Factory = await deploy('MockFactory');
  const curveStableFactory = await deploy('MockCurveFactory', ['bool'], [false]);
  const curveCryptoFactory = await deploy('MockCurveFactory', ['bool'], [true]);
  const v4Manager = await deploy('MockV4PoolManager');
  const balancerVault = await deploy('MockBalancerVault');
  const morpho = await deploy('MockMorpho');

  const v2Pool = await deploy('MockV2Pair', ['address', 'address', 'uint', 'bool'], [weth, usdt, 30n, false]);
  const pancakeV2Pool = await deploy('MockV2Pair', ['address', 'address', 'uint', 'bool'], [weth, usdt, 25n, true]);
  const v3Pool = await deploy('MockV3Pool', ['address', 'address', 'uint'], [weth, usdt, 500n]);
  const pancakeV3Pool = await deploy('MockV3Pool', ['address', 'address', 'uint'], [weth, usdt, 2500n]);
  await must(pancakeV3Pool, 'setPancake(bool)', ['bool'], [true]);
  await must(v2Factory, 'registerPair(address)', ['address'], [v2Pool]);
  await must(pancakeV2Factory, 'registerPair(address)', ['address'], [pancakeV2Pool]);
  await must(v3Factory, 'registerFee(address)', ['address'], [v3Pool]);
  await must(pancakeV3Factory, 'registerFee(address)', ['address'], [pancakeV3Pool]);

  const curveStablePool = await deploy('MockCurvePool', [{ array: 'address' }, 'uint', 'bool', 'bool'], [[usdc, usdt], 4n, false, false]);
  const curveClassicVoidPool = await deploy('MockCurvePool', [{ array: 'address' }, 'uint', 'bool', 'bool'], [[usdc, usdt], 4n, false, true]);
  const curveCryptoPool = await deploy('MockCurvePool', [{ array: 'address' }, 'uint', 'bool', 'bool'], [[weth, usdt], 10n, true, false]);
  await must(curveStableFactory, 'register(address,address[])', ['address', { array: 'address' }], [curveStablePool, [usdc, usdt]]);
  await must(curveCryptoFactory, 'register(address,address[])', ['address', { array: 'address' }], [curveCryptoPool, [weth, usdt]]);

  // 部署 MevExecutor V2
  const ctorArgs = abiEncode(
    ['address', 'address', 'address', 'address', 'address', 'address', { array: 'address' }, { array: 'uint' }, { array: 'uint' }, { array: 'address' }, { array: 'uint' }],
    [
      OWNER, OPERATOR, weth, morpho, balancerVault, v4Manager,
      [v2Factory, pancakeV2Factory, v3Factory, pancakeV3Factory, curveStableFactory, curveCryptoFactory],
      [BigInt(KIND_V2), BigInt(KIND_V2), BigInt(KIND_V3), BigInt(KIND_V3), BigInt(KIND_CURVE_STABLE), BigInt(KIND_CURVE_CRYPTO)],
      [30n, 25n, 0n, 0n, 0n, 0n],
      [curveClassicVoidPool],
      [BigInt(KIND_CURVE_STABLE)],
    ],
  );
  const made = await call(DEPLOYER, null, EXECUTOR_CREATION_CODE + ctorArgs.slice(2));
  assert.ok(made.ok && made.created, `部署 MevExecutor 失败：${made.data}`);
  const executor = made.created!;

  async function fundPair(pool: string, tA: string, aAmt: bigint, tB: string, bAmt: bigint): Promise<void> {
    await must(tA, 'mint(address,uint256)', ['address', 'uint'], [pool, aAmt]);
    await must(tB, 'mint(address,uint256)', ['address', 'uint'], [pool, bAmt]);
    await must(pool, 'sync()');
  }

  const execute = (from: string, hops: readonly Hop[], opts: ExecOpts): Promise<CallResult> =>
    send(from, executor, EXECUTE_SIG, [
      { array: { tuple: ['address', 'address', 'address', 'address', 'bytes32'] } },
      { tuple: ['uint', 'uint', 'uint', 'uint', 'uint', 'uint'] },
    ], [
      hops.map(h => [...h]),
      [
        BigInt(opts.flashSource ?? FLASH_HOP0),
        opts.amountIn,
        opts.minProfit ?? 0n,
        opts.bribeWei ?? 0n,
        BigInt(opts.bribeBps ?? 0),
        opts.deadlineBlock ?? 30_000_000n,
      ],
    ]);

  return {
    weth, usdt, usdc,
    v2Factory, pancakeV2Factory, v3Factory, pancakeV3Factory, curveStableFactory, curveCryptoFactory,
    v4Manager, balancerVault, morpho,
    v2Pool, pancakeV2Pool, v3Pool, pancakeV3Pool, curveStablePool, curveClassicVoidPool, curveCryptoPool,
    executor, call, deploy, send, must, balance, ethBalance, fundEth, code, fundPair, execute,
    setBlock(n: bigint) { blockNumber = n; },
  };
}

const errorOf = (r: CallResult): string => r.data.slice(0, 10);

test('入库编译产物与合约源码和五个不可变量偏移完全一致', () => {
  const built = compiled.get('MevExecutor')!;
  assert.equal(EXECUTOR_SOURCE_SHA256, sourceHash(readSource(EXECUTOR_SOURCE)), `${ARTIFACT_FILE} 摘要与源码不符`);
  assert.equal(EXECUTOR_CREATION_CODE, built.creation);
  assert.equal(EXECUTOR_RUNTIME_CODE, built.runtime);
  for (const key of ['owner', 'weth', 'morpho', 'balancerVault', 'poolManager'] as const) {
    assert.deepEqual([...EXECUTOR_IMMUTABLE_OFFSETS[key]], built.namedImmutables[key] ?? []);
    assert.ok(EXECUTOR_IMMUTABLE_OFFSETS[key].length > 0, `缺少不可变量 ${key}`);
  }
});

test('主网部署数据：链上代码等于按五个不可变量填好的预期字节码，工厂与白名单池全部登记正确', async () => {
  const w = await world();
  assert.equal(await w.code(w.executor), expectedRuntimeCode(OWNER, { weth: w.weth, morpho: w.morpho, balancerVault: w.balancerVault, poolManager: w.v4Manager }));
  assert.notEqual(await w.code(w.executor), expectedRuntimeCode(STRANGER, { weth: w.weth, morpho: w.morpho, balancerVault: w.balancerVault, poolManager: w.v4Manager }));

  const made = await w.call(DEPLOYER, null, deploymentData(OWNER, OPERATOR));
  assert.ok(made.ok && made.created);
  assert.equal(await w.code(made.created!), expectedRuntimeCode(OWNER));
  for (const f of FACTORIES) {
    assert.equal(new AbiReader((await w.send(DEPLOYER, made.created!, 'factoryKind(address)', ['address'], [f.address])).data).uint(0), BigInt(f.kind));
    assert.equal(new AbiReader((await w.send(DEPLOYER, made.created!, 'factoryFee(address)', ['address'], [f.address])).data).uint(0), BigInt(f.feeBps));
  }
  for (const p of APPROVED_POOLS) {
    assert.equal(new AbiReader((await w.send(DEPLOYER, made.created!, 'approvedPool(address)', ['address'], [p.address])).data).uint(0), BigInt(p.kind));
  }
  assert.throws(() => deploymentData(OWNER, OWNER), /不能是同一个地址/);
  assert.throws(() => deploymentData(ZERO_ADDRESS, OPERATOR), /零地址/);
});

test('V3/V2 跨池套利 + block.coinbase 动态比例贿赂：按利润分成解包付 Builder，剩余 WETH 全额转 owner，合约零余额', async () => {
  const w = await world();
  await w.fundPair(w.v3Pool, w.weth, 100n * UNIT, w.usdt, 100n * UNIT);
  await w.fundPair(w.v2Pool, w.weth, 100n * UNIT, w.usdt, 115n * UNIT);

  const coinbaseBefore = await w.ethBalance(BUILDER_COINBASE);
  // 首跳 V2 闪兑借出高比例 USDT，第二跳 V3 换回更多 WETH；70% (7000 bps) 利润付给 block.coinbase
  const hops: Hop[] = [
    [w.v2Pool, w.v2Factory, w.weth, w.usdt, ZERO_BYTES32],
    [w.v3Pool, w.v3Factory, w.usdt, w.weth, ZERO_BYTES32],
  ];
  const res = await w.execute(OPERATOR, hops, { amountIn: 2n * UNIT, minProfit: UNIT / 100n, bribeBps: 7_000 });
  assert.ok(res.ok, `execute 回滚：${res.data}`);
  const reader = new AbiReader(res.data);
  const netProfit = reader.uint(0);
  const bribePaid = reader.uint(32);
  assert.ok(netProfit > 0n && bribePaid > netProfit * 2n, `net=${netProfit}, bribe=${bribePaid}`);
  assert.equal(await w.balance(w.weth, OWNER), netProfit);
  assert.equal((await w.ethBalance(BUILDER_COINBASE)) - coinbaseBefore, bribePaid);
  assert.equal(await w.balance(w.weth, w.executor), 0n);
  assert.equal(await w.balance(w.usdt, w.executor), 0n);
  assert.equal(await w.ethBalance(w.executor), 0n);

  const log = res.logs.find(l => l.topics[0] === EXECUTED_V2_TOPIC);
  assert.ok(log && log.address === w.executor);
  const logR = new AbiReader(log!.data);
  assert.equal(logR.uint(0), 2n * UNIT);
  assert.equal(logR.uint(32), netProfit);
  assert.equal(logR.uint(64), bribePaid);
});

test('贿赂超过利润或非 WETH 起点传贿赂必须回滚', async () => {
  const w = await world();
  await w.fundPair(w.v3Pool, w.weth, 100n * UNIT, w.usdt, 100n * UNIT);
  await w.fundPair(w.v2Pool, w.weth, 100n * UNIT, w.usdt, 115n * UNIT);
  const hopsWeth: Hop[] = [
    [w.v2Pool, w.v2Factory, w.weth, w.usdt, ZERO_BYTES32],
    [w.v3Pool, w.v3Factory, w.usdt, w.weth, ZERO_BYTES32],
  ];
  // 贿赂下限远超利润 -> NoProfit
  const greedy = await w.execute(OPERATOR, hopsWeth, { amountIn: 2n * UNIT, bribeWei: 5n * UNIT });
  assert.equal(greedy.ok, false);
  assert.equal(errorOf(greedy), selector('NoProfit(uint256,uint256)'));

  // 非 WETH 起点带 bribeBps -> BadPath
  const hopsUsdt: Hop[] = [
    [w.v3Pool, w.v3Factory, w.usdt, w.weth, ZERO_BYTES32],
    [w.v2Pool, w.v2Factory, w.weth, w.usdt, ZERO_BYTES32],
  ];
  const badStart = await w.execute(OPERATOR, hopsUsdt, { amountIn: 2n * UNIT, bribeBps: 5_000 });
  assert.equal(badStart.ok, false);
  assert.equal(errorOf(badStart), selector('BadPath()'));

  // bribeBps > 9900 -> BadPath
  const badBps = await w.execute(OPERATOR, hopsWeth, { amountIn: 2n * UNIT, bribeBps: 9_901 });
  assert.equal(badBps.ok, false);
  assert.equal(errorOf(badBps), selector('BadPath()'));
});

test('Uniswap v4 原生 ETH 池（currency0 == 0x0）作第一跳闪兑及后续跳均走通，支持 V4→V4 双跳无重入锁死', async () => {
  const w = await world();
  // 在 V4 PoolManager 初始化两个原生 ETH/USDT 池（一个 500bps 便宜，一个 3000bps 贵），并给 PoolManager 注资真实 ETH + USDT
  await w.fundEth(w.v4Manager, 500n * UNIT);
  await w.must(w.usdt, 'mint(address,uint256)', ['address', 'uint'], [w.v4Manager, 500n * UNIT]);
  const initPool = async (fee: number, spacing: number, rEth: bigint, rUsdt: bigint) =>
    w.must(w.v4Manager, 'initPool((address,address,uint24,int24,address),uint256,uint256)',
      [{ tuple: ['address', 'address', 'uint', 'int', 'address'] }, 'uint', 'uint'],
      [[ZERO_ADDRESS, w.usdt, BigInt(fee), BigInt(spacing), ZERO_ADDRESS], rEth, rUsdt]);
  await initPool(500, 10, 100n * UNIT, 120n * UNIT);
  await initPool(3000, 60, 100n * UNIT, 100n * UNIT);

  // V4 原生 ETH 第一跳（闪兑借 USDT） -> V4 原生 ETH 第二跳（已在 unlock 内直接 swap，不重入 unlock）
  const hopsV4V4: Hop[] = [
    [w.v4Manager, w.v4Manager, w.weth, w.usdt, encodeV4Extra(500, 10, true)],
    [w.v4Manager, w.v4Manager, w.usdt, w.weth, encodeV4Extra(3000, 60, true)],
  ];
  const res = await w.execute(OPERATOR, hopsV4V4, { amountIn: 2n * UNIT, bribeBps: 5_000 });
  assert.ok(res.ok, `V4→V4 原生 ETH 回滚：${res.data}`);
  const net = new AbiReader(res.data).uint(0);
  const bribe = new AbiReader(res.data).uint(32);
  assert.ok(net > 0n && bribe > 0n);
  assert.equal(await w.balance(w.weth, OWNER), net);
  assert.equal(await w.ethBalance(w.executor), 0n);

  // V3 首跳 -> V4 原生 ETH 第二跳（第二跳独立 unlock）
  await w.fundPair(w.v3Pool, w.weth, 100n * UNIT, w.usdt, 130n * UNIT);
  const hopsV3V4: Hop[] = [
    [w.v3Pool, w.v3Factory, w.weth, w.usdt, ZERO_BYTES32],
    [w.v4Manager, w.v4Manager, w.usdt, w.weth, encodeV4Extra(3000, 60, true)],
  ];
  const res2 = await w.execute(OPERATOR, hopsV3V4, { amountIn: 2n * UNIT, minProfit: 1n });
  assert.ok(res2.ok, `V3→V4 回滚：${res2.data}`);
});

test('Morpho Blue 零费闪贷 + Curve（NG Stable、经典无返回值 3pool、Crypto NG）+ Balancer v2 + 严格 USDT 授权连续执行成功', async () => {
  const w = await world();
  await w.must(w.usdc, 'mint(address,uint256)', ['address', 'uint'], [w.morpho, 1_000n * UNIT]);
  await w.must(w.weth, 'mint(address,uint256)', ['address', 'uint'], [w.morpho, 1_000n * UNIT]);
  await w.must(w.weth, 'mint(address,uint256)', ['address', 'uint'], [w.balancerVault, 1_000n * UNIT]);
  await w.must(w.usdt, 'mint(address,uint256)', ['address', 'uint'], [w.balancerVault, 1_000n * UNIT]);

  // 1) Morpho 闪贷 USDC -> Curve Stable NG (USDC->USDT) -> Curve Classic void-return (USDT->USDC)，连续两次检验 USDT 严格授权归零
  await w.fundPair(w.curveStablePool, w.usdc, 500n * UNIT, w.usdt, 600n * UNIT);
  await w.fundPair(w.curveClassicVoidPool, w.usdc, 600n * UNIT, w.usdt, 500n * UNIT);
  const hopsCurve: Hop[] = [
    [w.curveStablePool, w.curveStableFactory, w.usdc, w.usdt, encodeCurveExtra(0, 1)],
    [w.curveClassicVoidPool, ZERO_ADDRESS, w.usdt, w.usdc, encodeCurveExtra(1, 0)],
  ];
  const r1 = await w.execute(OPERATOR, hopsCurve, { flashSource: FLASH_MORPHO, amountIn: 5n * UNIT, minProfit: 1n });
  assert.ok(r1.ok, `Morpho+Curve 回滚：${r1.data}`);
  const r2 = await w.execute(OPERATOR, hopsCurve, { flashSource: FLASH_MORPHO, amountIn: 5n * UNIT, minProfit: 1n });
  assert.ok(r2.ok, `第二次 USDT 严格授权回滚：${r2.data}`);

  // 2) Morpho 闪贷 WETH -> Curve Crypto NG (WETH->USDT) -> Balancer v2 (USDT->WETH)
  const balPoolId = '0x' + 'ab'.repeat(32);
  const balPoolAddr = '0x' + 'ee'.repeat(20);
  await w.fundPair(w.curveCryptoPool, w.weth, 100n * UNIT, w.usdt, 130n * UNIT);
  await w.must(w.balancerVault, 'registerPool(bytes32,address,address,address,uint256,uint256,uint256)',
    ['bytes32', 'address', 'address', 'address', 'uint', 'uint', 'uint'],
    [balPoolId, balPoolAddr, w.weth, w.usdt, 100n * UNIT, 100n * UNIT, 10n]);
  const hopsBal: Hop[] = [
    [w.curveCryptoPool, w.curveCryptoFactory, w.weth, w.usdt, encodeCurveExtra(0, 1)],
    [balPoolAddr, w.balancerVault, w.usdt, w.weth, balPoolId],
  ];
  const r3 = await w.execute(OPERATOR, hopsBal, { flashSource: FLASH_MORPHO, amountIn: 2n * UNIT, bribeBps: 5_000 });
  assert.ok(r3.ok, `Morpho+CurveCrypto+Balancer 回滚：${r3.data}`);

  // 3) Balancer 闪贷 + 路径含 Balancer v2 池 -> 合约主动拒绝 BadPath（避免 Vault 防重入锁死）
  const badBal = await w.execute(OPERATOR, hopsBal, { flashSource: FLASH_BALANCER, amountIn: 2n * UNIT });
  assert.equal(badBal.ok, false);
  assert.equal(errorOf(badBal), selector('BadPath()'));

  // 4) Balancer 闪贷 + Curve Crypto -> PancakeSwap v3（不含 Balancer 池）正常走通
  await w.fundPair(w.pancakeV3Pool, w.weth, 100n * UNIT, w.usdt, 100n * UNIT);
  const hopsBalFlash: Hop[] = [
    [w.curveCryptoPool, w.curveCryptoFactory, w.weth, w.usdt, encodeCurveExtra(0, 1)],
    [w.pancakeV3Pool, w.pancakeV3Factory, w.usdt, w.weth, ZERO_BYTES32],
  ];
  const r4 = await w.execute(OPERATOR, hopsBalFlash, { flashSource: FLASH_BALANCER, amountIn: 2n * UNIT, minProfit: 1n });
  assert.ok(r4.ok, `Balancer 闪贷+Curve+PancakeV3 回滚：${r4.data}`);
});

test('安全边界：恶意回调全拒绝、未登记 Curve/Balancer 池拒绝、operator 无法提币或改配置、仅 owner 可 rescue/rescueETH', async () => {
  const w = await world();
  const evil = await w.deploy('EvilPool');
  await w.must(w.weth, 'mint(address,uint256)', ['address', 'uint'], [w.executor, 5n * UNIT]);

  const fakePayload = abiEncode([{ array: { tuple: ['address', 'address', 'address', 'address', 'bytes32'] } }, 'address', 'uint'], [[], w.weth, UNIT]);
  for (const sig of ['callV3(address,bytes)', 'callPancakeV3(address,bytes)', 'callV2(address,bytes)', 'callPancake(address,bytes)', 'callV4Unlock(address,bytes)', 'callMorpho(address,bytes)']) {
    const r = await w.send(STRANGER, evil, sig, ['address', 'bytes'], [w.executor, fakePayload]);
    assert.equal(r.ok, false, `${sig} 应被拒绝`);
  }
  const rBal = await w.send(STRANGER, evil, 'callBalancer(address,address,bytes)', ['address', 'address', 'bytes'], [w.executor, w.weth, fakePayload]);
  assert.equal(rBal.ok, false);
  assert.equal(await w.balance(w.weth, w.executor), 5n * UNIT);

  // 未登记的经典 Curve 池拒绝
  const rogueCurve = await w.deploy('MockCurvePool', [{ array: 'address' }, 'uint', 'bool', 'bool'], [[w.usdc, w.usdt], 4n, false, false]);
  const badCurve = await w.execute(OPERATOR, [
    [rogueCurve, ZERO_ADDRESS, w.usdc, w.usdt, encodeCurveExtra(0, 1)],
    [w.curveClassicVoidPool, ZERO_ADDRESS, w.usdt, w.usdc, encodeCurveExtra(1, 0)],
  ], { flashSource: FLASH_MORPHO, amountIn: UNIT });
  assert.equal(badCurve.ok, false);
  assert.equal(errorOf(badCurve), selector('BadPool()'));

  // operator 不能 rescue、setOperator、setFactory、setApprovedPool
  for (const [sig, types, vals] of [
    ['rescue(address)', ['address'], [w.weth]],
    ['rescueETH()', [], []],
    ['setOperator(address)', ['address'], [STRANGER]],
    ['setFactory(address,uint8,uint16)', ['address', 'uint', 'uint'], [STRANGER, 1n, 30n]],
    ['setApprovedPool(address,uint8)', ['address', 'uint'], [rogueCurve, BigInt(KIND_CURVE_STABLE)]],
  ] as [string, AbiType[], AbiValue[]][]) {
    assert.equal(errorOf(await w.send(OPERATOR, w.executor, sig, types, vals)), selector('NotOwner()'));
  }

  // 随机地址向合约直接打 ETH 必须被 receive() 拒绝
  const badEth = await w.call(DEPLOYER, w.executor, '0x', UNIT);
  assert.equal(badEth.ok, false);

  // 仅 owner 可 rescue 误转入的代币
  assert.ok((await w.send(OWNER, w.executor, 'rescue(address)', ['address'], [w.weth])).ok);
  assert.equal(await w.balance(w.weth, OWNER), 5n * UNIT);
  assert.equal(await w.balance(w.weth, w.executor), 0n);

  // amountIn 超过 int256.max 须在入口主动以 BadPath() 回滚，防止有符号强转翻转方向
  const overflow = await w.execute(OPERATOR, [
    [w.v3Pool, w.v3Factory, w.weth, w.usdt, ZERO_BYTES32],
    [w.v2Pool, w.v2Factory, w.usdt, w.weth, ZERO_BYTES32],
  ], { amountIn: 1n << 255n });
  assert.equal(overflow.ok, false);
  assert.equal(errorOf(overflow), selector('BadPath()'));
});

test('中间跳输出超过 int256.max 时进入 V3 与 V4 池须主动以 BadPool() 回滚', async () => {
  const w = await world();
  const hugeOut = (1n << 255n) + 10n;
  await w.must(w.weth, 'mint(address,uint256)', ['address', 'uint'], [w.morpho, 100n]);
  // curveCryptoPool: reserves=[0, hugeOut], dx=2 -> net=1 -> dy=hugeOut (> int256.max)
  await w.must(w.usdt, 'mint(address,uint256)', ['address', 'uint'], [w.curveCryptoPool, hugeOut]);
  await w.must(w.curveCryptoPool, 'sync()');

  // 1) 中间跳输出 > int256.max 进入 V3 池 -> 命中 _swap KIND_V3 保护，返回 BadPool()
  const v3Overflow = await w.execute(OPERATOR, [
    [w.curveCryptoPool, w.curveCryptoFactory, w.weth, w.usdt, encodeCurveExtra(0, 1)],
    [w.v3Pool, w.v3Factory, w.usdt, w.weth, ZERO_BYTES32],
  ], { flashSource: FLASH_MORPHO, amountIn: 2n });
  assert.equal(v3Overflow.ok, false);
  assert.equal(errorOf(v3Overflow), selector('BadPool()'));

  // 2) 中间跳输出 > int256.max 进入 V4 池 -> 命中 _v4ExecSwap 保护，返回 BadPool()
  await w.must(w.v4Manager, 'initPool((address,address,uint24,int24,address),uint256,uint256)',
    [{ tuple: ['address', 'address', 'uint', 'int', 'address'] }, 'uint', 'uint'],
    [[ZERO_ADDRESS, w.usdt, 3000n, 60n, ZERO_ADDRESS], 100n * UNIT, 100n * UNIT]);
  const v4Overflow = await w.execute(OPERATOR, [
    [w.curveCryptoPool, w.curveCryptoFactory, w.weth, w.usdt, encodeCurveExtra(0, 1)],
    [w.v4Manager, w.v4Manager, w.usdt, w.weth, encodeV4Extra(3000, 60, true)],
  ], { flashSource: FLASH_MORPHO, amountIn: 2n });
  assert.equal(v4Overflow.ok, false);
  assert.equal(errorOf(v4Overflow), selector('BadPool()'));
});
