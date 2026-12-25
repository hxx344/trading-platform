// 策略 5C 单元测试与失败路径验证：
// 1. HyperEVM (chainId = 999) HyperLend `kHYPE / wstHYPE / WHYPE` E-Mode 同币种负债内生对冲与净 HYPE Delta 核算（含 0xba5d9c.. 实证比例）；
// 2. Ethereum (1) & Arbitrum (42161) Aave v3 Multicall3 只读 HF 采集与单链断源隔离；
// 3. L1 内部秒级补保（< 10% 紧急 / < 12% 预警 / >= 15% 迟滞恢复，精确到美元的 usdClassTransfer Spot -> Perp 建议）
//    与 L2 跨链热备水位（< 5% / >= 7%）+ 借贷 HF（< 1.18 / >= 1.25；> 1.55 缺热备增借 / <= 1.45）双层飞书 Card 2.0 告警；
// 4. RPC 超时/断源/陈旧区块/子调用残缺 fail-closed（L219：绝不误判为零持仓/零风险）与 L228 迟滞保持（断源绝不误清活跃告警）；
// 5. GET /api/asset/spot-shield 鉴权（未登录 401、只读令牌 403、未配置 404、参数校验 400）及完整 0x 地址与私有 RPC Key 零泄露（D4）。
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { CREDENTIAL_KEY_FILE } from '../src/asset/credentials.ts';
import { ASSET_DB_FILE } from '../src/asset/db.ts';
import { importLedger } from '../src/asset/import.ts';
import {
  AAVE_V3_POOLS,
  readAaveChainAccount,
  readMultiChainAaveHealth,
} from '../src/asset/sources/aave-health.ts';
import {
  decodeMulticallAggregate3,
  encodeUint256Word,
  EVM_SELECTORS,
  MULTICALL3_ADDRESS,
  type EvmMulticallResult,
} from '../src/asset/sources/evm-rpc.ts';
import {
  computeHyperLendHypeDelta,
  HYPEREVM_CHAIN_ID,
  HYPERLEND_CONTRACTS,
  HYPERLEND_RESERVES,
  readHyperLendAccount,
} from '../src/asset/sources/hyperevm-hyperlend.ts';
import {
  computeLendingDebtAdjustment,
  computeSpotToPerpTopUp,
  createSpotShieldGuardian,
  readHyperCoreSpotShield,
  type SpotShieldAlertDispatch,
  type TrackedSpotShieldWallet,
} from '../src/asset/spot-shield-guardian.ts';
import { createAssetStore } from '../src/asset/store.ts';
import { createReadTokens } from '../src/read-token.ts';
import { isValidFeishuCard } from '../src/service/feishu-card.ts';
import { OWNER, writeWorkbenchLedger } from './asset-fixture.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { bindAccounts, createHarness } from './harness.ts';
import { closeServer, listenServer, loginCookie, withAuthServer } from './helpers/http-server.ts';
import { withTempDir } from './helpers/temp-dir.ts';

const BASE_TS = Date.parse('2026-12-25T12:00:00Z');
const EXEMPLAR_ADDR = '0xba5d9cc840745aeeeeedac5712e32f13ab8ea352';
const SHARD_B_ADDR = '0x5e9eadc22514f35af45de3ea4c3c9e56d21435ee';

/** 编码 Multicall3.aggregate3 返回值：`Result[]` where `struct Result { bool success; bytes returnData; }`。 */
function encodeAggregate3Return(results: readonly EvmMulticallResult[]): string {
  const n = results.length;
  const tuples: string[] = [];
  for (const r of results) {
    const clean = r.returnData.replace(/^0x/i, '').toLowerCase();
    const byteLen = clean.length / 2;
    const padLen = (64 - (clean.length % 64)) % 64;
    tuples.push(
      encodeUint256Word(r.success ? 1n : 0n)
        + encodeUint256Word(64n)
        + encodeUint256Word(BigInt(byteLen))
        + clean
        + '0'.repeat(padLen),
    );
  }
  let offsetBytes = n * 32;
  const offsets: string[] = [];
  for (const t of tuples) {
    offsets.push(encodeUint256Word(BigInt(offsetBytes)));
    offsetBytes += t.length / 2;
  }
  return `0x${encodeUint256Word(32n)}${encodeUint256Word(BigInt(n))}${offsets.join('')}${tuples.join('')}`;
}

function encodeWord(n: bigint): string {
  return `0x${encodeUint256Word(n)}`;
}

function encodeAaveAccountDataWords(params: {
  collateralUsd: number;
  debtUsd: number;
  availableBorrowsUsd: number;
  liqThresholdPct: number;
  ltvPct: number;
  healthFactor: number | 'infinite';
}): string {
  const collBase = BigInt(Math.round(params.collateralUsd * 1e8));
  const debtBase = BigInt(Math.round(params.debtUsd * 1e8));
  const availBase = BigInt(Math.round(params.availableBorrowsUsd * 1e8));
  const liqBps = BigInt(Math.round(params.liqThresholdPct * 100));
  const ltvBps = BigInt(Math.round(params.ltvPct * 100));
  const hfWad = params.healthFactor === 'infinite'
    ? (1n << 255n)
    : BigInt(Math.round(params.healthFactor * 1e18));
  return '0x' + [collBase, debtBase, availBase, liqBps, ltvBps, hfWad].map(encodeUint256Word).join('');
}

function encodeUserReserveDataWords(params: {
  decimals: number;
  supplied: number;
  stableDebt?: number;
  variableDebt?: number;
  supplyAprPct?: number;
  borrowAprPct?: number;
  usedAsCollateral?: boolean;
}): string {
  const scale = (qty: number): bigint => {
    const whole = Math.trunc(qty);
    const frac = qty - whole;
    const base = 10n ** BigInt(params.decimals);
    return BigInt(whole) * base + BigInt(Math.round(frac * Number(base)));
  };
  const rayFromPct = (pct: number): bigint => BigInt(Math.round(pct * 1e7)) * 10n ** 18n;
  const words = [
    scale(params.supplied),
    scale(params.stableDebt ?? 0),
    scale(params.variableDebt ?? 0),
    0n,
    0n,
    rayFromPct(params.supplyAprPct ?? 0),
    rayFromPct(params.borrowAprPct ?? 0),
    0n,
    params.usedAsCollateral === false ? 0n : (params.supplied > 0 ? 1n : 0n),
  ];
  return '0x' + words.map(encodeUint256Word).join('');
}

