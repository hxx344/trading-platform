// 在真实以太坊主网链状态上只读核对执行合约 V2（docs/mev.md）：
// 用 eth_call 的状态覆盖把本版本合约代码与主网工厂/白名单池写入虚构地址，照引擎流程发现池子、枚举环路并模拟。不部署、不签名、不发交易。
import { parseArgs } from 'node:util';
import { keccak256 } from '../src/aster/eip712.ts';
import { abiEncode, bytesOf, hexOf, quantity, toQuantity } from '../src/mev/codec.ts';
import {
  APPROVED_POOLS,
  DEFAULT_MIDDLE_TOKENS,
  ETH_CHAIN_ID,
  FACTORIES,
  KIND_V2,
  START_TOKENS,
  USDC,
  WETH,
  factoryLabel,
} from '../src/mev/chain.ts';
import { enumerateCycles, poolDepthUsd, rankCandidates, selectFlashSource, tokenPricesUsd } from '../src/mev/cycles.ts';
import { expectedRuntimeCode } from '../src/mev/deploy-data.ts';
import { discoverPools, readPoolStates, readToken } from '../src/mev/pools.ts';
import { createRpc } from '../src/mev/rpc.ts';
import { DEFAULT_RPC_URL } from '../src/mev/setup.ts';
import { executeData } from '../src/mev/simulate.ts';

const FAKE_OWNER = '0x000000000000000000000000000000000000cafe';
const FAKE_OPERATOR = '0x000000000000000000000000000000000000beef';
const FAKE_EXECUTOR = '0x000000000000000000000000000000000000d00d';

const slotOf = (key: string, slot: bigint): string =>
  hexOf(keccak256(bytesOf(abiEncode(['address', 'uint'], [key, slot]))));
const word = (v: bigint): string => '0x' + v.toString(16).padStart(64, '0');

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      rpc: { type: 'string', default: DEFAULT_RPC_URL },
      top: { type: 'string', default: '5' },
      'min-depth': { type: 'string', default: '50000' },
    },
  });
  const rpc = createRpc({ url: values.rpc, timeoutMs: 12_000 });
  const chainId = quantity(await rpc.request('eth_chainId', []));
  if (chainId !== ETH_CHAIN_ID) throw new Error(`节点链号 ${chainId} 不是以太坊主网 (${ETH_CHAIN_ID})`);
  const blockNum = Number(quantity(await rpc.request('eth_blockNumber', [])));
  process.stdout.write(`以太坊主网区块 #${blockNum}\n`);

  const tokens = [...START_TOKENS];
  for (const addr of DEFAULT_MIDDLE_TOKENS.slice(0, 8)) {
    const t = await readToken(rpc, addr).catch(() => null);
    if (t) tokens.push(t);
  }
  const pools = await discoverPools(rpc, tokens.map(t => t.address));
  const states = await readPoolStates(rpc, pools, toQuantity(blockNum));
  const prices = tokenPricesUsd(pools, states, USDC);
  const minDepth = Number(values['min-depth']);
  const usable = new Set(pools.filter(p => poolDepthUsd(p, states.get(p.id), prices) >= minDepth).map(p => p.id));
  const cycles = enumerateCycles(pools, START_TOKENS.map(t => t.address));
  const candidates = rankCandidates(cycles, states, usable, 0, Math.max(1, Number(values.top)));
  process.stdout.write(`发现 ${pools.length} 池（达标 ${usable.size}），环路 ${cycles.length} 条，抽查前 ${candidates.length} 条：\n`);

  // 存储布局：slot0 = operator, slot1 = factoryKind, slot2 = factoryFee, slot3 = approvedPool
  const stateDiff: Record<string, string> = { [word(0n)]: word(BigInt(FAKE_OPERATOR)) };
  for (const f of FACTORIES) {
    stateDiff[slotOf(f.address, 1n)] = word(BigInt(f.kind));
    if (f.kind === KIND_V2) stateDiff[slotOf(f.address, 2n)] = word(BigInt(f.feeBps));
  }
  for (const p of APPROVED_POOLS) {
    stateDiff[slotOf(p.address, 3n)] = word(BigInt(p.kind));
  }
  const override = { [FAKE_EXECUTOR]: { code: expectedRuntimeCode(FAKE_OWNER), stateDiff } };

  for (const c of candidates) {
    const flashSource = selectFlashSource(c.cycle);
    const amountIn = c.cycle.start === WETH ? 10n ** 17n : 100n * 10n ** 6n;
    const data = executeData(c.cycle, { flashSource, amountIn, minProfit: 0n, bribeWei: 0n, bribeBps: 0, deadlineBlock: BigInt(blockNum + 2) });
    try {
      const res = await rpc.request('eth_call', [{ from: FAKE_OPERATOR, to: FAKE_EXECUTOR, data }, toQuantity(blockNum), override]);
      process.stdout.write(`  [OK] ${c.cycle.hops.map(h => factoryLabel(h.pool.factory)).join(' -> ')} edge=${c.edgeBps.toFixed(1)}bps res=${String(res).slice(0, 66)}\n`);
    } catch (err) {
      process.stdout.write(`  [REVERT] ${c.cycle.hops.map(h => factoryLabel(h.pool.factory)).join(' -> ')} edge=${c.edgeBps.toFixed(1)}bps (${err instanceof Error ? err.message : String(err)})\n`);
    }
  }
}

if (import.meta.main) {
  main().catch(err => { process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`); process.exitCode = 1; });
}
