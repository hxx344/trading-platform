// 策略 1 单测与 R3 失败路径测试：
// 1. regimeOf() 接入 nyse-calendar.ts（美股法定节假日全休市、半日市 13:00 ET 提前收盘、跨夜盘与夏冬令时边界）
// 2. HIP-3 (xyz / io / para / hl 主盘) ↔ Lighter RWA 1:1 别名配对、SP500 防误配 SPX 硬护栏、io:ANTH/OAI 十亿美元市值口径拦截、单 Hub 多流复用
// 3. onlyIsolated: true 解析与休市/隔夜 2.5x–3.0x 逐仓有效杠杆限制（含 L084 reduceOnly 豁免与缺失读数 fail-closed）
// 4. MarginGuardian 逐仓 liquidationPx 缓冲 <15% 告警、<10% 双腿 reduceOnly 减险、L091 异步重读现场、L084 失败有界重试与 L228 迟滞/重启恢复
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';
import { nyLocalToUtcMs } from '../src/market/nyse-calendar.ts';
import { readArbConfig } from '../src/varlighter/arb-adaptive.ts';
import {
  HyperliquidHub,
  createHyperliquidStream,
  fetchHlMainMarkets,
  fetchHyperliquidMarkets,
  fetchParaMarkets,
  type FetchLike,
  type SocketLike,
} from '../src/varlighter/feeds.ts';
import type { AccountPosition, AccountSnapshot } from '../src/varlighter/accounts.ts';
import type { LivePosition } from '../src/varlighter/live.ts';
import {
  computeIsolatedLiqBuffer,
  createMarginGuardian,
  pickIsolatedGuardianUnwindClip,
} from '../src/varlighter/margin-guardian.ts';
import {
  VERIFIED_RWA_ALIASES,
  assertCompatiblePairUnits,
  checkOffHoursIsolatedLeverage,
  comboPairs,
  customPairInfo,
  extendedComboPairs,
  hyperliquidCoinOf,
  hyperliquidDexOf,
  isExtendedHyperliquidVenue,
  pairKey,
  pairUnitProblem,
  parseEntropyMarkets,
  parseHlMainMarkets,
  parseHyperliquidMarkets,
  parseParaMarkets,
  regimeOf,
  sameSymbol,
  type LiveVenue,
  type MarketSpec,
  type VenueId,
} from '../src/varlighter/model.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { createDoubleMakerEngine, DoubleMakerConfigError } from '../src/varlighter/double-maker.ts';
import { createMakerEngine } from '../src/varlighter/maker-engine.ts';
import { DEFAULT_MAKER_CONFIG, DEFAULT_MAKER_PAIR, parseMakerConfig, parseMakerPairKey } from '../src/varlighter/maker-types.ts';
import { createVarLighterEngine, readCustomPair } from '../src/varlighter/engine.ts';
import type { VenueTrader } from '../src/varlighter/orders.ts';

const T0 = Date.parse('2026-12-25T15:00:00Z');
const MAIN_ADDR = '0x1111111111111111111111111111111111111111';

function mkSpec<V extends VenueId>(venue: V, symbol: string, mark: number | null, extra: Partial<MarketSpec<V>> = {}): MarketSpec<V> {
  return {
    venue,
    symbol,
    name: symbol,
    id: 1,
    mark,
    index: mark,
    fundingHourly: 0,
    sizeDecimals: 2,
    priceDecimals: 2,
    minBase: 0.01,
    minQuote: 10,
    takerFeeBps: venue === 'lighter' || venue === 'rh' || venue === 'var' ? 0 : 0.9,
    ...extra,
  };
}

function makeLivePos(
  id: string,
  pairSymbol: string,
  aVenue: LiveVenue,
  bVenue: LiveVenue,
  notionalUsd: number,
  openedAt = T0,
  state: LivePosition['state'] = 'open',
): LivePosition {
  const [rawA, rawB] = pairSymbol.split('|');
  const aSym = rawA?.split(':')[1] ?? 'NVDA';
  const bSym = rawB?.split(':')[1] ?? aSym;
  return {
    id,
    symbol: pairSymbol,
    direction: 'a_rich',
    ratio: 1,
    state,
    step: 'settle',
    openedAt,
    updatedAt: openedAt,
    closedAt: null,
    a: { venue: aVenue, accountHash: 'ah', symbol: aSym, side: 'sell', qty: notionalUsd / 100, entryQuote: notionalUsd, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false },
    b: { venue: bVenue, accountHash: 'bh', symbol: bSym, side: 'buy', qty: notionalUsd / 100, entryQuote: notionalUsd, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false },
    plan: { qty: notionalUsd / 100, limit: 100 },
    pending: null,
    tries: 0,
    retryAt: 0,
    closeReason: null,
    singleLeg: false,
    netUsd: null,
    note: '',
    strategy: { settingsRevision: 1, entrySpread: 15, entryBaseline: 0, entryRegime: 'weekend', aFeeBps: 0, bFeeBps: 0.9, estimated: false, arb: true, notionalUsd },
  };
}

