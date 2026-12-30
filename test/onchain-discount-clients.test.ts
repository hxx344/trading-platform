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
      if (url.includes('api.dexscreener.com/latest/dex/tokens/')) {
        return jsonRes({
          pairs: [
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
          ],
        });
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
          if (topics[1] === ZERO_TOPIC_ADDRESS) {
            // 仅在第一片返回 1 笔 20,000 wTAO Mint
            const fromBlock = Number.parseInt(String((filter as { fromBlock?: string }).fromBlock ?? '0x0'), 16);
            if (fromBlock <= 21_499_750) {
              return jsonRes({
                jsonrpc: '2.0',
                id: 1,
                result: [{
                  transactionHash: '0x1111111111111111111111111111111111111111111111111111111111111111',
                  logIndex: '0x1',
                  blockNumber: '0x1480e00',
                  topics: [ERC20_TRANSFER_TOPIC, ZERO_TOPIC_ADDRESS, `0x${encodeAddress(hackerAddr)}`],
                  data: `0x${encodeUint256(20_000_000_000_000n)}`, // 20,000 wTAO
                }],
              });
            }
            return jsonRes({ jsonrpc: '2.0', id: 1, result: [] });
          }
          if (topics[1] === `0x${encodeAddress(hackerAddr)}`) {
            // 二跳转出 18,000 wTAO (90%)
            return jsonRes({
              jsonrpc: '2.0',
              id: 1,
              result: [{
                transactionHash: '0x2222222222222222222222222222222222222222222222222222222222222222',
                logIndex: '0x2',
                blockNumber: '0x1480e01',
                topics: [ERC20_TRANSFER_TOPIC, `0x${encodeAddress(hackerAddr)}`, `0x${encodeAddress('0x000000000000000000000000000000000000c001')}`],
                data: `0x${encodeUint256(18_000_000_000_000n)}`,
              }],
            });
          }
          return jsonRes({ jsonrpc: '2.0', id: 1, result: [] });
        }
      }
      if (url === 'https://sol.fake.local') {
        const reqs = JSON.parse(String(init?.body ?? '[]')) as Array<{ id: number; method: string }>;
        return jsonRes(reqs.map(r => {
          if (r.method === 'getTokenSupply') {
            return { jsonrpc: '2.0', id: r.id, result: { context: { slot: 310_000_000 }, value: { amount: '12000000000000000', decimals: 9 } } };
          }
          return { jsonrpc: '2.0', id: r.id, result: { value: { data: [jitoPoolBuf.toString('base64'), 'base64'] } } };
        }));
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
