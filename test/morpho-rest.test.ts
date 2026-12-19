import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createMorphoRestClient,
  formatMorphoRestError,
  MORPHO_ADAPTIVE_CURVE_IRM_MAINNET,
  MORPHO_REST_API_BASE,
} from '../src/eth/morpho-rest.ts';

const PT_ADDR = '0x5b3f63ed08649da363a1a86bf9ac11cd2a80ad0a';
const USDC_ADDR = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const APX_ADDR = '0x98a878b1cd98131b271883b390f68d2c90674665';
const APY_ADDR = '0x38eeb52f0771140d10c4e9a9a72349a329fe8a6a';
const OTHER_TOKEN = '0x1111111111111111111111111111111111111111';
const ORACLE_1 = '0x113efaf7836178169eb7b2de82502dfa300470f0';
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const UNKNOWN_IRM = '0x2222222222222222222222222222222222222222';

const M1 = `0x${'1'.repeat(64)}`;
const M2 = `0x${'2'.repeat(64)}`;
const M3 = `0x${'3'.repeat(64)}`;
const M4 = `0x${'4'.repeat(64)}`;

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function marketRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    chain_id: 1,
    market_id: M1,
    loan_token: USDC_ADDR,
    collateral_token: PT_ADDR,
    oracle_address: ORACLE_1,
    irm_address: MORPHO_ADAPTIVE_CURVE_IRM_MAINNET,
    lltv_wad: '860000000000000000',
    creation_block_number: '26598714',
    creation_timestamp: 1796892671,
    ...overrides,
  };
}

function stateBody(marketId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    data: {
      chain_id: 1,
      market_id: marketId,
      last_indexed_block: '26664685',
      last_accrual_timestamp: 1797686135,
      total_supply_assets: '1387003030520',
      total_supply_shares: '1385667878280186869',
      total_borrow_assets: '1281183233199',
      total_borrow_shares: '1279817205199725461',
      fee_wad: '0',
      rate_at_target_per_second_wad: '1293324024',
      ...overrides,
    },
  };
}