/** 解码发出的 Multicall3 eth_call 请求，便于替身 RPC 按真实 target + selector 逐项应答。 */
function decodeIncomingMulticall(init: RequestInit | undefined): { target: string; callData: string }[] {
  const body = JSON.parse(String(init?.body ?? '{}')) as {
    method?: string;
    params?: [{ to?: string; data?: string }, string];
  };
  assert.equal(body.method, 'eth_call');
  assert.equal(body.params?.[0]?.to?.toLowerCase(), MULTICALL3_ADDRESS);
  const raw = (body.params?.[0]?.data ?? '').replace(/^0x/i, '');
  assert.equal(raw.slice(0, 8).toLowerCase(), EVM_SELECTORS.aggregate3.slice(2));
  const payload = raw.slice(8);
  const wordAt = (byteOff: number) => Number(BigInt(`0x${payload.slice(byteOff * 2, byteOff * 2 + 64)}`));
  const arrOff = wordAt(0);
  const count = wordAt(arrOff);
  const base = arrOff + 32;
  const calls: { target: string; callData: string }[] = [];
  for (let i = 0; i < count; i++) {
    const rel = wordAt(base + i * 32);
    const elem = base + rel;
    const target = `0x${payload.slice(elem * 2 + 24, elem * 2 + 64).toLowerCase()}`;
    const dataRel = wordAt(elem + 64);
    const dataPos = elem + dataRel;
    const dataLen = wordAt(dataPos);
    const callData = `0x${payload.slice((dataPos + 32) * 2, (dataPos + 32 + dataLen) * 2).toLowerCase()}`;
    calls.push({ target, callData });
  }
  return calls;
}