test('regimeOf 接入 nyse-calendar：美股全休市法定节假日与半日市 13:00 ET 提前收盘归入 weekend', () => {
  // 1) 圣诞节（2026-12-25 周五，全休市日）：盘前、盘中、盘后及晚间全部归入 weekend，不再污染 rth/ext
  for (const [h, m] of [[5, 0], [10, 0], [14, 30], [17, 0], [21, 0]] as const) {
    assert.equal(regimeOf('equity', nyLocalToUtcMs('2026-12-25', h, m)), 'weekend', `圣诞节 ${h}:${m} ET equity 应为 weekend`);
    assert.equal(regimeOf('etf', nyLocalToUtcMs('2026-12-25', h, m)), 'weekend', `圣诞节 ${h}:${m} ET etf 应为 weekend`);
  }

  // 2) 平安夜（2026-12-24 周四，13:00 ET 提前收盘，且次日圣诞全休市）：
  assert.equal(regimeOf('equity', nyLocalToUtcMs('2026-12-24', 8, 30)), 'ext', '半日市 08:30 ET 盘前仍为 ext');
  assert.equal(regimeOf('equity', nyLocalToUtcMs('2026-12-24', 10, 0)), 'rth', '半日市 10:00 ET 上午盘中为 rth');
  assert.equal(regimeOf('equity', nyLocalToUtcMs('2026-12-24', 12, 59)), 'rth', '半日市 12:59 ET 仍为 rth');
  assert.equal(regimeOf('equity', nyLocalToUtcMs('2026-12-24', 13, 0)), 'weekend', '半日市 13:00 ET 收盘整点立即切入 weekend');
  assert.equal(regimeOf('etf', nyLocalToUtcMs('2026-12-24', 15, 0)), 'weekend', '半日市 15:00 ET（原 rth）准确归入 weekend');
  assert.equal(regimeOf('equity', nyLocalToUtcMs('2026-12-24', 18, 0)), 'weekend', '半日市 18:00 ET（原 ext）准确归入 weekend');
  assert.equal(regimeOf('equity', nyLocalToUtcMs('2026-12-24', 21, 0)), 'weekend', '次日为圣诞休市日，20:00 ET 后不开夜盘保持 weekend');

  // 3) 感恩节（2026-11-26 周四全休市）与黑五（2026-11-27 周五 13:00 ET 提前收盘）：
  assert.equal(regimeOf('equity', nyLocalToUtcMs('2026-11-25', 21, 0)), 'weekend', '感恩节前夜 20:00 ET 起进入休市 weekend');
  assert.equal(regimeOf('equity', nyLocalToUtcMs('2026-11-26', 11, 0)), 'weekend', '感恩节盘中时段归入 weekend');
  assert.equal(regimeOf('etf', nyLocalToUtcMs('2026-11-26', 16, 30)), 'weekend', '感恩节盘后时段归入 weekend');
  assert.equal(regimeOf('equity', nyLocalToUtcMs('2026-11-26', 20, 30)), 'overnight', '感恩节晚 20:00 ET 后开启黑五交易日夜盘');
  assert.equal(regimeOf('equity', nyLocalToUtcMs('2026-11-27', 12, 30)), 'rth', '黑五半日市 12:30 ET 为 rth');
  assert.equal(regimeOf('equity', nyLocalToUtcMs('2026-11-27', 13, 15)), 'weekend', '黑五 13:15 ET 提前收盘后归入 weekend');

  // 4) 独立日调休（2026-07-03 周五，夏令时 EDT 全休市）与周一假日（2026-01-19 MLK Day）：
  assert.equal(regimeOf('etf', nyLocalToUtcMs('2026-07-03', 10, 30)), 'weekend', '独立日 EDT 10:30 归入 weekend');
  assert.equal(regimeOf('equity', nyLocalToUtcMs('2026-01-18', 21, 0)), 'weekend', '周一 MLK 休市前周日晚 21:00 ET 不开夜盘');
  assert.equal(regimeOf('equity', nyLocalToUtcMs('2026-01-19', 11, 0)), 'weekend', 'MLK 周一 11:00 ET 归入 weekend');
  assert.equal(regimeOf('equity', nyLocalToUtcMs('2026-01-19', 20, 30)), 'overnight', 'MLK 周一晚 20:30 ET 开启周二夜盘');

  // 5) 加密与贵金属/商品时段语义保持不变
  assert.equal(regimeOf('crypto', nyLocalToUtcMs('2026-12-25', 11, 0)), 'all');
  assert.equal(regimeOf('metal', nyLocalToUtcMs('2026-11-26', 11, 0)), 'weekday');
});

