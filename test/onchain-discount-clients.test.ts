import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ABI_SELECTORS,
  encodeAddress,
  encodeUint256,
} from '../src/apyx/abi.ts';
import {
  aggregateSpotVenues,
  createOnchainDiscountClients,
  decodeSplMintAccount,
  decodeSplStakePoolRate,
} from '../src/onchain-discount/clients.ts';
import {
  ERC20_TRANSFER_TOPIC,
  ZERO_TOPIC_ADDRESS,
} from '../src/onchain-discount/contracts.ts';
import { buildCuratedTargets } from '../src/onchain-discount/registry.ts';

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function encodeAggregate3Return(items: ReadonlyArray<{ success: boolean; returnData: string }>): string {
  const count = items.length;
  const tuples: string[] = [];
  for (const item of items) {
    const body = item.returnData.slice(2).toLowerCase();
    const byteLen = body.length / 2;
    const pad = (64 - (body.length % 64)) % 64;
    tuples.push(
      encodeUint256(item.success ? 1n : 0n)
      + encodeUint256(64n)
      + encodeUint256(BigInt(byteLen))
      + body
      + '0'.repeat(pad),
    );
  }
  let offset = count * 32;
  const offsets: string[] = [];
  for (const t of tuples) {
    offsets.push(encodeUint256(BigInt(offset)));
    offset += t.length / 2;
  }
  return `0x${encodeUint256(32n)}${encodeUint256(BigInt(count))}${offsets.join('')}${tuples.join('')}`;
}

test('aggregateSpotVenues 剔除单所 >5% 插针报价并保留多所中位数', () => {
  const snap = aggregateSpotVenues(
    'TAO',
    [
      { venue: 'binance', symbol: 'TAOUSDT', priceUsd: 160, volume24hUsd: 50_000_000 },
      { venue: 'okx', symbol: 'TAO-USDT', priceUsd: 160.4, volume24hUsd: 20_000_000 },
      { venue: 'gate', symbol: 'TAO_USDT', priceUsd: 159.8, volume24hUsd: 10_000_000 },
      { venue: 'bybit', symbol: 'TAOUSDT', priceUsd: 210, volume24hUsd: 5_000_000 }, // 异常插针 >5%
    ],
    158,
    1_767_100_000_000,
  );
  assert.equal(snap.quorum, 'multi_venue');
  assert.equal(snap.venueCount, 3);
  assert.equal(snap.priceUsd, 160);
  assert.equal(snap.venues.find(v => v.venue === 'bybit')?.outlier, true);
});

test('decodeSplStakePoolRate 正确解析标准 SPL Stake Pool 汇率并拒绝非法账户类型', () => {
  const buf = Buffer.alloc(300, 0);
  buf[0] = 1; // AccountType::StakePool
  buf.writeBigUInt64LE(1_150_000_000_000n, 258); // total_lamports
  buf.writeBigUInt64LE(1_000_000_000_000n, 266); // pool_token_supply
  assert.equal(decodeSplStakePoolRate(buf.toString('base64')), 1.15);

  buf[0] = 2; // invalid account_type
  assert.equal(decodeSplStakePoolRate(buf.toString('base64')), null);
});

