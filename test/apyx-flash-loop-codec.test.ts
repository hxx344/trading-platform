// MorphoLoopVault 纯 ABI 编解码、7 项静态护栏校验与前端本地意图核验单元测试（R3，零字节码依赖）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { AbiCoder, Interface, keccak256 } from 'ethers';
import { APYX_CONTRACTS } from '../src/apyx/contracts.ts';
import {
  APYX_MORPHO_MARKET_PARAMS,
  DEFAULT_FLASH_LOOP_GUARD_CONFIG,
  MORPHO_LOOP_NOT_AUTHORIZED_SELECTOR,
  MORPHO_LOOP_POSITION_ADJUSTED_TOPIC,
  computeMorphoMarketId,
  computeRuntimeCodeHash,
  decodeBoolResult,
  decodeFlashLoopPositionState,
  decodeFlashLoopVaultState,
  decodeMorphoMarketParams,
  decodePositionAdjustedLog,
  encodeAcceptOwnershipCall,
  encodeCancelOwnershipTransferCall,
  encodeEmergencyPauseCall,
  encodeExecuteDeLoopCall,
  encodeExecuteFlashLoopCall,
  encodeGetMarketParamsCall,
  encodeGetPositionStateCall,
  encodeGetStateCall,
  encodeIsRouterAllowedCall,
  encodeOwnerDeLoopCall,
  encodeOwnerRepayCall,
  encodeOwnerWithdrawCollateralCall,
  encodePauseCall,
  encodeRescueErc20Call,
  encodeSetGuardConfigCall,
  encodeSetMarketCall,
  encodeSetOperatorCall,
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
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const MOCK_CODE = '0x600360005260206000f3';
const MOCK_CODE_HASH = computeRuntimeCodeHash(MOCK_CODE);

const MORPHO_LOOP_IFACE = new Interface([
  'function getState() view returns (address,address,address,bool,address,bytes32,address,address,uint8,uint8,uint256,uint256,uint256,uint16,uint256,uint256,uint256,bool)',
  'function getPositionState() view returns (uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256)',
  'function getMarketParams() view returns (address,address,address,address,uint256)',
  'function isRouterAllowed(address) view returns (bool)',
  'function executeFlashLoop(uint256,uint256,uint256,address,bytes,uint256)',
  'function executeDeLoop(uint256,uint256,uint256,address,bytes,uint256)',
  'function ownerDeLoop(uint256,uint256,uint256,address,bytes,uint256)',
  'function setGuardConfig((uint256,uint256,uint16,uint256,uint256,uint256,bool))',
  'function setRouter(address,bool)',
  'function setMarket((address,address,address,address,uint256),(uint256,uint256,uint16,uint256,uint256,uint256,bool))',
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

test('flash-loop-codec：全部 MorphoLoopVault 编码器与 ethers.Interface 逐字节一致且 MarketId 精确匹配', () => {
  assert.equal(computeMorphoMarketId(APYX_MORPHO_MARKET_PARAMS), FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase());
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

  const g = DEFAULT_FLASH_LOOP_GUARD_CONFIG;
  const gTuple = [g.maxBuyPrice, g.minSellPrice, g.maxLtvBps, g.maxTotalDebt, g.maxEquityPerTx, g.maxEquityTopUpPerTx, g.allowOperatorDeLoop];
  assert.equal(encodeSetGuardConfigCall(g), MORPHO_LOOP_IFACE.encodeFunctionData('setGuardConfig', [gTuple]).toLowerCase());
  assert.equal(
    encodeSetRouterCall(FLASH_LOOP_CONTRACTS.pendleV4, true),
    MORPHO_LOOP_IFACE.encodeFunctionData('setRouter', [FLASH_LOOP_CONTRACTS.pendleV4, true]).toLowerCase(),
  );
  assert.equal(
    encodeSetMarketCall(APYX_MORPHO_MARKET_PARAMS, g),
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
});

test('flash-loop-codec：解码 getState(18字)/getPositionState(9字)/getMarketParams/PositionAdjusted 与 7 项护栏边界', () => {
  const coder = AbiCoder.defaultAbiCoder();
  const g = DEFAULT_FLASH_LOOP_GUARD_CONFIG;
  const rawState = MORPHO_LOOP_IFACE.encodeFunctionResult('getState', [
    OWNER_ADDR, ZERO_ADDR, OP_ADDR, false,
    APYX_CONTRACTS.morphoBlue, FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId,
    APYX_CONTRACTS.usdc, APYX_CONTRACTS.apyUsd, 6, 18, MORPHO_APY_USDC_LLTV_18,
    g.maxBuyPrice, g.minSellPrice, g.maxLtvBps, g.maxTotalDebt, g.maxEquityPerTx, g.maxEquityTopUpPerTx, g.allowOperatorDeLoop,
  ]);
  const decodedState = decodeFlashLoopVaultState(rawState);
  assert.equal(decodedState.owner, OWNER_ADDR);
  assert.equal(decodedState.operator, OP_ADDR);
  assert.equal(decodedState.marketId, FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase());
  assert.equal(decodedState.maxBuyPrice, 150_000_000n);
  assert.equal(decodedState.minSellPrice, 155_000_000n);
  assert.equal(decodedState.maxLtvBps, 6800);
  // 截断或过长字节直接拒绝
  assert.throws(() => decodeFlashLoopVaultState(rawState.slice(0, -64)), /576 字节/);

  const rawPos = MORPHO_LOOP_IFACE.encodeFunctionResult('getPositionState', [
    4_000n * 10n ** 18n, 3_500n * 10n ** 12n, 3_500_000_000n,
    1_305_000_000_000_000_000_000_000n, 6700n, 12835n,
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

  // PositionAdjusted 事件解析
  const padAddr = (a: string) => `0x${a.replace(/^0x/, '').padStart(64, '0')}`;
  const padUint = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
  const ev = decodePositionAdjustedLog(
    {
      address: VAULT_ADDR,
      topics: [MORPHO_LOOP_POSITION_ADJUSTED_TOPIC, padAddr(OP_ADDR), padUint(1), padAddr(FLASH_LOOP_CONTRACTS.paraswapV62)],
      data: coder.encode(['uint256', 'uint256'], [4_320n * 10n ** 18n, 3_620_000_000n]),
    },
    VAULT_ADDR,
  );
  assert.ok(ev);
  assert.equal(ev.actionType, 1);
  assert.equal(ev.caller, OP_ADDR);
  assert.equal(ev.router, FLASH_LOOP_CONTRACTS.paraswapV62.toLowerCase());
  assert.equal(ev.amount0, 4_320n * 10n ** 18n);
  assert.equal(ev.amount1, 3_620_000_000n);
  assert.equal(decodePositionAdjustedLog({ address: OWNER_ADDR, topics: [MORPHO_LOOP_POSITION_ADJUSTED_TOPIC] }, VAULT_ADDR), null);

  // 7 项护栏边界：支持 apyUSD 高于 $1.05（如 $1.50 / $2.20），并严格执行 maxLtvBps * 1e14 < lltv
  const highPriceOk = validateFlashLoopGuardConfig({ ...g, maxBuyPrice: 180_000_000n, minSellPrice: 220_000_000n, maxLtvBps: 8599 });
  assert.equal(highPriceOk.maxLtvBps, 8599);
  assert.throws(() => validateFlashLoopGuardConfig({ ...g, maxLtvBps: 8600 }), /LLTV/);
  assert.throws(() => validateFlashLoopGuardConfig({ ...g, maxBuyPrice: 0n }), /maxBuyPrice/);
  assert.throws(() => validateFlashLoopGuardConfig({ ...g, allowOperatorDeLoop: true, maxBuyPrice: 155_000_000n, minSellPrice: 155_000_000n }), /严格高于/);
  assert.doesNotThrow(() => validateFlashLoopGuardConfig({ ...g, allowOperatorDeLoop: false, maxBuyPrice: 155_000_000n, minSellPrice: 150_000_000n }));
});

test('前端本地意图编码、逐字节防篡改校验、profile.json 解析与钱包节点 { from: owner } 独立复核', async () => {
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

  // 2) 全部 17 项 Owner 意图：前端本地编码与后端 buildFlashLoopOwnerCalldata 逐字节完全一致
  const baseDraft: FlashLoopOwnerCalldataDraft = {
    action: 'setGuardConfig',
    vaultAddress: VAULT_ADDR,
    newOperator: ZERO_ADDR,
    newOwner: NEW_OWNER_ADDR,
    depositUsdcAmount: '2500',
    routerAddress: FLASH_LOOP_CONTRACTS.pendleV4,
    routerAllowed: true,
    repayAssetsUsdc: '1000',
    repayShares: '500000000000',
    repayBy: 'assets',
    withdrawCollateralApy: '500',
    minUsdcOut: '600',
    routerData: '0xa373cf1a11223344',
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
  assert.equal(FLASH_LOOP_OWNER_ACTIONS.length, 17);
  for (const item of FLASH_LOOP_OWNER_ACTIONS) {
    const req = buildFlashLoopOwnerCalldataRequest({ ...baseDraft, action: item.id });
    assert.equal(req.ok, true, `action=${item.id} 应通过前端校验`);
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

  // 3) 钱包节点独立复核：{ from: pin.owner } 隐私门禁、eth_getCode 代码指纹核验、ownerDeLoop 白名单核验
  const g = DEFAULT_FLASH_LOOP_GUARD_CONFIG;
  const rawState = MORPHO_LOOP_IFACE.encodeFunctionResult('getState', [
    OWNER_ADDR, ZERO_ADDR, OP_ADDR, false,
    APYX_CONTRACTS.morphoBlue, FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId,
    APYX_CONTRACTS.usdc, APYX_CONTRACTS.apyUsd, 6, 18, MORPHO_APY_USDC_LLTV_18,
    g.maxBuyPrice, g.minSellPrice, g.maxLtvBps, g.maxTotalDebt, g.maxEquityPerTx, g.maxEquityTopUpPerTx, g.allowOperatorDeLoop,
  ]);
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
        if (call.data?.toLowerCase().startsWith(encodeGetStateCall())) return rawState;
        return AbiCoder.defaultAbiCoder().encode(['bool'], [routerAllowedFlag]);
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
  assert.ok(seenFroms.every(f => f === OWNER_ADDR), '钱包节点须携带 from=pin.owner');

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
        repayShares: '0',
        withdrawCollateral: '1000000000000000000',
        minLoanOut: '1000000',
        router: FLASH_LOOP_CONTRACTS.pendleV4,
        routerData: '0xa373cf1a11223344',
        deadlineBlock: '25000120',
      },
      null,
    ),
    /尚未加入金库白名单/,
  );

  assert.equal(keccak256(MOCK_CODE).toLowerCase(), MOCK_CODE_HASH);
});

test('R3 Round-1 回归 [P2 #5 / P2-1 / P3 #7-#8]：verifyFlashLoopWalletVault 失败分支、profile.json 防护上限、guardConfig 别名冲突与 withdrawToken 未知币种拒收', async () => {
  // 1) Backend P2-1: 同时传 maxBuyPrice 与 maxBuyPriceRaw 拒收；setGuardConfig 缺省 guardConfig 拒收
  assert.throws(
    () => parseFlashLoopGuardConfigInput({ maxBuyPrice: '150000000', maxBuyPriceRaw: '150000000' }),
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
  const MOCK_CODE = '0x600760005260206000f3';
  const pin = {
    vaultAddress: VAULT_ADDR,
    owner: OWNER_ADDR,
    operator: OP_ADDR,
    expectedCodeHash: computeRuntimeCodeHash(MOCK_CODE),
    marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase(),
  };
  const makeCustomProvider = (opts: {
    chainId?: string;
    tsOffsetSec?: number;
    pendingOwner?: string;
    paused?: boolean;
    lltv?: bigint;
  } = {}) => ({
    async request({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> {
      if (method === 'eth_chainId') return opts.chainId ?? '0x1';
      if (method === 'eth_getBlockByNumber') {
        const sec = Math.floor(Date.now() / 1000) + (opts.tsOffsetSec ?? 0);
        return { number: '0x17d7840', timestamp: `0x${sec.toString(16)}` };
      }
      if (method === 'eth_getCode') return MOCK_CODE;
      if (method === 'eth_call') {
        const callObj = (params?.[0] ?? {}) as { data?: string };
        const data = (callObj.data ?? '').toLowerCase();
        if (data === encodeGetStateCall().toLowerCase()) {
          return AbiCoder.defaultAbiCoder().encode(
            [
              'address', 'address', 'address', 'bool',
              'address', 'bytes32', 'address', 'address', 'uint8', 'uint8', 'uint256',
              'uint256', 'uint256', 'uint16', 'uint256', 'uint256', 'uint256', 'bool',
            ],
            [
              OWNER_ADDR, opts.pendingOwner ?? '0x0000000000000000000000000000000000000000', OP_ADDR, opts.paused ?? false,
              APYX_CONTRACTS.morphoBlue, FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId, APYX_CONTRACTS.usdc, APYX_CONTRACTS.apyUsd,
              6, 18, opts.lltv ?? MORPHO_APY_USDC_LLTV_18,
              DEFAULT_FLASH_LOOP_GUARD_CONFIG.maxBuyPrice, DEFAULT_FLASH_LOOP_GUARD_CONFIG.minSellPrice,
              DEFAULT_FLASH_LOOP_GUARD_CONFIG.maxLtvBps, DEFAULT_FLASH_LOOP_GUARD_CONFIG.maxTotalDebt,
              DEFAULT_FLASH_LOOP_GUARD_CONFIG.maxEquityPerTx, DEFAULT_FLASH_LOOP_GUARD_CONFIG.maxEquityTopUpPerTx,
              true,
            ],
          );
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
        routerData: '0xa373cf1a11223344',
        deadlineBlock: '25000120',
      },
      null,
    ),
    /目标路由器地址格式/,
  );
});