test('RWA 1:1 标的映射与三大口径红线：补齐 9 组别名、严禁 SP500 误配 SPX、拦截 io:ANTH/OAI 按 ratio=1 裸配每股合约', () => {
  assert.equal(VERIFIED_RWA_ALIASES.length, 9);

  // 1) 9 组 RWA 1:1 别名双向自动配对且规格标记为 verified
  const lighterSpecs: MarketSpec[] = [
    mkSpec('lighter', 'XAU', 3610),
    mkSpec('lighter', 'XAG', 41.2),
    mkSpec('lighter', 'WTI', 69.5),
    mkSpec('lighter', 'US100', 21500),
    mkSpec('lighter', 'US500', 6050),
    mkSpec('lighter', 'SPX', 0.3025), // Meme 币 SPX6900
    mkSpec('lighter', 'SKHYNIXUSD', 875.3),
    mkSpec('lighter', 'SAMSUNGUSD', 42.8),
    mkSpec('lighter', 'EURUSD', 1.045),
    mkSpec('lighter', 'USDJPY', 156.2),
  ];
  const xyzSpecs: MarketSpec[] = [
    mkSpec('xyz', 'GOLD', 3612, { coin: 'xyz:GOLD' }),
    mkSpec('xyz', 'SILVER', 41.25, { coin: 'xyz:SILVER' }),
    mkSpec('xyz', 'CL', 69.6, { coin: 'xyz:CL' }),
    mkSpec('xyz', 'XYZ100', 21510, { coin: 'xyz:XYZ100' }),
    mkSpec('xyz', 'SP500', 6053, { coin: 'xyz:SP500' }),
    mkSpec('xyz', 'SKHX', 876.0, { coin: 'xyz:SKHX' }),
    mkSpec('xyz', 'SMSN', 42.85, { coin: 'xyz:SMSN' }),
    mkSpec('xyz', 'EUR', 1.0452, { coin: 'xyz:EUR' }),
    mkSpec('xyz', 'JPY', 156.15, { coin: 'xyz:JPY' }),
  ];

  const paired = comboPairs('lighter|xyz', lighterSpecs, xyzSpecs);
  const keys = paired.map(p => p.key).sort();
  assert.deepEqual(keys, [
    'lighter:EURUSD|xyz:EUR',
    'lighter:SAMSUNGUSD|xyz:SMSN',
    'lighter:SKHYNIXUSD|xyz:SKHX',
    'lighter:US100|xyz:XYZ100',
    'lighter:US500|xyz:SP500',
    'lighter:USDJPY|xyz:JPY',
    'lighter:WTI|xyz:CL',
    'lighter:XAG|xyz:SILVER',
    'lighter:XAU|xyz:GOLD',
  ]);
  assert.equal(paired.every(p => p.identity === 'verified'), true, '9 组已核验 RWA 1:1 映射应为 verified');

  // 2) 硬编码护栏：SP500 / US500 / SPY 绝不配 Lighter SPX（Meme 币 SPX6900），无论自动配对、任意自定义乘数或缺失标记价
  assert.equal(sameSymbol('SP500', 'SPX'), false);
  assert.equal(sameSymbol('US500', 'SPX'), false);
  assert.equal(paired.some(p => p.a.symbol === 'SPX' || p.b.symbol === 'SPX'), false);
  for (const idxSym of ['SP500', 'US500', 'SPY'] as const) {
    assert.match(pairUnitProblem({ venue: 'xyz', symbol: idxSym }, { venue: 'lighter', symbol: 'SPX' }, 1) ?? '', /SPX6900/);
    assert.match(pairUnitProblem({ venue: 'xyz', symbol: idxSym }, { venue: 'lighter', symbol: 'SPX' }, 20_000) ?? '', /SPX6900/);
    assert.throws(() => assertCompatiblePairUnits({ venue: 'lighter', symbol: 'SPX' }, { venue: 'xyz', symbol: idxSym }, 20_000), /SPX6900/);
  }
  // 即使自定义乘数 20000 刚好让价格比接近 1（6050 / (20000 * 0.3025) = 1），或目录暂时缺 mark（null），仍必须判 mismatch！
  const fakeRatioSpx = customPairInfo(
    { a: { venue: 'xyz', symbol: 'SP500' }, b: { venue: 'lighter', symbol: 'SPX' }, ratio: 20_000, kind: 'etf', note: '' },
    mkSpec('xyz', 'SP500', 6050),
    mkSpec('lighter', 'SPX', 0.3025),
  );
  assert.equal(fakeRatioSpx.identity, 'mismatch', 'SP500 配 SPX 即使人为凑乘数使价差为 0 也必须硬拦截为 mismatch');
  const nullMarkSpx = customPairInfo(
    { a: { venue: 'xyz', symbol: 'SP500' }, b: { venue: 'lighter', symbol: 'SPX' }, ratio: 1, kind: 'etf', note: '' },
    mkSpec('xyz', 'SP500', null),
    mkSpec('lighter', 'SPX', null),
  );
  assert.equal(nullMarkSpx.identity, 'mismatch', 'SP500 配 SPX 在目录无标记价时也必须硬拦截为 mismatch');

  // 3) 十亿美元市值口径（io:ANTH, io:OAI）vs 每股口径（xyz:ANT, para:ANTH, Lighter ANT, xyz:OPENAI）按 ratio=1 裸配拦截
  assert.match(pairUnitProblem({ venue: 'entropy', symbol: 'ANTH', coin: 'io:ANTH' }, { venue: 'xyz', symbol: 'ANT', coin: 'xyz:ANT' }, 1) ?? '', /ratio=1/);
  assert.match(pairUnitProblem({ venue: 'entropy', symbol: 'ANTH' }, { venue: 'para', symbol: 'ANTH' }, 1) ?? '', /ratio=1/);
  assert.match(pairUnitProblem({ venue: 'entropy', symbol: 'ANTH' }, { venue: 'lighter', symbol: 'ANT' }, 1) ?? '', /ratio=1/);
  assert.match(pairUnitProblem({ venue: 'entropy', symbol: 'OAI', coin: 'io:OAI' }, { venue: 'xyz', symbol: 'OPENAI' }, 1) ?? '', /ratio=1/);
  assert.match(pairUnitProblem({ venue: 'entropy', symbol: 'OAI' }, { venue: 'para', symbol: 'OAI' }, 1) ?? '', /ratio=1/);

  // comboPairs 与 extendedComboPairs 自动 1:1 配对必须拒绝 io:ANTH <-> para:ANTH / xyz:ANT / lighter:ANT
  const ioAnthro = [mkSpec('entropy', 'ANTH', null, { coin: 'io:ANTH' }), mkSpec('entropy', 'OAI', null, { coin: 'io:OAI' })];
  const xyzPerShare = [mkSpec('xyz', 'ANT', null, { coin: 'xyz:ANT' }), mkSpec('xyz', 'OPENAI', null, { coin: 'xyz:OPENAI' })];
  assert.deepEqual(comboPairs('xyz|entropy', xyzPerShare, ioAnthro), []);

  const paraSpecs = parseParaMarkets([
    {
      collateralToken: 0,
      universe: [
        { name: 'para:ANTH', szDecimals: 2, deployerFeeScale: '1', growthMode: 'enabled', onlyIsolated: true },
        { name: 'para:UNITREE', szDecimals: 1, deployerFeeScale: '1', growthMode: 'enabled', onlyIsolated: true },
      ],
    },
    [
      { markPx: '157.36', oraclePx: '157.30', funding: '0.00002' },
      { markPx: '42.10', oraclePx: '42.00', funding: '0.00008' },
    ],
  ]);
  // io:ANTH ($2773.5 市值口径) 与 para:ANTH ($157.36 每股口径) 同名 ANTH，但自动 1:1 配对必须拒绝！
  assert.deepEqual(extendedComboPairs('entropy', 'para', ioAnthro, paraSpecs), []);
  // 而 xyz:ANT ($157.30 每股) + xyz:UNITREE ($42.05) 与 para:ANTH + para:UNITREE 同为每股口径，允许在 extendedComboPairs 中成对（review）！
  const xyzForPara = [
    mkSpec('xyz', 'ANT', 157.30, { coin: 'xyz:ANT' }),
    mkSpec('xyz', 'UNITREE', 42.05, { coin: 'xyz:UNITREE' }),
  ];
  assert.deepEqual(
    extendedComboPairs('xyz', 'para', xyzForPara, paraSpecs).map(p => [p.key, p.identity]),
    [['xyz:ANT|para:ANTH', 'review'], ['xyz:UNITREE|para:UNITREE', 'review']],
  );

  // customPairInfo：缺失标记价时按 ratio=1 裸配 io:ANTH 与 xyz:ANT 仍拦截为 mismatch；显式给定正确非 1 乘数（~17.63）则放行至 review
  const bareCustom = customPairInfo(
    { a: { venue: 'entropy', symbol: 'ANTH' }, b: { venue: 'xyz', symbol: 'ANT' }, ratio: 1, kind: 'private', note: '' },
    mkSpec('entropy', 'ANTH', null, { coin: 'io:ANTH' }),
    mkSpec('xyz', 'ANT', null, { coin: 'xyz:ANT' }),
  );
  assert.equal(bareCustom.identity, 'mismatch');

  const scaledCustom = customPairInfo(
    { a: { venue: 'entropy', symbol: 'ANTH' }, b: { venue: 'xyz', symbol: 'ANT' }, ratio: 17.63, kind: 'private', note: '1B FDV / 每股换算' },
    mkSpec('entropy', 'ANTH', 2773.5, { coin: 'io:ANTH' }),
    mkSpec('xyz', 'ANT', 157.30, { coin: 'xyz:ANT' }),
  );
  assert.equal(scaledCustom.identity, 'review');
  assert.equal(pairUnitProblem({ venue: 'entropy', symbol: 'ANTH' }, { venue: 'xyz', symbol: 'ANT' }, 17.63), null);
});