test('morpho-rest: 发现列表、listed 白名单、离线 AdaptiveCurveIrm APY、代币元数据/价格缓存与单一 roundSignal', async () => {
  let clock = 1797686400_000;
  const calls: string[] = [];
  const signals = new Set<AbortSignal | undefined>();

  const client = createMorphoRestClient({
    now: () => clock,
    knownTokens: [
      { address: PT_ADDR, symbol: 'PT-stcUSD', decimals: 18 },
    ],
    fetchImpl: async (url, init) => {
      calls.push(url);
      signals.add(init.signal ?? undefined);
      const u = new URL(url);
      if (u.pathname === '/v0/blue/markets') {
        assert.equal(u.searchParams.get('chain_id'), '1');
        assert.equal(u.searchParams.get('collateral_token'), PT_ADDR);
        if (u.searchParams.get('listed') === 'true') {
          return jsonRes({ data: [marketRow({ market_id: M1 })], cursor: null });
        }
        return jsonRes({
          data: [
            marketRow({ market_id: M1 }),
            marketRow({ market_id: M2, lltv_wad: '915000000000000000', irm_address: ZERO_ADDR }),
            marketRow({ market_id: M3, irm_address: UNKNOWN_IRM }),
          ],
          cursor: null,
        });
      }
      if (u.pathname === `/v0/blue/markets/1:${M1}/state`) {
        return jsonRes(stateBody(M1));
      }
      if (u.pathname === `/v0/blue/markets/1:${M2}/state`) {
        return jsonRes(stateBody(M2, { total_supply_assets: '0', total_borrow_assets: '0', rate_at_target_per_second_wad: null }));
      }
      if (u.pathname === `/v0/blue/markets/1:${M3}/state`) {
        return jsonRes(stateBody(M3, { total_supply_assets: '10000000', total_borrow_assets: '5000000' }));
      }
      if (u.pathname === `/v0/tokens/1:${USDC_ADDR}`) {
        return jsonRes({ data: { chain_id: 1, address: USDC_ADDR, symbol: 'USDC', decimals: 6 } });
      }
      if (u.pathname === `/v0/tokens/1:${USDC_ADDR}/price`) {
        return jsonRes({ data: { chain_id: 1, address: USDC_ADDR, price: 0.9998, timestamp: '1797686395', provider: 'defillama' } });
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });

  const res = await client.discoverMarkets({ collateralAddresses: [PT_ADDR] });
  assert.equal(res.complete, true);
  assert.equal(res.error, null);
  assert.equal(res.inCooldown, false);
  assert.equal(res.markets.length, 3);
  assert.equal(signals.size, 1, '单轮内全部子请求应共享同一个 roundSignal');

  const m1 = res.markets.find(m => m.marketId === M1)!;
  assert.equal(m1.listed, true);
  assert.equal(m1.collateralSymbol, 'PT-stcUSD');
  assert.equal(m1.loanSymbol, 'USDC');
  assert.equal(m1.lltv, 0.86);
  assert.equal(m1.supplyAssets, 1387003.03);
  assert.equal(m1.borrowAssets, 1281183.23);
  assert.equal(m1.liquidityAssets, 105819.8);
  assert.ok(m1.supplyUsd !== null && Math.abs(m1.supplyUsd - 1386725.63) < 1);
  assert.ok(m1.utilization !== null && Math.abs(m1.utilization - 0.92371) < 0.0001);
  assert.ok(m1.borrowApy !== null && m1.borrowApy > 0.065 && m1.borrowApy < 0.085, `AdaptiveCurveIrm borrowApy 应接近 7.2%，实得 ${m1.borrowApy}`);
  assert.ok(m1.supplyApy !== null && m1.supplyApy > 0.06 && m1.supplyApy < m1.borrowApy);

  const m2 = res.markets.find(m => m.marketId === M2)!;
  assert.equal(m2.listed, false);
  assert.equal(m2.lltv, 0.915);
  assert.equal(m2.supplyUsd, 0);
  assert.equal(m2.borrowApy, 0, '零地址 IRM 利率应为 0');
  assert.equal(m2.supplyApy, 0);

  const m3 = res.markets.find(m => m.marketId === M3)!;
  assert.equal(m3.listed, false);
  assert.equal(m3.borrowApy, null, '未知 IRM 不得臆测 APY');
  assert.equal(m3.supplyApy, null);

  // 单轮内 USDC 元数据与价格仅各发 1 次（去重），且 PT-stcUSD 因 knownTokens 零请求
  assert.equal(calls.filter(c => c.endsWith(`/v0/tokens/1:${USDC_ADDR}`)).length, 1);
  assert.equal(calls.filter(c => c.endsWith(`/v0/tokens/1:${USDC_ADDR}/price`)).length, 1);
  assert.equal(calls.filter(c => c.includes(PT_ADDR) && c.includes('/v0/tokens/')).length, 0);

  // 30 秒后再查：元数据（6h）和价格（60s）均命中缓存
  calls.length = 0;
  clock += 30_000;
  const res2 = await client.discoverMarkets({ collateralAddresses: [PT_ADDR] });
  assert.equal(res2.complete, true);
  assert.equal(calls.filter(c => c.includes('/v0/tokens/')).length, 0);

  // 再过 35 秒（累计 65 秒）：价格过期重拉，元数据仍命中 6h 缓存
  calls.length = 0;
  clock += 35_000;
  const res3 = await client.discoverMarkets({ collateralAddresses: [PT_ADDR] });
  assert.equal(res3.complete, true);
  assert.equal(calls.filter(c => c.endsWith(`/v0/tokens/1:${USDC_ADDR}`)).length, 0);
  assert.equal(calls.filter(c => c.endsWith(`/v0/tokens/1:${USDC_ADDR}/price`)).length, 1);
});

test('morpho-rest: 多抵押品 collateral_tokens、loan_token=<chain>:<addr> 与分页边界（L093）', async () => {
  const seenUrls: string[] = [];
  const client = createMorphoRestClient({
    pageSize: 2,
    maxPages: 2,
    knownTokens: [
      { address: APX_ADDR, symbol: 'apxUSD', decimals: 18 },
      { address: APY_ADDR, symbol: 'apyUSD', decimals: 18 },
      { address: USDC_ADDR, symbol: 'USDC', decimals: 6 },
    ],
    fetchImpl: async url => {
      seenUrls.push(url);
      const u = new URL(url);
      if (u.pathname === '/v0/blue/markets') {
        const isListed = u.searchParams.get('listed') === 'true';
        const isLoan = u.searchParams.getAll('loan_token').length > 0;
        const cur = u.searchParams.get('cursor');
        if (!isLoan) {
          assert.deepEqual(u.searchParams.getAll('collateral_tokens'), [APX_ADDR, APY_ADDR]);
          if (isListed) return jsonRes({ data: [marketRow({ market_id: M1, collateral_token: APY_ADDR, loan_token: USDC_ADDR })], cursor: null });
          if (!cur) return jsonRes({ data: [marketRow({ market_id: M1, collateral_token: APY_ADDR, loan_token: USDC_ADDR }), marketRow({ market_id: M2, collateral_token: APX_ADDR, loan_token: USDC_ADDR })], cursor: 'c2' });
          // 第 2 页仍返回 cursor -> 达到 maxPages=2 上限，判不完整但保留已读市场
          return jsonRes({ data: [marketRow({ market_id: M3, collateral_token: APX_ADDR, loan_token: USDC_ADDR })], cursor: 'c3' });
        }
        assert.deepEqual(u.searchParams.getAll('loan_token'), [`1:${APX_ADDR}`, `1:${APY_ADDR}`]);
        if (isListed) return jsonRes({ data: [], cursor: null });
        // 含一条畸形市场 + 正常市场
        return jsonRes({ data: [{ market_id: 'bad' }, marketRow({ market_id: M4, collateral_token: APY_ADDR, loan_token: APX_ADDR })], cursor: null });
      }
      if (u.pathname.endsWith('/state')) {
        const id = u.pathname.split('/')[4]!.slice(2);
        return jsonRes(stateBody(id, { total_supply_assets: '0', total_borrow_assets: '0' }));
      }
      throw new Error(`unexpected: ${url}`);
    },
  });

  const res = await client.discoverMarkets({
    collateralAddresses: [APX_ADDR, APY_ADDR],
    loanAddresses: [APX_ADDR, APY_ADDR],
  });
  assert.equal(res.complete, false);
  assert.match(res.error ?? '', /分页上限|无效市场/);
  assert.equal(res.markets.length, 4, '应保留全部有效发现的市场');
  assert.equal(res.markets.find(m => m.marketId === M1)?.listed, true);
  assert.equal(res.markets.find(m => m.marketId === M2)?.listed, false);
  assert.ok(seenUrls.some(u => u.includes('cursor=c2')));
  assert.ok(!seenUrls.some(u => u.includes('cursor=c3')), '达 maxPages 上限后不再翻页');
});

test('morpho-rest: L093 游标重复、非空页零增量、listed=true 流失败不误判 false', async () => {
  // 1. 游标重复 + listed=true 流 503 失败
  const c1 = createMorphoRestClient({
    pageSize: 2,
    maxPages: 4,
    knownTokens: [
      { address: PT_ADDR, symbol: 'PT-stcUSD', decimals: 18 },
      { address: USDC_ADDR, symbol: 'USDC', decimals: 6 },
    ],
    fetchImpl: async url => {
      const u = new URL(url);
      if (u.pathname === '/v0/blue/markets') {
        if (u.searchParams.get('listed') === 'true') {
          return jsonRes({ message: 'err' }, 503);
        }
        const cur = u.searchParams.get('cursor');
        if (!cur) return jsonRes({ data: [marketRow({ market_id: M1 })], cursor: 'dup' });
        return jsonRes({ data: [marketRow({ market_id: M2 })], cursor: 'dup' });
      }
      if (u.pathname.endsWith('/state')) {
        const id = u.pathname.split('/')[4]!.slice(2);
        return jsonRes(stateBody(id, { total_supply_assets: '0', total_borrow_assets: '0' }));
      }
      throw new Error(`unexpected: ${url}`);
    },
  });
  const r1 = await c1.discoverMarkets({ collateralAddresses: [PT_ADDR] });
  assert.equal(r1.complete, false);
  assert.match(r1.error ?? '', /游标重复|HTTP 503/);
  assert.equal(r1.markets.length, 2);
  assert.equal(r1.markets[0]!.listed, null, 'listed=true 流失败时不得误判 listed=false');
  assert.equal(r1.markets[1]!.listed, null);

  // 2. 非空页零新增（全重复）停止翻页并标不完整
  let pageCount = 0;
  const c2 = createMorphoRestClient({
    pageSize: 2,
    maxPages: 5,
    knownTokens: [
      { address: PT_ADDR, symbol: 'PT-stcUSD', decimals: 18 },
      { address: USDC_ADDR, symbol: 'USDC', decimals: 6 },
    ],
    fetchImpl: async url => {
      const u = new URL(url);
      if (u.pathname === '/v0/blue/markets') {
        if (u.searchParams.get('listed') === 'true') return jsonRes({ data: [], cursor: null });
        pageCount++;
        return jsonRes({ data: [marketRow({ market_id: M1 })], cursor: `cur-${pageCount}` });
      }
      return jsonRes(stateBody(M1, { total_supply_assets: '0', total_borrow_assets: '0' }));
    },
  });
  const r2 = await c2.discoverMarkets({ collateralAddresses: [PT_ADDR] });
  assert.equal(r2.complete, false);
  assert.match(r2.error ?? '', /未前进/);
  assert.equal(pageCount, 2);
});

test('morpho-rest: /tokens 失败绝不猜 decimals=18；/price 404 合法无价不标不完整且 5 分钟负缓存；500 标不完整', async () => {
  let clock = 1797686400_000;
  let price404Calls = 0;
  let failTokenMeta = true;

  const client = createMorphoRestClient({
    now: () => clock,
    knownTokens: [{ address: PT_ADDR, symbol: 'PT-stcUSD', decimals: 18 }],
    fetchImpl: async url => {
      const u = new URL(url);
      if (u.pathname === '/v0/blue/markets') {
        if (u.searchParams.get('listed') === 'true') return jsonRes({ data: [marketRow({ market_id: M1, loan_token: OTHER_TOKEN })], cursor: null });
        return jsonRes({ data: [marketRow({ market_id: M1, loan_token: OTHER_TOKEN })], cursor: null });
      }
      if (u.pathname === `/v0/blue/markets/1:${M1}/state`) {
        return jsonRes(stateBody(M1, { total_supply_assets: '1000000', total_borrow_assets: '500000' }));
      }
      if (u.pathname === `/v0/tokens/1:${OTHER_TOKEN}`) {
        if (failTokenMeta) return jsonRes({ error: 'boom' }, 500);
        return jsonRes({ data: { chain_id: 1, address: OTHER_TOKEN, symbol: 'OTK', decimals: 6 } });
      }
      if (u.pathname === `/v0/tokens/1:${OTHER_TOKEN}/price`) {
        price404Calls++;
        return jsonRes({ error: 'Not Found' }, 404);
      }
      throw new Error(`unexpected: ${url}`);
    },
  });

  // 1. /tokens 500 失败 -> decimals=null，不猜 18，数量与 USD 全为 null 且 complete=false
  const r1 = await client.discoverMarkets({ collateralAddresses: [PT_ADDR] });
  assert.equal(r1.complete, false);
  assert.equal(r1.markets[0]!.loanDecimals, null);
  assert.equal(r1.markets[0]!.supplyAssets, null);
  assert.equal(r1.markets[0]!.supplyUsd, null);
  assert.equal(price404Calls, 0);

  // 2. /tokens 恢复、/price 404 -> 合法无价不标不完整（complete=true），使用 fallback 价格或 null
  failTokenMeta = false;
  const r2 = await client.discoverMarkets({
    collateralAddresses: [PT_ADDR],
    fallbackTokenUsdPrices: new Map([[OTHER_TOKEN, 1.5]]),
  });
  assert.equal(r2.complete, true);
  assert.equal(r2.error, null);
  assert.equal(r2.markets[0]!.supplyAssets, 1);
  assert.equal(r2.markets[0]!.supplyUsd, 1.5);
  assert.equal(price404Calls, 1);

  // 3. 2 分钟内再查命中 5 分钟负缓存，不重复打 /price
  clock += 120_000;
  const r3 = await client.discoverMarkets({ collateralAddresses: [PT_ADDR] });
  assert.equal(r3.complete, true);
  assert.equal(r3.markets[0]!.supplyUsd, null);
  assert.equal(price404Calls, 1);

  // 4. 再过 4 分钟过期重查
  clock += 240_000;
  await client.discoverMarkets({ collateralAddresses: [PT_ADDR] });
  assert.equal(price404Calls, 2);

  // 5. /price 返回 500 时标不完整且不缓存
  let price500Calls = 0;
  const c500 = createMorphoRestClient({
    now: () => clock,
    knownTokens: [
      { address: PT_ADDR, symbol: 'PT-stcUSD', decimals: 18 },
      { address: USDC_ADDR, symbol: 'USDC', decimals: 6 },
    ],
    fetchImpl: async url => {
      const u = new URL(url);
      if (u.pathname === '/v0/blue/markets') return jsonRes({ data: [marketRow({ market_id: M1 })], cursor: null });
      if (u.pathname.endsWith('/state')) return jsonRes(stateBody(M1));
      if (u.pathname.endsWith('/price')) {
        price500Calls++;
        return jsonRes({ error: 'server' }, 500);
      }
      throw new Error(`unexpected: ${url}`);
    },
  });
  const e1 = await c500.discoverMarkets({ collateralAddresses: [PT_ADDR] });
  assert.equal(e1.complete, false);
  const e2 = await c500.discoverMarkets({ collateralAddresses: [PT_ADDR] });
  assert.equal(e2.complete, false);
  assert.equal(price500Calls, 2, '500 错误不得被负缓存');
});

test('morpho-rest: HTTP 429 立即短路并发队列并按 Retry-After 冷却，外层 signal 中止直接上抛不进冷却', async () => {
  let clock = 1797686400_000;
  let stateCalls = 0;
  const client = createMorphoRestClient({
    now: () => clock,
    concurrency: 1,
    knownTokens: [
      { address: PT_ADDR, symbol: 'PT-stcUSD', decimals: 18 },
      { address: USDC_ADDR, symbol: 'USDC', decimals: 6 },
    ],
    fetchImpl: async url => {
      const u = new URL(url);
      if (u.pathname === '/v0/blue/markets') {
        if (u.searchParams.get('listed') === 'true') return jsonRes({ data: [], cursor: null });
        return jsonRes({ data: [marketRow({ market_id: M1 }), marketRow({ market_id: M2 }), marketRow({ market_id: M3 })], cursor: null });
      }
      if (u.pathname.endsWith('/state')) {
        stateCalls++;
        if (stateCalls === 1) {
          return jsonRes({ error: 'rate limited' }, 429, { 'retry-after': '20' });
        }
        return jsonRes(stateBody(M2));
      }
      throw new Error(`unexpected: ${url}`);
    },
  });

  const r1 = await client.discoverMarkets({ collateralAddresses: [PT_ADDR] });
  assert.equal(r1.complete, false);
  assert.match(r1.error ?? '', /429/);
  assert.equal(stateCalls, 1, '首个子请求 429 后必须立即终止剩余并发队列');
  assert.equal(client.isInCooldown(clock), true);

  // 10 秒后仍在 20s 冷却期内，零网络请求
  clock += 10_000;
  const r2 = await client.discoverMarkets({ collateralAddresses: [PT_ADDR] });
  assert.equal(r2.inCooldown, true);
  assert.equal(stateCalls, 1);

  // 超过 20s 冷却恢复
  clock += 15_000;
  assert.equal(client.isInCooldown(clock), false);

  // 并发多个 worker 时，429 中止同伴请求后的错误文案仍须优先报告 429，不得被“请求超时”覆盖
  const cConcurrent429 = createMorphoRestClient({
    now: () => clock,
    concurrency: 3,
    knownTokens: [
      { address: PT_ADDR, symbol: 'PT-stcUSD', decimals: 18 },
      { address: USDC_ADDR, symbol: 'USDC', decimals: 6 },
    ],
    fetchImpl: async (url, init) => {
      const u = new URL(url);
      if (u.pathname === '/v0/blue/markets') {
        if (u.searchParams.get('listed') === 'true') return jsonRes({ data: [], cursor: null });
        return jsonRes({ data: [marketRow({ market_id: M1 }), marketRow({ market_id: M2 }), marketRow({ market_id: M3 })], cursor: null });
      }
      if (u.pathname.endsWith(`/${`1:${M1}`}/state`)) {
        return jsonRes({ error: 'rate limited' }, 429, { 'retry-after': '15' });
      }
      if (u.pathname.endsWith('/state')) {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      throw new Error(`unexpected: ${url}`);
    },
  });
  const rConcurrent = await cConcurrent429.discoverMarkets({ collateralAddresses: [PT_ADDR] });
  assert.equal(rConcurrent.complete, false);
  assert.match(rConcurrent.error ?? '', /429/);
  assert.equal((rConcurrent.error ?? '').includes('超时'), false);

  // 外层 signal 中止直接抛错且不进冷却
  const cAbort = createMorphoRestClient({
    now: () => clock,
    fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    }),
  });
  const ac = new AbortController();
  const pending = cAbort.discoverMarkets({ collateralAddresses: [PT_ADDR], signal: ac.signal });
  ac.abort();
  await assert.rejects(() => pending);
  assert.equal(cAbort.isInCooldown(clock), false, '外层中止不得触发冷却');
});

test('morpho-rest: 空未收录池 5 分钟跳过缓存与 listed 变更 / bypassEmptyCache / skipStateMarketIds', async () => {
  let clock = 1797686400_000;
  let m2Listed = false;
  const stateHits: string[] = [];

  const client = createMorphoRestClient({
    now: () => clock,
    skipEmptyUnlistedCache: true,
    knownTokens: [
      { address: PT_ADDR, symbol: 'PT-stcUSD', decimals: 18 },
      { address: USDC_ADDR, symbol: 'USDC', decimals: 6 },
    ],
    fetchImpl: async url => {
      const u = new URL(url);
      if (u.pathname === '/v0/blue/markets') {
        if (u.searchParams.get('listed') === 'true') {
          return jsonRes({
            data: m2Listed ? [marketRow({ market_id: M1 }), marketRow({ market_id: M2 })] : [marketRow({ market_id: M1 })],
            cursor: null,
          });
        }
        return jsonRes({ data: [marketRow({ market_id: M1 }), marketRow({ market_id: M2 })], cursor: null });
      }
      if (u.pathname.endsWith('/state')) {
        const id = u.pathname.split('/')[4]!.slice(2);
        stateHits.push(id);
        return jsonRes(stateBody(id, { total_supply_assets: '0', total_borrow_assets: '0' }));
      }
      throw new Error(`unexpected: ${url}`);
    },
  });

  // 首轮：M1 通过 skipStateMarketIds 跳过，M2 查一次 /state 发现为空未收录池并写入 5 分钟缓存
  const r1 = await client.discoverMarkets({
    collateralAddresses: [PT_ADDR],
    skipStateMarketIds: new Set([M1]),
    coreMarketIds: new Set([M1]),
  });
  assert.equal(r1.complete, true);
  assert.deepEqual(stateHits, [M2]);
  assert.equal(r1.markets.find(m => m.marketId === M1)?.skippedForOnchainCore, true);

  // 1 分钟后：M2 命中空未收录池跳过缓存，零 /state 请求
  stateHits.length = 0;
  clock += 60_000;
  const r2 = await client.discoverMarkets({
    collateralAddresses: [PT_ADDR],
    skipStateMarketIds: new Set([M1]),
    coreMarketIds: new Set([M1]),
  });
  assert.deepEqual(stateHits, []);
  assert.equal(r2.markets.find(m => m.marketId === M2)?.skippedEmptyUnlisted, true);

  // 手动刷新（bypassEmptyCache=true）强制复检 M2
  stateHits.length = 0;
  await client.discoverMarkets({
    collateralAddresses: [PT_ADDR],
    skipStateMarketIds: new Set([M1]),
    coreMarketIds: new Set([M1]),
    bypassEmptyCache: true,
  });
  assert.deepEqual(stateHits, [M2]);

  // 若 M2 翻为 listed=true，即使在 5 分钟内也立即重查
  stateHits.length = 0;
  clock += 10_000;
  m2Listed = true;
  await client.discoverMarkets({
    collateralAddresses: [PT_ADDR],
    skipStateMarketIds: new Set([M1]),
    coreMarketIds: new Set([M1]),
  });
  assert.deepEqual(stateHits, [M2]);

  // 确认默认常量
  assert.equal(MORPHO_REST_API_BASE, 'https://api.morpho.org/v0');
});

test('morpho-rest: 阶段间 roundSignal 超时必须标不完整并记录超时错误，不静默放行未加载状态', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let phase1Reqs = 0;
  let ticked = false;
  let stateHits = 0;
  const clock = 1_776_000_000_000;

  const client = createMorphoRestClient({
    timeoutMs: 500,
    now: () => {
      if (phase1Reqs >= 2 && !ticked) {
        ticked = true;
        t.mock.timers.tick(500);
      }
      return clock;
    },
    knownTokens: [
      { address: PT_ADDR, symbol: 'PT-stcUSD', decimals: 18 },
      { address: USDC_ADDR, symbol: 'USDC', decimals: 6 },
    ],
    fetchImpl: async url => {
      const u = new URL(url);
      if (u.pathname === '/v0/blue/markets') {
        phase1Reqs++;
        return jsonRes({ data: [marketRow({ market_id: M1 })], cursor: null });
      }
      if (u.pathname.endsWith('/state')) {
        stateHits++;
        return jsonRes(stateBody(M1));
      }
      throw new Error(`unexpected: ${url}`);
    },
  });

  const res = await client.discoverMarkets({ collateralAddresses: [PT_ADDR] });
  assert.equal(ticked, true);
  assert.equal(stateHits, 0);
  assert.equal(res.complete, false);
  assert.match(res.error ?? '', /超时/);
  assert.equal(res.markets.length, 1);
  assert.equal(res.markets[0]!.stateLoaded, false);
  assert.equal(res.markets[0]!.supplyUsd, null);
});

