// MEV 套利页（以太坊主网 V2，docs/mev.md）的本地预览：替身以太坊主网节点（src/mev/fake-chain.ts），不联网、不用真实密钥。
// 支持三种预览模式：
//   node scripts/dev-mev.ts [--port 4734]              本机托管模式（含预置 PBS 交易与机会）
//   node scripts/dev-mev.ts --setup                    页面启用向导模式
//   node scripts/dev-mev.ts --remote [--offline]       双平面远端节点 Worker 模式（主平台零私钥）
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openStore } from '../src/store.ts';
import { createExecutor } from '../src/executor.ts';
import { createSimulatedVenues } from '../src/simulation.ts';
import { runExecutor } from '../src/runtime.ts';
import { demoHttp } from './demo-http.ts';
import { mevHttp, mevTradeRequests } from '../src/mev/http.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { DEFAULT_MIDDLE_TOKENS, FACTORIES, KIND_V2, USDC, USDT, WETH, type FactoryInfo, type TokenInfo } from '../src/mev/chain.ts';
import { addressOf } from '../src/mev/codec.ts';
import { contractAddress } from '../src/mev/setup.ts';
import { createFakeChain, type FakePool } from '../src/mev/fake-chain.ts';
import { MEV_FILE, openMevStore } from '../src/mev/store.ts';
import { openMev } from '../src/service/mev.ts';
import { createMevWorkerServer } from '../src/mev-worker/server.ts';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '4734' },
    setup: { type: 'boolean', default: false },
    remote: { type: 'boolean', default: false },
    offline: { type: 'boolean', default: false },
  },
});
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');

/** 公开的测试私钥，只用于替身链预览；不要给它转入任何真实资产。 */
const SETUP_KEY = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const privateKey = values.setup ? SETUP_KEY : '0x' + randomBytes(32).toString('hex');
const operator = addressOf(privateKey), owner = '0x000000000000000000000000000000000000b0b0';
const executor = values.setup ? contractAddress(operator, 0) : '0x00000000000000000000000000000000004d4556';
const WBTC = '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599';
const tokens: TokenInfo[] = [
  { address: WETH, symbol: 'WETH', decimals: 18 },
  { address: USDC, symbol: 'USDC', decimals: 6 },
  { address: USDT, symbol: 'USDT', decimals: 6 },
  { address: WBTC, symbol: 'WBTC', decimals: 8 },
];
const USD: Record<string, number> = { [WETH]: 3_400, [USDC]: 1, [USDT]: 1, [WBTC]: 97_000 };
const decimalsOf = (address: string): number => tokens.find(token => token.address === address)!.decimals;
const factoryNamed = (label: string): FactoryInfo => FACTORIES.find(factory => factory.label === label)!;
const uniV3 = factoryNamed('Uniswap v3'), sushiV3 = factoryNamed('SushiSwap v3'), pancakeV3 = factoryNamed('PancakeSwap v3');
const uniV2 = factoryNamed('Uniswap v2'), sushiV2 = factoryNamed('SushiSwap v2');

let serial = 0;
function pool(factory: FactoryInfo, a: string, b: string, tier: bigint | undefined, fee: bigint, depthUsd: number, skew = 0): FakePool {
  const [token0, token1] = a < b ? [a, b] : [b, a];
  const price = USD[token0]! / USD[token1]! * 10 ** (decimalsOf(token1) - decimalsOf(token0)) * (1 + skew);
  const reserve0 = depthUsd / USD[token0]! * 10 ** decimalsOf(token0);
  return {
    address: '0x' + (0xfeed0000 + ++serial).toString(16).padStart(40, '0'),
    factory, token0, token1, ...(tier === undefined ? {} : { tier }), fee, price,
    depth: factory.kind === KIND_V2 ? reserve0 : reserve0 * Math.sqrt(price),
  };
}
const pools = [
  pool(uniV3, WETH, USDC, 500n, 500n, 18_000_000),
  pool(sushiV3, WETH, USDC, 500n, 500n, 9_500_000, 0.0036),
  pool(uniV3, WETH, USDC, 3000n, 3000n, 3_200_000),
  pool(pancakeV3, WETH, USDT, 500n, 500n, 6_200_000, 0.0024),
  pool(uniV3, WETH, WBTC, 500n, 500n, 8_000_000),
  pool(pancakeV3, USDC, WBTC, 500n, 500n, 4_500_000, -0.0014),
  pool(uniV2, WETH, USDT, undefined, 0n, 2_400_000),
  pool(sushiV2, WETH, USDC, undefined, 0n, 1_100_000, 0.0012),
];

const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-mev-'));
const now = Date.now();
const chain = createFakeChain({
  executor, owner, operator, tokens, pools,
  profit: call => {
    if (chain.state.block % 3 === 0 || call.pools.length !== 2) return null;
    const unit = 10 ** decimalsOf(call.start), notional = Number(call.amountIn) / unit * USD[call.start]!;
    const usd = notional * 0.0032 - notional ** 2 / 8_000_000;
    return usd > 0 ? BigInt(Math.floor(usd / USD[call.start]! * unit)) : null;
  },
});
chain.state.nonce = values.setup ? 0 : 3;
chain.state.balance = 18n * 10n ** 16n; // 0.18 ETH
chain.state.deployed = !values.setup;