test('para (Paragon) 与 hl 主盘目录解析、onlyIsolated 提取及共享 HyperliquidHub 四流同连无串台', async () => {
  assert.equal(isExtendedHyperliquidVenue('hl'), true);
  assert.equal(isExtendedHyperliquidVenue('para'), true);
  assert.equal(hyperliquidDexOf('hl'), '');
  assert.equal(hyperliquidDexOf('para'), 'para');
  assert.equal(hyperliquidCoinOf('hl', 'BTC'), 'BTC');
  assert.equal(hyperliquidCoinOf('para', '10Y'), 'para:10Y');

  // 1) 主盘 (hl) 与 para 目录拉取与 onlyIsolated 解析
  const requests: unknown[] = [];
  const fakeFetch: FetchLike = async (_url, init) => {
    const body = JSON.parse(String(init.body)) as { type: string; dex?: string };
    requests.push(body);
    if (!body.dex) {
      // 主盘早期兼容：无 collateralToken、无 deployerFeeScale/growthMode，默认 4.5 bps
      return Response.json([
        {
          universe: [
            { name: 'BTC', szDecimals: 5, maxLeverage: 40, onlyIsolated: false },
            { name: 'ILLIQ', szDecimals: 0, maxLeverage: 3, onlyIsolated: true },
          ],
        },
        [
          { markPx: '98500', oraclePx: '98490', funding: '0.0000125' },
          { markPx: '1.25', oraclePx: '1.25', funding: '0.0001' },
        ],
      ]);
    }
    if (body.dex === 'para') {
      return Response.json([
        {
          collateralToken: 0,
          universe: [
            { name: 'para:2Y', szDecimals: 2, deployerFeeScale: '1', growthMode: 'enabled', onlyIsolated: false, maxLeverage: 20 },
            { name: 'para:10Y', szDecimals: 2, deployerFeeScale: '1', growthMode: 'enabled', marginMode: 'strictIsolated', maxLeverage: 10 },
          ],
        },
        [
          { markPx: '102.5', oraclePx: '102.5', funding: '0.00001' },
          { markPx: '98.4', oraclePx: '98.4', funding: '0.00001' },
        ],
      ]);
    }
    return Response.json([{ collateralToken: 0, universe: [] }, []]);
  };

  const sig = AbortSignal.timeout(2_000);
  const hlMarkets = await fetchHlMainMarkets(fakeFetch, sig);
  const paraMarkets = await fetchParaMarkets(fakeFetch, sig);
  const viaGeneric = await fetchHyperliquidMarkets(fakeFetch, sig, 'para');
  assert.equal(viaGeneric.length, 2);
  assert.deepEqual(requests.slice(0, 2), [{ type: 'metaAndAssetCtxs' }, { type: 'metaAndAssetCtxs', dex: 'para' }]);

  assert.equal(hlMarkets.length, 2);
  assert.deepEqual(
    [hlMarkets[0]!.venue, hlMarkets[0]!.symbol, hlMarkets[0]!.coin, hlMarkets[0]!.takerFeeBps, hlMarkets[0]!.onlyIsolated, hlMarkets[0]!.maxLeverage],
    ['hl', 'BTC', 'BTC', 4.5, false, 40],
  );
  assert.equal(hlMarkets[1]!.onlyIsolated, true);

  assert.equal(paraMarkets.length, 2);
  assert.equal(paraMarkets[0]!.onlyIsolated, false);
  assert.equal(paraMarkets[1]!.onlyIsolated, true, 'marginMode: strictIsolated 亦应识别为 onlyIsolated');
  assert.ok(Math.abs((paraMarkets[0]!.takerFeeBps ?? 0) - 0.9) < 1e-9);

  // 同时核验 parseEntropyMarkets / parseHyperliquidMarkets('xyz') 保留 onlyIsolated
  const xyzParsed = parseHyperliquidMarkets([
    {
      collateralToken: 0,
      universe: [
        { name: 'xyz:NVDA', szDecimals: 2, deployerFeeScale: '1', growthMode: 'enabled', onlyIsolated: true, maxLeverage: 5 },
        { name: 'xyz:SP500', szDecimals: 2, deployerFeeScale: '1', growthMode: 'enabled', onlyIsolated: false, maxLeverage: 20 },
      ],
    },
    [{ markPx: '180', oraclePx: '180', funding: '0' }, { markPx: '6050', oraclePx: '6050', funding: '0' }],
  ], 'xyz');
  assert.equal(xyzParsed[0]!.onlyIsolated, true);
  assert.equal(xyzParsed[0]!.maxLeverage, 5);
  assert.equal(xyzParsed[1]!.onlyIsolated, false);
  assert.equal(parseEntropyMarkets([{ collateralToken: 0, universe: [{ name: 'io:SNDK', szDecimals: 2, deployerFeeScale: '1', growthMode: 'enabled', onlyIsolated: true }] }, [{ markPx: '100' }]])[0]!.onlyIsolated, true);
  assert.equal(parseHlMainMarkets([{ universe: [{ name: 'ETH', szDecimals: 4 }] }, [{ markPx: '3500' }]])[0]!.takerFeeBps, 4.5);

  // 2) 单一 HyperliquidHub 挂载 hl + entropy + xyz + para 四条流：单一 socket，消息精确分流不串台
  let socketCount = 0;
  let activeSocket: SocketLike | null = null;
  let now = T0;
  const connect = (): SocketLike => {
    socketCount++;
    const sock: SocketLike = {
      readyState: 1,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send() {},
      close() {},
    };
    activeSocket = sock;
    return sock;
  };
  const hub = new HyperliquidHub({ connect, now: () => now, monoNow: () => now });
  const hlStream = createHyperliquidStream({ venue: 'hl', hub, connect, now: () => now, monoNow: () => now });
  const ioStream = createHyperliquidStream({ venue: 'entropy', hub, connect, now: () => now, monoNow: () => now });
  const xyzStream = createHyperliquidStream({ venue: 'xyz', hub, connect, now: () => now, monoNow: () => now });
  const paraStream = createHyperliquidStream({ venue: 'para', hub, connect, now: () => now, monoNow: () => now });

  hlStream.setMarkets(new Map([[0, 'BTC']]));
  ioStream.setMarkets(new Map([[0, 'io:NVDA']]));
  xyzStream.setMarkets(new Map([[0, 'xyz:NVDA']]));
  paraStream.setMarkets(new Map([[0, 'para:UNITREE']]));

  hlStream.start();
  ioStream.start();
  xyzStream.start();
  paraStream.start();
  assert.equal(socketCount, 1, '四盘共享同一 HyperliquidHub 必须只开 1 条物理 WebSocket');
  assert.equal(hlStream.venueName, 'Hyperliquid');
  assert.equal(paraStream.venueName, 'Paragon');

  activeSocket!.onopen?.({});
  activeSocket!.onmessage?.({ data: JSON.stringify({ channel: 'bbo', data: { coin: 'BTC', time: now, bbo: [{ px: '98500', sz: '1.2' }, { px: '98501', sz: '0.8' }] } }) });
  activeSocket!.onmessage?.({ data: JSON.stringify({ channel: 'bbo', data: { coin: 'para:UNITREE', time: now, bbo: [{ px: '42.0', sz: '10' }, { px: '42.2', sz: '12' }] } }) });
  activeSocket!.onmessage?.({ data: JSON.stringify({ channel: 'bbo', data: { coin: 'xyz:NVDA', time: now, bbo: [{ px: '180.0', sz: '5' }, { px: '180.1', sz: '5' }] } }) });

  assert.equal(hlStream.topAt(0, now)?.bid, 98500);
  assert.equal(paraStream.topAt(0, now)?.bid, 42.0);
  assert.equal(xyzStream.topAt(0, now)?.bid, 180.0);
  assert.equal(ioStream.topAt(0, now), null, '未收到 io:NVDA 帧时不得被主盘或 xyz/para 同序号市场串台污染');

  hub.close();
});