test('morpho-rest: 高单价借贷代币先按高精度折算 USD，小额持仓不归零且不虚增告警金额', async () => {
  const WBTC_ADDR = '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599';
  const client = createMorphoRestClient({
    now: () => 1_776_000_000_000,
    knownTokens: [{ address: PT_ADDR, symbol: 'PT-stcUSD', decimals: 18 }],
    fetchImpl: async url => {
      const u = new URL(url);
      if (u.pathname === '/v0/blue/markets') {
        return jsonRes({
          data: [
            marketRow({ market_id: M1, loan_token: WBTC_ADDR }),
            marketRow({ market_id: M2, loan_token: WBTC_ADDR }),
            marketRow({ market_id: M3, loan_token: WBTC_ADDR }),
          ],
          cursor: null,
        });
      }
      if (u.pathname === `/v0/blue/markets/1:${M1}/state`) {
        // 0.0049 WBTC = $490
        return jsonRes(stateBody(M1, { total_supply_assets: '490000', total_borrow_assets: '0' }));
      }
      if (u.pathname === `/v0/blue/markets/1:${M2}/state`) {
        // 0.996 WBTC = $99,600（若先四舍五入到 2 位会变成 1.00 = $100,000）
        return jsonRes(stateBody(M2, { total_supply_assets: '99600000', total_borrow_assets: '10000000' }));
      }
      if (u.pathname === `/v0/blue/markets/1:${M3}/state`) {
        // 1.0049 WBTC = $100,490
        return jsonRes(stateBody(M3, { total_supply_assets: '100490000', total_borrow_assets: '0' }));
      }
      if (u.pathname === `/v0/tokens/1:${WBTC_ADDR}`) {
        return jsonRes({ data: { symbol: 'WBTC', decimals: 8 } });
      }
      if (u.pathname === `/v0/tokens/1:${WBTC_ADDR}/price`) {
        return jsonRes({ data: { price: 100_000 } });
      }
      throw new Error(`unexpected: ${url}`);
    },
  });

  const res = await client.discoverMarkets({ collateralAddresses: [PT_ADDR] });
  assert.equal(res.complete, true);
  const m1 = res.markets.find(m => m.marketId === M1)!;
  const m2 = res.markets.find(m => m.marketId === M2)!;
  const m3 = res.markets.find(m => m.marketId === M3)!;
  assert.equal(m1.supplyAssets, 0.0049);
  assert.equal(m1.supplyUsd, 490);
  assert.equal(m1.liquidityUsd, 490);
  assert.equal(m2.supplyAssets, 0.996);
  assert.equal(m2.supplyUsd, 99_600);
  assert.equal(m2.borrowAssets, 0.1);
  assert.equal(m2.borrowUsd, 10_000);
  assert.equal(m2.liquidityUsd, 89_600);
  assert.equal(m3.supplyUsd, 100_490);
});

