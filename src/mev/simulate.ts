// 以太坊主网执行合约 V2 模拟定量、纯 L1 Gas 估算与本地节点多交易 Bundle 模拟（eth_callBundle / eth_callMany / eth_simulateV1）。
import { AbiReader, callData, eventTopic, quantity, selector, toQuantity, type Hex } from './codec.ts';
import type { FlashSource } from './chain.ts';
import { hopTuple, selectFlashSource, type Cycle } from './cycles.ts';
import { RpcError, type RpcClient } from './rpc.ts';

export const EXECUTE_SIGNATURE = 'execute((address,address,address,address,bytes32)[],(uint8,uint256,uint256,uint256,uint16,uint256))';
const NO_PROFIT = selector('NoProfit(uint256,uint256)');
export const EXECUTED_TOPIC = eventTopic('Executed(address,uint256,uint256,uint256)');

export interface ExecuteCallParams {
  flashSource?: FlashSource;
  amountIn: bigint;
  minProfit?: bigint;
  bribeWei?: bigint;
  bribeBps?: number;
  deadlineBlock: bigint;
}

/** 构造 MevExecutor V2 的 execute(hops, ExecParams) 调用数据。 */
export function executeData(cycle: Cycle, params: ExecuteCallParams): Hex {
  const flashSource = params.flashSource ?? selectFlashSource(cycle);
  return callData(
    EXECUTE_SIGNATURE,
    [
      { array: { tuple: ['address', 'address', 'address', 'address', 'bytes32'] } },
      { tuple: ['uint', 'uint', 'uint', 'uint', 'uint', 'uint'] },
    ],
    [
      cycle.hops.map(hop => [...hopTuple(hop)]),
      [
        BigInt(flashSource),
        params.amountIn,
        params.minProfit ?? 0n,
        params.bribeWei ?? 0n,
        BigInt(params.bribeBps ?? 0),
        params.deadlineBlock,
      ],
    ],
  );
}

function revertData(error: RpcError): Hex | null {
  const data = error.data;
  if (typeof data === 'string' && /^0x[0-9a-fA-F]*$/.test(data)) return data;
  if (data && typeof data === 'object' && typeof (data as { data?: unknown }).data === 'string') return (data as { data: string }).data;
  return null;
}

export interface SimulationTarget {
  executor: string;
  operator: string;
  cycle: Cycle;
  deadlineBlock: bigint;
  block: string;
  flashSource?: FlashSource;
}

/** 批量 eth_call 模拟不同输入金额，返回毛利润（bribe=0 时的 netProfit）。 */
export async function simulateSizes(rpc: RpcClient, target: SimulationTarget, sizes: readonly bigint[], timeoutMs?: number): Promise<(bigint | null)[]> {
  const flashSource = target.flashSource ?? selectFlashSource(target.cycle);
  const outcomes = await rpc.batch(sizes.map(size => ({
    method: 'eth_call',
    params: [{
      from: target.operator,
      to: target.executor,
      data: executeData(target.cycle, { flashSource, amountIn: size, minProfit: 0n, bribeWei: 0n, bribeBps: 0, deadlineBlock: target.deadlineBlock }),
    }, target.block],
  })), timeoutMs);

  return outcomes.map(entry => {
    try {
      if (entry.ok) return typeof entry.result === 'string' ? new AbiReader(entry.result).uint(0) : null;
      const data = revertData(entry.error);
      if (!data || !data.startsWith(NO_PROFIT)) return null;
      const reader = new AbiReader('0x' + data.slice(10));
      return reader.uint(0) - reader.uint(32);
    } catch { return null; }
  });
}

const INT256_MAX = (1n << 255n) - 1n;