test('休市/隔夜 onlyIsolated 2.5x–3.0x 逐仓有效杠杆校验器（含浮亏放大真实杠杆、缺数 fail-closed 与 L084 reduceOnly 豁免）', () => {
  const christmasTs = nyLocalToUtcMs('2026-12-25', 11, 0); // 圣诞休市 -> weekend
  const overnightTs = nyLocalToUtcMs('2026-12-22', 22, 0); // 周二夜盘 -> overnight
  const normalRthTs = nyLocalToUtcMs('2026-12-22', 11, 0); // 周二盘中 -> rth

  // 1) 默认上限 3.0x：2.5x 与 3.0x 放行，3.2x 与 5.0x 拦截
  assert.equal(checkOffHoursIsolatedLeverage({ onlyIsolated: true, kind: 'equity', ts: christmasTs, leverage: 2.5 }).allowed, true);
  assert.equal(checkOffHoursIsolatedLeverage({ onlyIsolated: true, kind: 'equity', ts: christmasTs, leverage: 3.0 }).allowed, true);
  const blocked32 = checkOffHoursIsolatedLeverage({ onlyIsolated: true, kind: 'equity', ts: christmasTs, leverage: 3.2 });
  assert.equal(blocked32.allowed, false);
  assert.equal(blocked32.regime, 'weekend');
  assert.match(blocked32.reason ?? '', /3\.20x.*3\.00x/);

  // 2) 配置更严上限 2.5x：隔夜时段 2.5x 放行、2.75x 拦截
  assert.equal(
    checkOffHoursIsolatedLeverage({ onlyIsolated: true, kind: 'equity', ts: overnightTs, leverage: 2.5, maxOffHoursLeverage: 2.5 }).allowed,
    true,
  );
  const blocked275 = checkOffHoursIsolatedLeverage({
    onlyIsolated: true,
    kind: 'equity',
    ts: overnightTs,
    leverage: 2.75,
    maxOffHoursLeverage: 2.5,
  });
  assert.equal(blocked275.allowed, false);
  assert.equal(blocked275.regime, 'overnight');
  assert.match(blocked275.reason ?? '', /2\.75x.*2\.50x/);

  // 3) 按 notionalUsd / isolatedMarginUsd 核算真实有效杠杆（防御名义 2x 但浮亏侵蚀保证金后真实杠杆升至 3.5x）
  const eroded = checkOffHoursIsolatedLeverage({
    onlyIsolated: true,
    regime: 'weekend',
    leverage: 2.0,
    notionalUsd: 3500,
    isolatedMarginUsd: 1000,
  });
  assert.equal(eroded.allowed, false);
  assert.equal(eroded.effectiveLeverage, 3.5);

  // 4) 缺失杠杆读数或保证金耗尽时 fail-closed 拦截开仓
  assert.equal(checkOffHoursIsolatedLeverage({ onlyIsolated: true, regime: 'weekend', leverage: null }).allowed, false);
  assert.equal(checkOffHoursIsolatedLeverage({ onlyIsolated: true, regime: 'weekend', notionalUsd: 1000, isolatedMarginUsd: 0 }).allowed, false);

  // 5) 盘中 rth 或全仓合约（onlyIsolated: false）不施加休市 3x 限制
  assert.equal(checkOffHoursIsolatedLeverage({ onlyIsolated: true, kind: 'equity', ts: normalRthTs, leverage: 5 }).allowed, true);
  assert.equal(checkOffHoursIsolatedLeverage({ onlyIsolated: false, kind: 'equity', ts: christmasTs, leverage: 10 }).allowed, true);

  // 6) L084：reduceOnly 平仓/减险单在休市超高杠杆或保证金未知时 100% 豁免放行
  assert.equal(checkOffHoursIsolatedLeverage({ onlyIsolated: true, kind: 'equity', ts: christmasTs, leverage: 8, reduceOnly: true }).allowed, true);
  assert.equal(checkOffHoursIsolatedLeverage({ onlyIsolated: true, kind: 'equity', ts: christmasTs, leverage: null, reduceOnly: true }).allowed, true);
});

test('MarginGuardian 逐仓 liquidationPx 缓冲纯函数：多空公式、无强平价放行（L110）、<15% 告警、<10% 减险与 L228 迟滞', () => {
  // 多单：(markPx - liqPx) / markPx
  assert.deepEqual(
    computeIsolatedLiqBuffer({ side: 'long', markPx: 100, liqPx: 80 }),
    { side: 'long', bufferRatio: 0.2, bufferPct: 20, status: 'normal', noLiquidation: false, error: null },
  );
  assert.equal(computeIsolatedLiqBuffer({ side: 10, markPx: 100, liqPx: 87 }).status, 'warning'); // 13% < 15%
  assert.equal(computeIsolatedLiqBuffer({ side: 10, markPx: 100, liqPx: 91 }).status, 'triggered'); // 9% < 10%
  assert.equal(computeIsolatedLiqBuffer({ side: 10, markPx: 100, liqPx: 87, wasTriggered: true }).status, 'triggered', 'L228：已触发态在 13% (<15%) 维持 triggered');
  assert.equal(computeIsolatedLiqBuffer({ side: 10, markPx: 100, liqPx: 85, wasTriggered: true }).status, 'normal', 'L228：回到 >=15% 解除 triggered');

  // 空单：(liqPx - markPx) / markPx
  assert.equal(computeIsolatedLiqBuffer({ side: 'short', markPx: 100, liqPx: 120 }).status, 'normal'); // 20%
  const shortWarn = computeIsolatedLiqBuffer({ side: -5, markPx: 100, liqPx: 112.5 });
  assert.equal(shortWarn.status, 'warning');
  assert.equal(shortWarn.bufferPct, 12.5);
  const shortTrig = computeIsolatedLiqBuffer({ side: -5, markPx: 100, liqPx: 108 });
  assert.equal(shortTrig.status, 'triggered');
  assert.equal(shortTrig.bufferPct, 8);

  // L110：liqPx 为 null 或 0 代表无强平价，安全放行不误报失败
  const noLiq = computeIsolatedLiqBuffer({ side: 'long', markPx: 100, liqPx: null });
  assert.equal(noLiq.status, 'normal');
  assert.equal(noLiq.noLiquidation, true);
  assert.equal(computeIsolatedLiqBuffer({ side: 'short', markPx: 100, liqPx: 0 }).status, 'normal');

  // 异常缺失 markPx -> stale fail-closed
  assert.equal(computeIsolatedLiqBuffer({ side: 'long', markPx: null, liqPx: 85 }).status, 'stale');

  // 精确匹配逐仓告警标的的双腿切片（不误选同所其他健康标的）
  const pAapl = makeLivePos('p-aapl', 'lighter:AAPL|xyz:AAPL', 'lighter', 'xyz', 1500);
  const pNvdaSmall = makeLivePos('p-nvda-1', 'lighter:NVDA|xyz:NVDA', 'lighter', 'xyz', 300);
  const pNvdaBig = makeLivePos('p-nvda-2', 'lighter:NVDA|xyz:NVDA', 'lighter', 'xyz', 800);
  assert.equal(pickIsolatedGuardianUnwindClip([pAapl, pNvdaSmall, pNvdaBig], 'xyz', 'xyz:NVDA')?.id, 'p-nvda-2');
});