describe('HyperEVM HyperLend E-Mode 同币种负债内生对冲与 fail-closed 适配器', () => {
  test('精确还原 0xba5d9c.. E-Mode 循环仓：164,018.47 kHYPE 抵押 vs 136,672.32 WHYPE 同币负债 -> 80.9% 内生抵消，净敞口 ~+32,326 HYPE', async () => {
    const blockTsSec = Math.floor(BASE_TS / 1000) - 2;
    const khypeUnderlying = HYPERLEND_RESERVES.find(r => r.symbol === 'kHYPE')!.underlying;
    const whypeUnderlying = HYPERLEND_RESERVES.find(r => r.symbol === 'WHYPE')!.underlying;

    const fakeRpcFetch: typeof fetch = async (_url, init) => {
      const calls = decodeIncomingMulticall(init);
      const results: EvmMulticallResult[] = calls.map(c => {
        if (c.target === MULTICALL3_ADDRESS && c.callData === EVM_SELECTORS.getBlockNumber) {
          return { success: true, returnData: encodeWord(18_500_123n) };
        }
        if (c.target === MULTICALL3_ADDRESS && c.callData === EVM_SELECTORS.getCurrentBlockTimestamp) {
          return { success: true, returnData: encodeWord(BigInt(blockTsSec)) };
        }
        if (c.target === HYPERLEND_CONTRACTS.pool && c.callData.startsWith(EVM_SELECTORS.getUserAccountData)) {
          return {
            success: true,
            returnData: encodeAaveAccountDataWords({
              collateralUsd: 11_788_979.55,
              debtUsd: 9_534_004.94,
              availableBorrowsUsd: 738_640.0,
              liqThresholdPct: 90.0,
              ltvPct: 87.13,
              healthFactor: 1.1129,
            }),
          };
        }
        if (c.target === HYPERLEND_CONTRACTS.pool && c.callData.startsWith(EVM_SELECTORS.getUserEMode)) {
          return { success: true, returnData: encodeWord(1n) };
        }
        // 模拟非 ERC-4626 质押包装合约未实现 convertToAssets，验证由 HyperLend 预言机估值自动反推折算率
        if (c.callData.startsWith(EVM_SELECTORS.convertToAssets)) {
          return { success: false, returnData: '0x' };
        }
        if (c.target === HYPERLEND_CONTRACTS.protocolDataProvider && c.callData.startsWith(EVM_SELECTORS.getUserReserveData)) {
          const reserveHex = `0x${c.callData.slice(10 + 24, 10 + 64)}`;
          if (reserveHex === khypeUnderlying) {
            return {
              success: true,
              returnData: encodeUserReserveDataWords({
                decimals: 18,
                supplied: 164_018.472354,
                variableDebt: 0,
                supplyAprPct: 0.01,
              }),
            };
          }
          if (reserveHex === whypeUnderlying) {
            return {
              success: true,
              returnData: encodeUserReserveDataWords({
                decimals: 18,
                supplied: 0,
                variableDebt: 136_672.320125,
                borrowAprPct: 0.98,
              }),
            };
          }
          return {
            success: true,
            returnData: encodeUserReserveDataWords({ decimals: 18, supplied: 0, variableDebt: 0 }),
          };
        }
        // 钱包闲置余额为 0
        return { success: true, returnData: encodeWord(0n) };
      });

      const encoded = encodeAggregate3Return(results);
      assert.equal(decodeMulticallAggregate3(encoded).length, calls.length);
      return Response.json({ jsonrpc: '2.0', id: 1, result: encoded });
    };

    const res = await readHyperLendAccount(EXEMPLAR_ADDR, {
      fetcher: fakeRpcFetch,
      now: () => BASE_TS,
    });

    assert.equal(res.status, 'ok');
    if (res.status !== 'ok') return;
    assert.equal(res.chainId, HYPEREVM_CHAIN_ID);
    assert.equal(res.account.eModeActive, true);
    assert.equal(res.account.eModeCategoryId, 1);
    assert.equal(res.account.healthFactor, 1.1129);
    assert.equal(res.hypeDelta.isCorrelatedEModeLoop, true);
    assert.equal(res.hypeDelta.rateSource, 'oracle_implied');
    // kHYPE 折合 ~168,998 HYPE，同币 WHYPE 债务 136,672.32 HYPE -> 内生抵消 ~80.87% (>80%)
    assert.ok(res.hypeDelta.internalDebtHedgeRatioPct >= 80.5 && res.hypeDelta.internalDebtHedgeRatioPct <= 81.2);
    // 净链上 HYPE Delta 仅 ~+32,325.7 HYPE（绝不会误算为 164k~169k 裸多！）
    assert.ok(res.hypeDelta.netLendingHypeDelta > 32_100 && res.hypeDelta.netLendingHypeDelta < 32_500);
    assert.equal(res.hypeDelta.totalOnChainNetHypeDelta, res.hypeDelta.netLendingHypeDelta);
  });

  test('支持链上 ERC-4626 convertToAssets 折算 wstHYPE/kHYPE、钱包闲置 HYPE 合并与无负债 uint256.max HF', () => {
    const delta = computeHyperLendHypeDelta({
      account: {
        totalCollateralUsd: 750_000,
        totalDebtUsd: 0,
        currentLiquidationThresholdPct: 74,
        eModeCategoryId: 0,
      },
      reserves: [
        { symbol: 'wstHYPE', isHypeCorrelated: true, suppliedQty: 10_000, totalDebtQty: 0 },
      ],
      walletBalances: { nativeHype: 50, kHype: 1_000, whype: 100, wstHype: 0 },
      onchainKHypeRatio: 1.03,
      onchainWstHypeRatio: 1.05,
    });
    assert.equal(delta.rateSource, 'onchain_erc4626');
    assert.equal(delta.grossLendingHypeLong, 10_500);
    assert.equal(delta.grossLendingHypeDebt, 0);
    assert.equal(delta.walletIdleHypeLong, 50 + 100 + 1_030);
    assert.equal(delta.totalOnChainNetHypeDelta, 11_680);
    assert.equal(delta.isCorrelatedEModeLoop, false);
  });

  test('L219 fail-closed：RPC 超时、陈旧区块与核心储备明细子调用失败均不得伪装成零持仓或安全值', async () => {
    const staleBlockSec = Math.floor((BASE_TS - 10 * 60_000) / 1000); // 滞后 10 分钟

    // 1) 超时 / 网络异常 -> unavailable, account=null, hypeDelta=null
    const timeoutRes = await readHyperLendAccount(EXEMPLAR_ADDR, {
      rpcUrls: ['https://rpc.private-node.invalid/v1/SECRET_RPC_KEY_ABC123'],
      fetcher: async () => {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      },
      now: () => BASE_TS,
    });
    assert.equal(timeoutRes.status, 'unavailable');
    assert.equal(timeoutRes.account, null);
    assert.equal(timeoutRes.hypeDelta, null);
    assert.ok(!timeoutRes.message.includes('SECRET_RPC_KEY_ABC123'), '报错文案不得泄露私有 RPC Key');

    // 2) 区块时间戳过期 -> stale, account=null
    const staleRes = await readHyperLendAccount(EXEMPLAR_ADDR, {
      now: () => BASE_TS,
      fetcher: async (_url, init) => {
        const calls = decodeIncomingMulticall(init);
        const results = calls.map((c, idx) => ({
          success: true,
          returnData: idx === 0
            ? encodeWord(100n)
            : idx === 1
              ? encodeWord(BigInt(staleBlockSec))
              : encodeWord(0n),
        }));
        return Response.json({ jsonrpc: '2.0', id: 1, result: encodeAggregate3Return(results) });
      },
    });
    assert.equal(staleRes.status, 'stale');
    assert.equal(staleRes.errorCode, 'stale_block');
    assert.equal(staleRes.account, null);

    // 3) getUserAccountData 显示有大额借贷仓位，但 WHYPE getUserReserveData 子调用失败 -> incomplete_reserves (绝不当作 0 债务裸多！)
    const freshBlockSec = Math.floor(BASE_TS / 1000) - 1;
    const partialFailRes = await readHyperLendAccount(EXEMPLAR_ADDR, {
      now: () => BASE_TS,
      fetcher: async (_url, init) => {
        const calls = decodeIncomingMulticall(init);
        const results: EvmMulticallResult[] = calls.map(c => {
          if (c.target === MULTICALL3_ADDRESS && c.callData === EVM_SELECTORS.getBlockNumber) {
            return { success: true, returnData: encodeWord(999n) };
          }
          if (c.target === MULTICALL3_ADDRESS && c.callData === EVM_SELECTORS.getCurrentBlockTimestamp) {
            return { success: true, returnData: encodeWord(BigInt(freshBlockSec)) };
          }
          if (c.target === HYPERLEND_CONTRACTS.pool && c.callData.startsWith(EVM_SELECTORS.getUserAccountData)) {
            return {
              success: true,
              returnData: encodeAaveAccountDataWords({
                collateralUsd: 5_000_000,
                debtUsd: 4_000_000,
                availableBorrowsUsd: 200_000,
                liqThresholdPct: 90,
                ltvPct: 87,
                healthFactor: 1.125,
              }),
            };
          }
          // 模拟 ProtocolDataProvider 子调用回滚
          if (c.target === HYPERLEND_CONTRACTS.protocolDataProvider) {
            return { success: false, returnData: '0x' };
          }
          return { success: true, returnData: encodeWord(0n) };
        });
        return Response.json({ jsonrpc: '2.0', id: 1, result: encodeAggregate3Return(results) });
      },
    });
    assert.equal(partialFailRes.status, 'unavailable');
    assert.equal(partialFailRes.errorCode, 'incomplete_reserves');
    assert.equal(partialFailRes.hypeDelta, null);
  });
});