test('morpho-rest: Retry-After 支持 HTTP-date 与 5s-120s 夹紧，且错误文案严格脱敏地址与 URL', async () => {
  let clock = 1_776_000_000_000;
  let retryHeader = new Date(clock + 20_000).toUTCString();
  const client = createMorphoRestClient({
    now: () => clock,
    fetchImpl: async () => new Response('rate limited', { status: 429, headers: { 'retry-after': retryHeader } }),
  });

  // 1) HTTP-date (+20s)
  const rDate = await client.discoverMarkets({ collateralAddresses: [PT_ADDR] });
  assert.equal(rDate.complete, false);
  assert.equal(client.isInCooldown(clock + 19_000), true);
  assert.equal(client.isInCooldown(clock + 20_000), false);

  // 2) 过小值（1s）夹紧到 5s 下限
  clock += 25_000;
  retryHeader = '1';
  await client.discoverMarkets({ collateralAddresses: [PT_ADDR] });
  assert.equal(client.isInCooldown(clock + 4_999), true);
  assert.equal(client.isInCooldown(clock + 5_000), false);

  // 3) 过大值（999s）夹紧到 120s 上限
  clock += 10_000;
  retryHeader = '999';
  await client.discoverMarkets({ collateralAddresses: [PT_ADDR] });
  assert.equal(client.isInCooldown(clock + 119_999), true);
  assert.equal(client.isInCooldown(clock + 120_000), false);

  // 4) 脱敏 42 字符地址与 https:// URL
  const scrubbed = formatMorphoRestError(
    new Error(`拉取失败 https://secret.internal.example/api?key=xyz 地址 ${PT_ADDR} 异常`),
  );
  assert.doesNotMatch(scrubbed, /secret\.internal\.example|key=xyz/i);
  assert.doesNotMatch(scrubbed, /0x[0-9a-fA-F]{40}/);
  assert.match(scrubbed, /\[url\]/);
  assert.match(scrubbed, /\[address\]/);
});