test('MarginGuardian 端到端逐仓强平巡检：<15% 告警、<10% 精确双腿 reduceOnly 减险、L228 重启/断源迟滞、L091 异步重读与 L084 有界重试', async t => {
  const dir = makeTempDir('rwa-iso-guardian-');
  const file = path.join(dir, 'vl.sqlite');
  let store = openVarLighterStore(file);
  t.after(() => { store.close(); removeTempDir(dir); });

  const cfg = readArbConfig({ enabled: true, guardianEnabled: true, guardianTriggerPct: 75, guardianRecoverPct: 65, guardianIntervalSec: 30 });
  let clock = T0;
  let xyzPositions: AccountPosition[] = [];
  let xyzError: string | null = null;
  let recheckHook: ((venue: LiveVenue) => Promise<void>) | undefined;
  let closeBehavior: 'succeed' | 'veto' | 'throw' = 'succeed';
  const closeCalls: { id: string; reason: string; at: number }[] = [];

  let livePositions: LivePosition[] = [
    makeLivePos('pos-aapl-healthy', 'lighter:AAPL|xyz:AAPL', 'lighter', 'xyz', 2000, clock),
    makeLivePos('pos-nvda-risk', 'lighter:NVDA|xyz:NVDA', 'lighter', 'xyz', 700, clock + 100),
    makeLivePos('pos-tsla-risk', 'lighter:TSLA|xyz:TSLA', 'lighter', 'xyz', 500, clock + 200),
  ];

  const makeSnap = (positions: AccountPosition[]): AccountSnapshot => ({
    // 故意保持全户总保证金占用率仅 20%（远低于 75% 全池触发线），验证纯逐仓 liquidationPx 缓冲巡检独立生效！
    collateral: 5000,
    available: 4000,
    equity: 5000,
    marginUsed: 1000,
    accountMode: 'unifiedAccount',
    positions,
  });

  const boot = () => createMarginGuardian({
    now: () => clock,
    store,
    maxAgeMs: 180_000,
    maxUnwindRetries: 3,
    activeVenues: () => ['lighter', 'entropy', 'xyz'],
    accounts: () => ({ lighter: { accountIndex: 1 }, entropy: { address: MAIN_ADDR } }),
    readAccount: venue => {
      if (venue === 'lighter') return { at: clock, snapshot: { collateral: 5000, available: 4500, equity: 5000, marginUsed: 500, positions: [] }, error: null };
      if (venue === 'entropy') return { at: clock, snapshot: makeSnap([]), error: null };
      return { at: clock, snapshot: xyzError ? null : makeSnap(xyzPositions), error: xyzError };
    },
    refreshAccounts: async () => {},
    recheckAccountBeforeUnwind: async venue => {
      if (recheckHook) await recheckHook(venue);
    },
    openPositions: () => livePositions,
    requestClosePosition: (id, reason, at) => {
      closeCalls.push({ id, reason, at });
      if (closeBehavior === 'veto') return false;
      if (closeBehavior === 'throw') throw new Error('order_gateway_busy');
      livePositions = livePositions.map(p => (p.id === id ? { ...p, state: 'closing', closeReason: 'margin_guardian' } : p));
      return true;
    },
  });

  let guardian = boot();

  // 1) 空单 xyz:NVDA 缓冲 12.5% (< 15% 但 >= 10%)：进入 warning 告警态，不拦新开仓、不发减险单
  xyzPositions = [
    { symbol: 'xyz:AAPL', size: 20, valueUsd: 2000, liquidationPrice: 60, marginMode: 'isolated' }, // 多单 mark=100, liq=60 -> 40% normal
    { symbol: 'xyz:NVDA', size: -7, valueUsd: 700, liquidationPrice: 112.5, marginMode: 'isolated' }, // 空单 mark=100, liq=112.5 -> 12.5% warning
  ];
  let view = await guardian.runCycle(cfg, new AbortController().signal);
  assert.equal(closeCalls.length, 0, '<15% 预警态不得提前触发减仓');
  assert.equal(guardian.blockReason(cfg, 'xyz'), null, '纯预警态不阻塞开仓');
  const xyzView1 = view.activeVenues.find(v => v.venue === 'xyz')!;
  assert.equal(xyzView1.status, 'warning');
  assert.equal(xyzView1.minLiqBufferPct, 12.5);
  assert.ok(guardian.alerts(cfg).some(a => a.text.includes('逐仓强平预警') && a.text.includes('xyz:NVDA')));
  assert.ok(view.recentEvents.some(e => e.kind === 'liq_warning' && e.symbol === 'xyz:NVDA'));

  // 2) 空单 xyz:NVDA 缓冲恶化至 8.0% (< 10%)：触发 triggered，拦 xyz 新开仓（reduceOnly 豁免 L084），且精确减 pos-nvda-risk（跳过更大的健康 AAPL！）
  clock += 30_000;
  xyzPositions = [
    { symbol: 'xyz:AAPL', size: 20, valueUsd: 2000, liquidationPrice: 60, marginMode: 'isolated' },
    { symbol: 'xyz:NVDA', size: -7, valueUsd: 700, liquidationPrice: 108, marginMode: 'isolated' }, // 8.0% < 10%
  ];
  view = await guardian.runCycle(cfg, new AbortController().signal);
  assert.equal(closeCalls.length, 1);
  assert.equal(closeCalls[0]!.id, 'pos-nvda-risk', '必须精确挑逐仓告急的 NVDA 双腿切片减险，而非更大但健康的 AAPL');
  assert.equal(closeCalls[0]!.reason, 'margin_guardian');
  assert.match(guardian.blockReason(cfg, 'xyz') ?? '', /逐仓强平守卫触发.*xyz:NVDA/);
  assert.equal(guardian.canSendOrder(cfg, 'xyz').allowed, false, '开仓单被拦截');
  assert.equal(guardian.canSendOrder(cfg, 'xyz', { reduceOnly: true }).allowed, true, 'L084：reduceOnly 减险单必须豁免放行');

  // 核验落盘键不含明文 0x 地址（L215）
  const savedIsoKeys = store.state<string[]>('guardianTriggeredIsolated') ?? [];
  assert.equal(savedIsoKeys.length, 1);
  assert.equal(savedIsoKeys[0]!.toLowerCase().includes(MAIN_ADDR.toLowerCase()), false, '落盘触发键不得暴露明文钱包地址');

  // 3) L228：模拟平完第一片后进程重启，且遇一次 xyz 拉取失败，随后恢复至 12.0%（仍 < 15% 恢复线）-> 必须保持 triggered 拦截！
  livePositions = livePositions.filter(p => p.id !== 'pos-nvda-risk');
  store.close();
  store = openVarLighterStore(file);
  guardian = boot();

  clock += 30_000;
  xyzError = 'HTTP 502';
  await guardian.runCycle(cfg, new AbortController().signal);
  assert.equal(closeCalls.length, 1, '快照拉取失败不得盲平仓');
  assert.ok(guardian.blockReason(cfg, 'xyz'), '失败期间保留保护拦截');

  clock += 30_000;
  xyzError = null;
  xyzPositions = [
    { symbol: 'xyz:NVDA', size: -3, valueUsd: 300, liquidationPrice: 112, marginMode: 'isolated' }, // 12.0% (< 15% 恢复线)
  ];
  view = await guardian.runCycle(cfg, new AbortController().signal);
  assert.ok(guardian.blockReason(cfg, 'xyz'), 'L228：重启并跨过一次失败后，12.0% (< 15% 恢复线) 仍须保持 triggered 迟滞拦截');

  // 缓冲回升至 16.0% (>= 15%) -> 解除拦截并清除落盘触发键
  clock += 30_000;
  xyzPositions = [
    { symbol: 'xyz:NVDA', size: -3, valueUsd: 300, liquidationPrice: 116, marginMode: 'isolated' }, // 16.0% >= 15%
  ];
  view = await guardian.runCycle(cfg, new AbortController().signal);
  assert.equal(guardian.blockReason(cfg, 'xyz'), null);
  assert.deepEqual(store.state<string[]>('guardianTriggeredIsolated'), []);

  // 4) L091：二次异步重读期间用户已手动追加逐仓保证金使缓冲升至 19.0% -> 必须采用重读后的最新现场，取消冗余减仓！
  clock += 30_000;
  xyzPositions = [
    { symbol: 'xyz:TSLA', size: 5, valueUsd: 500, liquidationPrice: 92, marginMode: 'isolated' }, // 多单 mark=100, liq=92 -> 8.0% < 10%
  ];
  recheckHook = async () => {
    // 模拟异步重读期间用户已补足逐仓保证金，强平价下移至 81（缓冲 19% >= 15%）
    xyzPositions = [
      { symbol: 'xyz:TSLA', size: 5, valueUsd: 500, liquidationPrice: 81, marginMode: 'isolated' },
    ];
  };
  await guardian.runCycle(cfg, new AbortController().signal);
  assert.equal(closeCalls.length, 1, 'L091：二次异步重读确认缓冲已恢复至 19% 时，严禁沿用旧现场误发减仓');
  assert.equal(guardian.blockReason(cfg, 'xyz'), null);
  recheckHook = undefined;

  // 5) L084 失败有界重试上限：pos-tsla-risk 连续 3 次本地否决（返回 false）后第 4 轮停止自动重试并转人工告警；人工 reset 后可恢复派发
  clock += 30_000;
  closeBehavior = 'veto';
  xyzPositions = [
    { symbol: 'xyz:TSLA', size: 5, valueUsd: 500, liquidationPrice: 93, marginMode: 'isolated' }, // 7.0% < 10%
  ];
  for (let i = 1; i <= 3; i++) {
    clock += 30_000;
    view = await guardian.runCycle(cfg, new AbortController().signal);
    assert.equal(closeCalls.length, 1 + i, `第 ${i} 次有界重试应正常尝试派发`);
  }
  assert.deepEqual(view.exhaustedUnwinds, ['pos-tsla-risk', 'iso_bucket:xyz:TSLA']);
  assert.ok(guardian.alerts(cfg).some(a => a.text.includes('减险转人工') && a.text.includes('pos-tsla-risk')));

  // 第 4、第 5 轮巡检：已达有界上限 3 次，不再无界重试调用 requestClosePosition，但继续拦截新开仓！
  clock += 30_000;
  await guardian.runCycle(cfg, new AbortController().signal);
  clock += 30_000;
  await guardian.runCycle(cfg, new AbortController().signal);
  assert.equal(closeCalls.length, 4, 'L084：达到 maxUnwindRetries=3 后必须停止无界重试');
  assert.ok(guardian.blockReason(cfg, 'xyz'), '转人工期间必须继续 fail-closed 拦截新开仓');

  // 人工核对复位后，下一轮恢复成功派发双腿 reduceOnly 减险
  guardian.resetUnwindRetries();
  closeBehavior = 'succeed';
  clock += 30_000;
  await guardian.runCycle(cfg, new AbortController().signal);
  assert.equal(closeCalls.length, 5);
  assert.equal(closeCalls[4]!.id, 'pos-tsla-risk');
});