describe('Ethereum / Arbitrum Aave v3 只读 HF 与双层热备盾 L228 迟滞告警引擎', () => {
  test('多链 Aave v3 读取：主节点故障自动切换备节点，单链断源与无债零仓位严格区分', async () => {
    const blockTsSec = Math.floor(BASE_TS / 1000) - 3;
    let ethPrimaryAttempts = 0;

    const multi = await readMultiChainAaveHealth(SHARD_B_ADDR, {
      now: () => BASE_TS,
      ethereumRpcUrls: ['https://eth-primary.invalid', 'https://eth-backup.invalid'],
      arbitrumRpcUrls: ['https://arb-broken.invalid'],
      fetcher: async (input, init) => {
        const url = String(input);
        if (url.includes('eth-primary')) {
          ethPrimaryAttempts += 1;
          return new Response('rate limit', { status: 429 });
        }
        if (url.includes('eth-backup')) {
          const calls = decodeIncomingMulticall(init);
          const results = calls.map(c => {
            if (c.callData === EVM_SELECTORS.getBlockNumber) return { success: true, returnData: encodeWord(21_000_000n) };
            if (c.callData === EVM_SELECTORS.getCurrentBlockTimestamp) return { success: true, returnData: encodeWord(BigInt(blockTsSec)) };
            if (c.target === AAVE_V3_POOLS[1].poolAddress && c.callData.startsWith(EVM_SELECTORS.getUserAccountData)) {
              return {
                success: true,
                returnData: encodeAaveAccountDataWords({
                  collateralUsd: 4_480_000,
                  debtUsd: 2_978_700,
                  availableBorrowsUsd: 350_000,
                  liqThresholdPct: 79.5,
                  ltvPct: 76.5,
                  healthFactor: 1.23,
                }),
              };
            }
            return { success: true, returnData: encodeWord(0n) };
          });
          return Response.json({ jsonrpc: '2.0', id: 1, result: encodeAggregate3Return(results) });
        }
        return new Response('bad gateway', { status: 502 });
      },
    });

    assert.equal(ethPrimaryAttempts, 1);
    assert.equal(multi.ethereum.status, 'ok');
    assert.equal(multi.arbitrum.status, 'unavailable');
    assert.equal(multi.allChainsAvailable, false);
    if (multi.ethereum.status === 'ok') {
      assert.equal(multi.ethereum.account.healthFactor, 1.23);
    }
    assert.equal(multi.arbitrum.account, null);

    // 验证真实零仓位（无负债）返回 status='ok' 且 healthFactor=null, hasPosition=false
    const zeroPos = await readAaveChainAccount(42161, SHARD_B_ADDR, {
      now: () => BASE_TS,
      rpcUrls: ['https://arb-ok.invalid'],
      fetcher: async (_url, init) => {
        const calls = decodeIncomingMulticall(init);
        const results = calls.map(c => {
          if (c.callData === EVM_SELECTORS.getBlockNumber) return { success: true, returnData: encodeWord(300_000_000n) };
          if (c.callData === EVM_SELECTORS.getCurrentBlockTimestamp) return { success: true, returnData: encodeWord(BigInt(blockTsSec)) };
          if (c.callData.startsWith(EVM_SELECTORS.getUserAccountData)) {
            return {
              success: true,
              returnData: encodeAaveAccountDataWords({
                collateralUsd: 0,
                debtUsd: 0,
                availableBorrowsUsd: 0,
                liqThresholdPct: 0,
                ltvPct: 0,
                healthFactor: 'infinite',
              }),
            };
          }
          return { success: true, returnData: encodeWord(0n) };
        });
        return Response.json({ jsonrpc: '2.0', id: 1, result: encodeAggregate3Return(results) });
      },
    });
    assert.equal(zeroPos.status, 'ok');
    if (zeroPos.status === 'ok') {
      assert.equal(zeroPos.account.hasPosition, false);
      assert.equal(zeroPos.account.hasDebt, false);
      assert.equal(zeroPos.account.healthFactor, null);
    }
  });

  test('L1 秒级 Spot -> Perp 金额计算 + L2 双层阈值 + L228 断源保持与迟滞恢复全生命周期', async () => {
    let clock = BASE_TS;
    const dispatches: SpotShieldAlertDispatch[] = [];

    const guardian = createSpotShieldGuardian({
      now: () => clock,
      onAlert: d => {
        dispatches.push(d);
      },
    });

    const wallet: TrackedSpotShieldWallet = {
      accountId: 'acc-shardb000001',
      name: 'Aave 循环仓 B',
      addressTail: SHARD_B_ADDR.slice(-4),
      address: SHARD_B_ADDR,
      sources: ['evm-wallet', 'hyperliquid'],
    };

    const makeInputs = (params: {
      hcOk?: boolean;
      spotUsdc?: number;
      shortMarkPx?: number;
      shortLiqPx?: number;
      ethAaveOk?: boolean;
      ethHf?: number;
      ethDebtUsd?: number;
      ethAvailBorrowUsd?: number;
    }) => {
      const ts = clock;
      const qty = -2_784.79;
      const absQty = Math.abs(qty);
      const markPx = params.shortMarkPx ?? 1_600;
      const liqPx = params.shortLiqPx ?? 1_736; // 默认 +8.50% 缓冲 (< 10%)
      const notionalUsd = Math.round(absQty * markPx * 100) / 100;
      const liqBufferPct = Math.round(((liqPx - markPx) / markPx) * 10_000) / 100;
      const spotUsdc = params.spotUsdc ?? 560_000;
      const spotRatio = Math.round((spotUsdc / notionalUsd) * 10_000) / 100;

      return {
        hyperCore: params.hcOk === false
          ? ({
              status: 'unavailable' as const,
              observedAt: ts,
              snapshotTs: null,
              data: null,
              errorCode: 'network_timeout' as const,
              message: 'HyperCore 网络请求超时或中断，数据源暂不可用',
            })
          : ({
              status: 'ok' as const,
              observedAt: ts,
              snapshotTs: ts,
              errorCode: null,
              message: null,
              data: {
                snapshotTs: ts,
                totalSpotUsdc: spotUsdc,
                holdSpotUsdc: 0,
                availableSpotUsdc: spotUsdc,
                spotHypeQty: 0,
                stakedHypeQty: 0,
                perpAccountValueUsd: 270_000,
                perpMarginUsedUsd: 222_783,
                perpWithdrawableUsd: 47_217,
                perpHypeSignedQty: 0,
                shortLegs: [
                  {
                    coin: 'ETH',
                    szi: qty,
                    absQty,
                    notionalUsd,
                    entryPx: 1_580,
                    markPx,
                    liquidationPx: liqPx,
                    liqBufferPct,
                    marginMode: 'cross' as const,
                    leverage: 16.8,
                  },
                ],
                totalShortNotionalUsd: notionalUsd,
                spotShieldRatioPct: spotRatio,
                tightestShortLeg: {
                  coin: 'ETH',
                  szi: qty,
                  absQty,
                  notionalUsd,
                  entryPx: 1_580,
                  markPx,
                  liquidationPx: liqPx,
                  liqBufferPct,
                  marginMode: 'cross' as const,
                  leverage: 16.8,
                },
              },
            }),
        hyperLend: {
          status: 'ok' as const,
          chainId: 999 as const,
          blockNumber: 18_500_000,
          blockTimestampMs: ts,
          observedAt: ts,
          account: {
            totalCollateralUsd: 0,
            totalDebtUsd: 0,
            availableBorrowsUsd: 0,
            currentLiquidationThresholdPct: 0,
            ltvPct: 0,
            healthFactor: null,
            hasCollateral: false,
            hasDebt: false,
            hasPosition: false,
            eModeCategoryId: 0,
            eModeActive: false,
          },
          reserves: [],
          hypeDelta: computeHyperLendHypeDelta({
            account: { totalCollateralUsd: 0, totalDebtUsd: 0, currentLiquidationThresholdPct: 0, eModeCategoryId: 0 },
            reserves: [],
          }),
        },
        aave: {
          ethereum: params.ethAaveOk === false
            ? ({
                status: 'unavailable' as const,
                chainId: 1 as const,
                chainKey: 'ethereum' as const,
                chainLabel: 'Ethereum Aave v3',
                errorCode: 'rpc_timeout' as const,
                message: 'Ethereum Aave v3 只读 RPC 请求超时，数据源暂不可用',
                observedAt: ts,
                blockTimestampMs: null,
                account: null,
              })
            : ({
                status: 'ok' as const,
                chainId: 1 as const,
                chainKey: 'ethereum' as const,
                chainLabel: 'Ethereum Aave v3',
                blockNumber: 21_000_001,
                blockTimestampMs: ts,
                observedAt: ts,
                account: {
                  totalCollateralUsd: 4_480_000,
                  totalDebtUsd: params.ethDebtUsd ?? 2_978_700,
                  availableBorrowsUsd: params.ethAvailBorrowUsd ?? 440_000,
                  currentLiquidationThresholdPct: 79.5,
                  ltvPct: 76.5,
                  healthFactor: params.ethHf ?? 1.15,
                  hasCollateral: true,
                  hasDebt: true,
                  hasPosition: true,
                  eModeCategoryId: 0,
                  eModeActive: false,
                },
              }),
          arbitrum: {
            status: 'ok' as const,
            chainId: 42161 as const,
            chainKey: 'arbitrum' as const,
            chainLabel: 'Arbitrum Aave v3',
            blockNumber: 300_000_001,
            blockTimestampMs: ts,
            observedAt: ts,
            account: {
              totalCollateralUsd: 0,
              totalDebtUsd: 0,
              availableBorrowsUsd: 0,
              currentLiquidationThresholdPct: 0,
              ltvPct: 0,
              healthFactor: null,
              hasCollateral: false,
              hasDebt: false,
              hasPosition: false,
              eModeCategoryId: 0,
              eModeActive: false,
            },
          },
          allChainsAvailable: params.ethAaveOk !== false,
          lowestKnownHealthFactor: params.ethAaveOk === false ? null : (params.ethHf ?? 1.15),
          lowestKnownChain: params.ethAaveOk === false ? null : ('ethereum' as const),
          totalKnownCollateralUsd: params.ethAaveOk === false ? 0 : 4_480_000,
          totalKnownDebtUsd: params.ethAaveOk === false ? 0 : (params.ethDebtUsd ?? 2_978_700),
        },
      };
    };

    // 第 1 拍：ETH 空腿缓冲 8.50% (< 10%) + Spot USDC 热备 $180,000 (4.04% < 5%) + Aave ETH HF = 1.15 (< 1.18)
    // notional = 2784.79 * 1600 = $4,455,664；恢复至 15% 需 ceil(4,455,664 * 0.065) = $289,619；
    // Spot 可用 $180,000 -> 建议立即 Spot->Perp 全额划转 $180,000，跨链缺口 $109,619！
    const r1 = await guardian.evaluateWallet(
      wallet,
      makeInputs({ spotUsdc: 180_000, shortMarkPx: 1_600, shortLiqPx: 1_736, ethHf: 1.15 }),
    );
    assert.equal(r1.view.overallStatus, 'critical');
    assert.equal(r1.view.spotToPerp.needed, true);
    assert.equal(r1.view.spotToPerp.requiredTopUpUsd, 289_619);
    assert.equal(r1.view.spotToPerp.recommendedTransferUsd, 180_000);
    assert.equal(r1.view.spotToPerp.shortfallUsd, 109_619);

    // 精确验证 L219 零撤押直还降杠杆数学：debt=2,978,700, HF=1.15 -> repay = ceil(2,978,700 * (1 - 1.15/1.25)) = $238,296
    const ethMkt1 = r1.view.lendingMarkets.find(m => m.protocolKey === 'aave_eth_1')!;
    assert.equal(ethMkt1.repayToRestoreHf125Usd, 238_296);
    assert.equal(ethMkt1.lowHfAlertActive, true);

    assert.equal(r1.dispatches.length, 3, 'L1 P0 + L2 Spot <5% + L2 HF <1.18 各触发一张飞书 Card 2.0');
    for (const d of r1.dispatches) {
      assert.equal(d.action, 'triggered');
      assert.ok(isValidFeishuCard(d.card), '生成的飞书 Card 2.0 结构与 16 KiB 上限须校验通过');
      assert.ok(!JSON.stringify(d.card).includes(SHARD_B_ADDR), '飞书卡片严禁包含完整 42 位 0x 地址');
    }

    // 第 2 拍（L228 核心验证）：HyperCore 与 Ethereum RPC 双双断连超时 -> 活跃告警必须全部保持且不误发恢复！
    clock += 15_000;
    const beforeOutageCount = dispatches.length;
    const r2 = await guardian.evaluateWallet(wallet, makeInputs({ hcOk: false, ethAaveOk: false }));
    assert.equal(dispatches.length, beforeOutageCount, '断源期间严禁发出误恢复或重复触发');
    assert.equal(r2.view.activeAlerts.length, 3, '断源期间 3 条活跃告警必须全数保持');
    assert.ok(r2.view.activeAlerts.every(a => a.heldDuringOutage), '断源保持的告警须显式标记 heldDuringOutage');

    // 第 3 拍（L228 迟滞带保持验证）：数据源恢复，但数值仅回升到迟滞带中间（缓冲 13.0% < 15%，Spot 6.0% < 7%，HF 1.22 < 1.25）
    clock += 15_000;
    const r3 = await guardian.evaluateWallet(
      wallet,
      makeInputs({
        spotUsdc: 267_340, // 6.00% of $4,455,664 (< 7% 恢复线)
        shortMarkPx: 1_600,
        shortLiqPx: 1_808, // +13.00% (< 15% 恢复线)
        ethHf: 1.22, // < 1.25 恢复线
      }),
    );
    assert.equal(dispatches.length, beforeOutageCount, '迟滞带内未达恢复线且在冷却期内，不得提前恢复或刷屏');
    assert.equal(r3.view.activeAlerts.length, 3, '迟滞带内 3 条告警继续保持激活');

    // 第 4 拍（真实新证据跨过恢复线）：缓冲 15.5% (>= 15%)，Spot 8.0% (>= 7%)，HF 1.28 (>= 1.25) -> 全部恢复！
    clock += 15_000;
    const r4 = await guardian.evaluateWallet(
      wallet,
      makeInputs({
        spotUsdc: 356_500, // ~8.00% (>= 7%)
        shortMarkPx: 1_600,
        shortLiqPx: 1_848, // +15.50% (>= 15%)
        ethHf: 1.28, // >= 1.25
      }),
    );
    assert.equal(r4.view.activeAlerts.length, 0);
    assert.equal(r4.view.overallStatus, 'healthy');
    assert.ok(r4.dispatches.every(d => d.action === 'recovered'));
    assert.equal(r4.dispatches.length, 3, '3 条规则各自收到新鲜达标证据后发出恢复卡片');

    // 第 5 拍（高 HF > 1.55 耦合 HL 缺热备增借调平测试）：币价上涨使 Aave HF 升至 1.68 (> 1.55) 且 HL Spot 热备降至 5.8% (< 8%)
    clock += 15_000;
    const r5 = await guardian.evaluateWallet(
      wallet,
      makeInputs({
        spotUsdc: 258_000, // 5.79% (< 8% 缺热备，但 >= 5% 不触发低热备红线)
        shortMarkPx: 1_600,
        shortLiqPx: 1_856, // +16.0%
        ethHf: 1.68,
        ethDebtUsd: 2_500_000,
        ethAvailBorrowUsd: 900_000,
      }),
    );
    assert.equal(r5.dispatches.length, 1);
    assert.equal(r5.dispatches[0]!.kind, 'tier2_lending_hf_high_rebalance');
    assert.match(r5.dispatches[0]!.text, /Relay \/ Across \/ CCTP/);
    const ethMkt5 = r5.view.lendingMarkets.find(m => m.protocolKey === 'aave_eth_1')!;
    assert.equal(ethMkt5.highHfRebalanceAlertActive, true);
    assert.ok(ethMkt5.safeAdditionalBorrowToHf135Usd > 500_000);
  });

  test('纯函数边界：HyperCore spotClearinghouseState 扣除 hold 冻结额 & 全仓/逐仓混合空腿补保求和', async () => {
    const hc = await readHyperCoreSpotShield(SHARD_B_ADDR, {
      now: () => BASE_TS,
      fetcher: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { type: string };
        if (body.type === 'spotClearinghouseState') {
          return Response.json({
            balances: [
              { coin: 'USDC', token: 0, total: '500000.00', hold: '120000.00' },
              { coin: 'HYPE', token: 150, total: '1000.5', hold: '0' },
            ],
          });
        }
        if (body.type === 'clearinghouseState') {
          return Response.json({
            time: BASE_TS - 2_000,
            withdrawable: '15000.0',
            marginSummary: { accountValue: '250000.0', totalMarginUsed: '180000.0' },
            assetPositions: [
              {
                type: 'oneWay',
                position: {
                  coin: 'ETH',
                  szi: '-1000',
                  entryPx: '1600',
                  positionValue: '1600000',
                  liquidationPx: '1744', // +9.00% 缓冲 (< 10%)
                  leverage: { type: 'cross', value: 10 },
                },
              },
              {
                type: 'oneWay',
                position: {
                  coin: 'NVDA',
                  szi: '-2000',
                  entryPx: '130',
                  positionValue: '260000',
                  liquidationPx: '143', // +10.00% 缓冲 (逐仓 < 15%)
                  leverage: { type: 'isolated', value: 5 },
                },
              },
            ],
          });
        }
        return Response.json({ delegated: '500', undelegated: '0', totalPendingWithdrawal: '0' });
      },
    });

    assert.equal(hc.status, 'ok');
    if (hc.status !== 'ok') return;
    assert.equal(hc.data.availableSpotUsdc, 380_000); // 500k - 120k hold
    assert.equal(hc.data.spotHypeQty, 1_000.5);
    assert.equal(hc.data.stakedHypeQty, 500);

    const topUp = computeSpotToPerpTopUp(hc.data, 15);
    // 全仓 ETH 缺口 = 1,600,000 * (15 - 9)/100 = 96,000；逐仓 NVDA 缺口 = 260,000 * (15 - 10)/100 = 13,000 -> 合计 $109,000
    assert.equal(topUp.requiredTopUpUsd, 109_000);
    assert.equal(topUp.recommendedTransferUsd, 109_000);
    assert.equal(topUp.canCoverFromSpot, true);

    const adj = computeLendingDebtAdjustment({
      totalCollateralUsd: 1_000_000,
      totalDebtUsd: 600_000,
      availableBorrowsUsd: 150_000,
      healthFactor: 1.12,
      hasCollateral: true,
      hasDebt: true,
    });
    // 600,000 * (1 - 1.12 / 1.25) = 62,400
    assert.equal(adj.repayToRestoreHf125Usd, 62_400);
  });
});