test('clients 完整覆盖多所现货、DexScreener 批隔离、EVM Multicall3、Mint 二跳取证与 Solana 供给', async () => {
  const now = 1_767_100_000_000;
  const curated = buildCuratedTargets(now);
  const wtao = curated.find(t => t.id === 'curated:1:wtao')!;
  const wstEth = curated.find(t => t.id === 'curated:1:wsteth')!;
  const jitoSol = curated.find(t => t.id === 'curated:solana:jitosol')!;
  const hackerAddr = '0x000000000000000000000000000000000000bace';

  const jitoPoolBuf = Buffer.alloc(300, 0);
  jitoPoolBuf[0] = 1;
  jitoPoolBuf.writeBigUInt64LE(1_180_000_000_000n, 258);
  jitoPoolBuf.writeBigUInt64LE(1_000_000_000_000n, 266);

  const clients = createOnchainDiscountClients({
    clock: () => now,
    rpcUrls: {
      1: ['https://eth.fake.local'],
      solana: ['https://sol.fake.local'],
    },
    fetchImpl: async (url, init) => {
      if (url.includes('binance.com/api/v3/ticker/24hr')) {
        return jsonRes([
          { symbol: 'TAOUSDT', lastPrice: '160', quoteVolume: '40000000' },
          { symbol: 'ETHUSDT', lastPrice: '3000', quoteVolume: '900000000' },
          { symbol: 'SOLUSDT', lastPrice: '180', quoteVolume: '400000000' },
        ]);
      }
      if (url.includes('okx.com/api/v5/market/tickers')) {
        return jsonRes({
          data: [
            { instId: 'TAO-USDT', last: '161', volCcy24h: '20000000' },
            { instId: 'ETH-USDT', last: '3002', volCcy24h: '500000000' },
          ],
        });
      }
      if (url.includes('gateio.ws') || url.includes('bybit.com')) {
        return jsonRes({ error: 'timeout' }, 503);
      }
      if (url.includes('api.dexscreener.com/tokens/v1/ethereum/')) {
        return jsonRes([
          {
            chainId: 'ethereum',
            dexId: 'uniswap',
            pairAddress: '0xpair1',
            baseToken: { address: wtao.tokenAddress },
            quoteToken: { symbol: 'WETH' },
            priceUsd: '95',
            liquidity: { usd: 1_200_000 },
            volume: { m5: 300_000, h1: 2_000_000, h24: 4_000_000 },
            txns: { m5: { buys: 5, sells: 45 }, h1: { buys: 30, sells: 170 } },
            priceChange: { m5: -15, h1: -40 },
          },
        ]);
      }
      if (url.includes('api.dexscreener.com/tokens/v1/solana/')) {
        return jsonRes([
          {
            chainId: 'solana',
            dexId: 'orca',
            pairAddress: 'poolSol1',
            baseToken: { address: jitoSol.tokenAddress },
            quoteToken: { symbol: 'SOL' },
            priceUsd: '212',
            liquidity: { usd: 8_000_000 },
            volume: { m5: 50_000, h1: 600_000, h24: 14_000_000 },
            txns: { m5: { buys: 20, sells: 18 }, h1: { buys: 200, sells: 190 } },
            priceChange: { m5: -0.1, h1: 0.2 },
          },
        ]);
      }
      if (url === 'https://eth.fake.local') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { method: string; params: unknown[] };
        if (body.method === 'eth_call') {
          // calls: blockNumber, blockTimestamp, wtao.totalSupply, wtao.paused, wstEth.totalSupply, wstEth.stEthPerToken
          const result = encodeAggregate3Return([
            { success: true, returnData: `0x${encodeUint256(21_500_000n)}` },
            { success: true, returnData: `0x${encodeUint256(BigInt(Math.floor((now - 12_000) / 1000)))}` },
            { success: true, returnData: `0x${encodeUint256(220_000_000_000_000n)}` }, // 220,000 wTAO
            { success: true, returnData: `0x${encodeUint256(0n)}` }, // paused = false
            { success: true, returnData: `0x${encodeUint256(3_000_000n * (10n ** 18n))}` },
            { success: true, returnData: `0x${encodeUint256(1_205_000_000_000_000_000n)}` }, // 1.205
          ]);
          return jsonRes({ jsonrpc: '2.0', id: 1, result });
        }
        if (body.method === 'eth_getLogs') {
          const filter = (body.params[0] ?? {}) as { topics?: (string | null)[] };
          const topics = filter.topics ?? [];
          const fromBlock = Number.parseInt(String((filter as { fromBlock?: string }).fromBlock ?? '0x0'), 16);
          const toBlock = Number.parseInt(String((filter as { toBlock?: string }).toBlock ?? '0x0'), 16);
          if (topics[1] === ZERO_TOPIC_ADDRESS) {
            // 仅在包含块 21,499,872 (0x1480fe0) 的分片返回 1 笔 20,000 wTAO Mint
            if (fromBlock <= 21_499_872 && toBlock >= 21_499_872) {
              return jsonRes({
                jsonrpc: '2.0',
                id: 1,
                result: [{
                  transactionHash: '0x1111111111111111111111111111111111111111111111111111111111111111',
                  logIndex: '0x1',
                  blockNumber: `0x${(21_499_872).toString(16)}`,
                  topics: [ERC20_TRANSFER_TOPIC, ZERO_TOPIC_ADDRESS, `0x${encodeAddress(hackerAddr)}`],
                  data: `0x${encodeUint256(20_000_000_000_000n)}`, // 20,000 wTAO
                }],
              });
            }
            return jsonRes({ jsonrpc: '2.0', id: 1, result: [] });
          }
          if (topics[1] === `0x${encodeAddress(hackerAddr)}`) {
            // 仅在包含块 21,499,873 (0x1480fe1) 的分片返回二跳转出 18,000 wTAO (90%)
            if (fromBlock <= 21_499_873 && toBlock >= 21_499_873) {
              return jsonRes({
                jsonrpc: '2.0',
                id: 1,
                result: [{
                  transactionHash: '0x2222222222222222222222222222222222222222222222222222222222222222',
                  logIndex: '0x2',
                  blockNumber: `0x${(21_499_873).toString(16)}`,
                  topics: [ERC20_TRANSFER_TOPIC, `0x${encodeAddress(hackerAddr)}`, `0x${encodeAddress('0x000000000000000000000000000000000000c001')}`],
                  data: `0x${encodeUint256(18_000_000_000_000n)}`,
                }],
              });
            }
            return jsonRes({ jsonrpc: '2.0', id: 1, result: [] });
          }
          return jsonRes({ jsonrpc: '2.0', id: 1, result: [] });
        }
      }
      if (url === 'https://sol.fake.local') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { method: string; params: [string[], unknown] };
        assert.equal(body.method, 'getMultipleAccounts');
        const mintBuf = Buffer.alloc(82, 0);
        mintBuf.writeBigUInt64LE(12_000_000_000_000_000n, 36);
        mintBuf[44] = 9;
        mintBuf[45] = 1;
        return jsonRes({
          jsonrpc: '2.0',
          id: 1,
          result: {
            context: { slot: 310_000_000 },
            value: body.params[0].map(addr => (
              addr === jitoSol.tokenAddress
                ? { owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data: [mintBuf.toString('base64'), 'base64'] }
                : { data: [jitoPoolBuf.toString('base64'), 'base64'] }
            )),
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  // 1. 多所现货（即使 Gate/Bybit 503，Binance+OKX 仍正常聚合）
  const spots = await clients.fetchSpotReferences(['TAO', 'ETH', 'SOL'], new Map());
  assert.equal(spots.get('TAO')?.quorum, 'multi_venue');
  assert.equal(spots.get('TAO')?.priceUsd, 160.5);
  assert.equal(spots.get('SOL')?.quorum, 'single_venue');

  // 2. DexScreener
  const dexMap = await clients.fetchDexSnapshots([wtao, jitoSol]);
  assert.equal(dexMap.get(wtao.id)?.onchainPriceUsd, 95);
  assert.equal(dexMap.get(wtao.id)?.sellPressureH1, 0.85);
  assert.equal(dexMap.get(jitoSol.id)?.onchainPriceUsd, 212);

  // 3. EVM + Solana 供给与 LST 汇率
  const supMap = await clients.fetchSupplySnapshots([wtao, wstEth, jitoSol]);
  assert.equal(supMap.get(wtao.id)?.totalSupplyRaw, '220000000000000');
  assert.equal(supMap.get(wtao.id)?.fresh, true);
  assert.equal(supMap.get(wstEth.id)?.onchainExchangeRate, 1.205);
  assert.equal(supMap.get(jitoSol.id)?.totalSupplyRaw, '12000000000000000');
  assert.equal(supMap.get(jitoSol.id)?.onchainExchangeRate, 1.18);

  // 4. EVM Mint + 二跳转出日志取证
  const forensics = await clients.scanEvmMintForensics({
    target: wtao,
    currentBlock: 21_500_000,
    currentSupplyRaw: '220000000000000',
    fairPriceUsd: 160.5,
    totalLiquidityUsd: 1_200_000,
  });
  assert.equal(forensics.summary.status, 'ok');
  assert.equal(forensics.summary.mintEventCount1h, 1);
  assert.equal(forensics.summary.mintAmount1h, 20_000);
  assert.equal(forensics.summary.maxRecipientSoldRatio, 0.9);
  assert.equal(forensics.events.length, 1);
  assert.equal(forensics.events[0]!.transferredOutRatio, 0.9);

  assert.equal(ABI_SELECTORS.totalSupply, '0x18160ddd');
  await clients.close();
});

test('P1-1: 自动发现 EVM 标的经 Multicall3 读取真实 decimals，6 位精度不被按 18 位缩错且 decimals() 不可读时 fail-closed', async () => {
  const now = 1_767_100_000_000;
  const pyusdAuto = {
    id: 'auto:1:0x6c3ea9036406852006290770bedfcaba0e23a0e8',
    anchorSymbol: 'PYUSD',
    tokenSymbol: 'PYUSD',
    displayName: 'PayPal USD',
    chainId: 1 as const,
    tokenAddress: '0x6c3ea9036406852006290770bedfcaba0e23a0e8',
    decimals: 18, // 自动发现初始猜测为 18
    category: 'stablecoin' as const,
    origin: 'auto_top100' as const,
    coinId: 'paypal-usd',
    marketCapRank: 45,
    marketCapUsd: 1_000_000_000,
    circulatingSupply: 1_000_000_000,
    protocol: null,
    fixedCap: false,
    rateSpec: null,
    checkPaused: false,
    enabled: true,
    notes: '',
    createdAt: now,
    updatedAt: now,
  };
  const brokenAuto = {
    ...pyusdAuto,
    id: 'auto:1:0x1111111111111111111111111111111111111111',
    tokenSymbol: 'BROKEN',
    tokenAddress: '0x1111111111111111111111111111111111111111',
  };

  const clients = createOnchainDiscountClients({
    clock: () => now,
    rpcUrls: { 1: ['https://eth.fake.local'] },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { method: string };
      if (body.method === 'eth_call') {
        // blockNumber, blockTs, pyusd.totalSupply(500M * 1e6), pyusd.decimals(6), broken.totalSupply, broken.decimals(fail)
        return jsonRes({
          jsonrpc: '2.0',
          id: 1,
          result: encodeAggregate3Return([
            { success: true, returnData: `0x${encodeUint256(21_600_000n)}` },
            { success: true, returnData: `0x${encodeUint256(BigInt(Math.floor((now - 10_000) / 1000)))}` },
            { success: true, returnData: `0x${encodeUint256(500_000_000n * 1_000_000n)}` },
            { success: true, returnData: `0x${encodeUint256(6n)}` },
            { success: true, returnData: `0x${encodeUint256(100_000n * 1_000_000n)}` },
            { success: false, returnData: '0x' },
          ]),
        });
      }
      if (body.method === 'eth_getLogs') {
        return jsonRes({ jsonrpc: '2.0', id: 1, result: [] });
      }
      throw new Error(`unexpected ${body.method}`);
    },
  });

  const supMap = await clients.fetchSupplySnapshots([pyusdAuto, brokenAuto]);
  const pyusdSnap = supMap.get(pyusdAuto.id)!;
  assert.equal(pyusdSnap.fresh, true);
  assert.equal(pyusdSnap.resolvedDecimals, 6);
  assert.equal(pyusdSnap.totalSupplyFormatted, 500_000_000);

  const brokenSnap = supMap.get(brokenAuto.id)!;
  assert.equal(brokenSnap.fresh, false);
  assert.equal(brokenSnap.resolvedDecimals, null);
  assert.equal(brokenSnap.totalSupplyFormatted, null);
  assert.match(brokenSnap.error ?? '', /decimals/);

  // resolvedDecimals === null 时 Mint 取证不得按猜测精度计算 mintUsd1h / mintToLiquidityRatio
  const mintWithNullDec = await clients.scanEvmMintForensics({
    target: brokenAuto,
    currentBlock: 21_600_000,
    currentSupplyRaw: '100000000000',
    fairPriceUsd: 1,
    totalLiquidityUsd: 100_000,
    resolvedDecimals: null,
  });
  assert.equal(mintWithNullDec.summary.mintUsd1h, null);
  assert.equal(mintWithNullDec.summary.mintToLiquidityRatio, null);
  await clients.close();
});

test('P1-3: EVM 主 RPC 返回过期区块头时自动切换备用节点，全部过期时清空汇率/暂停态/块号并标记异常', async () => {
  const now = 1_767_100_000_000;
  const wstEth = buildCuratedTargets(now).find(t => t.id === 'curated:1:wsteth')!;
  const wtao = buildCuratedTargets(now).find(t => t.id === 'curated:1:wtao')!;

  // 1) 主 RPC 滞后 15 分钟，备用 RPC 新鲜 -> 自动切到备用 RPC
  const failoverClients = createOnchainDiscountClients({
    clock: () => now,
    rpcUrls: { 1: ['https://stale-primary.local', 'https://fresh-backup.local'] },
    fetchImpl: async url => {
      if (url === 'https://stale-primary.local') {
        return jsonRes({
          jsonrpc: '2.0',
          id: 1,
          result: encodeAggregate3Return([
            { success: true, returnData: `0x${encodeUint256(21_000_000n)}` },
            { success: true, returnData: `0x${encodeUint256(BigInt(Math.floor((now - 15 * 60_000) / 1000)))}` },
            { success: true, returnData: `0x${encodeUint256(3_000_000n * (10n ** 18n))}` },
            { success: true, returnData: `0x${encodeUint256(1_100_000_000_000_000_000n)}` },
          ]),
        });
      }
      return jsonRes({
        jsonrpc: '2.0',
        id: 1,
        result: encodeAggregate3Return([
          { success: true, returnData: `0x${encodeUint256(21_500_000n)}` },
          { success: true, returnData: `0x${encodeUint256(BigInt(Math.floor((now - 10_000) / 1000)))}` },
          { success: true, returnData: `0x${encodeUint256(3_100_000n * (10n ** 18n))}` },
          { success: true, returnData: `0x${encodeUint256(1_205_000_000_000_000_000n)}` },
        ]),
      });
    },
  });
  const okMap = await failoverClients.fetchSupplySnapshots([wstEth]);
  assert.equal(okMap.get(wstEth.id)?.fresh, true);
  assert.equal(okMap.get(wstEth.id)?.blockNumber, 21_500_000);
  assert.equal(okMap.get(wstEth.id)?.onchainExchangeRate, 1.205);
  await failoverClients.close();

  // 2) 所有 RPC 全部滞后 -> 严格清空 onchainExchangeRate、paused、blockNumber 与 totalSupplyRaw
  const allStaleClients = createOnchainDiscountClients({
    clock: () => now,
    rpcUrls: { 1: ['https://stale-only.local'] },
    fetchImpl: async () => jsonRes({
      jsonrpc: '2.0',
      id: 1,
      result: encodeAggregate3Return([
        { success: true, returnData: `0x${encodeUint256(21_000_000n)}` },
        { success: true, returnData: `0x${encodeUint256(BigInt(Math.floor((now - 20 * 60_000) / 1000)))}` },
        { success: true, returnData: `0x${encodeUint256(220_000_000_000_000n)}` },
        { success: true, returnData: `0x${encodeUint256(1n)}` },
        { success: true, returnData: `0x${encodeUint256(3_000_000n * (10n ** 18n))}` },
        { success: true, returnData: `0x${encodeUint256(1_205_000_000_000_000_000n)}` },
      ]),
    }),
  });
  const staleMap = await allStaleClients.fetchSupplySnapshots([wtao, wstEth]);
  assert.equal(staleMap.get(wtao.id)?.fresh, false);
  assert.equal(staleMap.get(wtao.id)?.paused, null);
  assert.equal(staleMap.get(wtao.id)?.blockNumber, null);
  assert.equal(staleMap.get(wstEth.id)?.onchainExchangeRate, null);
  assert.equal(allStaleClients.getSourceHealth().find(h => h.key === 'evm_rpc')?.ok, false);
  await allStaleClients.close();
});

test('P1-4: CoinGecko 兜底保留真实源时间并在超 30m TTL 后拒绝兜底，DexScreener 400/429 折半隔离与多链健康准确聚合', async () => {
  const now = 1_767_100_000_000;
  // 1) CG 兜底保留真实 updatedAt，超 30m TTL 拒绝使用
  const freshCg = aggregateSpotVenues('TAO', [], 155, now, now - 10 * 60_000);
  assert.equal(freshCg.quorum, 'coingecko_fallback');
  assert.equal(freshCg.updatedAt, now - 10 * 60_000);

  const expiredCg = aggregateSpotVenues('TAO', [], 155, now, now - 35 * 60_000);
  assert.equal(expiredCg.quorum, 'unavailable');
  assert.equal(expiredCg.priceUsd, null);
  assert.equal(expiredCg.updatedAt, null);

  // 2) DexScreener 单批含 1 个坏地址返回 400 -> 折半隔离救出正常标的；同时记录部分失败健康态
  const curated = buildCuratedTargets(now);
  const wtao = curated.find(t => t.id === 'curated:1:wtao')!;
  const badTarget = {
    ...wtao,
    id: 'custom:1:bad',
    tokenAddress: '0x000000000000000000000000000000000000dead',
  };
  const arbWbtc = curated.find(t => t.chainId === 42161)!;

  const clients = createOnchainDiscountClients({
    clock: () => now,
    rpcUrls: {
      1: ['https://eth-down.local'],
      42161: ['https://arb-ok.local'],
    },
    fetchImpl: async url => {
      if (url.includes('api.dexscreener.com/tokens/v1/ethereum/')) {
        if (url.includes(badTarget.tokenAddress)) {
          return jsonRes({ error: 'bad addr' }, 400);
        }
        return jsonRes([{
          chainId: 'ethereum',
          dexId: 'uniswap',
          pairAddress: '0xpair-good',
          baseToken: { address: wtao.tokenAddress },
          quoteToken: { symbol: 'WETH' },
          priceUsd: '140',
          liquidity: { usd: 500_000 },
          volume: { m5: 10_000, h1: 100_000, h24: 1_000_000 },
          txns: { m5: { buys: 5, sells: 10 }, h1: { buys: 20, sells: 40 } },
        }]);
      }
      if (url.includes('api.geckoterminal.com/api/v2/networks/')) {
        return jsonRes({ data: [], included: [] });
      }
      if (url === 'https://eth-down.local') return jsonRes({ error: 'down' }, 503);
      if (url === 'https://arb-ok.local') {
        return jsonRes({
          jsonrpc: '2.0',
          id: 1,
          result: encodeAggregate3Return([
            { success: true, returnData: `0x${encodeUint256(300_000_000n)}` },
            { success: true, returnData: `0x${encodeUint256(BigInt(Math.floor((now - 5_000) / 1000)))}` },
            { success: true, returnData: `0x${encodeUint256(100_000_000_000n)}` },
          ]),
        });
      }
      return jsonRes({ error: 'unexpected' }, 500);
    },
  });

  const dexMap = await clients.fetchDexSnapshots([wtao, badTarget]);
  assert.equal(dexMap.get(wtao.id)?.onchainPriceUsd, 140, '折半隔离应救出同批正常标的');
  assert.equal(dexMap.get(badTarget.id), undefined);
  assert.equal(clients.getSourceHealth().find(h => h.key === 'dexscreener')?.ok, false, '有坏片失败时健康态不能被覆为正常');

  // 多链并行时 Arbitrum 成功不得掩盖 Ethereum RPC 全挂
  await clients.fetchSupplySnapshots([wtao, arbWbtc]);
  const evmHealth = clients.getSourceHealth().find(h => h.key === 'evm_rpc');
  assert.equal(evmHealth?.ok, false);
  await clients.close();
});

test('P1-8: EVM Mint 取证从最新区块倒序分片并在截断时优先覆盖近期增发，二跳转出按分片查询且排除 0x0 销毁', async () => {
  const now = 1_767_100_000_000;
  const wtao = buildCuratedTargets(now).find(t => t.id === 'curated:1:wtao')!;
  const attacker = '0x000000000000000000000000000000000000cafe';
  const queriedMintRanges: Array<[number, number]> = [];
  const queriedHopRanges: Array<[number, number]> = [];

  const clients = createOnchainDiscountClients({
    clock: () => now,
    rpcUrls: { 1: ['https://eth-limited.local'] },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { method: string; params: Array<{ fromBlock?: string; toBlock?: string; topics?: (string | null)[] }> };
      const filter = body.params[0] ?? {};
      const from = Number.parseInt(String(filter.fromBlock ?? '0x0'), 16);
      const to = Number.parseInt(String(filter.toBlock ?? '0x0'), 16);
      // 模拟公共 RPC 限制单次最多查询 30 块，迫使从 80 块动态折半到 20 块并在 5 片后截断
      if (to - from + 1 > 30) {
        return jsonRes({ jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'query returned more than 10000 results' } });
      }
      const topics = filter.topics ?? [];
      if (topics[1] === ZERO_TOPIC_ADDRESS) {
        queriedMintRanges.push([from, to]);
        // 突发增发发生在最新区块 21_500_000 附近（21_499_995）
        if (from <= 21_499_995 && to >= 21_499_995) {
          return jsonRes({
            jsonrpc: '2.0',
            id: 1,
            result: [{
              transactionHash: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              logIndex: '0x0',
              blockNumber: `0x${(21_499_995).toString(16)}`,
              topics: [ERC20_TRANSFER_TOPIC, ZERO_TOPIC_ADDRESS, `0x${encodeAddress(attacker)}`],
              data: `0x${encodeUint256(10_000_000_000_000n)}`, // 10,000 wTAO
            }],
          });
        }
        return jsonRes({ jsonrpc: '2.0', id: 1, result: [] });
      }
      if (topics[1] === `0x${encodeAddress(attacker)}`) {
        queriedHopRanges.push([from, to]);
        return jsonRes({
          jsonrpc: '2.0',
          id: 1,
          result: [
            // 1 笔真实卖出 7,000 wTAO
            {
              transactionHash: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
              logIndex: '0x1',
              blockNumber: `0x${(21_499_998).toString(16)}`,
              topics: [ERC20_TRANSFER_TOPIC, `0x${encodeAddress(attacker)}`, `0x${encodeAddress('0x000000000000000000000000000000000000d00d')}`],
              data: `0x${encodeUint256(7_000_000_000_000n)}`,
            },
            // 1 笔向 0x0 销毁 3,000 wTAO（必须被排除，不计入砸盘卖出比例）
            {
              transactionHash: '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
              logIndex: '0x2',
              blockNumber: `0x${(21_499_999).toString(16)}`,
              topics: [ERC20_TRANSFER_TOPIC, `0x${encodeAddress(attacker)}`, ZERO_TOPIC_ADDRESS],
              data: `0x${encodeUint256(3_000_000_000_000n)}`,
            },
          ],
        });
      }
      return jsonRes({ jsonrpc: '2.0', id: 1, result: [] });
    },
  });

  const res = await clients.scanEvmMintForensics({
    target: wtao,
    currentBlock: 21_500_000,
    currentSupplyRaw: '210000000000000',
    fairPriceUsd: 160,
    totalLiquidityUsd: 1_000_000,
  });

  // 即使总跨度被截断（5 片 × 20 块 = 100 块 < 300 块），倒序扫描必须优先扫到最新区块并抓到突发 Mint
  assert.equal(res.summary.status, 'truncated');
  assert.equal(res.summary.scannedToBlock, 21_500_000);
  assert.equal(queriedMintRanges[0]![1], 21_500_000, '第一片必须从最新块倒序扫描');
  assert.equal(res.summary.mintEventCount1h, 1);
  assert.equal(res.summary.mintAmount1h, 10_000);
  // 二跳分片起始块 >= 首次 Mint 块 21_499_995 且每片跨度 <= 30，同时排除 0x0 销毁只算 70%
  assert.ok(queriedHopRanges.length >= 1);
  assert.ok(queriedHopRanges.every(([f, t]) => f >= 21_499_995 && t - f + 1 <= 30));
  assert.equal(res.summary.maxRecipientSoldRatio, 0.7);
  await clients.close();
});

test('v0.431.1: wTAO 主网地址校验、SPL Mint 82 字节解码、DexScreener v1+GeckoTerminal 回退与 Top100 内置目录容错', async () => {
  let now = 1_767_200_000_000;
  const curated = buildCuratedTargets(now);
  const wtao = curated.find(t => t.id === 'curated:1:wtao')!;
  const usdt = curated.find(t => t.id === 'curated:1:usdt')!;
  const bnsol = curated.find(t => t.id === 'curated:solana:bnsol')!;
  assert.equal(wtao.tokenAddress, '0x77e06c9eccf2e797fd462a92b6d7642ef85b0a44');

  // 1) decodeSplMintAccount 正确解码 82 字节 SPL Token Mint，拒绝未初始化与非法 owner
  const mintBuf = Buffer.alloc(82, 0);
  mintBuf.writeBigUInt64LE(7_709_615_299_005_583n, 36);
  mintBuf[44] = 9;
  mintBuf[45] = 1;
  const decoded = decodeSplMintAccount(mintBuf.toString('base64'), 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
  assert.deepEqual(decoded, { supplyRaw: 7_709_615_299_005_583n, decimals: 9 });
  assert.equal(decodeSplMintAccount(mintBuf.toString('base64'), '11111111111111111111111111111111'), null);
  mintBuf[45] = 0;
  assert.equal(decodeSplMintAccount(mintBuf.toString('base64'), 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'), null);

  // 2) DexScreener v1 未命中 USDT/BNSOL 时由 GeckoTerminal 补漏；CoinGecko /coins/list 429 时由内置目录兜底且 3 分钟后重试成功
  let cgListCalls = 0;
  const clients = createOnchainDiscountClients({
    clock: () => now,
    fetchImpl: async url => {
      if (url.includes('api.dexscreener.com/tokens/v1/')) {
        // 模拟 USDT 仅返回低流动性池、BNSOL 返回空，触发 GeckoTerminal 回退
        if (url.includes('/ethereum/')) {
          return jsonRes([{
            chainId: 'ethereum',
            dexId: 'uniswap',
            pairAddress: '0xlow',
            baseToken: { address: usdt.tokenAddress },
            quoteToken: { symbol: 'USDC' },
            priceUsd: '0.999',
            liquidity: { usd: 1_200 },
          }]);
        }
        return jsonRes([]);
      }
      if (url.includes('api.geckoterminal.com/api/v2/networks/eth/tokens/multi/')) {
        return jsonRes({
          data: [{
            attributes: { address: usdt.tokenAddress, price_usd: '1.0001', total_reserve_in_usd: '346000000', volume_usd: { h24: '620000000' } },
            relationships: { top_pools: { data: [{ id: 'eth_p1' }] } },
          }],
          included: [{
            id: 'eth_p1',
            attributes: {
              address: '0xpool1',
              name: 'USDC / USDT',
              reserve_in_usd: '120000000',
              volume_usd: { m5: '500000', h1: '10000000', h24: '240000000' },
              price_change_percentage: { m5: '0', h1: '0.01' },
              transactions: { m5: { buys: 20, sells: 20 }, h1: { buys: 200, sells: 200 } },
            },
          }],
        });
      }
      if (url.includes('api.geckoterminal.com/api/v2/networks/solana/tokens/multi/')) {
        return jsonRes({
          data: [{
            attributes: { address: bnsol.tokenAddress, price_usd: '67.40', total_reserve_in_usd: '170500', volume_usd: { h24: '150000' } },
            relationships: { top_pools: { data: [] } },
          }],
          included: [],
        });
      }
      if (url.includes('api.coingecko.com/api/v3/coins/markets')) {
        return jsonRes([
          { id: 'chainlink', symbol: 'link', name: 'Chainlink', market_cap_rank: 17, market_cap: 10_000_000_000, circulating_supply: 600_000_000, current_price: 15 },
          { id: 'custom-new-coin', symbol: 'newc', name: 'NewCoin', market_cap_rank: 95, market_cap: 500_000_000, circulating_supply: 100_000_000, current_price: 5 },
        ]);
      }
      if (url.includes('api.coingecko.com/api/v3/coins/list')) {
        cgListCalls++;
        if (cgListCalls === 1) return jsonRes({ error: 'rate limit' }, 429);
        return jsonRes([
          { id: 'chainlink', platforms: { ethereum: '0x514910771af9ca656af840dff83e8264ecf986ca' } },
          { id: 'custom-new-coin', platforms: { ethereum: '0x4444444444444444444444444444444444444444' } },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  const dexMap = await clients.fetchDexSnapshots([usdt, bnsol]);
  assert.equal(dexMap.get(usdt.id)?.onchainPriceUsd, 1.0001);
  assert.equal(dexMap.get(usdt.id)?.totalLiquidityUsd, 346_000_000);
  assert.equal(dexMap.get(bnsol.id)?.onchainPriceUsd, 67.4);
  assert.equal(dexMap.get(bnsol.id)?.totalLiquidityUsd, 170_500);

  // 第 1 次拉 Top150：/coins/list 遇 429 失败，但 BUILTIN_TOP100_PLATFORMS 立刻补齐 chainlink
  const top1 = await clients.fetchTopMarkets();
  assert.equal(top1.fresh, true);
  assert.equal(top1.coins.find(c => c.coinId === 'chainlink')?.platforms[1], '0x514910771af9ca656af840dff83e8264ecf986ca');
  assert.equal(top1.coins.find(c => c.coinId === 'custom-new-coin')?.platforms[1], undefined);

  // 4 分钟后自动重试 /coins/list（不等 30 分钟缓存过期），补全 custom-new-coin
  now += 4 * 60_000;
  const top2 = await clients.fetchTopMarkets();
  assert.equal(top2.fresh, true);
  assert.equal(cgListCalls, 2);
  assert.equal(top2.coins.find(c => c.coinId === 'custom-new-coin')?.platforms[1], '0x4444444444444444444444444444444444444444');
  await clients.close();
});

test('v0.432.2-P1-1: CoinGecko 目录重试失败绝不刷新 marketsAt 缓存时间戳，满 30 分钟后正常重拉 markets 且过期价不通过 cgFresh', async () => {
  const t0 = 1_767_300_000_000;
  let now = t0;
  let marketsCalls = 0;
  let listCalls = 0;
  let failSecondMarkets = false;
  let listShouldSucceed = false;

  const clients = createOnchainDiscountClients({
    clock: () => now,
    fetchImpl: async url => {
      if (url.includes('api.coingecko.com/api/v3/coins/markets')) {
        marketsCalls++;
        if (marketsCalls >= 2 && failSecondMarkets) {
          return jsonRes({ error: 'service unavailable' }, 503);
        }
        return jsonRes([
          {
            id: 'custom-coin',
            symbol: 'cst',
            name: 'CustomCoin',
            market_cap_rank: 50,
            market_cap: 500_000_000,
            circulating_supply: 5_000_000,
            current_price: marketsCalls === 1 ? 100 : 125,
          },
        ]);
      }
      if (url.includes('api.coingecko.com/api/v3/coins/list')) {
        listCalls++;
        if (!listShouldSucceed) return jsonRes({ error: 'rate limit' }, 429);
        return jsonRes([
          { id: 'custom-coin', platforms: { ethereum: '0x5555555555555555555555555555555555555555' } },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  // T0：/coins/markets 成功，/coins/list 失败
  const r0 = await clients.fetchTopMarkets();
  assert.equal(marketsCalls, 1);
  assert.equal(listCalls, 1);
  assert.equal(r0.fresh, true);
  assert.equal(r0.updatedAt, t0);
  assert.equal(r0.directoryUpdatedAt, null);

  // T0 + 4m / +10m / +20m / +28m：目录重试连续失败，绝不能推进 updatedAt(marketsAt)
  for (const mins of [4, 10, 20, 28]) {
    now = t0 + mins * 60_000;
    const r = await clients.fetchTopMarkets();
    assert.equal(marketsCalls, 1, `第 ${mins} 分钟不应提前重拉 markets`);
    assert.equal(r.updatedAt, t0, `第 ${mins} 分钟目录失败不得伪造刷新 updatedAt`);
    assert.equal(r.directoryUpdatedAt, null);
    assert.equal(r.fresh, true);
  }
  assert.equal(listCalls, 5);

  // T0 + 31m：超出 30m TTL 且此时第二轮 markets 失败 -> 必须重新尝试 /coins/markets，失败后 fresh=false 且 updatedAt 保持 t0（被 cgFresh 拒用）
  now = t0 + 31 * 60_000;
  failSecondMarkets = true;
  const rExpired = await clients.fetchTopMarkets();
  assert.equal(marketsCalls, 2, '满 30 分钟后必须触发 /coins/markets 刷新，不能被目录重试饿死');
  assert.equal(rExpired.fresh, false);
  assert.equal(rExpired.updatedAt, t0);
  const expiredSpot = aggregateSpotVenues('CST', [], 100, now, rExpired.updatedAt);
  assert.equal(expiredSpot.quorum, 'unavailable', '真实 marketsAt 超 30m 后不得通过 cgFresh 兜底');

  // T0 + 32m：/coins/markets 恢复成功，updatedAt 推进到 T0+32m 且拿到新价格 125
  now = t0 + 32 * 60_000;
  failSecondMarkets = false;
  const rRecovered = await clients.fetchTopMarkets();
  assert.equal(marketsCalls, 3);
  assert.equal(rRecovered.fresh, true);
  assert.equal(rRecovered.updatedAt, now);
  assert.equal(rRecovered.coins[0]?.currentPriceUsd, 125);

  // T0 + 36m：目录重试成功，updatedAt 保持 T0+32m（不篡改 markets 时效），directoryUpdatedAt 推进到 T0+36m
  const marketsRefreshAt = now;
  now = t0 + 36 * 60_000;
  listShouldSucceed = true;
  const rDirOk = await clients.fetchTopMarkets();
  assert.equal(marketsCalls, 3);
  assert.equal(rDirOk.updatedAt, marketsRefreshAt);
  assert.equal(rDirOk.directoryUpdatedAt, now);
  assert.equal(rDirOk.coins[0]?.platforms[1], '0x5555555555555555555555555555555555555555');

  await clients.close();
});

test('v0.432.2-P2-2: Solana getMultipleAccounts 支持 Token-2022 并对批失败/空账户/非 SPL Owner 严格 fail-closed，DexScreener 429 冷却期由 GeckoTerminal 兜底且互不污染健康态', async () => {
  let now = 1_767_400_000_000;
  const curated = buildCuratedTargets(now);
  const jitoSol = curated.find(t => t.id === 'curated:solana:jitosol')!;
  const usdt = curated.find(t => t.id === 'curated:1:usdt')!;
  const token2022Target = {
    ...jitoSol,
    id: 'custom:solana:token2022',
    tokenSymbol: 'T22',
    tokenAddress: '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo',
    category: 'canonical_onchain' as const,
    origin: 'custom' as const,
    rateSpec: null,
  };
  const nullAcctTarget = {
    ...token2022Target,
    id: 'custom:solana:nullacct',
    tokenSymbol: 'NULLT',
    tokenAddress: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
  };
  const wrongOwnerTarget = {
    ...token2022Target,
    id: 'custom:solana:wrongowner',
    tokenSymbol: 'WRONG',
    tokenAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  };

  const mintBuf = Buffer.alloc(82, 0);
  mintBuf.writeBigUInt64LE(500_000_000_000n, 36);
  mintBuf[44] = 6;
  mintBuf[45] = 1;

  let solBatchFail = false;
  let dsCalls = 0;
  let dsMode: 'ok_empty' | 'rate_limit' = 'ok_empty';
  let gtMode: 'rate_limit' | 'ok' = 'rate_limit';

  const clients = createOnchainDiscountClients({
    clock: () => now,
    rpcUrls: { solana: ['https://sol-edge.local'] },
    fetchImpl: async (url, init) => {
      if (url === 'https://sol-edge.local') {
        if (solBatchFail) return jsonRes({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'batch rejected' } });
        const body = JSON.parse(String(init?.body ?? '{}')) as { params: [string[], unknown] };
        return jsonRes({
          jsonrpc: '2.0',
          id: 1,
          result: {
            context: { slot: 311_000_000 },
            value: body.params[0].map(addr => {
              if (addr === token2022Target.tokenAddress) {
                return { owner: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', data: [mintBuf.toString('base64'), 'base64'] };
              }
              if (addr === nullAcctTarget.tokenAddress) return null;
              if (addr === wrongOwnerTarget.tokenAddress) {
                return { owner: '11111111111111111111111111111111', data: [mintBuf.toString('base64'), 'base64'] };
              }
              return null;
            }),
          },
        });
      }
      if (url.includes('api.dexscreener.com/tokens/v1/')) {
        dsCalls++;
        if (dsMode === 'rate_limit') return jsonRes({ error: 'too many requests' }, 429, { 'retry-after': '120' });
        return jsonRes([]);
      }
      if (url.includes('api.geckoterminal.com/api/v2/networks/eth/tokens/multi/')) {
        if (gtMode === 'rate_limit') return jsonRes({ error: 'gt 429' }, 429, { 'retry-after': '60' });
        return jsonRes({
          data: [{
            attributes: { address: usdt.tokenAddress, price_usd: '1.0002', total_reserve_in_usd: '250000000', volume_usd: { h24: '500000000' } },
            relationships: { top_pools: { data: [] } },
          }],
          included: [],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  // 1) Token-2022 解码成功，null 账户与非 SPL Owner 均严格 fail-closed
  const solRes = await clients.fetchSupplySnapshots([token2022Target, nullAcctTarget, wrongOwnerTarget]);
  assert.equal(solRes.get(token2022Target.id)?.fresh, true);
  assert.equal(solRes.get(token2022Target.id)?.totalSupplyRaw, '500000000000');
  assert.equal(solRes.get(token2022Target.id)?.resolvedDecimals, 6);
  assert.equal(solRes.get(nullAcctTarget.id)?.fresh, false);
  assert.equal(solRes.get(nullAcctTarget.id)?.totalSupplyRaw, null);
  assert.equal(solRes.get(wrongOwnerTarget.id)?.fresh, false);
  assert.equal(solRes.get(wrongOwnerTarget.id)?.totalSupplyRaw, null);

  // 2) Solana RPC 批失败时整批 fail-closed 且 solana_rpc 健康态置 false
  solBatchFail = true;
  const solFailRes = await clients.fetchSupplySnapshots([token2022Target]);
  assert.equal(solFailRes.get(token2022Target.id)?.fresh, false);
  assert.equal(clients.getSourceHealth().find(h => h.key === 'solana_rpc')?.ok, false);

  // 3) GeckoTerminal 429 冷却不得污染 DexScreener 健康态
  const d1 = await clients.fetchDexSnapshots([usdt]);
  assert.equal(d1.size, 0);
  assert.equal(clients.getSourceHealth().find(h => h.key === 'dexscreener')?.ok, true, 'GeckoTerminal 429 不得污染 DexScreener 健康态');

  // 4) 过了 GeckoTerminal 60s 冷却后，DexScreener 触发 429 进入 120s 冷却；冷却期内再次请求不再调用 DexScreener，但 GeckoTerminal 仍继续兜底报价
  now += 65_000;
  dsMode = 'rate_limit';
  gtMode = 'ok';
  const d2 = await clients.fetchDexSnapshots([usdt]);
  assert.equal(d2.get(usdt.id)?.onchainPriceUsd, 1.0002);
  assert.equal(clients.getSourceHealth().find(h => h.key === 'dexscreener')?.ok, false);
  const callsAfterLimit = dsCalls;

  now += 30_000;
  const d3 = await clients.fetchDexSnapshots([usdt]);
  assert.equal(dsCalls, callsAfterLimit, 'DexScreener 冷却期内不得重发 DexScreener 请求');
  assert.equal(d3.get(usdt.id)?.onchainPriceUsd, 1.0002, 'DexScreener 冷却期内仍应由 GeckoTerminal 兜底报价');
  assert.equal(clients.getSourceHealth().find(h => h.key === 'dexscreener')?.ok, false);

  await clients.close();
});