/** 将正浮点数按 decimals 精确换算为最小单位 BigInt，消除 >2^53 时 Number 截断失真与 Infinity 崩溃。 */
export function floatToTokenUnits(ratio: number, decimals: number, roundUp = false): bigint | null {
  if (!Number.isFinite(ratio) || !(ratio > 0) || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null;
  const direct = ratio * 10 ** decimals;
  if (Number.isFinite(direct) && direct <= Number.MAX_SAFE_INTEGER) {
    const rounded = roundUp ? Math.ceil(direct) : Math.floor(direct);
    return rounded > 0 ? BigInt(rounded) : 0n;
  }
  const [mantStr, expStr] = ratio.toExponential(14).split('e');
  const digits = BigInt(mantStr!.replace('.', ''));
  const shift = Number(expStr!) - 14 + decimals;
  if (shift >= 0) return digits * (10n ** BigInt(shift));
  const divisor = 10n ** BigInt(-shift);
  return roundUp ? (digits + divisor - 1n) / divisor : digits / divisor;
}

export function gridSizes(startUsd: number, decimals: number, maxNotionalUsd: number): bigint[] {
  if (!Number.isFinite(startUsd) || !(startUsd > 0) || !Number.isFinite(maxNotionalUsd) || !(maxNotionalUsd > 0)) return [];
  const amounts: bigint[] = [];
  for (const usd of [100, 300, 1_000, 3_000, 10_000, 30_000, 100_000, 300_000, 1_000_000]) {
    if (usd > maxNotionalUsd) continue;
    const amount = floatToTokenUnits(usd / startUsd, decimals, false);
    if (amount !== null && amount > 0n && amount <= INT256_MAX) amounts.push(amount);
  }
  return amounts;
}

export function refineSizes(best: bigint, maxAmount: bigint): bigint[] {
  const cap = maxAmount < INT256_MAX ? maxAmount : INT256_MAX;
  return [...new Set([best * 6n / 10n, best * 8n / 10n, best * 5n / 4n, best * 8n / 5n]
    .filter(amount => amount > 0n && amount <= cap && amount !== best))];
}

export interface Sized { amountIn: bigint; profit: bigint }

export async function bestSize(
  rpc: RpcClient,
  target: SimulationTarget,
  startUsd: number,
  decimals: number,
  maxNotionalUsd: number,
  timeoutMs?: number,
): Promise<{ best: Sized | null; tried: { amountIn: bigint; profit: bigint | null }[] }> {
  const grid = gridSizes(startUsd, decimals, maxNotionalUsd);
  const tried: { amountIn: bigint; profit: bigint | null }[] = [];
  let best: Sized | null = null;
  const run = async (sizes: readonly bigint[]) => {
    if (!sizes.length) return;
    const profits = await simulateSizes(rpc, target, sizes, timeoutMs);
    sizes.forEach((amountIn, index) => {
      const profit = profits[index]!;
      tried.push({ amountIn, profit });
      if (profit !== null && profit > 0n && (!best || profit > best.profit)) best = { amountIn, profit };
    });
  };
  await run(grid);
  const first = best as Sized | null;
  if (first) {
    const scaledMax = floatToTokenUnits(maxNotionalUsd / startUsd, decimals, false);
    const maxAmount = scaledMax !== null && scaledMax > 0n && scaledMax <= INT256_MAX ? scaledMax : INT256_MAX;
    await run(refineSizes(first.amountIn, maxAmount));
  }
  return { best, tried };
}

/** 合约内 WETH 解包（IWETH.withdraw）+ block.coinbase.call 贿赂路径的保守附加 Gas 预算。 */
export const COINBASE_BRIBE_GAS_OVERHEAD = 45_000n;

/** 以太坊 L1 纯 Gas 估算（无 OP Stack L1 数据费）；携带非零贿赂参数估气失败时回退零贿赂估气并加计贿赂路径附加 Gas。 */
export async function estimateCosts(
  rpc: RpcClient,
  target: SimulationTarget,
  amountIn: bigint,
  bribeWei = 0n,
  bribeBps = 0,
  timeoutMs?: number,
): Promise<{ gas: bigint } | null> {
  const flashSource = target.flashSource ?? selectFlashSource(target.cycle);
  const estimateWith = async (wei: bigint, bps: number): Promise<bigint | null> => {
    const data = executeData(target.cycle, {
      flashSource,
      amountIn,
      minProfit: 0n,
      bribeWei: wei,
      bribeBps: bps,
      deadlineBlock: target.deadlineBlock,
    });
    try {
      const raw = await rpc.request('eth_estimateGas', [{ from: target.operator, to: target.executor, data }, target.block], timeoutMs);
      const gas = quantity(raw);
      return gas > 0n ? gas : null;
    } catch {
      return null;
    }
  };
  const primary = await estimateWith(bribeWei, bribeBps);
  if (primary !== null) return { gas: primary };
  if (bribeWei > 0n || bribeBps > 0) {
    const fallback = await estimateWith(0n, 0);
    if (fallback !== null) return { gas: fallback + COINBASE_BRIBE_GAS_OVERHEAD };
  }
  return null;
}

export interface LocalBundleSimTxResult {
  ok: boolean;
  gasUsed: bigint;
  returnData: Hex | null;
  error: string | null;
}

export interface LocalBundleSimResult {
  ok: boolean;
  method: 'eth_callBundle' | 'eth_callMany' | 'eth_simulateV1';
  totalGasUsed: bigint;
  coinbaseDiffWei: bigint;
  results: LocalBundleSimTxResult[];
}

export interface CallManyTx {
  from?: string;
  to?: string | null;
  data?: Hex;
  value?: bigint;
  gas?: bigint;
}

function parseUnsignedRpcBigInt(raw: unknown): bigint {
  if (typeof raw === 'bigint') return raw > 0n ? raw : 0n;
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? BigInt(Math.trunc(raw)) : 0n;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return 0n;
    if (/^0x[0-9a-fA-F]+$/.test(trimmed)) return quantity(trimmed);
    if (/^\d+$/.test(trimmed)) return BigInt(trimmed);
  }
  return 0n;
}

