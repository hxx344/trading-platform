// 离线目录基线。每个规模使用独立 Node 进程、临时 SQLite 和进程内 JSON-RPC 替身。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { cpus, release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as nextTurn, setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MIDDLE_TOKENS, FACTORIES, START_TOKENS, USDC, WETH, type TokenInfo } from '../src/mev/chain.ts';
import { addressOf } from '../src/mev/codec.ts';
import { enumerateCycles, MAX_CYCLES, rankCandidates } from '../src/mev/cycles.ts';
import { DIRECTORY_REFRESH_MS, MAX_HEAD_LAG_SEC, SEND_WINDOW_MS, type MevEngine } from '../src/mev/engine.ts';
import { createFakeChain, type FakePool } from '../src/mev/fake-chain.ts';
import { readPoolStates } from '../src/mev/pools.ts';
import { createRpc, type FetchLike } from '../src/mev/rpc.ts';
import { bestSize } from '../src/mev/simulate.ts';
import { MEV_FILE, openMevStore } from '../src/mev/store.ts';
import { openMev } from '../src/service/mev.ts';

const sizes = { small: [3, 6], medium: [12, 120], large: [32, 600] } as const;
const blockMs = 2_000;
const round = (v: number) => Math.round(v * 100) / 100;
const address = (n: number) => '0x' + n.toString(16).padStart(40, '0');
const privateKey = '0x' + '11'.repeat(32);
const operator = addressOf(privateKey), executor = address(9001), owner = address(9002);

function fixture(count: number, poolCount: number) {
  const tokens: TokenInfo[] = [...START_TOKENS];
  for (let i = 2; i < count; i++) tokens.push({ address: address(i + 100), decimals: 18, symbol: 'T' + i });
  const pools: FakePool[] = [];
  // 各规模均含两个起始代币、稠密的两跳与三跳；地址、费率档与价格偏移完全固定。
  const pairs = tokens.flatMap((a, i) => tokens.slice(i + 1).map(b => [a, b].sort((x, y) => x.address < y.address ? -1 : 1)));
  const factory = FACTORIES[0]!;
  for (const tier of factory.tiers) {
    for (const [a, b] of pairs) {
      const quote = (token: TokenInfo) => token.address === WETH ? 3_000 : 1;
      const price = quote(a) / quote(b) * 10 ** (b.decimals - a.decimals) * (1 + (pools.length % 7) * 0.003);
      pools.push({ address: address(10_000 + pools.length), factory, token0: a.address, token1: b.address,
        tier, fee: tier, price, depth: 1_000_000 / quote(a) * 10 ** a.decimals * Math.sqrt(price) });
      if (pools.length === poolCount) return { tokens, pools };
    }
  }
  throw new Error('夹具池数不足');
}