describe('GET /api/asset/spot-shield 鉴权边界、同 0x 去重聚合与秘密零泄露（D4）', () => {
  test('未登录 401；没有配置 asset 时 404；只读 API 令牌 403；非法查询参数 400', async () => {
    await withAuthServer({ views: undefined }, async ({ get }) => {
      assert.equal((await get('/api/asset/spot-shield', false)).status, 401);
      const notConf = await get('/api/asset/spot-shield', true);
      assert.equal(notConf.status, 404);
    });

    await withTempDir('tp-spot-shield-auth-', async root => {
      const from = join(root, 'workbench.sqlite');
      const dataDir = join(root, 'data');
      writeWorkbenchLedger(from, { now: BASE_TS });
      importLedger({ from, owner: OWNER, dataDir, now: () => BASE_TS });
      const store = createAssetStore(join(dataDir, ASSET_DB_FILE), { now: () => BASE_TS });
      const readTokens = createReadTokens({ dir: root, now: () => BASE_TS });
      const generated = readTokens.generate({ name: 'mcp-test', scopes: ['public', 'system', 'portfolio'] });
      const h = createHarness();
      bindAccounts(h.ex);
      const server = createExecutorServer({
        executor: h.ex,
        accessToken: 'spot-shield-access-0001',
        session: 'spot-shield-session-0001',
        readTokens,
        views: { asset: store },
      });
      const { base } = await listenServer(server);
      try {
        const cookie = await loginCookie(base, 'spot-shield-access-0001', true);

        // 1) 持满权限只读 Bearer 令牌请求 /api/asset/spot-shield -> 必须被拒绝 403！
        const tokenRes = await fetch(`${base}/api/asset/spot-shield`, {
          headers: { authorization: `Bearer ${generated.token}` },
        });
        assert.equal(tokenRes.status, 403);

        // 2) 登录会话传入非法查询参数 -> 400
        for (const bad of ['?foo=1', '?refresh=2', '?refresh=0&refresh=1']) {
          const badRes = await fetch(`${base}/api/asset/spot-shield${bad}`, { headers: { cookie } });
          assert.equal(badRes.status, 400, bad);
        }

        // 3) 合法登录会话访问 -> 200
        const okRes = await fetch(`${base}/api/asset/spot-shield?refresh=0`, { headers: { cookie } });
        assert.equal(okRes.status, 200);
        const body = await okRes.json() as { imported: boolean; configuredAccountCount: number };
        assert.equal(body.imported, true);
        assert.equal(body.configuredAccountCount, 0);
      } finally {
        readTokens.flush();
        await closeServer(server);
        store.close();
        h.dispose();
      }
    });
  });

  test('同 0x 账号合并 EVM 钱包与 Hyperliquid 连接，同步触发告警且响应与卡片绝不泄露完整地址或私有节点 Key', async () => {
    await withTempDir('tp-spot-shield-e2e-', async root => {
      const from = join(root, 'workbench.sqlite');
      const dataDir = join(root, 'data');
      writeWorkbenchLedger(from, { now: BASE_TS });
      importLedger({ from, owner: OWNER, dataDir, now: () => BASE_TS });
      if (process.platform === 'win32') {
        writeFileSync(join(dataDir, CREDENTIAL_KEY_FILE), 'a'.repeat(64) + '\n', { mode: 0o600, flag: 'wx' });
      }

      const secretRpcUrl = 'https://private-rpc.example.invalid/v3/PRIVATE_ALCHEMY_SECRET_778899';
      const dispatches: SpotShieldAlertDispatch[] = [];
      let clock = BASE_TS;

      const store = createAssetStore(join(dataDir, ASSET_DB_FILE), {
        now: () => clock,
        sources: {
          async quotes() {
            const at = new Date(clock).toISOString();
            return { VIRTUAL: { price: 1, at, source: 'test' }, USDC: { price: 1, at, source: 'test' } };
          },
          async yuanQuote() {
            return { rate: 7.2, status: { source: 'Frankfurter', fetchedAt: new Date(clock).toISOString(), rateDate: null, error: null } };
          },
          async syncHyperliquid() {
            return { total: 3_017_638, details: [], updatedAt: new Date(clock).toISOString() };
          },
          async verifyZerionKey() {},
          async readZerionPositions() {
            return { total: 2_255_000, updatedAt: new Date(clock).toISOString(), details: [] };
          },
        },
        spotShield: {
          hyperEvmRpcUrls: [secretRpcUrl],
          ethereumRpcUrls: [secretRpcUrl],
          arbitrumRpcUrls: [secretRpcUrl],
          onAlert: d => {
            dispatches.push(d);
          },
          async readHyperCore(addr) {
            assert.equal(addr, EXEMPLAR_ADDR);
            return {
              status: 'ok',
              observedAt: clock,
              snapshotTs: clock,
              errorCode: null,
              message: null,
              data: {
                snapshotTs: clock,
                totalSpotUsdc: 250_000,
                holdSpotUsdc: 0,
                availableSpotUsdc: 250_000,
                spotHypeQty: 0,
                stakedHypeQty: 0,
                perpAccountValueUsd: 230_000,
                perpMarginUsedUsd: 225_791,
                perpWithdrawableUsd: 4_209,
                perpHypeSignedQty: -32_302.5,
                shortLegs: [
                  {
                    coin: 'HYPE',
                    szi: -32_302.5,
                    absQty: 32_302.5,
                    notionalUsd: 2_257_912,
                    entryPx: 74.58,
                    markPx: 69.899,
                    liquidationPx: 76.19, // +9.00% 缓冲 (< 10% 触发 L1 秒级补保！)
                    liqBufferPct: 9.0,
                    marginMode: 'cross',
                    leverage: 10,
                  },
                ],
                totalShortNotionalUsd: 2_257_912,
                spotShieldRatioPct: 11.07,
                tightestShortLeg: {
                  coin: 'HYPE',
                  szi: -32_302.5,
                  absQty: 32_302.5,
                  notionalUsd: 2_257_912,
                  entryPx: 74.58,
                  markPx: 69.899,
                  liquidationPx: 76.19,
                  liqBufferPct: 9.0,
                  marginMode: 'cross',
                  leverage: 10,
                },
              },
            };
          },
          async readHyperLend(addr) {
            assert.equal(addr, EXEMPLAR_ADDR);
            const account = {
              totalCollateralUsd: 11_788_980,
              totalDebtUsd: 9_534_005,
              availableBorrowsUsd: 738_640,
              currentLiquidationThresholdPct: 90,
              ltvPct: 87.13,
              healthFactor: 1.31,
              hasCollateral: true,
              hasDebt: true,
              hasPosition: true,
              eModeCategoryId: 1,
              eModeActive: true,
            };
            const reserves = [
              {
                symbol: 'kHYPE' as const,
                decimals: 18,
                isHypeCorrelated: true,
                suppliedQty: 164_018.47,
                stableDebtQty: 0,
                variableDebtQty: 0,
                totalDebtQty: 0,
                supplyAprPct: 0.01,
                borrowAprPct: 0,
                usedAsCollateral: true,
              },
              {
                symbol: 'WHYPE' as const,
                decimals: 18,
                isHypeCorrelated: true,
                suppliedQty: 0,
                stableDebtQty: 0,
                variableDebtQty: 136_672.32,
                totalDebtQty: 136_672.32,
                supplyAprPct: 0.59,
                borrowAprPct: 0.98,
                usedAsCollateral: false,
              },
            ];
            return {
              status: 'ok',
              chainId: 999,
              blockNumber: 18_500_200,
              blockTimestampMs: clock,
              observedAt: clock,
              account,
              reserves,
              hypeDelta: computeHyperLendHypeDelta({ account, reserves }),
            };
          },
          // 让 Aave 走真实 RPC 读取器连向失败节点，同时验证私有 RPC URL 绝不进入输出
        },
        fetch: async () => new Response('upstream error with PRIVATE_ALCHEMY_SECRET_778899', { status: 500 }),
      });

      try {
        let gen = (await store.state()).generation!;
        gen = (await store.connect({ exchange: 'hyperliquid', walletAddress: EXEMPLAR_ADDR }, gen)).generation!;
        gen = (await store.saveEvmKey({ apiKey: 'zerion-key-secret-0001' }, gen)).generation!;
        await store.addEvmWallet(
          { id: '00000000-0000-4000-8000-000000000099', name: 'E-Mode 主仓', walletAddress: EXEMPLAR_ADDR },
          gen,
        );

        clock += 35_000;
        const syncedLedger = await store.sync({});
        assert.ok(syncedLedger.spotShield, 'sync() 后账本视图应附带最新热备盾快照');
        assert.equal(syncedLedger.spotShield!.configuredAccountCount, 1, '同一 0x 地址跨 EVM 钱包与 Hyperliquid 必须去重合并为 1 条');

        const acc = syncedLedger.spotShield!.accounts[0]!;
        assert.equal(acc.name, 'E-Mode 主仓');
        assert.equal(acc.addressTail, 'a352');
        assert.deepEqual([...acc.sources].sort(), ['evm-wallet', 'hyperliquid']);
        // HYPE 净敞口约 +32,326 vs HL 空单 -32,302.5 -> 覆盖率 ~99.93%
        assert.ok(acc.hypeDelta.perpHedgeMatchPct! >= 99.5 && acc.hypeDelta.perpHedgeMatchPct! <= 100.5);
        // L1 秒级补保金额 = ceil(2,257,912 * (15 - 9) / 100) = $135,475
        assert.equal(acc.spotToPerp.recommendedTransferUsd, 135_475);
        assert.equal(dispatches.length, 1);
        assert.equal(dispatches[0]!.kind, 'l1_spot_to_perp_critical');

        await withAuthServer({ views: { asset: store } }, async ({ get }) => {
          const res = await get('/api/asset/spot-shield');
          assert.equal(res.status, 200);
          const rawJson = await res.text();
          assert.ok(!rawJson.includes(EXEMPLAR_ADDR), 'HTTP 响应严禁泄露完整 0x 钱包地址');
          assert.ok(!rawJson.includes('PRIVATE_ALCHEMY_SECRET_778899'), 'HTTP 响应严禁泄露私有 RPC URL/Key');
          assert.ok(!rawJson.includes('zerion-key-secret-0001'), 'HTTP 响应严禁泄露 Zerion Key');
          for (const d of dispatches) {
            const cardText = JSON.stringify(d);
            assert.ok(!cardText.includes(EXEMPLAR_ADDR), '飞书告警负载严禁泄露完整 0x 钱包地址');
            assert.ok(!cardText.includes('PRIVATE_ALCHEMY_SECRET_778899'), '飞书告警负载严禁泄露私有 RPC Key');
          }
        });
      } finally {
        store.close();
      }
    });
  });
});