function parseNonNegativeDiffWei(raw: unknown): bigint {
  if (typeof raw === 'string' && raw.trim().startsWith('-')) return 0n;
  return parseUnsignedRpcBigInt(raw);
}

/**
 * 面向本地 Reth / Geth 节点的多笔顺序模拟：
 * - 若提供已签名原始交易 `signedTxs`，优先调 `eth_callBundle`（Reth/Geth 原生支持）；
 * - 若提供调用对象 `calls` 或节点不支持 `eth_callBundle`，自动回退到 `eth_callMany`（Reth/Erigon）与 `eth_simulateV1`（标准 RPC）。
 */
export async function simulateBundleLocal(
  rpc: RpcClient,
  params: {
    signedTxs?: readonly Hex[];
    calls?: readonly CallManyTx[];
    blockNumber: number;
    stateBlock?: string;
    timestampSec?: number;
    timeoutMs?: number;
  },
): Promise<LocalBundleSimResult | null> {
  const stateBlock = params.stateBlock ?? toQuantity(params.blockNumber);
  const blockHex = toQuantity(params.blockNumber + 1);

  if (params.signedTxs?.length) {
    try {
      const res = await rpc.request('eth_callBundle', [{
        txs: params.signedTxs,
        blockNumber: blockHex,
        stateBlockNumber: stateBlock,
        ...(params.timestampSec ? { timestamp: params.timestampSec } : {}),
      }], params.timeoutMs) as Record<string, unknown> | null;
      if (res && typeof res === 'object' && Array.isArray(res.results)) {
        const results: LocalBundleSimTxResult[] = (res.results as Record<string, unknown>[]).map(r => ({
          ok: !r.error && !r.revert,
          gasUsed: parseUnsignedRpcBigInt(r.gasUsed),
          returnData: typeof r.value === 'string' && /^0x[0-9a-fA-F]*$/.test(r.value) ? r.value : null,
          error: typeof r.error === 'string' ? r.error : typeof r.revert === 'string' ? r.revert : null,
        }));
        const totalGasUsed = res.totalGasUsed !== undefined && res.totalGasUsed !== null
          ? parseUnsignedRpcBigInt(res.totalGasUsed)
          : results.reduce((sum, item) => sum + item.gasUsed, 0n);
        const coinbaseDiffWei = parseNonNegativeDiffWei(res.coinbaseDiff);
        return {
          ok: results.length === params.signedTxs.length && results.every(r => r.ok),
          method: 'eth_callBundle',
          totalGasUsed,
          coinbaseDiffWei,
          results,
        };
      }
    } catch (err) {
      // 方法不支持时继续回退到 eth_callMany / eth_simulateV1
      if (!(err instanceof RpcError)) return null;
    }
  }

  if (params.calls?.length) {
    const rpcCalls = params.calls.map(c => ({
      ...(c.from ? { from: c.from } : {}),
      ...(c.to ? { to: c.to } : {}),
      ...(c.data ? { data: c.data } : {}),
      ...(c.value !== undefined ? { value: toQuantity(c.value) } : {}),
      ...(c.gas !== undefined ? { gas: toQuantity(c.gas) } : {}),
    }));

    // 1) Reth / Erigon eth_callMany
    try {
      const res = await rpc.request('eth_callMany', [
        [{ transactions: rpcCalls, blockOverride: { blockNumber: blockHex } }],
        { blockNumber: stateBlock },
      ], params.timeoutMs) as unknown[];
      if (Array.isArray(res) && Array.isArray(res[0])) {
        const list = res[0] as Record<string, unknown>[];
        const results: LocalBundleSimTxResult[] = list.map(r => ({
          ok: !r.error,
          gasUsed: parseUnsignedRpcBigInt(r.gasUsed),
          returnData: typeof r.value === 'string' && /^0x[0-9a-fA-F]*$/.test(r.value) ? r.value : null,
          error: typeof r.error === 'string' ? r.error : null,
        }));
        return {
          ok: results.length === params.calls.length && results.every(r => r.ok),
          method: 'eth_callMany',
          totalGasUsed: results.reduce((s, r) => s + r.gasUsed, 0n),
          coinbaseDiffWei: 0n,
          results,
        };
      }
    } catch (err) {
      if (!(err instanceof RpcError)) return null;
    }

    // 2) 标准 Reth / Geth eth_simulateV1
    try {
      const res = await rpc.request('eth_simulateV1', [{
        blockStateCalls: [{
          blockOverrides: {
            number: blockHex,
            ...(params.timestampSec ? { time: toQuantity(params.timestampSec) } : {}),
          },
          calls: rpcCalls,
        }],
        validation: false,
      }, stateBlock], params.timeoutMs) as Record<string, unknown>[];
      const firstBlock = Array.isArray(res) ? res[0] : null;
      if (firstBlock && Array.isArray(firstBlock.calls)) {
        const results: LocalBundleSimTxResult[] = (firstBlock.calls as Record<string, unknown>[]).map(r => ({
          ok: r.status === '0x1' && !r.error,
          gasUsed: parseUnsignedRpcBigInt(r.gasUsed),
          returnData: typeof r.returnData === 'string' && /^0x[0-9a-fA-F]*$/.test(r.returnData) ? r.returnData : null,
          error: r.error && typeof r.error === 'object' ? String((r.error as { message?: unknown }).message ?? 'reverted') : null,
        }));
        return {
          ok: results.length === params.calls.length && results.every(r => r.ok),
          method: 'eth_simulateV1',
          totalGasUsed: results.reduce((s, r) => s + r.gasUsed, 0n),
          coinbaseDiffWei: 0n,
          results,
        };
      }
    } catch {
      return null;
    }
  }

  return null;
}