async function run(size: keyof typeof sizes, injectedDelay: number, lockStopJournal: boolean, dir: string) {
  const [tokenCount, poolCount] = sizes[size];
  const { tokens, pools } = fixture(tokenCount, poolCount);
  let offset = Date.UTC(2026, 11, 1) - performance.now();
  const now = () => Math.trunc(offset + performance.now());
  const fake = createFakeChain({ executor, owner, operator, tokens, pools, now, profit: call => call.amountIn / 1_000n });
  let http = 0, calls = 0, bytes = 0, signs = 0;
  let nextBatch: ((signal: AbortSignal) => Promise<void>) | undefined;
  const fetchImpl: FetchLike = async (url, init) => {
    const entries = JSON.parse(String(init.body));
    const batch = Array.isArray(entries) ? entries : [entries];
    http++; calls += batch.length;
    assert.ok(batch.every(entry => entry.method !== 'eth_sendRawTransaction'));
    await nextTurn();
    if (nextBatch && batch.some(entry => entry.method === 'eth_call')) {
      const wait = nextBatch; nextBatch = undefined;
      await wait(init.signal!);
    }
    const reply = await fake.fetchImpl(url, init);
    const body = await reply.text();
    bytes += Buffer.byteLength(body);
    return new Response(body, { headers: { 'content-type': 'application/json' } });
  };
  const url = 'https://fixture.invalid';
  const rpc = createRpc({ url, fetchImpl });
  const database = join(dir, MEV_FILE);
  const store = openMevStore(database);
  for (const token of tokens) store.putToken(token, now());
  store.writeState('seededTokens', DEFAULT_MIDDLE_TOKENS, now());
  const service = openMev({ config: { executor, owner }, secrets: { privateKey, rpcUrl: url } }, dir, {
    fetchImpl, now, sign() { signs++; throw new Error('离线基线意外进入签名'); },
  }, { log() {}, notify() {} });
  let engine: MevEngine;
  let ended = false, resumeLoop!: () => void;
  const parked = new Promise<void>(resolve => { resumeLoop = resolve; });
  let loop: Promise<void> | undefined;
  const rows: Record<string, unknown>[] = [];
  const violations: string[] = [];
  let publishedAt = performance.now();
  const nodeHeight = () => fake.state.block + Math.floor((performance.now() - publishedAt) / blockMs);
  async function sample(stage: string, action: () => Promise<unknown> | unknown, budgetMs?: number) {
    let rss = process.memoryUsage.rss();
    const lags: number[] = [];
    const sampleMs = 5;
    let due = performance.now() + sampleMs;
    const timer = setInterval(() => {
      const at = performance.now();
      lags.push(Math.max(0, at - due));
      due = at + sampleMs;
      rss = Math.max(rss, process.memoryUsage.rss());
    }, sampleMs);
    const before = { http, calls, bytes };
    try {
      const start = performance.now();
      const firstTurn = nextTurn().then(() => { lags.push(performance.now() - start); });
      await action();
      const ms = performance.now() - start;
      await firstTurn;
      if (performance.now() > due) lags.push(performance.now() - due);
      rss = Math.max(rss, process.memoryUsage.rss());
      lags.sort((a, b) => a - b);
      const percentile = (q: number) => lags[Math.ceil(q * lags.length) - 1]!;
      if (budgetMs !== undefined && ms > budgetMs) violations.push(stage);
      if (percentile(0.99) > SEND_WINDOW_MS / 2) violations.push(stage + ':event-loop');
      if (rss > 512 * 1024 ** 2) violations.push(stage + ':rss');
      rows.push({ stage, ms: round(ms), http: http - before.http, rpc: calls - before.calls, responseBytes: bytes - before.bytes,
        samples: lags.length, loopP95Ms: round(percentile(0.95)), loopP99Ms: round(percentile(0.99)), loopMaxMs: round(percentile(1)),
        rssMiB: round(rss / 1024 ** 2), behindBlocks: nodeHeight() - (engine.views.state().head?.number ?? fake.state.block),
        ...(budgetMs ? { budgetMs } : {}) });
    } finally { clearInterval(timer); }
  }
  const advance = () => {
    fake.advance(Math.max(1, nodeHeight() - fake.state.block));
    publishedAt = performance.now();
  };
  const tick = () => { advance(); return engine.tick(); };
  try {
    await sample('cold', async () => {
      advance();
      // 服务完成首块后停在轮询间隔。随后每轮由夹具单步推进，编号命令仍经正式服务。
      let firstBlock!: () => void;
      const ready = new Promise<void>(resolve => { firstBlock = resolve; });
      loop = service.loop({ stopped: () => ended, pause: () => { firstBlock(); return parked; } });
      const running = service.engine();
      assert.ok(running, '离线 MEV 服务未能打开引擎');
      engine = running;
      await ready;
    }, MAX_HEAD_LAG_SEC * 1_000);
    const directory = engine!.views.state().directory;
    assert.equal(directory.error, null);
    assert.equal(directory.pools, poolCount);
    offset += DIRECTORY_REFRESH_MS;
    await sample('refresh', tick, MAX_HEAD_LAG_SEC * 1_000);
    const kept = store.pools();
    let states!: Awaited<ReturnType<typeof readPoolStates>>;
    await sample('pool-state', async () => { states = await readPoolStates(rpc, kept, 'latest'); });
    let cycles!: ReturnType<typeof enumerateCycles>;
    await sample('enumerate', () => { cycles = enumerateCycles(kept, [WETH, USDC]); });
    assert.equal(cycles.length, directory.cycles);
    if (size === 'large') assert.equal(cycles.length, MAX_CYCLES);
    await sample('rank', () => { assert.ok(rankCandidates(cycles, states, new Set(states.keys()), 5, 3).length); });
    await sample('amount-search', async () => {
      const cycle = cycles[0]!;
      const result = await bestSize(rpc, { executor, operator, cycle, deadlineBlock: BigInt(fake.state.block + 2), block: 'latest' },
        cycle.start === WETH ? 3_000 : 1, cycle.start === WETH ? 18 : 6, 50_000);
      assert.ok(result.best && result.tried.length > 7);
    });
    for (let i = 1; i <= 5; i++) await sample('block-' + i, tick, SEND_WINDOW_MS);
    nextBatch = () => pause(injectedDelay || 100);
    await sample('one-slow-batch', tick, SEND_WINDOW_MS);
    for (let i = 1; i <= 2; i++) {
      nextBatch = signal => pause(10_000, undefined, { signal });
      await sample('timeout-' + i, () => assert.rejects(tick(), /RPC 请求超过 4000 毫秒/));
    }
    await sample('recovered-block', tick, SEND_WINDOW_MS);
    const subject = 'offline-directory-benchmark';
    await service.views.start({ confirm: operator, requestId: randomUUID() }, subject);
    const liveSession = engine!.currentLiveSession();
    assert.ok(liveSession);
    const stopId = randomUUID();
    let stopMs = NaN;
    const readStop = () => store.requests.status('live-stop', stopId, subject);
    let stopReceipt: ReturnType<typeof readStop>['state'] | undefined;
    nextBatch = async () => {
      const blocker = lockStopJournal ? new DatabaseSync(database) : null;
      try {
        blocker?.exec('BEGIN IMMEDIATE');
        const posted = performance.now();
        const stop = nextTurn().then(async () => {
          const reply = await service.views.stop({ requestId: stopId, liveSession }, subject);
          stopMs = performance.now() - posted;
          assert.deepEqual(reply, { mode: 'observe' });
          // 另一条连接在锁释放之前读原号，恢复速度不会改变锁内结果。
          stopReceipt = readStop().state;
          assert.equal(stopReceipt, lockStopJournal ? 'unknown' : 'accepted');
        });
        await Promise.all([stop, pause(100)]);
      } finally { blocker?.close(); }
    };
    await sample('stop-during-read', tick);
    assert.equal(engine!.isLive(), false); assert.equal(signs, 0);
    let receipt = readStop();
    for (let i = 0; i < 150 && receipt.state === 'unknown'; i++) { await pause(20); receipt = readStop(); }
    assert.equal(receipt.state, 'accepted');
    assert.deepEqual(receipt.receipt.reference, { kind: 'mev-live-session', id: liveSession });
    assert.ok(Number.isFinite(stopMs));
    // 停止应在当前区块的发送窗口内生效；单次页面写请求还有 15 秒超时。
    if (stopMs > SEND_WINDOW_MS) violations.push('stop-ack');
    console.log(JSON.stringify({ size, tokens: tokens.length, pools: poolCount, cycles: cycles.length,
      node: process.version, os: process.platform + ' ' + release(), cpu: cpus()[0].model,
      budgets: { directoryMs: MAX_HEAD_LAG_SEC * 1_000, blockMs: SEND_WINDOW_MS, stopMs: SEND_WINDOW_MS, loopP99Ms: SEND_WINDOW_MS / 2, rssMiB: 512 },
      stopMs: round(stopMs), stopReceipt, recoveredReceipt: receipt.state, lockStopJournal, signCalls: signs, injectedDelay, violations, rows }));
    if (violations.length) process.exitCode = 2;
  } finally {
    ended = true; service.shutdown(); resumeLoop();
    try { await loop; } finally { store.close(); }
  }
}

const size = process.argv[2];
const delay = Number(process.argv[3] ?? 0);
if (!size) {
  for (const name of Object.keys(sizes)) {
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), name], { stdio: 'inherit' });
    if (child.status !== 0) process.exitCode = child.status ?? 1;
  }
} else {
  assert.ok(Object.hasOwn(sizes, size) && Number.isSafeInteger(delay) && delay >= 0);
  assert.ok(process.argv[4] === undefined || process.argv[4] === '--lock-stop-journal');
  const dir = mkdtempSync(join(tmpdir(), 'mev-directory-budget-'));
  try { await run(size as keyof typeof sizes, delay, process.argv[4] === '--lock-stop-journal', dir); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}