function seedDatabase(targetDir: string) {
  const store = openMevStore(join(targetDir, MEV_FILE));
  for (const token of tokens) store.putToken(token, now);
  store.writeState('seeded', true, now);
  store.writeState('seededTokens', [...DEFAULT_MIDDLE_TOKENS], now);
  const path = 'WETH → USDC → WETH（Uniswap v3、SushiSwap v3）';
  const seed = (nonce: number, minutesAgo: number, status: 'success' | 'reverted', profit: bigint, bribeWei: bigint, sourceKind: 'block_arb' | 'mev_share'): void => {
    const at = now - minutesAgo * 60_000;
    const hash = '0x' + randomBytes(32).toString('hex');
    const bundleHash = '0x' + randomBytes(32).toString('hex');
    const expected = 6_500_000_000_000_000n;
    const opportunityId = store.addOpportunity({
      at, block: 22_000_000 + nonce, cycleId: `seed-${nonce}`, path, start: WETH, edgeBps: 28.4,
      amountIn: 5n * 10n ** 18n, profit: expected, profitUsd: 22.1, bribeUsd: 14.5, costUsd: 0.45, netUsd: 7.15,
      outcome: 'sent', sourceKind, reason: null,
    });
    store.recordTx({
      hash, nonce, raw: '0x02', createdAt: at, deadlineBlock: 22_000_002 + nonce,
      submitMode: 'bundle', bundleHash, sourceKind,
      maxFeePerGas: 1_500_000_000n, maxPriorityFeePerGas: 0n, worstCostWei: 500_000_000_000_000n,
      opportunityId, start: WETH, path, expectedProfit: expected,
    });
    store.settleTx(hash, status, at + 12_000, {
      block: 22_000_001 + nonce, blockHash: '0x' + (nonce + 1).toString(16).padStart(64, '0'),
      feeWei: 130_000_000_000_000n, bribeWei: status === 'success' ? bribeWei : 0n,
      profit: status === 'success' ? profit : null, error: null,
    });
  };
  seed(0, 95, 'success', 2_100_000_000_000_000n, 4_200_000_000_000_000n, 'block_arb');
  seed(1, 52, 'reverted', 0n, 0n, 'block_arb');
  seed(2, 17, 'success', 1_850_000_000_000_000n, 3_600_000_000_000_000n, 'mev_share');
  store.close();
}

let workerServer: ReturnType<typeof createMevWorkerServer> | null = null;
const workerDir = join(dir, 'worker');
const mainDir = join(dir, 'main');
let mevSource: Parameters<typeof openMev>[0];
if (values.remote) {
  const controlToken = 'dev_preview_worker_token_0123456789abcdef';
  if (!values.offline) {
    workerServer = createMevWorkerServer({
      config: { listenHost: '127.0.0.1', listenPort: 0, dataDir: workerDir, workerId: 'hetzner-reth-01', executor, owner, rpcUrl: 'http://127.0.0.1:8545', pollMs: 1_000 },
      secrets: { controlToken, privateKey },
      mevOptions: { fetchImpl: chain.fetchImpl, pollMs: 1_000 },
      log: line => process.stderr.write(`[worker] ${line}\n`),
    });
    seedDatabase(workerDir);
    const bound = await workerServer.start();
    mevSource = { config: { mode: 'remote', url: `http://127.0.0.1:${bound.port}`, workerId: 'hetzner-reth-01' }, secrets: { controlToken } };
  } else {
    mevSource = { config: { mode: 'remote', url: 'http://127.0.0.1:1', workerId: 'hetzner-reth-01' }, secrets: { controlToken } };
  }
} else if (values.setup) {
  mevSource = {};
} else {
  seedDatabase(dir);
  mevSource = { config: { executor, owner }, secrets: { rpcUrl: 'https://fake.invalid', privateKey } };
}

const mev = openMev(mevSource, values.remote ? mainDir : dir, { fetchImpl: values.remote ? undefined : chain.fetchImpl, pollMs: 1_000 },
  { log: line => process.stderr.write(`${line}\n`), notify: (_key, text) => process.stderr.write(`（通知）${text}\n`) });

const mined = new Set<string>();
const blocks = setInterval(() => {
  chain.advance();
  for (const tx of chain.state.sent) if (!mined.has(tx.hash)) {
    mined.add(tx.hash);
    if (!chain.state.deployed) { chain.state.deployed = true; chain.mine(tx.hash, 'success'); continue; }
    chain.mine(tx.hash, mined.size % 4 === 0 ? 'reverted' : 'success', { profit: 2_000_000_000_000_000n, bribeWei: 3_500_000_000_000_000n });
  }
}, 4_000);

const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit, aster, asterTrading } = createSimulatedVenues(Date.now);
const service = createExecutor({ store, connectors: [binance, bybit], transfers: aster, adl: asterTrading, positions: asterTrading });
if (!service.acquire()) throw new Error('写入租约被占用');
const run = runExecutor({
  executor: service, store, dir, port, app, passes: [],
  ...demoHttp(service, { modules: [mevHttp(mev.views)], flags: { mev: true } }),
  tradeRequests: { mev: mevTradeRequests(mev.views) },
  startedMessage: `MEV 套利预览（以太坊主网${values.remote ? ' · 远端节点模式' : ''}）已启动，数据目录 ${dir}`,
  background: context => [mev.loop(context)],
});
let link = '';
for (let i = 0; i < 100 && !link; i++) {
  try { link = readFileSync(join(dir, 'access-url'), 'utf8').trim().split('\n').at(-1)!; }
  catch { await new Promise(resolve => setTimeout(resolve, 50)); }
}
process.stdout.write(link ? `登录链接：${link}\n登录后打开：http://127.0.0.1:${port}/#/mev\n按 Ctrl+C 停止（临时数据目录随之删除）\n${values.setup ? `启用向导用的测试私钥：${SETUP_KEY}\n收款地址可填：${owner}\n` : ''}` : '未能读到登录链接\n');
await run.done;
clearInterval(blocks);
if (workerServer) await workerServer.stop();
rmSync(dir, { recursive: true, force: true });