test('R3 Track-B [P0-1]：double-maker、maker 与手动配对三处入口全链路拦截 SP500↔SPX 与市值/每股 1:1 裸配', async t => {
  const dir = makeTempDir('rwa-unit-guard-');
  const store = openVarLighterStore(path.join(dir, 'vl.sqlite'));
  let engineRef: ReturnType<typeof createVarLighterEngine> | null = null;
  t.after(() => {
    engineRef?.close();
    try { store.close(); } catch { /* engineRef.close() 已关库 */ }
    removeTempDir(dir);
  });

  // 1) double-maker 入口硬拦截 SP500↔SPX、io:ANTH↔ANT (ratio=1)，并拦截非 closeOnly 下 >5% 跨资产实时价差
  let sentCount = 0;
  const dummyTrader: VenueTrader = {
    async placeAlo() { sentCount++; return { kind: 'resting', oid: 1, note: 'ok' }; },
    async cancelByCloid() { return { kind: 'canceled', note: 'ok' }; },
    async queryOrderStatus(o) {
      return { kind: 'order', status: 'open', working: true, terminalCanceled: false, filledQty: 0, origQty: o.qty, oid: 1, placeChainAt: T0, statusChainAt: T0, note: 'open' };
    },
    async place(o) { sentCount++; return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok' }; },
    async resolve(o) { return { kind: 'done', filledQty: 0, avgPrice: o.limit, note: 'ok' }; },
  };
  const dm = createDoubleMakerEngine({ hlTrader: dummyTrader, lighterTrader: dummyTrader, now: () => T0 });
  await assert.rejects(
    () => dm.stepPair(
      {
        pairKey: 'xyz:SP500|lighter:SPX',
        symbol: 'SP500',
        hlVenue: 'xyz',
        lighterVenue: 'lighter',
        hlMarket: mkSpec('xyz', 'SP500', 6050, { coin: 'xyz:SP500' }),
        lighterMarket: mkSpec('lighter', 'SPX', 0.30),
      },
      { equityUsd: 20_000, quotes: { 'xyz:SP500|lighter:SPX': { hl: { bid: 6049, ask: 6051, at: T0 }, lighter: { bid: 0.30, ask: 0.31, at: T0 } } } },
    ),
    DoubleMakerConfigError,
  );
  await assert.rejects(
    () => dm.stepPair(
      {
        pairKey: 'entropy:ANTH|lighter:ANT',
        symbol: 'ANTH',
        hlVenue: 'entropy',
        lighterVenue: 'lighter',
        hlMarket: mkSpec('entropy', 'ANTH', 2770, { coin: 'io:ANTH' }),
        lighterMarket: mkSpec('lighter', 'ANT', 157),
        ratio: 1,
      },
      { equityUsd: 20_000, quotes: { 'entropy:ANTH|lighter:ANT': { hl: { bid: 2769, ask: 2771, at: T0 }, lighter: { bid: 156, ask: 158, at: T0 } } } },
    ),
    DoubleMakerConfigError,
  );
  // 同名合约但实时中间价偏离 > 5%（IDENTITY_MAX_GAP_BPS = 500 bps）时非 closeOnly 必须 0 发单
  const wideGapState = await dm.stepPair(
    {
      pairKey: 'xyz:NVDA|lighter:NVDA',
      symbol: 'NVDA',
      hlVenue: 'xyz',
      lighterVenue: 'lighter',
      hlMarket: mkSpec('xyz', 'NVDA', 140, { coin: 'xyz:NVDA' }),
      lighterMarket: mkSpec('lighter', 'NVDA', 140),
    },
    { equityUsd: 20_000, quotes: { 'xyz:NVDA|lighter:NVDA': { hl: { bid: 200, ask: 201, at: T0 }, lighter: { bid: 130, ask: 131, at: T0 } } } },
  );
  assert.equal(wideGapState.phase, 'idle');
  assert.equal(sentCount, 0, '超过 IDENTITY_MAX_GAP_BPS 的异构报价严禁发双挂单');

  // 2) maker-types 与 maker-engine 入口硬拦截 SP500↔SPX 与市值/每股 1:1 裸配（即使数值价格偶然落入 5% 内）
  assert.equal(parseMakerPairKey('lighter:SPX|xyz:SP500'), null);
  assert.equal(parseMakerPairKey('lighter:ANT|entropy:ANTH'), null);
  assert.equal(parseMakerPairKey('rh:OPENAI|entropy:OAI'), null);
  assert.throws(() => parseMakerConfig({
    ...DEFAULT_MAKER_CONFIG,
    pairs: { 'lighter:SPX|xyz:SP500': { ...DEFAULT_MAKER_PAIR, enabled: true } },
  }), /配对键无效/);

  const maker = createMakerEngine({
    store,
    now: () => T0,
    monoNow: () => T0,
    log: () => {},
    getVenueMarkets: v => v === 'rh'
      ? [mkSpec('rh', 'OPENAI', 300)]
      : v === 'entropy'
        ? [mkSpec('entropy', 'OAI', 302, { coin: 'io:OAI' })]
        : [],
    getVenueMarket: (v, s) => v === 'rh' && s === 'OPENAI'
      ? mkSpec('rh', 'OPENAI', 300)
      : v === 'entropy' && s === 'OAI'
        ? mkSpec('entropy', 'OAI', 302, { coin: 'io:OAI' })
        : undefined,
    getStream: () => null,
    isDepthSubscribed: () => false,
    isDepthSlotFull: () => false,
    streamsRunning: () => false,
    // 即使外部快照含价格偶然接近 300 vs 302 (<1%) 的 io:OAI ↔ rh:OPENAI，也必须被口径护栏剔除
    pairsSnapshot: () => [
      customPairInfo({ a: { venue: 'rh', symbol: 'OPENAI' }, b: { venue: 'entropy', symbol: 'OAI' }, ratio: 1, kind: 'private', note: '' }, mkSpec('rh', 'OPENAI', 300), mkSpec('entropy', 'OAI', 302, { coin: 'io:OAI' })),
    ],
    feeSnapshot: () => null,
    fallbackEntropyFeeBps: () => 0,
    hedgeVenueFeeBps: () => 0,
    binanceFeed: { top: () => null, isSubscribed: () => false, matchMakerSymbol: () => null, status: () => ({ catalogAt: null, catalogOkAt: null, catalogError: null, connected: false, lastMessageAt: null, reconnects: 0, lastError: null, targetCount: 0, subscribedCount: 0 }) as never },
    onConfigOrStateChanged: () => {},
  });
  try {
    maker.rebuildCandidates();
    assert.deepEqual(maker.view({ touch: false }).candidates.map(c => c.pairKey), [], '市值口径与每股口径即使价格接近也绝不进入 Maker 候选池');
  } finally {
    maker.close();
  }

  // 3) readCustomPair 与 engine.views.settings / pairMode / arbConfig 硬拦截 SP500↔SPX 及 1:1 裸配启用
  assert.throws(() => readCustomPair({ a: { venue: 'xyz', symbol: 'SP500' }, b: { venue: 'lighter', symbol: 'SPX' }, ratio: 1 }), /SP500.*SPX/);
  assert.throws(() => readCustomPair({ a: { venue: 'xyz', symbol: 'SP500' }, b: { venue: 'lighter', symbol: 'SPX' }, ratio: 0.00005 }), /SP500.*SPX/);
  engineRef = createVarLighterEngine({
    store,
    now: () => T0,
    monoNow: () => T0,
    log: () => {},
    quoter: { quote: async () => ({ bid: 1, ask: 1, t: T0 }) } as never,
    fetchImpl: async () => Response.json({ listings: [] }),
  });
  assert.throws(
    () => engineRef!.views.settings({ revision: 0, pairs: [{ a: { venue: 'xyz', symbol: 'SP500' }, b: { venue: 'lighter', symbol: 'SPX' } }] }),
    /SP500.*SPX/,
  );
  assert.throws(
    () => engineRef!.views.settings({ revision: 0, symbols: { 'entropy:ANTH|lighter:ANT': { enabled: true } } }),
    /两边规格不同/,
  );
  assert.throws(
    () => engineRef!.views.pairMode({ symbol: 'entropy:ANTH|lighter:ANT', mode: 'normal' }),
    /十亿美元市值口径/,
  );
  assert.throws(
    () => engineRef!.views.arbConfig({ enabled: true, pairs: ['entropy:ANTH|lighter:ANT'] }),
    /十亿美元市值口径/,
  );
});
