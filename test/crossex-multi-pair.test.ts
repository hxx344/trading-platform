import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { nyseMarketCloseInfo } from '../src/market/nyse-calendar.ts';
import { createCatalog, filterCatalogRows } from '../src/crossex/catalog.ts';
import { batchPositions } from '../src/crossex/batch-positions.ts';
import { withPositionEvidence } from './crossex-positions-fixture.ts';
import { createBookStream } from '../src/crossex/books.ts';
import { createClient, OrderEvidence, OrderRejected } from '../src/crossex/client.ts';
import { executePairBatch, MAX_GENERIC_REPAIR_SLICES, reconcileGenericPending, repairGenericResidual } from '../src/crossex/generic-exec.ts';
import { autoResumeAt, runAutoResume } from '../src/crossex/auto-resume.ts';
import { HL_MAX_NOTIONAL } from '../src/crossex/limit-orders.ts';
import { computeLegATargetQty, computePairPricing } from '../src/crossex/pair-pricing.ts';
import { PAIR_PRESETS, isLegacyExecution, isLegacyKoruPair, ownedQtyFor, pairKey, residualInfoForPair, setOwnedSymbol } from '../src/crossex/pair.ts';
import { parsePlan } from '../src/crossex/guards.ts';
import { markRestart, verifyResolveConflict } from '../src/crossex/execution.ts';
import { usesMarketHedge } from '../src/crossex/types.ts';
import {
  DEFAULT_REBALANCE_CONFIG,
  computeRebalanceMetrics,
  computeSafeTierCapUsd,
  emptyRebalanceState,
  executeRebalance,
  isDueAutoRebalance,
  parseRebalanceConfig,
  resolvePendingRebalance,
} from '../src/crossex/rebalance.ts';
import { openLedger, flat } from '../src/crossex/ledger.ts';
import { privateReads, watchEvidence } from '../src/crossex/evidence.ts';
import { openCrossEx } from '../src/crossex/service.ts';
import { D } from '../src/crossex/guards.ts';
import type { Market, Quote, Rule } from '../src/crossex/market.ts';
import type { Account, CrossExClient, Intent, Order, PairConfig, Plan } from '../src/crossex/types.ts';

// 手工构造已核仓的批次时，连同当时实仓的两腿身份一起落盘。
async function seedPositions(book: ReturnType<typeof openLedger>, account: Promise<Account>) {
  const verified = await account;
  book.update(s => {
    const j = s.job!, batch = j.genericRepair!;
    batch.positions = batchPositions(verified, j, batch.batch, s.bindingVersion);
  });
}

function ruleOf(opts: Partial<Rule> = {}): Rule {
  return {
    step: '0.1',
    tick: '0.01',
    min: '0.1',
    minNotional: '5',
    maxLimit: '10000',
    maxMarket: '5000',
    defaultLeverage: '10',
    supportRpi: true,
    supportCross: true,
    tiers: [
      { min: '0', max: '100000', leverage: '20', maintenance: '0.02', deduction: '0' },
      { min: '100000', max: '500000', leverage: '10', maintenance: '0.05', deduction: '3000' },
    ],
    ...opts,
  };
}

function quoteOf(venue: Quote['venue'], symbol: string, mark: string, now: number, rule: Rule = ruleOf()): Quote {
  const m = Number(mark);
  const bid = (m - 0.01).toFixed(2);
  const ask = (m + 0.01).toFixed(2);
  return {
    venue,
    symbol,
    quoteCoin: symbol.split('_').at(-1),
    at: now,
    bids: [[bid, '5000'], [(m - 0.02).toFixed(2), '5000']],
    asks: [[ask, '5000'], [(m + 0.02).toFixed(2), '5000']],
    bid,
    ask,
    mark,
    markAt: now,
    funding: '0.0001',
    nextFunding: now + 3600_000,
    rule,
    ruleAt: now,
    capacity: null,
    capacityAt: now,
    capacityError: null,
    error: null,
  };
}

function accountOf(now: number, extra: Partial<Account> = {}): Account {
  return {
    uid: '1001',
    at: now,
    equity: '500000',
    initialMargin: '10000',
    maintenanceMargin: '2000',
    available: '400000',
    leverage: { GATE: '20', BINANCE: '20', OKX: '12' },
    positions: { GATE: '0', BINANCE: '0', OKX: '0' },
    positionsBySymbol: {},
    leverageBySymbol: {
      BINANCE_FUTURE_KORU_USDT: '20',
      GATE_FUTURE_EWY_USDT: '20',
      DERIBIT_FUTURE_EWY_USDC: '20',
      HYPERLIQUID_FUTURE_EWY_USDC: '20',
    },
    assetPrices: { USDT: '1', USDC: '1.0002' },
    assetCoins: ['USDT', 'USDC'],
    openOrders: [],
    risks: {},
    openBlocked: null,
    positionVersion: 'pv-1',
    ...extra,
  };
}

test('条件退出拒绝 LIGHTER 或 ASTER 任一腿的连续负资金费条件，保留价差、收益和手动平仓', () => {
  for (const venue of ['LIGHTER', 'ASTER']) for (const inverse of [true, false]) {
    const a = {venue, symbol: venue + '_FUTURE_ETH_' + (venue === 'LIGHTER' ? 'USDC' : 'USDT'), side: 'LONG'};
    const b = {venue: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', side: 'SHORT'};
    const pair = {id: 'custom', ratio: '1', ratioMode: 'qty', legA: inverse ? b : a, legB: inverse ? a : b};
    const raw = {action: 'close', mode: 'maker', pair, short: 'BINANCE', qty: '5', slice: '5', intervalSec: 10,
      spreadBps: '-50', slippageBps: '5', capital: '10000', gateLeverage: '5', shortLeverage: '5',
      legALeverage: '5', legBLeverage: '5', feeBps: '5', dividend: '0'};
    const exit = {days: 3, closeSpreadBps: '1', netProfitUsd: '2'};
    assert.equal(parsePlan(raw).exit, undefined);
    assert.deepEqual(parsePlan({...raw, exit}).exit, exit);
    assert.throws(() => parsePlan({...raw, exit: {...exit, negativePeriods: 2}}), /缺少可核实的资金费结算周期/);
  }
});

test('CrossEx PEPE 双向按基础币配平，盘口价差、费用和双向 Maker 保护价使用一致单位', async t => {
  const bn = 'BINANCE_FUTURE_1000PEPE_USDT', ok = 'OKX_FUTURE_PEPE_USDT';
  let clock = 1797759445000;
  const account = accountOf(clock, { leverageBySymbol: { [bn]: '5', [ok]: '5' } });
  function quote(isBn: boolean): Quote {
    const mark = isBn ? '0.01' : '0.0000101';
    const bid = isBn ? '0.0099999' : '0.0000101', ask = isBn ? '0.01' : '0.0000101001';
    const step = isBn ? '1' : '1000000';
    const rule = ruleOf({ step, min: step, tick: isBn ? '0.0000001' : '0.0000000001', maxLimit: '1000000000', maxMarket: '1000000000' });
    const size = isBn ? '5000' : '5000000';
    return { ...quoteOf(isBn ? 'BINANCE' : 'OKX', isBn ? bn : ok, mark, clock, rule), bid, ask, bids: [[bid, size]], asks: [[ask, size]] };
  }
  for (const forward of [true, false]) {
    const qty = forward ? '2000' : '2000000', other = forward ? '2000000' : '2000';
    const pair: PairConfig = {
      id: 'spread', ratioMode: 'qty', ratio: forward ? '1000' : '0.001',
      legA: { venue: forward ? 'BINANCE' : 'OKX', symbol: forward ? bn : ok, side: 'LONG' },
      legB: { venue: forward ? 'OKX' : 'BINANCE', symbol: forward ? ok : bn, side: 'SHORT' },
    };
    const plan = parsePlan({ action: 'open', mode: 'fok', pair, short: forward ? 'OKX' : 'BINANCE', qty, slice: qty, intervalSec: 60,
      spreadBps: '-150', slippageBps: '20', capital: '100000', gateLeverage: '5', shortLeverage: '5',
      legALeverage: '5', legBLeverage: '5', feeBps: '5', dividend: '0' });
    const market = { gate: quote(forward), short: quote(!forward) };
    const price = (change: Partial<Plan> = {}) => computePairPricing(market, { ...plan, ...change }, account, {}, clock);
    const p = price();
    assert.deepEqual(p.errors, []);
    assert.deepEqual([p.next, p.nextB, p.step], [qty, other, forward ? '1000' : '1000000']);
    assert.equal(Number((forward ? p.open : p.close)?.spreadBps), 100);
    assert.equal(Number((forward ? p.open : p.close)?.gross), 0.2);
    assert.equal(Number((forward ? p.open : p.close)?.fee), 0.0201);
    assert.match(price({ qty: forward ? '2100' : '2000100' }).errors.join(), /整数倍/);
    assert.ok(price({ spreadBps: '101' }).waitForSpread);
    assert.ok(computePairPricing({ ...market, gate: { ...market.gate, symbol: 'BINANCE_FUTURE_BTC_USDT' } }, plan, account, {}, clock).errors.length);
    const held = { [pair.legA.symbol]: qty, [pair.legB.symbol]: '-' + other };
    const closed = computePairPricing(market, { ...plan, action: 'close' }, { ...account, positionsBySymbol: held }, held, clock);
    assert.deepEqual(closed.errors, []);
    assert.deepEqual([closed.next, closed.nextB], [qty, other]);
    for (const makerLeg of ['A', 'B'] as const) {
      const maker = price({ mode: 'maker', makerLeg, spreadBps: '120' });
      assert.deepEqual(maker.errors, []);
      const limit = new D(makerLeg === 'A' ? maker.gateLimit! : maker.shortLimit!);
      const ref = new D((makerLeg === 'A') === forward ? '0.01' : '0.00001');
      assert.ok(limit.div(ref).minus(1).abs().lt('0.04'), limit.toFixed());
      assert.ok(new D(maker.worstBps!).gte(120));
    }
    assert.throws(() => parsePlan({ ...plan, pair: { ...pair, ratio: '1000', legB: { ...pair.legB, symbol: 'OKX_FUTURE_ETH_USDT', venue: 'OKX' } } }));
    const capped = computePairPricing({ ...market, gate: { ...market.gate, rule: { ...market.gate.rule!, maxLimit: '1' } } },
      plan, account, {}, clock);
    assert.match(capped.errors.join(), /超过限价上限/);
    assert.ok(new D(forward ? capped.gateLimit! : capped.shortLimit!).gt('0.009'), '超限返回仍使用 Binance 原始报价单位');
    const wrong = { ...pair, id: 'custom', ratio: forward ? '0.001' : '1' };
    assert.throws(() => parsePlan({ ...plan, pair: wrong }), /PEPE/);
    assert.match(price({ pair: wrong }).errors.join(), /PEPE/);
    assert.equal(parsePlan({ ...plan, action: 'close', pair: wrong }).action, 'close');
    const drift = computeRebalanceMetrics({ pair: wrong, owned: { GATE: '0', BINANCE: '0', OKX: '0' },
      ownedBySymbol: held, account, market, config: DEFAULT_REBALANCE_CONFIG, now: clock });
    assert.match(drift.blockedReason ?? '', /PEPE/);
    assert.equal(drift.orderQty, null);
    // 价格均以每枚 PEPE 对比。两腿各自都打到最差限价时，仍须达到门槛。
    for (const opening of [true, false]) {
      const spreadBps = opening === forward ? '100' : '-100';
      const priced = opening ? price({ spreadBps }) : computePairPricing(market, { ...plan, action: 'close', spreadBps },
        { ...account, positionsBySymbol: held }, held, clock);
      assert.deepEqual(priced.errors, []);
      const a = new D(priced.gateLimit!).div(forward ? 1000 : 1), b = new D(priced.shortLimit!).div(forward ? 1 : 1000);
      const worst = (opening ? b.div(a) : a.div(b)).minus(1).times(10000);
      assert.ok(worst.gte(spreadBps) && worst.minus(priced.worstBps!).abs().lt('0.00000001'));
    }
    if (forward) {
      const shallow = { ...market, short: { ...market.short, bids: [['0.0000101', '1000000'], ['0.00001009', '1000000']] } } as Market;
      const blocked = computePairPricing(shallow, { ...plan, spreadBps: '94' }, account, {}, clock);
      assert.ok(blocked.waitForSpread && Number(blocked.open?.spreadBps) > 94 && Number(blocked.worstBps) < 94);
    }
    for (const scenario of ['A', 'B', 'marketA', 'marketB', 'moved', 'mismatch'] as const) {
      const marketHedge = scenario.startsWith('market');
      const makerLeg = scenario.endsWith('B') ? 'B' : 'A';
      const fok = scenario === 'moved' || scenario === 'mismatch';
      const dir = mkdtempSync(join(tmpdir(), 'cx-pepe-'));
      let book = openLedger(dir, () => {}, undefined, () => clock);
      t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
      const orders = new Map<string, Order>(), positions: Record<string, string> = { [bn]: '0', [ok]: '0' };
      book.update(s => {
        s.binding = { uid: account.uid, fingerprint: 'fp' };
        s.activePair = pair;
        s.job = { id: 'job-pepe', plan: fok ? { ...plan, qty: new D(qty).mul(2).toFixed(), spreadBps: forward ? '100' : '-100' }
          : parsePlan({ ...plan, mode: 'maker', makerLeg, ...(marketHedge && { hedgeOrderType: 'market' }) }), status: 'running', message: '',
          ...(fok ? { autoResume: { attempts: 0, until: clock + 86_400_000, generic: true as const } } : {}),
          done: '0', batches: 0, nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock, pending: null, lastOrders: [] };
      });
      let normal = false;
      const read = async () => {
        const short = quote(!forward);
        if (fok && orders.size && !normal) {
          if (scenario === 'mismatch') short.symbol = 'BINANCE_FUTURE_BTC_USDT';
          else {
            short.bid = forward ? '0.00001009' : '0.009999';
            short.bids = [[short.bid, '5000000']];
          }
        }
        return { gate: quote(forward), short };
      };
      const runtime = (): Parameters<typeof executePairBatch>[0] => ({
        book, market: { read, readPair: read }, checkL205BeforeOpen: () => () => {},
        client: guard => ({
          async account() { return withPositionEvidence({ ...account, at: clock, positionsBySymbol: { ...positions } }); },
          async history() { return { orders: [], trades: [] }; },
          async place(intent) {
            assert.equal(book.state.job?.pending?.text, intent.text);
            guard!();
            const id = String(orders.size + 1);
            const filled = fok ? intent.qty : intent.symbol === bn ? '1000' : '1000000';
            const average = intent.orderType === 'MARKET' ? quote(intent.symbol === bn).mark : intent.price;
            orders.set(intent.text, { ...intent, id, at: clock, filled, average, terminal: true, status: filled === intent.qty ? 'FILLED' : 'CANCELLED' });
            positions[intent.symbol!] = new D(positions[intent.symbol!]!).add(intent.side === 'BUY' ? filled : '-' + filled).toFixed();
            return id;
          },
          async lookup(intent) { return orders.get(intent.text) ?? null; },
          async proveMissing() {}, async setLeverage() {},
        }),
        now: () => clock, pause: async ms => { clock += ms; }, stopping: () => false, reads: privateReads(book),
        async cancelMaker() { assert.fail('替身首单已终态'); },
      });
      await executePairBatch(runtime());
      if (fok) {
        assert.equal(orders.size, 1, book.state.job!.message);
        assert.equal(book.state.job!.status, 'review');
        assert.match(book.state.job!.message, scenario === 'moved' ? /深度不足/ : /盘口或合约不可用/);
        if (scenario === 'mismatch') continue;
        assert.equal(book.state.job!.genericRepair?.hedged, '0');
        await assert.rejects(repairGenericResidual(runtime(), () => {}, false, 3), /深度不足/);
        // 原号核对已确认部分对冲后重启，只补足剩余量，零头不向上凑整。
        const credit = (v: string) => book.update(s => {
          s.job!.genericRepair!.hedged = v;
          setOwnedSymbol(s, pair.legB.symbol, positions[pair.legB.symbol] = '-' + v);
        });
        normal = true;
        credit('0.5');
        await seedPositions(book, runtime().client().account());
        await assert.rejects(repairGenericResidual(runtime(), () => {}, false, 3), /数量规则不符/);
        assert.equal(orders.size, 1);
        credit(new D(other).div(2).toFixed());
        book.close();
        book = openLedger(dir, () => {}, undefined, () => clock);
        assert.equal(await repairGenericResidual(runtime(), () => {}, false, 3), 'hedged');
        assert.deepEqual([...orders.values()].map(o => [o.symbol, o.qty]), [[pair.legA.symbol, qty], [pair.legB.symbol, new D(other).div(2).toFixed()]]);
        assert.equal(positions[pair.legB.symbol], '-' + other);
        continue;
      }
      const half = (v: string) => new D(v).div(2).toFixed();
      assert.deepEqual([...orders.values()].map(o => [o.symbol, o.qty]), makerLeg === 'A'
        ? [[pair.legA.symbol, qty], [pair.legB.symbol, half(other)]] : [[pair.legB.symbol, other], [pair.legA.symbol, half(qty)]], book.state.job!.message);
      assert.equal(book.state.job!.done, half(qty));
      const hedge = [...orders.values()][1];
      assert.equal(hedge.tif, 'IOC');
      assert.equal(hedge.orderType ?? 'LIMIT', marketHedge ? 'MARKET' : 'LIMIT');
      assert.equal(hedge.price === '', marketHedge);
    }
  }
});

test('nyse-calendar 精确处理夏令时、2026-12-24 半日市 13:00 ET 与圣诞节休市', () => {
  const summer = nyseMarketCloseInfo(Date.parse('2026-07-01T18:00:00Z')); // 14:00 EDT
  assert.equal(summer.nyDate, '2026-07-01');
  assert.equal(summer.isTradingDay, true);
  assert.equal(summer.isEarlyClose, false);
  assert.equal(summer.closeUtcMs, Date.parse('2026-07-01T20:00:00Z'));

  const earlyClose = nyseMarketCloseInfo(Date.parse('2026-12-24T17:00:00Z')); // 12:00 EST
  assert.equal(earlyClose.nyDate, '2026-12-24');
  assert.equal(earlyClose.isTradingDay, true);
  assert.equal(earlyClose.isEarlyClose, true);
  assert.equal(earlyClose.closeUtcMs, Date.parse('2026-12-24T18:00:00Z'));

  const holiday = nyseMarketCloseInfo(Date.parse('2026-12-25T16:00:00Z'));
  assert.equal(holiday.isTradingDay, false);
  assert.equal(holiday.closeUtcMs, null);
  assert.equal(holiday.nextCloseUtcMs, Date.parse('2026-12-28T21:00:00Z'));
});

test('catalog 保留原五所与扩展行情，过滤不支持的报价币、保留逐仓标识并全仓优先排序，支持缓存与过期回退', async () => {
  const sample = [
    { symbol: 'HYPERLIQUID_FUTURE_EWY_USDC', exchange_type: 'HYPERLIQUID', business_type: 'FUTURE', tag: 'xyz', state: 'live', delist_time: '0', support_cross: 'false', support_rpi: 'false', lot_size: '0.001', tick_size: '0.01', min_size: '0.001', min_notional: '10', max_limit_size: '1000', max_market_size: '500', default_leverage: '20' },
    { symbol: 'GATE_FUTURE_EWY_USDT', exchange_type: 'GATE', business_type: 'FUTURE', state: 'live', delist_time: '0', support_cross: 'true', support_rpi: 'true', lot_size: '0.1', tick_size: '0.01', min_size: '0.1', min_notional: '5', max_limit_size: '50000', max_market_size: '10000', default_leverage: '25' },
    { symbol: 'BYBIT_FUTURE_EWY_USDC', exchange_type: 'BYBIT', business_type: 'FUTURE', state: 'live', delist_time: '0', support_cross: 'true', support_rpi: 'false', lot_size: '0.1', tick_size: '0.01', min_size: '0.1', min_notional: '5', max_limit_size: '5000', max_market_size: '2000', default_leverage: '20' },
    { symbol: 'DERIBIT_FUTURE_EWY_USDC', exchange_type: 'DERIBIT', business_type: 'FUTURE', state: 'live', delist_time: '0', support_cross: 'true', support_rpi: 'false', lot_size: '0.1', tick_size: '0.01', min_size: '0.1', min_notional: '10', max_limit_size: '5000', max_market_size: '2000', default_leverage: '20' },
    { symbol: 'LIGHTER_FUTURE_EWY_USDT', exchange_type: 'LIGHTER', business_type: 'FUTURE', state: 'live', delist_time: '0', support_cross: 'true', support_rpi: 'false', lot_size: '0.1', tick_size: '0.01', min_size: '0.1', min_notional: '5', max_limit_size: '5000', max_market_size: '2000', default_leverage: '20' },
    { symbol: 'BITGET_FUTURE_EWY_USDT', exchange_type: 'BITGET', business_type: 'FUTURE', state: 'live', delist_time: '0', support_cross: 'true', support_rpi: 'false', lot_size: '0.1', tick_size: '0.01', min_size: '0.1', min_notional: '5', max_limit_size: '5000', max_market_size: '2000', default_leverage: '20' },
    { symbol: 'GATE_FUTURE_OLD_USDT', exchange_type: 'GATE', business_type: 'FUTURE', state: 'live', delist_time: '12345', support_cross: 'true', support_rpi: 'false', lot_size: '0.1', tick_size: '0.01', min_size: '0.1', min_notional: '5', max_limit_size: '5000', max_market_size: '2000', default_leverage: '20' },
  ];
  const filtered = filterCatalogRows(sample);
  assert.deepEqual(filtered.map(i => i.symbol), [
    'BYBIT_FUTURE_EWY_USDC',
    'DERIBIT_FUTURE_EWY_USDC',
    'GATE_FUTURE_EWY_USDT',
    'HYPERLIQUID_FUTURE_EWY_USDC',
  ]);
  assert.equal(filtered[0].supportCross, true);
  assert.equal(filtered[3].supportCross, false);
  assert.equal(filtered[3].tag, 'xyz');
  assert.equal(filterCatalogRows([{ ...sample[0], tag: '' }])[0]?.tag, '');
  assert.equal(filterCatalogRows([{ ...sample[0], tag: '', max_limit_size: null }])[0]?.maxLimit, null);
  for (const max_limit_size of [undefined, '', {}, 'Infinity', '1e3', '0', '-1']) {
    assert.deepEqual(filterCatalogRows([{ ...sample[0], tag: '', max_limit_size }]), []);
  }

  let calls = 0;
  let fail = false;
  const catalog = createCatalog(async () => {
    calls++;
    if (fail) throw new Error('network down');
    return new Response(JSON.stringify(sample), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const first = await catalog.search({ q: 'EWY' });
  assert.equal(first.stale, false);
  assert.equal(first.items.length, 4);
  const cached = await catalog.search({ q: 'GATE' });
  assert.equal(calls, 1);
  assert.equal(cached.items.length, 1);

  fail = true;
  const staleRes = await catalog.search({ q: 'EWY', refresh: true });
  assert.equal(staleRes.stale, true);
  assert.equal(staleRes.items.length, 4);
});

test('预设组合均不含逐仓 HL 或纯行情交易所，且 1:3 名义定价对缺失 USDC 汇率开仓 fail-closed', () => {
  assert.equal(PAIR_PRESETS.some(p => p.legA.venue === 'HYPERLIQUID' || p.legB.venue === 'HYPERLIQUID'), false);
  assert.equal(PAIR_PRESETS.some(p => p.legA.venue === 'DERIBIT' || p.legB.venue === 'DERIBIT'), false);
  const usdcPair: PairConfig = {
    id: 'bn-koru-bybit-ewy-3x',
    label: 'BN KORU 空 + Bybit EWY 多（1:3）',
    legA: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SHORT' },
    legB: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_EWY_USDC', side: 'LONG' },
    ratioMode: 'notional',
    ratio: '3',
  };
  assert.equal(isLegacyKoruPair(usdcPair), false);

  const now = 1_797_690_000_000;
  const market: Market = {
    gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', now),
    short: quoteOf('BYBIT', 'BYBIT_FUTURE_EWY_USDC', '50', now),
  };
  const plan: Plan = {
    mode: 'fok',
    action: 'open',
    short: 'BINANCE',
    pair: usdcPair,
    qty: '10',
    slice: '10',
    intervalSec: 60,
    spreadBps: '0',
    slippageBps: '15',
    capital: '100000',
    gateLeverage: '20',
    shortLeverage: '20',
    legALeverage: '20',
    legBLeverage: '20',
    feeBps: '5',
    dividend: '0',
  };
  const noFx = computePairPricing(market, plan, accountOf(now, { assetPrices: { USDT: '1' } }), {}, now);
  assert.ok(noFx.errors.some(e => e.includes('USDC')));

  const withFx = computePairPricing(market, plan, accountOf(now, { assetPrices: { USDT: '1', USDC: '1' } }), {}, now);
  assert.deepEqual(withFx.errors, []);
  assert.equal(withFx.next, '10');
});

test('Gate / Bybit 在意图落盘后跨过有效期，首腿不发，对冲腿按重读证据单独判断', async t => {
  const pair: PairConfig = {
    id: 'gate-bybit-btw',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_BTW_USDT', side: 'LONG' },
    legB: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_BTW_USDT', side: 'SHORT' },
    ratioMode: 'qty', ratio: '1',
  };
  const a = pair.legA.symbol, b = pair.legB.symbol;
  for (const expiry of ['first', 'hedge', 'fresh-hedge', 'first-spec', 'hedge-spec'] as const) {
    const blockFirst = expiry === 'first' || expiry === 'first-spec';
    const blockHedge = expiry === 'hedge' || expiry === 'hedge-spec';
    let changed: string | undefined;
    const dir = mkdtempSync(join(tmpdir(), 'cx-btw-expiry-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let clock = 1797759445000, checks = 0;
    const orders = new Map<string, Order>();
    const positions = { [a]: '0', [b]: '0' };
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = pair;
      s.job = {
        id: 'job-btw', plan: {
          mode: 'fok', action: 'open', short: 'BINANCE', pair, qty: '10', slice: '10', intervalSec: 60,
          spreadBps: '0', slippageBps: '20', capital: '100000', gateLeverage: '5', shortLeverage: '2',
          legALeverage: '5', legBLeverage: '2', feeBps: '5', dividend: '0',
        },
        status: 'running', message: '', done: '0', batches: 0, nextAt: clock, createdAt: clock,
        validUntil: clock + 86_400_000, updatedAt: clock, pending: null, lastOrders: [],
      };
    });
    const read = async () => {
      const gate = quoteOf('GATE', a, '100', clock), short = quoteOf('BYBIT', b, '102', clock);
      if (!orders.size) { gate.at -= 5999; short.at -= 5000; }
      else if (expiry === 'hedge') short.at -= 5999;
      return { gate, short };
    };
    await executePairBatch({
      book, market: { read, readPair: read, isBookCurrent: q => !changed || q.symbol !== changed },
      client: guard => ({
        async account() { return accountOf(clock, { positionsBySymbol: { ...positions }, leverageBySymbol: { [a]: '5', [b]: '2' } }); },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          assert.equal(book.state.job?.pending?.text, intent.text);
          if (expiry === 'first' || intent.symbol === b) clock++;
          if (expiry === 'first-spec' || (expiry === 'hedge-spec' && intent.symbol === b)) changed = intent.symbol;
          checks++;
          try { guard!(); } catch (err) {
            assert.match((err as Error).message, intent.symbol === a ? /首腿发送条件失效/ : /对冲前行情或账户已过期/);
            throw new OrderRejected('CrossEx 发送前检查未通过，请求未发出');
          }
          const id = String(orders.size + 1);
          orders.set(intent.text, { ...intent, id, at: clock, filled: intent.qty, average: intent.price, terminal: true, status: 'FILLED' });
          positions[intent.symbol!] = intent.side === 'BUY' ? intent.qty : '-' + intent.qty;
          return id;
        },
        async lookup(intent) { return orders.get(intent.text) ?? null; },
        async proveMissing() {},
        async setLeverage() {},
      }),
      now: () => clock, pause: async ms => { clock += ms; }, stopping: () => false, reads: privateReads(book),
      async cancelMaker() { assert.fail('双 FOK 不走 Maker 撤单'); },
    });
    const job = book.state.job!;
    assert.equal(checks, blockFirst ? 1 : 2, job.message);
    assert.equal(orders.size, blockFirst ? 0 : blockHedge ? 1 : 2);
    assert.equal(job.pending, null);
    assert.equal(book.state.pendingAt, null);
    assert.equal(job.status, blockFirst ? 'paused' : blockHedge ? 'review' : 'completed', job.message);
    assert.equal(book.state.inBatch, blockHedge);
    assert.equal(ownedQtyFor(book.state, a), blockFirst ? '0' : '10');
    assert.equal(ownedQtyFor(book.state, b), expiry === 'fresh-hedge' ? '-10' : '0');
  }
});

test('#281 通用 Maker / RPI 以挂单时价差准入，成交后按最新盘口减险，IOC 不足保留残腿', async t => {
  const pair: PairConfig = {
    id: 'btc', ratioMode: 'qty', ratio: '1',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_BTC_USDT', side: 'LONG' },
    legB: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_BTC_USDT', side: 'SHORT' },
  };
  const a = pair.legA.symbol, b = pair.legB.symbol;
  for (const makerLeg of ['A', 'B'] as const) for (const scenario of ['full', 'stop', 'residual']) {
    const dir = mkdtempSync(join(tmpdir(), 'cx-spread-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    const mode = scenario === 'stop' ? 'rpi' : 'maker';
    let clock = 1797759445000;
    const orders = new Map<string, Order>(), positions = { [a]: '0', [b]: '0' };
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = pair;
      s.job = {
        id: 'job-spread', plan: {
          mode, makerLeg, action: 'open', short: 'BINANCE', pair, qty: '10', slice: '10', intervalSec: 60,
          spreadBps: '50', slippageBps: '10', capital: '100000', gateLeverage: '5', shortLeverage: '2',
          legALeverage: '5', legBLeverage: '2', feeBps: '5', dividend: '0',
        },
        status: 'running', message: '', done: '0', batches: 0, nextAt: clock, createdAt: clock,
        validUntil: clock + 86_400_000, updatedAt: clock, pending: null, lastOrders: [],
      };
    });
    const read = async () => ({
      gate: quoteOf('GATE', a, orders.size && makerLeg === 'B' ? '104.99' : '100.01', clock),
      short: quoteOf('BYBIT', b, orders.size && makerLeg === 'A' ? '95.01' : '100.99', clock),
    });
    await executePairBatch({
      book, market: { read, readPair: read },
      client: guard => ({
        async account() { return accountOf(clock, { positionsBySymbol: { ...positions }, leverageBySymbol: { [a]: '5', [b]: '2' } }); },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          assert.equal(book.state.job?.pending?.text, intent.text);
          guard!();
          const id = String(orders.size + 1), first = orders.size === 0;
          const filled = first && scenario === 'stop' ? '4' : !first && scenario === 'residual' ? '3' : intent.qty;
          const average = first ? intent.price : makerLeg === 'A' ? '95' : '105';
          orders.set(intent.text, { ...intent, id, at: clock, filled, average, terminal: true, status: filled === intent.qty ? 'FILLED' : 'CANCELLED' });
          positions[intent.symbol!] = intent.side === 'BUY' ? filled : '-' + filled;
          if (first && scenario === 'stop') book.update(s => { s.job!.stopRequested = true; });
          return id;
        },
        async lookup(intent) { return orders.get(intent.text) ?? null; },
        async proveMissing() {}, async setLeverage() {},
      }),
      now: () => clock, pause: async ms => { clock += ms; }, stopping: () => false, reads: privateReads(book),
      async cancelMaker() { assert.fail('替身首单已终态'); },
    });
    const job = book.state.job!, [maker, hedge] = [...orders.values()];
    assert.equal(orders.size, 2, job.message);
    assert.deepEqual([maker.tif, maker.price], [mode === 'maker' ? 'POC' : 'RPI', makerLeg === 'A' ? '100' : '101']);
    assert.deepEqual([hedge.tif, hedge.qty, hedge.price], ['IOC', maker.filled, makerLeg === 'A' ? '94.91' : '105.1']);
    assert.deepEqual(job.lastOrders.map(o => o.average), [hedge.average, maker.average]);
    assert.equal(job.status, scenario === 'stop' ? 'stopped' : scenario === 'residual' ? 'review' : 'completed', job.message);
    assert.equal(job.nextAt, null);
    assert.equal(ownedQtyFor(book.state, a), makerLeg === 'A' ? maker.filled : hedge.filled);
    assert.equal(ownedQtyFor(book.state, b), '-' + (makerLeg === 'B' ? maker.filled : hedge.filled));
  }
});

test('generic-exec 双 FOK、Maker 挂单撤单等待与未知结果不盲重发（保留 beforeSend guard）', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-multi-'));
  const book = openLedger(dir, () => {});
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });

  let now = Date.parse('2026-12-19T14:00:00Z');
  const pair: PairConfig = PAIR_PRESETS.find(p => p.id === 'bn-koru-gate-ewy-3x')!;
  const placed: Intent[] = [];
  const orders = new Map<string, Order>();
  const positions: Record<string, string> = { BINANCE_FUTURE_KORU_USDT: '0', GATE_FUTURE_EWY_USDT: '0' };
  let mode: 'fill' | 'unknown' | 'resting-cancel' = 'fill';
  let cancelCount = 0;

  book.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp' };
    s.activePair = pair;
    s.job = {
      id: 'job-1',
      plan: {
        mode: 'fok', action: 'open', short: 'BINANCE', pair, qty: '10', slice: '10', intervalSec: 60,
        spreadBps: '0', slippageBps: '20', capital: '100000', gateLeverage: '20', shortLeverage: '20',
        legALeverage: '20', legBLeverage: '20', feeBps: '5', dividend: '0',
      },
      status: 'running', message: '', done: '0', batches: 0, nextAt: now, createdAt: now, validUntil: now + 86_400_000, updatedAt: now,
      pending: null, lastOrders: [],
    };
  });

  const makeClient = (guard?: () => void): CrossExClient => ({
    async account() {
      return accountOf(now, {
        positions: { GATE: '0', BINANCE: positions.BINANCE_FUTURE_KORU_USDT ?? '0', OKX: '0' },
        positionsBySymbol: { ...positions },
      });
    },
    async history() { return { orders: [], trades: [] }; },
    async place(intent) {
      if (!guard) throw new Error('missing guard');
      guard();
      placed.push(intent);
      const id = `ord-${placed.length}`;
      if (mode === 'unknown') {
        orders.set(intent.text, { ...intent, id, at: now, terminal: false, filled: '0', average: null, status: 'OPEN' });
        throw new Error('socket timeout');
      }
      if (mode === 'resting-cancel' && placed.length === 1) {
        orders.set(intent.text, { ...intent, id, at: now, terminal: false, filled: '0', average: null, status: 'OPEN' });
        return id;
      }
      const order: Order = { ...intent, id, at: now, terminal: true, filled: intent.qty, average: intent.price, status: 'FILLED' };
      orders.set(intent.text, order);
      const delta = intent.side === 'BUY' ? new D(intent.qty) : new D(intent.qty).neg();
      positions[intent.symbol!] = new D(positions[intent.symbol!] ?? '0').plus(delta).toFixed();
      return id;
    },
    async cancel(intent) {
      cancelCount++;
      const cur = orders.get(intent.text);
      if (cur && !cur.terminal) {
        const partial = '4';
        const delta = cur.side === 'BUY' ? new D(partial) : new D(partial).neg();
        positions[cur.symbol!] = new D(positions[cur.symbol!] ?? '0').plus(delta).toFixed();
        orders.set(intent.text, { ...cur, terminal: true, filled: partial, average: cur.price, status: 'CANCELLED' });
      }
    },
    async lookup(intent) { return orders.get(intent.text) ?? null; },
    async proveMissing() {},
    async setLeverage() {},
  });

  const market = {
    async read() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', now), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', now) }; },
    async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', now), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', now) }; },
  };
  const runtime = {
    book,
    market,
    client: makeClient,
    now: () => now,
    pause: async (ms: number) => { now += ms; },
    stopping: () => false,
    reads: privateReads(book),
    prepareMaker: async () => undefined,
    cancelMaker: async (intent: Intent, orderId: string) => {
      await makeClient().cancel!(intent, orderId);
    },
  };

  // 1. 双 FOK：腿A 空 10 KORU 按限价保护价 99.79 成交（$997.90），腿B 多 3× 名义 / $50 向下取 0.1 = 59.8 EWY
  await executePairBatch(runtime);
  assert.equal(placed.length, 2);
  assert.match(placed[0].text, /^cx-f-/);
  assert.match(placed[1].text, /^cx-h-/);
  assert.equal(placed[0].side, 'SELL');
  assert.equal(placed[0].qty, '10');
  assert.equal(placed[1].side, 'BUY');
  assert.equal(placed[1].qty, '59.8');
  assert.equal(book.state.job?.status, 'completed', book.state.job?.message);
  assert.equal(ownedQtyFor(book.state, 'BINANCE_FUTURE_KORU_USDT'), '-10');
  assert.equal(ownedQtyFor(book.state, 'GATE_FUTURE_EWY_USDT'), '59.8');

  // 2. Unknown 场景：绝不盲重发，保留 review 与 pending
  placed.length = 0;
  orders.clear();
  positions.BINANCE_FUTURE_KORU_USDT = '0';
  positions.GATE_FUTURE_EWY_USDT = '0';
  mode = 'unknown';
  book.update(s => {
    s.owned = flat();
    s.ownedBySymbol = {};
    s.job!.status = 'running';
    s.job!.done = '0';
    s.job!.pending = null;
    s.inBatch = false;
  });
  await executePairBatch(runtime);
  assert.equal(placed.length, 1);
  assert.equal(book.state.job?.status, 'review');
  assert.ok(book.state.job?.pending);

  // 3. Maker 挂单 -> TTL 到期自动撤单 -> 按部分成交 4 股对冲腿B 24 股
  placed.length = 0;
  orders.clear();
  cancelCount = 0;
  positions.BINANCE_FUTURE_KORU_USDT = '0';
  positions.GATE_FUTURE_EWY_USDT = '0';
  mode = 'resting-cancel';
  book.update(s => {
    s.owned = flat();
    s.ownedBySymbol = {};
    s.inBatch = false;
    s.job!.plan.mode = 'maker';
    s.job!.status = 'running';
    s.job!.done = '0';
    s.job!.pending = null;
  });
  await executePairBatch(runtime);
  assert.equal(cancelCount, 1);
  assert.equal(placed.length, 2);
  assert.match(placed[0].text, /^cx-m-/);
  assert.match(placed[1].text, /^cx-i-/);
  assert.equal(placed[1].qty, '24');
});

test('rebalance 计算安全封顶、trim_anchor、cx-reb- 未知结果锁与半日市收盘幂等', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-reb-'));
  const book = openLedger(dir, () => {});
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });

  const tiers = [
    { min: '0', max: '10000', leverage: '20', maintenance: '0.02', deduction: '0' },
    { min: '10000', max: '50000', leverage: '10', maintenance: '0.05', deduction: '300' },
  ];
  assert.equal(computeSafeTierCapUsd(tiers, '20')?.toFixed(), '9800');
  assert.equal(computeSafeTierCapUsd(tiers, '20', '15')?.toFixed(), '0');

  const pair: PairConfig = PAIR_PRESETS.find(p => p.id === 'bn-koru-gate-ewy-3x')!;
  const now = Date.parse('2026-12-24T17:50:00Z'); // 半日市收盘前 10 分钟（窗口 15..2 分钟内）
  const mkt: Market = {
    gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', now, ruleOf({ tiers })),
    short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', now, ruleOf({ tiers })),
  };
  // 腿A 30 股 = $3000，目标腿B = $9000（安全上限 $9800），当前腿B 120 股 = $6000（需补 $3000）
  const capMetrics = computeRebalanceMetrics({
    pair,
    owned: { GATE: '0', BINANCE: '-30', OKX: '0' },
    ownedBySymbol: { BINANCE_FUTURE_KORU_USDT: '-30', GATE_FUTURE_EWY_USDT: '120' },
    account: accountOf(now, { positions: { GATE: '0', BINANCE: '-30', OKX: '0' }, positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '-30', GATE_FUTURE_EWY_USDT: '120' } }),
    market: mkt,
    config: { ...DEFAULT_REBALANCE_CONFIG, enabled: true, mode: 'close', minDriftPct: 2, minDeltaUsd: 100, tierGuard: 'cap' },
    now,
  });
  assert.equal(capMetrics.inCloseWindow, true);
  assert.equal(capMetrics.isEarlyClose, true);
  assert.equal(capMetrics.needsRebalance, true);
  assert.equal(capMetrics.action, 'add');
  assert.equal(capMetrics.targetSymbol, 'GATE_FUTURE_EWY_USDT');
  assert.equal(capMetrics.reduceOnly, false);

  // 腿A 40 股 = $4000，目标腿B = $12000 > 上限 $9800，当前腿B 已达上限 196 股 = $9800（余量 0）
  const trimMetrics = computeRebalanceMetrics({
    pair,
    owned: { GATE: '0', BINANCE: '-40', OKX: '0' },
    ownedBySymbol: { BINANCE_FUTURE_KORU_USDT: '-40', GATE_FUTURE_EWY_USDT: '196' },
    account: accountOf(now, { positions: { GATE: '0', BINANCE: '-40', OKX: '0' }, positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '-40', GATE_FUTURE_EWY_USDT: '196' } }),
    market: mkt,
    config: parseRebalanceConfig({ enabled: true, tierGuard: 'trim_anchor', minDriftPct: 2, minDeltaUsd: 100 }),
    now,
  });
  assert.equal(trimMetrics.cappedByRisk, true);
  assert.equal(trimMetrics.action, 'trim_anchor');
  assert.equal(trimMetrics.targetSymbol, 'BINANCE_FUTURE_KORU_USDT');
  assert.equal(trimMetrics.reduceOnly, true);

  const rebState = emptyRebalanceState();
  rebState.config = { ...DEFAULT_REBALANCE_CONFIG, enabled: true, mode: 'close' };
  assert.equal(isDueAutoRebalance(rebState, capMetrics, now), true);
  rebState.lastAutoNyDate = '2026-12-24';
  assert.equal(isDueAutoRebalance(rebState, capMetrics, now), false);

  // 执行未知结果测试：cx-reb- 保持 pending，只按原号 lookup 结清
  book.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp' };
    s.activePair = pair;
    setOwnedSymbol(s, 'BINANCE_FUTURE_KORU_USDT', '-30');
    setOwnedSymbol(s, 'GATE_FUTURE_EWY_USDT', '120');
    s.rebalance = rebState;
  });
  const livePos: Record<string, string> = { BINANCE_FUTURE_KORU_USDT: '-30', GATE_FUTURE_EWY_USDT: '120' };
  let lookupOrder: Order | null = null;
  let placeCount = 0;
  const runtime = {
    book,
    market: { async read() { return mkt; }, async readPair() { return mkt; } },
    client: (guard?: () => void): CrossExClient => ({
      async account() { return accountOf(now, { positions: { GATE: '0', BINANCE: '-30', OKX: '0' }, positionsBySymbol: { ...livePos } }); },
      async history() { return { orders: [], trades: [] }; },
      async place(intent) {
        if (!guard) throw new Error('missing guard');
        guard();
        placeCount++;
        assert.match(intent.text, /^cx-reb-/);
        lookupOrder = { ...intent, id: '90001', at: now, terminal: false, filled: '0', average: null, status: 'OPEN' };
        throw new Error('timeout');
      },
      async lookup() { return lookupOrder; },
      async proveMissing() {},
      async setLeverage() {},
    }),
    now: () => now,
    pause: async () => {},
    stopping: () => false,
    reads: privateReads(book),
    prepareMaker: async () => undefined,
    cancelMaker: async () => {},
  };
  await assert.rejects(executeRebalance(runtime, pair, { auto: true }), /未确认/);
  assert.equal(placeCount, 1);
  assert.ok(book.state.rebalance?.pending);
  assert.equal(book.state.inBatch, true);

  // 终态核清
  lookupOrder = { ...lookupOrder!, terminal: true, filled: lookupOrder!.qty, average: '50', status: 'FILLED' };
  livePos.GATE_FUTURE_EWY_USDT = new D(livePos.GATE_FUTURE_EWY_USDT).plus(lookupOrder.filled).toFixed();
  await resolvePendingRebalance(runtime);
  assert.equal(book.state.rebalance?.pending, null);
  assert.equal(book.state.inBatch, false);
  assert.equal(book.state.rebalance?.lastAutoNyDate, '2026-12-24');

  // 明确拒绝不应留下 pending
  await assert.rejects(
    executeRebalance({
      ...runtime,
      client: () => ({
        async account() { return accountOf(now, { positionsBySymbol: { ...livePos } }); },
        async history() { return { orders: [], trades: [] }; },
        async place() { throw new OrderRejected('拒单'); },
        async lookup() { throw new OrderEvidence(false); },
        async proveMissing() {},
        async setLeverage() {},
      }),
    }, pair, { auto: false }),
  );
  assert.equal(book.state.rebalance?.pending, null);
});

test('存量 GATE +785.8 / BINANCE -785.8 账本无缝兼容并保留原归属与 l205 多标的上报', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-legacy-compat-'));
  const ledger = openLedger(dir, () => {});
  ledger.update(s => {
    s.binding = { uid: '42', fingerprint: 'legacy-fp' };
    s.owned = { GATE: '785.8', BINANCE: '-785.8', OKX: '0' };
  });
  ledger.close();

  const now = Date.now();
  const service = openCrossEx({
    dir,
    assertWriter: () => {},
    now: () => now,
    pause: async () => {},
    holdLocks: async () => ({ release: () => {} }),
    market: {
      async read(short) {
        return {
          gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '10', now),
          short: quoteOf(short, `${short}_FUTURE_KORU_USDT`, '10', now),
        };
      },
    },
    clientFactory: () => ({
      async account() {
        return accountOf(now, {
          uid: '42',
          positions: { GATE: '785.8', BINANCE: '-785.8', OKX: '0' },
          positionsBySymbol: { GATE_FUTURE_KORU_USDT: '785.8', BINANCE_FUTURE_KORU_USDT: '-785.8' },
        });
      },
      async history() { return { orders: [], trades: [] }; },
      async place() { throw new Error('unused'); },
      async lookup() { return null; },
      async proveMissing() {},
      async setLeverage() {},
    }),
  });
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });

  const readonly = service.readonlyState();
  assert.deepEqual(readonly.owned, { GATE: '785.8', BINANCE: '-785.8', OKX: '0' });
  assert.equal(readonly.ownedBySymbol?.GATE_FUTURE_KORU_USDT, '785.8');
  assert.equal(readonly.ownedBySymbol?.BINANCE_FUTURE_KORU_USDT, '-785.8');

  const claims = service.l205Claims();
  assert.equal(claims.symbol, 'KORUUSDT');
  assert.ok(claims.symbols?.includes('KORUUSDT'));
});

test('R3 审查回归：openBlocked 严禁 add、调仓与 legB 盘口/规则过期阻断、同所双腿不串账、急停抢占与独立 reconcile-rebalance', async t => {
  const now = Date.parse('2026-12-24T17:50:00Z');
  const pair: PairConfig = PAIR_PRESETS.find(p => p.id === 'bn-koru-gate-ewy-3x')!;
  const freshMkt: Market = {
    gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', now),
    short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', now),
  };

  // [P0-1] openBlocked + trim_anchor 绝不能发 add
  const blockedTrim = computeRebalanceMetrics({
    pair,
    owned: { GATE: '0', BINANCE: '-30', OKX: '0' },
    ownedBySymbol: { BINANCE_FUTURE_KORU_USDT: '-30', GATE_FUTURE_EWY_USDT: '120' },
    account: accountOf(now, {
      openBlocked: '维持保证金率不高于 100%，禁止开仓',
      positions: { GATE: '0', BINANCE: '-30', OKX: '0' },
      positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '-30', GATE_FUTURE_EWY_USDT: '120' },
    }),
    market: freshMkt,
    config: { ...DEFAULT_REBALANCE_CONFIG, enabled: true, tierGuard: 'trim_anchor', minDriftPct: 2, minDeltaUsd: 50 },
    now,
  });
  assert.notEqual(blockedTrim.action, 'add');
  assert.equal(blockedTrim.reduceOnly, true);
  assert.equal(blockedTrim.action, 'trim_anchor');

  // [P0-3] 盘口 at 过期 / 规则 ruleAt 过期 / 加仓 capacityAt 过期均应阻断
  const staleBook = computeRebalanceMetrics({
    pair,
    owned: { GATE: '0', BINANCE: '-30', OKX: '0' },
    ownedBySymbol: { BINANCE_FUTURE_KORU_USDT: '-30', GATE_FUTURE_EWY_USDT: '120' },
    account: accountOf(now, {
      positions: { GATE: '0', BINANCE: '-30', OKX: '0' },
      positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '-30', GATE_FUTURE_EWY_USDT: '120' },
    }),
    market: { gate: freshMkt.gate, short: { ...freshMkt.short, at: now - 7000 } },
    config: { ...DEFAULT_REBALANCE_CONFIG, enabled: true, minDriftPct: 2, minDeltaUsd: 50 },
    now,
  });
  assert.equal(staleBook.ready, false);
  assert.equal(staleBook.orderQty, null);

  const staleCap = computeRebalanceMetrics({
    pair,
    owned: { GATE: '0', BINANCE: '-30', OKX: '0' },
    ownedBySymbol: { BINANCE_FUTURE_KORU_USDT: '-30', GATE_FUTURE_EWY_USDT: '120' },
    account: accountOf(now, {
      positions: { GATE: '0', BINANCE: '-30', OKX: '0' },
      positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '-30', GATE_FUTURE_EWY_USDT: '120' },
    }),
    market: { gate: freshMkt.gate, short: { ...freshMkt.short, capacityAt: now - 7000 } },
    config: { ...DEFAULT_REBALANCE_CONFIG, enabled: true, minDriftPct: 2, minDeltaUsd: 50 },
    now,
  });
  assert.equal(staleCap.ready, false);
  assert.match(staleCap.blockedReason ?? '', /容量/);

  // [P0-4] 同交易所自定义组合（legA = BN EWY, legB = BN KORU）不串腿记账
  const sameVenuePair: PairConfig = {
    id: 'bn-ewy-bn-koru',
    legA: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_EWY_USDT', side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SHORT' },
    ratioMode: 'notional',
    ratio: '1',
  };
  const dir = mkdtempSync(join(tmpdir(), 'cx-r3-fix-'));
  const book = openLedger(dir, () => {});
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
  book.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp' };
    s.activePair = sameVenuePair;
    s.job = {
      id: 'job-same-venue',
      plan: {
        mode: 'fok', action: 'open', short: 'BINANCE', pair: sameVenuePair, qty: '10', slice: '10', intervalSec: 60,
        spreadBps: '0', slippageBps: '20', capital: '100000', gateLeverage: '15', shortLeverage: '20',
        legALeverage: '15', legBLeverage: '20', feeBps: '5', dividend: '0',
      },
      status: 'running', message: '', done: '0', batches: 0, nextAt: now, createdAt: now, validUntil: now + 86_400_000, updatedAt: now,
      pending: null, lastOrders: [],
    };
  });
  const svOrders = new Map<string, Order>();
  const svPos: Record<string, string> = { BINANCE_FUTURE_EWY_USDT: '0', BINANCE_FUTURE_KORU_USDT: '0' };
  const svMkt: Market = {
    gate: quoteOf('BINANCE', 'BINANCE_FUTURE_EWY_USDT', '50', now),
    short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', now),
  };
  let placeSeq = 0;
  await executePairBatch({
    book,
    market: { async read() { return svMkt; }, async readPair() { return svMkt; } },
    client: (guard?: () => void) => ({
      async account() {
        return accountOf(now, {
          positions: { GATE: '0', BINANCE: svPos.BINANCE_FUTURE_KORU_USDT, OKX: '0' },
          positionsBySymbol: { ...svPos },
          leverageBySymbol: { BINANCE_FUTURE_EWY_USDT: '15', BINANCE_FUTURE_KORU_USDT: '20' },
        });
      },
      async history() { return { orders: [], trades: [] }; },
      async place(intent) {
        guard?.();
        const id = `sv-${++placeSeq}`;
        // 模拟 parseOrder 对 legacy KORU 省略 symbol
        const ord: Order = { ...intent, ...(intent.symbol === 'BINANCE_FUTURE_KORU_USDT' ? { symbol: undefined } : {}), id, at: now, terminal: true, filled: intent.qty, average: intent.price, status: 'FILLED' };
        svOrders.set(intent.text, ord);
        svPos[intent.symbol!] = new D(svPos[intent.symbol!] ?? '0').plus(intent.side === 'BUY' ? intent.qty : new D(intent.qty).neg()).toFixed();
        return id;
      },
      async lookup(intent) { return svOrders.get(intent.text) ?? null; },
      async proveMissing() {},
      async setLeverage() {},
    }),
    now: () => now,
    pause: async () => {},
    stopping: () => false,
    reads: privateReads(book),
    prepareMaker: async () => undefined,
    cancelMaker: async () => {},
  });
  assert.equal(ownedQtyFor(book.state, 'BINANCE_FUTURE_EWY_USDT'), '10');
  assert.equal(new D(ownedQtyFor(book.state, 'BINANCE_FUTURE_KORU_USDT')).lt(0), true);

  // [P0-2] legB 过期规则/容量阻断
  const staleBDir = mkdtempSync(join(tmpdir(), 'cx-r3-staleB-'));
  const staleBBook = openLedger(staleBDir, () => {});
  t.after(() => { staleBBook.close(); rmSync(staleBDir, { recursive: true, force: true }); });
  staleBBook.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp' };
    s.activePair = pair;
    s.job = {
      id: 'job-stale-b',
      plan: {
        mode: 'fok', action: 'open', short: 'BINANCE', pair, qty: '10', slice: '10', intervalSec: 60,
        spreadBps: '0', slippageBps: '20', capital: '100000', gateLeverage: '20', shortLeverage: '20',
        legALeverage: '20', legBLeverage: '20', feeBps: '5', dividend: '0',
      },
      status: 'running', message: '', done: '0', batches: 0, nextAt: now, createdAt: now, validUntil: now + 86_400_000, updatedAt: now,
      pending: null, lastOrders: [],
    };
  });
  let readCount = 0;
  let bPlaced = 0;
  const staleBOrders = new Map<string, Order>();
  await executePairBatch({
    book: staleBBook,
    market: {
      async read() { return freshMkt; },
      async readPair() {
        readCount++;
        return readCount === 1 ? freshMkt : { gate: freshMkt.gate, short: { ...freshMkt.short, at: now - 8000 } };
      },
    },
    client: (guard?: () => void) => ({
      async account() { return accountOf(now, { positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '0', GATE_FUTURE_EWY_USDT: '0' } }); },
      async history() { return { orders: [], trades: [] }; },
      async place(intent) {
        guard?.();
        if (intent.venue === 'GATE') bPlaced++;
        const ord: Order = { ...intent, id: `sb-${readCount}`, at: now, terminal: true, filled: intent.qty, average: intent.price, status: 'FILLED' };
        staleBOrders.set(intent.text, ord);
        return ord.id;
      },
      async lookup(intent) { return staleBOrders.get(intent.text) ?? null; },
      async proveMissing() {},
      async setLeverage() {},
    }),
    now: () => now,
    pause: async () => {},
    stopping: () => false,
    reads: privateReads(staleBBook),
    prepareMaker: async () => undefined,
    cancelMaker: async () => {},
  });
  assert.equal(bPlaced, 0);
  assert.equal(staleBBook.state.job?.status, 'review');

  // [P1-4] rebalance assertCanSend 拦截
  const rebDir = mkdtempSync(join(tmpdir(), 'cx-r3-fence-'));
  const rebBook = openLedger(rebDir, () => {});
  t.after(() => { rebBook.close(); rmSync(rebDir, { recursive: true, force: true }); });
  rebBook.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp' };
    s.activePair = pair;
    setOwnedSymbol(s, 'BINANCE_FUTURE_KORU_USDT', '-30');
    setOwnedSymbol(s, 'GATE_FUTURE_EWY_USDT', '120');
  });
  let fencedPlaced = 0;
  await assert.rejects(executeRebalance({
    book: rebBook,
    market: { async read() { return freshMkt; }, async readPair() { return freshMkt; } },
    client: () => ({
      async account() { return accountOf(now, { positions: { GATE: '0', BINANCE: '-30', OKX: '0' }, positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '-30', GATE_FUTURE_EWY_USDT: '120' } }); },
      async history() { return { orders: [], trades: [] }; },
      async place() { fencedPlaced++; return 'nope'; },
      async lookup() { return null; },
      async proveMissing() {},
      async setLeverage() {},
    }),
    now: () => now,
    pause: async () => {},
    stopping: () => false,
    reads: privateReads(rebBook),
    prepareMaker: async () => undefined,
    cancelMaker: async () => {},
  }, pair, {
    assertCanSend: () => { throw new Error('killFence preempted'); },
  }), /killFence/);
  assert.equal(fencedPlaced, 0);
  assert.equal(rebBook.state.rebalance?.pending ?? null, null);
});

test('R3 增量复审回归：setup 通配符不向 readLeverage 传 * 且首片拒单不触发 onDispatched', async t => {
  // 1. [P0] createClient(..., () => ['*']).account() 查询真实具体合约杠杆，并拦下非 legacy 持仓
  const seenUrls: string[] = [];
  const client = createClient(
    { key: 'test-key-0123456789', secret: 'test-secret-0123456789' },
    async (input) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes('open_orders')) return Response.json([]);
      if (url.includes('positions/leverage')) {
        return Response.json({
          GATE_FUTURE_KORU_USDT: '25',
          BINANCE_FUTURE_KORU_USDT: '20',
          OKX_FUTURE_KORU_USDT: '12',
        });
      }
      if (url.includes('/positions')) {
        return Response.json([
          { user_id: '42', symbol: 'HYPERLIQUID_FUTURE_EWY_USDC', exchange_type: 'HYPERLIQUID', business_type: 'FUTURE', margin_mode: 'ISOLATED', position_side: 'LONG', position_qty: '5', leverage: '10', update_time: String(Date.now()) },
        ]);
      }
      if (url.includes('/accounts')) {
        return Response.json({
          user_id: '42', position_mode: 'SINGLE', account_mode: 'CROSS_EXCHANGE', exchange_type: 'CROSSEX',
          margin_balance: '10000', available_margin: '9000', initial_margin: '500', maintenance_margin: '100',
          initial_margin_rate: '20', maintenance_margin_rate: '100',
        });
      }
      return Response.json({});
    },
    () => {},
    undefined,
    undefined,
    () => ['*'],
  );
  const acc = await client.account();
  assert.ok(seenUrls.some(u => u.includes('positions/leverage?symbols=GATE_FUTURE_KORU_USDT')));
  assert.equal(seenUrls.some(u => u.includes('symbols=*')), false);
  assert.equal(acc.positionsBySymbol?.HYPERLIQUID_FUTURE_EWY_USDC, '5');

  // 2. [P1] 首片 OrderRejected 时 onDispatched 不被调用
  const dir = mkdtempSync(join(tmpdir(), 'cx-r3-rej-'));
  const book = openLedger(dir, () => {});
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
  const now = Date.parse('2026-12-24T17:50:00Z');
  const pair: PairConfig = PAIR_PRESETS.find(p => p.id === 'bn-koru-gate-ewy-3x')!;
  const freshMkt: Market = {
    gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', now),
    short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', now),
  };
  book.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp' };
    s.activePair = pair;
    setOwnedSymbol(s, 'BINANCE_FUTURE_KORU_USDT', '-30');
    setOwnedSymbol(s, 'GATE_FUTURE_EWY_USDT', '120');
  });
  let dispatched = false;
  await assert.rejects(executeRebalance({
    book,
    market: { async read() { return freshMkt; }, async readPair() { return freshMkt; } },
    client: () => ({
      async account() { return accountOf(now, { positions: { GATE: '0', BINANCE: '-30', OKX: '0' }, positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '-30', GATE_FUTURE_EWY_USDT: '120' } }); },
      async history() { return { orders: [], trades: [] }; },
      async place() { throw new OrderRejected('拒单'); },
      async lookup() { return null; },
      async proveMissing() {},
      async setLeverage() {},
    }),
    now: () => now,
    pause: async () => {},
    stopping: () => false,
    reads: privateReads(book),
    prepareMaker: async () => undefined,
    cancelMaker: async () => {},
  }, pair, {
    onDispatched: () => { dispatched = true; },
  }), /拒单/);
  assert.equal(dispatched, false);
  assert.equal(book.state.rebalance?.pending ?? null, null);
  assert.equal(book.state.rebalance?.lastResult?.status, 'failed');
});

test('通用双腿盘口与杠杆回归：pricing.nextB、Gate 对冲腿订阅 RPI、切新组合查询实时杠杆', async t => {
  const pair: PairConfig = PAIR_PRESETS.find(p => p.id === 'bn-koru-gate-ewy-3x')!;
  const now = Date.parse('2026-12-20T00:00:00Z');
  // 1. computePairPricing 返回折算后的 nextB
  const mkt: Market = {
    gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '6.5', now),
    short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '130', now),
  };
  const plan: Plan = {
    action: 'open', short: 'BINANCE', mode: 'maker',
    qty: '1000', slice: '1000', intervalSec: 60,
    spreadBps: '0', slippageBps: '20', feeBps: '4', dividend: '0',
    capital: '100000', gateLeverage: '20', shortLeverage: '25',
    pair, legALeverage: '20', legBLeverage: '25',
  };
  const pricing = computePairPricing(mkt, plan, accountOf(now, {
    leverageBySymbol: { BINANCE_FUTURE_KORU_USDT: '20', GATE_FUTURE_EWY_USDT: '25' },
  }), {}, now);
  assert.equal(pricing.next, '1000');
  // 1000 * 6.5 * 3 / 130 = 150
  assert.equal(pricing.nextB, '150');

  // 2. createBookStream 在 Gate 位于 legB 时也订阅 futures.rpi_order_book，且 RPI 撤盘与普通盘隔离
  const sent: Array<{ url: string; msg: string }> = [];
  const sockets: Array<{ url: string; channel?: string; onopen: null | (() => void); onmessage: null | ((e: { data: string }) => void) }> = [];
  const fakeSocket = (url: string) => {
    const ws = {
      url,
      channel: undefined as string | undefined,
      onopen: null as null | (() => void),
      onclose: null as null | (() => void),
      onerror: null as null | (() => void),
      onmessage: null as null | ((e: { data: string }) => void),
      send(msg: string) {
        sent.push({ url, msg });
        try { ws.channel = (JSON.parse(msg) as { channel?: string }).channel; } catch {}
      },
      close() {},
    };
    sockets.push(ws);
    queueMicrotask(() => ws.onopen?.());
    return ws as unknown as WebSocket;
  };
  const bs = createBookStream(fakeSocket, async () => Response.json({
    name: 'EWY_USDT', type: 'direct', status: 'trading', in_delisting: false,
    quanto_multiplier: '0.01', enable_decimal: false,
  }));
  t.after(() => bs.stop());
  const frames: Array<Record<string, unknown>> = [];
  const ac = new AbortController();
  bs.start('BINANCE', {
    closed: false, signal: ac.signal, needsDrain: false, pendingBytes: 0,
    write(chunk: string) {
      if (chunk.startsWith('data: ')) frames.push(JSON.parse(chunk.slice(6)) as Record<string, unknown>);
    },
    end() {}, destroy() {},
  } as unknown as Parameters<typeof bs.start>[1], {
    legASymbol: 'BINANCE_FUTURE_KORU_USDT',
    legBSymbol: 'GATE_FUTURE_EWY_USDT',
  });
  await new Promise(r => setTimeout(r, 30));
  assert.ok(sent.some(x => x.msg.includes('futures.order_book') && x.msg.includes('EWY_USDT')));
  assert.ok(sent.some(x => x.msg.includes('futures.rpi_order_book') && x.msg.includes('EWY_USDT')));
  // 推送 Gate legB 普通盘有效帧 + Gate legB RPI 撤盘空帧，核验 withdrawn.rpi 独立记录且不污染 hedge
  const liveTs = Date.now();
  const gateOrdSocket = sockets.find(s => s.channel === 'futures.order_book');
  const gateRpiSocket = sockets.find(s => s.channel === 'futures.rpi_order_book');
  assert.ok(gateOrdSocket && gateRpiSocket);
  gateOrdSocket.onmessage?.({
    data: JSON.stringify({
      channel: 'futures.order_book', event: 'all',
      result: { t: liveTs, id: 101, contract: 'EWY_USDT', l: '100', bids: [{ p: '129.9', s: 100 }], asks: [{ p: '130', s: 100 }] },
    }),
  });
  gateRpiSocket.onmessage?.({
    data: JSON.stringify({
      channel: 'futures.rpi_order_book', event: 'all',
      result: { t: liveTs, id: 102, contract: 'EWY_USDT', l: '100', bids: [], asks: [] },
    }),
  });
  await new Promise(r => setTimeout(r, 240));
  ac.abort();
  bs.stop();
  const lastFrame = frames.at(-1) as { hedge: { bids: unknown[] } | null; rpi: { bids: unknown[] } | null; withdrawn: { gate: number; rpi: number; hedge: number } } | undefined;
  assert.ok(lastFrame?.hedge?.bids.length);
  assert.equal(lastFrame?.rpi?.bids.length, 0);
  assert.equal(lastFrame?.withdrawn.rpi, liveTs);
  assert.equal(lastFrame?.withdrawn.hedge, 0);

  // 3. service.state(..., { pair }) / leverage / rebalancePreview / rebalance 均向 trackedSymbols 传入目标合约，且保留 pending leverage 合约
  const dir = mkdtempSync(join(tmpdir(), 'cx-tracked-view-'));
  const seenTracked: string[][] = [];
  let setLevCalled = 0;
  let placeCalled = 0;
  const liveMkt = () => {
    const tNow = Date.now();
    return {
      gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '6.5', tNow),
      short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '130', tNow),
    };
  };
  const svc = openCrossEx({
    dir,
    assertWriter() {},
    holdLocks: async () => ({ release() {} }),
    market: {
      async read() { return liveMkt(); },
      async readPair() { return liveMkt(); },
      async readQuoteBySymbol(sym) { return quoteOf(sym.startsWith('GATE_') ? 'GATE' : 'BINANCE', sym, sym.includes('EWY') ? '130' : '6.5', Date.now()); },
    },
    clientFactory: (_creds, _fetch, guard, _uid, _sock, trackedSymbols) => ({
      async account() {
        const syms = trackedSymbols ? [...trackedSymbols()] : [];
        seenTracked.push(syms);
        return accountOf(Date.now(), {
          leverageBySymbol: Object.fromEntries(syms.map(s => [s, s.includes('EWY') ? (setLevCalled ? '15' : '25') : '20'])),
        });
      },
      async history() { return { orders: [], trades: [] }; },
      async place(intent) {
        guard?.();
        placeCalled++;
        return 'ord-' + intent.text;
      },
      async lookup() { return null; },
      async proveMissing() {},
      async setLeverage() {
        guard?.();
        setLevCalled++;
      },
    }),
  });
  t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });
  await svc.command('setup', {
    confirm: true, requestId: 'setup-tracked', bindingVersion: (await svc.state('BINANCE')).bindingVersion,
    credentials: { key: 'k-0123456789', secret: 's-0123456789' },
  }, 'tester');
  const st = await svc.state('BINANCE', 'tester', { pair });
  assert.equal(st.account?.leverageBySymbol?.GATE_FUTURE_EWY_USDT, '25');
  assert.ok(seenTracked.some(list => list.includes('GATE_FUTURE_EWY_USDT') && list.includes('BINANCE_FUTURE_KORU_USDT')));
  // 未持久化 activePair 时调整非 legacy 合约杠杆：查询、写前守卫与回读刷新均跟踪 GATE_FUTURE_EWY_USDT
  seenTracked.length = 0;
  const levReceipt = await svc.command('leverage', {
    confirm: true, requestId: 'lev-ewy', uid: st.account!.uid,
    venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', leverage: '15',
    expectedLeverage: '25', expectedPosition: '0', revision: st.revision,
    positionVersion: st.account!.positionVersion,
  }, 'tester');
  assert.equal(setLevCalled, 1);
  assert.match(levReceipt.message, /15 倍/);
  assert.ok(seenTracked.length >= 2 && seenTracked.every(list => list.includes('GATE_FUTURE_EWY_USDT')));
  // rebalancePreview 在未持久化 activePair 时也跟踪目标 pair，且空仓时不签发无效预览（P0-6）
  seenTracked.length = 0;
  await assert.rejects(() => svc.rebalancePreview({ pair }, 'tester'), /空仓/);
  assert.ok(seenTracked.some(list => list.includes('GATE_FUTURE_EWY_USDT')));
  assert.equal(placeCalled, 0);
});

test('双向选 Maker（makerLeg=B）：parsePlan、逆向折算、RPI 门禁、执行/平仓归零、cancelMaker/reconcile 与安全拦截', async t => {
  const ewyPair: PairConfig = PAIR_PRESETS.find(p => p.id === 'bn-koru-gate-ewy-3x')!;
  const bnEwyPair: PairConfig = PAIR_PRESETS.find(p => p.id === 'bn-koru-bn-ewy-3x')!;
  const legacyBnPair: PairConfig = PAIR_PRESETS.find(p => p.id === 'gate-bn-koru-1x')!;
  const now = Date.parse('2026-12-20T01:00:00Z');

  // 1. parsePlan 校验与 usesMarketHedge 边界
  const baseRaw = {
    action: 'open', short: 'BINANCE', qty: '10', slice: '10', intervalSec: 60,
    spreadBps: '0', slippageBps: '20', capital: '100000',
    gateLeverage: '20', shortLeverage: '20', feeBps: '5', dividend: '0',
  };
  assert.equal('makerLeg' in parsePlan({ ...baseRaw, mode: 'fok' }), false);
  assert.equal('makerLeg' in parsePlan({ ...baseRaw, mode: 'maker', makerLeg: 'A' }), false);
  assert.equal(parsePlan({ ...baseRaw, mode: 'maker', makerLeg: 'B' }).makerLeg, 'B');
  assert.equal(parsePlan({ ...baseRaw, mode: 'rpi', makerLeg: 'B', pair: ewyPair }).makerLeg, 'B');
  assert.throws(() => parsePlan({ ...baseRaw, mode: 'fok', makerLeg: 'B' }), /仅 Maker 或 RPI/);
  assert.throws(() => parsePlan({ ...baseRaw, mode: 'maker', makerLeg: 'C' }), /挂单腿仅支持/);

  assert.equal(usesMarketHedge({ mode: 'maker', short: 'BINANCE' }), true);
  assert.equal(usesMarketHedge({ mode: 'maker', short: 'BINANCE', makerLeg: 'B' }), false);
  assert.equal(usesMarketHedge({ mode: 'maker', short: 'BINANCE', pair: legacyBnPair, makerLeg: 'B' }), false);
  assert.equal(usesMarketHedge({ mode: 'maker', short: 'BINANCE', pair: bnEwyPair }), false);
  assert.equal(isLegacyExecution({ mode: 'maker', short: 'BINANCE', pair: legacyBnPair, makerLeg: 'A' }), true);
  assert.equal(isLegacyExecution({ mode: 'maker', short: 'BINANCE', pair: legacyBnPair, makerLeg: 'B' }), false);

  // 2. computeLegATargetQty & computePairPricing（单边 RPI 门禁 + 滑点只检 IOC 腿 + minNotional 按被动挂单价）
  assert.equal(computeLegATargetQty(ewyPair, new D('60'), new D('100'), new D('50'), new D('1'), new D('1'), '0.1').toFixed(), '10');
  assert.equal(computeLegATargetQty(legacyBnPair, new D('10'), new D('6.5'), new D('6.5'), new D('1'), new D('1'), '0.1').toFixed(), '10');
  const bnNoRpi = quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', now, ruleOf({ supportRpi: false }));
  const gateRpi = quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', now, ruleOf({ supportRpi: true }));
  const mktRpi: Market = { gate: bnNoRpi, short: gateRpi };
  const accRpi = accountOf(now, {
    leverageBySymbol: { BINANCE_FUTURE_KORU_USDT: '20', GATE_FUTURE_EWY_USDT: '20' },
  });
  const planRpiA: Plan = { ...parsePlan({ ...baseRaw, mode: 'rpi', pair: ewyPair, legALeverage: '20', legBLeverage: '20' }) };
  const pA = computePairPricing(mktRpi, planRpiA, accRpi, {}, now);
  assert.ok(pA.errors.some(e => e.includes('不支持 RPI')));
  const planRpiB: Plan = { ...parsePlan({ ...baseRaw, mode: 'rpi', makerLeg: 'B', pair: ewyPair, legALeverage: '20', legBLeverage: '20' }) };
  const pB = computePairPricing(mktRpi, planRpiB, accRpi, {}, now);
  assert.deepEqual(pB.errors, []);
  // makerLeg=B: legA(BN) 卖出 IOC 保护价 = up(99.99 * 0.998) = 99.80；legB(Gate) 买入 Maker = min(up(49.99), 50.01 - 0.01) = 49.99
  assert.equal(pB.shortLimit, '49.99');
  assert.equal(pB.gateLimit, '99.8');
  assert.equal(pB.next, '10');
  assert.equal(pB.nextB, '60');
  // 滑点检查只针对 IOC 腿（legA）：故意拉宽 legB 深度价差也不报错，拉宽 legA 立即报错
  const wideB: Market = {
    gate: bnNoRpi,
    short: { ...gateRpi, asks: [['50.01', '10'], ['55', '1000']] },
  };
  assert.deepEqual(computePairPricing(wideB, { ...planRpiB, slippageBps: '5' }, accRpi, {}, now).errors, []);
  const wideA: Market = {
    gate: { ...bnNoRpi, bids: [['99.99', '1'], ['90', '100']] },
    short: gateRpi,
  };
  assert.ok(computePairPricing(wideA, { ...planRpiB, slippageBps: '5' }, accRpi, {}, now).errors.some(e => e.includes('滑点超出')));

  // 3. executePairBatch（makerLeg=B）：先挂 legB(cx-r-)，成交后逆向折算 legA(cx-i-)，done 按 legA 推进；平仓双腿归零完成
  const dir = mkdtempSync(join(tmpdir(), 'cx-maker-b-'));
  const book = openLedger(dir, () => {});
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
  let clock = now;
  const placed: Intent[] = [];
  const orders = new Map<string, Order>();
  const positions: Record<string, string> = { BINANCE_FUTURE_KORU_USDT: '0', GATE_FUTURE_EWY_USDT: '0' };
  let cancelCalls = 0;
  let stopFlag = false;
  let scenario: 'fill' | 'stop-resting' | 'hedge-reject' | 'cap-fx-fail' | 'reconcile-cancel' = 'fill';
  let gateCap: string | null = null;
  let bnCap: string | null = null;

  const makeClient = (guard?: () => void): CrossExClient => ({
    async account() {
      return accountOf(clock, {
        positions: { GATE: '0', BINANCE: positions.BINANCE_FUTURE_KORU_USDT ?? '0', OKX: '0' },
        positionsBySymbol: { ...positions },
      });
    },
    async history() { return { orders: [], trades: [] }; },
    async place(intent) {
      guard?.();
      if (scenario === 'hedge-reject' && placed.length === 1) {
        throw new OrderRejected('模拟对冲拒单', true);
      }
      placed.push(intent);
      const id = `mb-${placed.length}`;
      if ((scenario === 'stop-resting' || scenario === 'reconcile-cancel') && placed.length === 1) {
        orders.set(intent.text, { ...intent, id, at: clock, terminal: false, filled: '0', average: null, status: 'OPEN' });
        if (scenario === 'stop-resting') stopFlag = true;
        return id;
      }
      const order: Order = { ...intent, id, at: clock, terminal: true, filled: intent.qty, average: intent.price, status: 'FILLED' };
      orders.set(intent.text, order);
      const delta = intent.side === 'BUY' ? new D(intent.qty) : new D(intent.qty).neg();
      positions[intent.symbol!] = new D(positions[intent.symbol!] ?? '0').plus(delta).toFixed();
      return id;
    },
    async cancel(intent, orderId) {
      assert.ok(orderId);
      cancelCalls++;
      const cur = orders.get(intent.text);
      if (cur && !cur.terminal) orders.set(intent.text, { ...cur, terminal: true, filled: '0', average: null, status: 'CANCELLED' });
    },
    async lookup(intent) { return orders.get(intent.text) ?? null; },
    async proveMissing() {},
    async setLeverage() {},
  });
  const mktFeed = {
    async read() { return { gate: { ...quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock, ruleOf({ supportRpi: false })), capacity: bnCap }, short: { ...quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock, ruleOf({ supportRpi: true })), capacity: gateCap } }; },
    async readPair() { return { gate: { ...quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock, ruleOf({ supportRpi: false })), capacity: bnCap }, short: { ...quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock, ruleOf({ supportRpi: true })), capacity: gateCap } }; },
  };
  const rt = {
    book,
    market: mktFeed,
    client: makeClient,
    now: () => clock,
    pause: async (ms: number) => { clock += ms; },
    stopping: () => stopFlag,
    reads: privateReads(book),
    cancelMaker: async (intent: Intent, orderId: string) => {
      assert.equal(book.evidence.pendingId, orderId);
      await makeClient().cancel!(intent, orderId);
    },
  };

  book.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp' };
    s.activePair = ewyPair;
    s.job = {
      id: 'job-mb-1', plan: planRpiB, status: 'running', message: '', done: '0', batches: 0,
      nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock, pending: null, lastOrders: [],
    };
  });
  await executePairBatch(rt);
  assert.equal(placed.length, 2);
  assert.match(placed[0].text, /^cx-r-/);
  assert.equal(placed[0].symbol, 'GATE_FUTURE_EWY_USDT');
  assert.equal(placed[0].tif, 'RPI');
  assert.equal(placed[0].side, 'BUY');
  assert.equal(placed[0].qty, '60');
  assert.match(placed[1].text, /^cx-i-/);
  assert.equal(placed[1].symbol, 'BINANCE_FUTURE_KORU_USDT');
  assert.equal(placed[1].tif, 'IOC');
  assert.equal(placed[1].side, 'SELL');
  // 60 * 49.99 / 3 / 100 = 9.998 -> floor 0.1 = 9.9
  assert.equal(placed[1].qty, '9.9');
  assert.equal(book.state.job?.done, '9.9');
  assert.equal(ownedQtyFor(book.state, 'BINANCE_FUTURE_KORU_USDT'), '-9.9');
  assert.equal(ownedQtyFor(book.state, 'GATE_FUTURE_EWY_USDT'), '60');

  // 平仓双腿归零：腿 B 先挂 SELL reduceOnly，腿 A 后 BUY reduceOnly
  placed.length = 0;
  orders.clear();
  book.update(s => {
    s.job!.plan = { ...planRpiB, action: 'close', qty: '9.9', slice: '9.9' };
    s.job!.status = 'running';
    s.job!.done = '0';
    s.job!.pending = null;
    s.inBatch = false;
  });
  await executePairBatch(rt);
  assert.equal(placed.length, 2);
  assert.equal(placed[0].symbol, 'GATE_FUTURE_EWY_USDT');
  assert.equal(placed[0].side, 'SELL');
  assert.equal(placed[0].reduceOnly, true);
  assert.equal(placed[1].symbol, 'BINANCE_FUTURE_KORU_USDT');
  assert.equal(placed[1].side, 'BUY');
  assert.equal(placed[1].reduceOnly, true);
  assert.equal(book.state.job?.status, 'completed', book.state.job?.message);
  assert.equal(ownedQtyFor(book.state, 'BINANCE_FUTURE_KORU_USDT'), '0');
  assert.equal(ownedQtyFor(book.state, 'GATE_FUTURE_EWY_USDT'), '0');

  // 失败路径 A：stopping()=true 时 cancelMaker 仍真实撤单（不被下单 guard 吞掉）
  placed.length = 0;
  orders.clear();
  cancelCalls = 0;
  stopFlag = false;
  scenario = 'stop-resting';
  book.update(s => {
    s.owned = flat();
    s.ownedBySymbol = {};
    s.job!.plan = planRpiB;
    s.job!.status = 'running';
    s.job!.done = '0';
    s.job!.pending = null;
    s.inBatch = false;
  });
  await executePairBatch(rt);
  assert.equal(cancelCalls, 1);
  assert.equal(book.state.job?.status, 'stopped');

  // 失败路径 B：reconcileGenericPending 主动撤掉在途 cx- Maker 挂单
  stopFlag = false;
  cancelCalls = 0;
  const restIntent: Intent = {
    venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', side: 'BUY', qty: '60', price: '49.99',
    reduceOnly: false, orderType: 'LIMIT', tif: 'RPI', text: 'cx-r-22222222-2222-2222-2222-222222222222',
  };
  orders.set(restIntent.text, { ...restIntent, id: 'rest-99', at: clock, terminal: false, filled: '0', average: null, status: 'OPEN' });
  book.update(s => {
    s.inBatch = true;
    s.job!.status = 'review';
    s.job!.pending = restIntent;
    s.pendingId = 'rest-99';
    s.pendingReads = 0;
    s.pendingTrades = {};
    s.pendingConflict = false;
    s.pendingIdentityConflict = false;
  });
  await reconcileGenericPending(rt);
  assert.equal(cancelCalls, 1);
  assert.equal(book.state.job?.pending, null);
  assert.equal(book.state.job?.status, 'paused');

  // 失败路径 C：makerLeg=B 首腿成交但对冲 legA 被拒 -> owned 记录 legB，done 保持 0（legAOwned === startOwned + done），转 review
  placed.length = 0;
  orders.clear();
  scenario = 'hedge-reject';
  book.update(s => {
    s.owned = flat();
    s.ownedBySymbol = {};
    s.job!.status = 'running';
    s.job!.done = '0';
    s.job!.pending = null;
    s.inBatch = false;
  });
  await executePairBatch(rt);
  assert.equal(ownedQtyFor(book.state, 'GATE_FUTURE_EWY_USDT'), '60');
  assert.equal(ownedQtyFor(book.state, 'BINANCE_FUTURE_KORU_USDT'), '0');
  assert.equal(book.state.job?.done, '0');
  assert.equal(book.state.job?.status, 'review');

  // 失败路径 D：verifyResolveConflict 显式拒绝非 legacy 执行任务
  book.update(s => {
    s.job!.status = 'review';
    s.job!.pending = restIntent;
    s.pendingId = 'rest-99';
    s.pendingConflict = true;
  });
  await assert.rejects(() => verifyResolveConflict(rt, {
    slot: 'pending', pendingText: restIntent.text, uid: '1001', revision: book.revision,
    expectedGate: '0', expectedBinance: '0', expectedOkx: '0',
  }), /当前执行模式冲突请使用通用对账或外部全平交接/);

  // 失败路径 E：首腿成交后，对冲腿开仓容量按 fxSecond 校验（bnCap 骤降后阻断对冲并转 review）
  placed.length = 0;
  orders.clear();
  positions.BINANCE_FUTURE_KORU_USDT = '0';
  positions.GATE_FUTURE_EWY_USDT = '0';
  scenario = 'cap-fx-fail';
  let readPairCount = 0;
  bnCap = null;
  gateCap = null;
  const origReadPair = mktFeed.readPair;
  mktFeed.readPair = async () => {
    readPairCount++;
    if (readPairCount >= 2) bnCap = '500';
    return await origReadPair();
  };
  book.update(s => {
    s.owned = flat();
    s.ownedBySymbol = {};
    s.pendingConflict = false;
    s.pendingIdentityConflict = false;
    s.job!.status = 'running';
    s.job!.done = '0';
    s.job!.pending = null;
    s.inBatch = false;
  });
  await executePairBatch(rt);
  mktFeed.readPair = origReadPair;
  bnCap = null;
  assert.equal(book.state.job?.status, 'review');
  assert.match(book.state.job?.message ?? '', /容量/);

  // 4. service 层：confirmMakerLeg 拦截 start/resume 错配、resume-hedge 拒非 legacy、needsRecovery 排除 cx-
  const svcDir = mkdtempSync(join(tmpdir(), 'cx-svc-maker-b-'));
  let svcClock = Date.now();
  let svcCancelCalls = 0;
  let rejectFirst = false, staleBeforeSend = false, stepB = '0.1';
  let svcLookupCalls = 0;
  const svcOrders = new Map<string, Order>();
  const svc = openCrossEx({
    dir: svcDir,
    assertWriter() {},
    now: () => svcClock,
    holdLocks: async () => ({ release() {} }),
    market: {
      isBookCurrent: () => !staleBeforeSend,
      async read() { return { gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '6.5', svcClock, ruleOf({ supportRpi: true })), short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '6.5', svcClock, ruleOf({ supportRpi: true })) }; },
      async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', svcClock, ruleOf({ supportRpi: false })), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', svcClock, ruleOf({ supportRpi: true, step: stepB })) }; },
    },
    clientFactory: (_creds, _fetch, guard) => ({
      async account() {
        return accountOf(svcClock, {
          leverage: { GATE: '25', BINANCE: '20', OKX: '12' },
          leverageBySymbol: { BINANCE_FUTURE_KORU_USDT: '20', GATE_FUTURE_EWY_USDT: '20', GATE_FUTURE_KORU_USDT: '25' },
        });
      },
      async history() { return { orders: [], trades: [] }; },
      async place(intent) {
        guard?.();
        if (rejectFirst) throw new OrderRejected('模拟首腿明确拒绝');
        const id = 'svc-1';
        svcOrders.set(intent.text, { ...intent, id, at: svcClock, terminal: false, filled: '0', average: null, status: 'OPEN' });
        return id;
      },
      async cancel(intent) {
        svcCancelCalls++;
        const cur = svcOrders.get(intent.text);
        if (cur) svcOrders.set(intent.text, { ...cur, terminal: true, status: 'CANCELLED' });
      },
      async lookup(intent) {
        svcLookupCalls++;
        return svcOrders.get(intent.text) ?? null;
      },
      async proveMissing() {},
      async setLeverage() {},
    }),
  });
  t.after(() => { svc.close(); rmSync(svcDir, { recursive: true, force: true }); });
  await svc.command('setup', {
    confirm: true, requestId: 'svc-setup', bindingVersion: (await svc.state('BINANCE')).bindingVersion,
    credentials: { key: 'k-0123456789', secret: 's-0123456789' },
  }, 'tester');
  const prev = await svc.preview({
    ...baseRaw, mode: 'rpi', makerLeg: 'B', pair: ewyPair, legALeverage: '20', legBLeverage: '20',
  }, 'tester');
  await assert.rejects(
    () => svc.command('start', { confirm: true, requestId: 'start-bad-leg', previewId: prev.previewId, mode: 'rpi' }, 'tester'),
    /请重新确认挂单腿/,
  );
  const started = await svc.command('start', {
    confirm: true, requestId: 'start-ok-leg', previewId: prev.previewId, mode: 'rpi', makerLeg: 'B',
  }, 'tester');
  assert.ok(started.jobId);
  await svc.command('control', { confirm: true, requestId: 'pause-1', jobId: started.jobId, action: 'pause' }, 'tester');
  const pausedState = await svc.state('BINANCE', 'tester', { pair: ewyPair });
  await assert.rejects(
    () => svc.command('control', {
      confirm: true, requestId: 'rh-bad', jobId: started.jobId, action: 'resume-hedge',
      uid: '1001', residualQty: '1', revision: pausedState.revision, mode: 'rpi', makerLeg: 'B',
    }, 'tester'),
    /不支持自动等价差补对冲/,
  );
  await assert.rejects(
    () => svc.command('control', {
      confirm: true, requestId: 'res-bad-leg', jobId: started.jobId, action: 'resume',
      uid: '1001', remaining: '10', revision: pausedState.revision, mode: 'rpi',
    }, 'tester'),
    /请重新确认挂单腿/,
  );
  const change = {
    confirm: true, requestId: 'edit-b-leg', jobId: started.jobId, action: 'edit-plan',
    uid: '1001', remaining: '10', revision: pausedState.revision, mode: 'rpi', makerLeg: 'B',
    qty: '10', slice: prev.plan.slice, intervalSec: 21, spreadBps: prev.plan.spreadBps,
    slippageBps: prev.plan.slippageBps, bindingVersion: pausedState.bindingVersion,
  };
  await assert.rejects(svc.command('control', { ...change, requestId: 'edit-leg', makerLeg: 'A' }, 'tester'), /挂单腿/);
  await svc.command('control', change, 'tester');
  const edited = svc.readonlyState().job!;
  assert.equal(edited.status, 'paused');
  assert.deepEqual(edited.plan, { ...prev.plan, intervalSec: 21 });
  await assert.rejects(svc.command('control', { ...change, requestId: 'edit-notional', spreadBps: '1',
    revision: svc.readonlyState().revision }, 'tester'), /不支持修改最低价差/);
  rejectFirst = true;
  await svc.command('control', { confirm: true, requestId: 'res-ok-leg', jobId: started.jobId, action: 'resume',
    uid: '1001', remaining: '10', revision: svc.readonlyState().revision, mode: 'rpi', makerLeg: 'B' }, 'tester');
  await svc.tick();
  const rejected = svc.readonlyState();
  assert.equal(rejected.job?.status, 'paused', rejected.job?.message);
  assert.match(rejected.job!.message, /首腿明确拒绝/);
  assert.equal(rejected.job?.hedgeCheck, undefined);
  await svc.command('control', { ...change, requestId: 'edit-post-reject', revision: rejected.revision, slice: '5' }, 'tester');
  assert.equal(svc.readonlyState().job?.plan.slice, '5');
  staleBeforeSend = true;
  await svc.command('control', { confirm: true, requestId: 'res-pre-send', jobId: started.jobId, action: 'resume',
    uid: '1001', remaining: '10', revision: svc.readonlyState().revision, mode: 'rpi', makerLeg: 'B' }, 'tester');
  await svc.tick();
  const unsent = svc.readonlyState();
  assert.equal(unsent.job?.status, 'paused', unsent.job?.message);
  assert.match(unsent.job!.message, /首腿发送条件失效/);
  assert.equal(unsent.job?.pending, null);
  assert.equal(unsent.job?.hedgeCheck, undefined);
  staleBeforeSend = false;
  await svc.command('control', { ...change, requestId: 'edit-unsent', revision: unsent.revision, slice: '4' }, 'tester');
  assert.equal(svc.readonlyState().job?.plan.slice, '4');
  await svc.command('control', { confirm: true, requestId: 'stop-reject', jobId: started.jobId, action: 'stop' }, 'tester');
  stepB = '1';
  const same: PairConfig = { ...ewyPair, id: 'custom', ratioMode: 'qty', ratio: '1', legB: { ...ewyPair.legB, side: 'SHORT' } };
  const ss = await svc.preview({ ...baseRaw, mode: 'fok', pair: same, legALeverage: '20', legBLeverage: '20' }, 'tester');
  const again = await svc.command('start', { confirm: true, requestId: 'same-start', previewId: ss.previewId }, 'tester');
  await svc.command('control', { confirm: true, requestId: 'same-pause', jobId: again.jobId, action: 'pause' }, 'tester');
  const editSame = { confirm: true, jobId: again.jobId, action: 'edit-plan', uid: '1001', remaining: '10',
    bindingVersion: pausedState.bindingVersion, revision: svc.readonlyState().revision, qty: '10', slice: '2',
    intervalSec: 21, spreadBps: '0', slippageBps: '20' };
  await assert.rejects(svc.command('control', { ...editSame, requestId: 'same-spread', spreadBps: '10000' }, 'tester'), /不支持修改最低价差/);
  await assert.rejects(svc.command('control', { ...editSame, requestId: 'same-step', slice: '1.5' }, 'tester'), /正整数倍/);
  await svc.command('control', { ...editSame, requestId: 'same-ok' }, 'tester');
  assert.equal(svc.readonlyState().job?.plan.slice, '2');
  for (const action of ['open', 'close'] as const) {
    const market = { gate: quoteOf('BINANCE', same.legA.symbol, '100', now),
      short: quoteOf('GATE', same.legB.symbol, '50', now, ruleOf({ step: '1' })) };
    const owned = action === 'open' ? {} : { [same.legA.symbol]: '-3', [same.legB.symbol]: '-3' };
    const price = (slice: string, qty = '5', ratio = '1') => computePairPricing(market,
      { ...ss.plan, action, qty, slice, pair: { ...same, ratio } }, accountOf(now), owned, now, '2');
    assert.equal(price('1.5').next, '0');
    assert.equal(price('1', '5.5').next, '0');
    assert.equal(price('1').nextB, '1');
    assert.equal(price('1', '5', '2.5').step, '0.4');
  }
  assert.equal(svcCancelCalls, 0);
  assert.equal(svcLookupCalls, 0);
});

test('R3 修复回归：P1 对账防残腿放行、对冲结算原子推进 done/batches、cx- 后台有界撤单恢复、L205 全额预检与 USDC 反向挂单', async t => {
  const ewyPair: PairConfig = PAIR_PRESETS.find(p => p.id === 'bn-koru-gate-ewy-3x')!;
  const legacyBnPair: PairConfig = PAIR_PRESETS.find(p => p.id === 'gate-bn-koru-1x')!;
  const bybitUsdcPair: PairConfig = {
    id: 'bn-koru-bybit-ewy-3x',
    label: 'BN KORU 空 + Bybit EWY 多（1:3）',
    legA: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SHORT' },
    legB: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_EWY_USDC', side: 'LONG' },
    ratioMode: 'notional',
    ratio: '3',
  };
  const now = Date.parse('2026-12-20T02:00:00Z');

  // 1. P1-1: qty 模式下部分对冲（1:1 失衡）reconcileGenericPending 保持 review，不误改 paused
  const dir1 = mkdtempSync(join(tmpdir(), 'cx-fix1-qty-'));
  const book1 = openLedger(dir1, () => {});
  t.after(() => { book1.close(); rmSync(dir1, { recursive: true, force: true }); });
  let clock = now;
  const qtyPlan: Plan = {
    mode: 'maker', makerLeg: 'B', action: 'open', short: 'BINANCE', pair: legacyBnPair,
    qty: '10', slice: '10', intervalSec: 60, spreadBps: '0', slippageBps: '20',
    capital: '100000', gateLeverage: '25', shortLeverage: '20', legALeverage: '25', legBLeverage: '20', feeBps: '5', dividend: '0',
  };
  const partialHedgeIntent: Intent = {
    venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT', side: 'BUY', qty: '10', price: '6.6',
    reduceOnly: false, orderType: 'LIMIT', tif: 'IOC', text: 'cx-i-11111111-1111-4111-8111-111111111111-0000000000000001',
  };
  const partialHedgeOrder: Order = {
    ...partialHedgeIntent, id: 'ph-1', at: clock, terminal: true, filled: '5', average: '6.5', status: 'CANCELLED',
  };
  book1.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp' };
    s.activePair = legacyBnPair;
    s.owned = { GATE: '0', BINANCE: '-10', OKX: '0' };
    s.ownedBySymbol = { GATE_FUTURE_KORU_USDT: '0', BINANCE_FUTURE_KORU_USDT: '-10' };
    s.inBatch = true;
    s.pendingId = 'ph-1';
    s.pendingReads = 0;
    s.pendingTrades = {};
    s.job = {
      id: 'job-ph-1', plan: qtyPlan, status: 'review', message: '', done: '0', batches: 0,
      nextAt: null, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock,
      pending: partialHedgeIntent, lastOrders: [],
    };
  });
  const rt1 = {
    book: book1,
    market: { async read() { throw new Error('unused'); } },
    client: (): CrossExClient => ({
      async account() {
        return accountOf(clock, {
          positions: { GATE: '5', BINANCE: '-10', OKX: '0' },
          positionsBySymbol: { GATE_FUTURE_KORU_USDT: '5', BINANCE_FUTURE_KORU_USDT: '-10' },
        });
      },
      async history() { return { orders: [], trades: [] }; },
      async place() { throw new Error('no resend'); },
      async lookup() { return partialHedgeOrder; },
      async proveMissing() {},
      async setLeverage() {},
    }),
    now: () => clock,
    pause: async (ms: number) => { clock += ms; },
    stopping: () => false,
    reads: privateReads(book1),
    cancelMaker: async () => { throw new Error('no cancel on IOC'); },
  };
  await reconcileGenericPending(rt1);
  // P1-2: 即使部分成交，legA done 与 batches 也已在 applyGenericTerminal 中原子推进，且因残腿保持 review
  assert.equal(book1.state.job?.done, '5');
  assert.equal(book1.state.job?.batches, 1);
  assert.equal(book1.state.job?.status, 'review');

  // 2. P1-1 + P1-2: notional 模式下对冲全成后 reconcileGenericPending 原子推进 done/batches 并标记 completed；部分成则保持 review
  const dir2 = mkdtempSync(join(tmpdir(), 'cx-fix1-not-'));
  const book2 = openLedger(dir2, () => {});
  t.after(() => { book2.close(); rmSync(dir2, { recursive: true, force: true }); });
  const notPlan: Plan = {
    mode: 'rpi', makerLeg: 'B', action: 'open', short: 'BINANCE', pair: ewyPair,
    qty: '10', slice: '10', intervalSec: 60, spreadBps: '0', slippageBps: '20',
    capital: '100000', gateLeverage: '20', shortLeverage: '20', legALeverage: '20', legBLeverage: '20', feeBps: '5', dividend: '0',
  };
  const fullHedgeIntent: Intent = {
    venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SELL', qty: '10', price: '99.8',
    reduceOnly: false, orderType: 'LIMIT', tif: 'IOC', text: 'cx-i-22222222-2222-4222-8222-222222222222-0000000000000002',
  };
  const fullHedgeOrder: Order = { ...fullHedgeIntent, id: 'fh-2', at: clock, terminal: true, filled: '10', average: '99.9', status: 'FILLED' };
  book2.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp' };
    s.activePair = ewyPair;
    s.ownedBySymbol = { BINANCE_FUTURE_KORU_USDT: '0', GATE_FUTURE_EWY_USDT: '60' };
    s.inBatch = true;
    s.pendingId = 'fh-2';
    s.pendingReads = 0;
    s.pendingTrades = {};
    s.job = {
      id: 'job-fh-2', plan: notPlan, status: 'review', message: '', done: '0', batches: 0,
      nextAt: null, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock,
      pending: fullHedgeIntent, lastOrders: [],
    };
  });
  await reconcileGenericPending({
    book: book2,
    market: { async read() { throw new Error('unused'); } },
    client: (): CrossExClient => ({
      async account() {
        return accountOf(clock, {
          positions: { GATE: '0', BINANCE: '-10', OKX: '0' },
          positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '-10', GATE_FUTURE_EWY_USDT: '60' },
        });
      },
      async history() { return { orders: [], trades: [] }; },
      async place() { throw new Error('no resend'); },
      async lookup() { return fullHedgeOrder; },
      async proveMissing() {},
      async setLeverage() {},
    }),
    now: () => clock,
    pause: async (ms: number) => { clock += ms; },
    stopping: () => false,
    reads: privateReads(book2),
    cancelMaker: async () => {},
  });
  assert.equal(book2.state.job?.done, '10');
  assert.equal(book2.state.job?.batches, 1);
  assert.equal(book2.state.job?.status, 'completed');

  // notional 部分对冲无 pending 再次 reconcile 仍保持 review
  book2.update(s => {
    s.job!.status = 'review';
    s.job!.lastOrders = [{ ...fullHedgeOrder, filled: '4', qty: '10', status: 'CANCELLED' }];
  });
  await reconcileGenericPending({
    book: book2,
    market: { async read() { throw new Error('unused'); } },
    client: (): CrossExClient => ({
      async account() {
        return accountOf(clock, {
          positions: { GATE: '0', BINANCE: '-10', OKX: '0' },
          positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '-10', GATE_FUTURE_EWY_USDT: '60' },
        });
      },
      async history() { return { orders: [], trades: [] }; },
      async place() { throw new Error('no resend'); },
      async lookup() { return null; },
      async proveMissing() {},
      async setLeverage() {},
    }),
    now: () => clock,
    pause: async (ms: number) => { clock += ms; },
    stopping: () => false,
    reads: privateReads(book2),
    cancelMaker: async () => {},
  });
  assert.equal(book2.state.job?.status, 'review');

  // 3. P1-4: executePairBatch L205 拒绝转 paused（不抛出），OrderRejected 保留 pending（L212）转 review
  const dir3 = mkdtempSync(join(tmpdir(), 'cx-fix1-err-'));
  const book3 = openLedger(dir3, () => {});
  t.after(() => { book3.close(); rmSync(dir3, { recursive: true, force: true }); });
  book3.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp' };
    s.activePair = ewyPair;
    s.job = {
      id: 'job-l205', plan: notPlan, status: 'running', message: '', done: '0', batches: 0,
      nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock,
      pending: null, lastOrders: [],
    };
  });
  let seenQuotaUsd: number | null = null;
  await executePairBatch({
    book: book3,
    market: {
      async read() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock, ruleOf({ supportRpi: false })), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock, ruleOf({ supportRpi: true })) }; },
      async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock, ruleOf({ supportRpi: false })), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock, ruleOf({ supportRpi: true })) }; },
    },
    client: (): CrossExClient => ({
      async account() { return accountOf(clock, { leverageBySymbol: { BINANCE_FUTURE_KORU_USDT: '20', GATE_FUTURE_EWY_USDT: '20' } }); },
      async history() { return { orders: [], trades: [] }; },
      async place() { throw new Error('must not place'); },
      async lookup() { return null; },
      async proveMissing() {},
      async setLeverage() {},
    }),
    now: () => clock,
    pause: async (ms: number) => { clock += ms; },
    stopping: () => false,
    reads: privateReads(book3),
    cancelMaker: async () => {},
    checkL205BeforeOpen: (_plan, usd) => { seenQuotaUsd = usd; throw new Error('L205 配额不足'); },
  });
  assert.equal(seenQuotaUsd, 4000); // 10*100 + 3*10*100 = 4000
  assert.equal(book3.state.job?.status, 'paused');
  assert.match(book3.state.job?.message ?? '', /L205/);

  // OrderRejected 伴随已见证据（pendingPositive）保留 pending 并转 review，而非 running
  book3.update(s => { s.job!.status = 'running'; s.job!.pending = null; s.inBatch = false; });
  await executePairBatch({
    book: book3,
    market: {
      async read() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock, ruleOf({ supportRpi: false })), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock, ruleOf({ supportRpi: true })) }; },
      async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock, ruleOf({ supportRpi: false })), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', clock, ruleOf({ supportRpi: true })) }; },
    },
    client: (): CrossExClient => ({
      async account() { return accountOf(clock, { leverageBySymbol: { BINANCE_FUTURE_KORU_USDT: '20', GATE_FUTURE_EWY_USDT: '20' } }); },
      async history() { return { orders: [], trades: [] }; },
      async place(_intent, watch) {
        watch?.record([{ orderId: 'ev-1', positive: true }]);
        throw new OrderRejected('模拟矛盾拒绝', true);
      },
      async lookup() { return null; },
      async proveMissing() {},
      async setLeverage() {},
    }),
    now: () => clock,
    pause: async (ms: number) => { clock += ms; },
    stopping: () => false,
    reads: privateReads(book3),
    cancelMaker: async () => {},
  });
  assert.equal(book3.state.job?.status, 'review');
  assert.ok(book3.state.job?.pending);
  assert.ok(book3.state.job?.hedgeCheck);

  // 4. P1-3: cancelMaker 瞬时失败会按有界退避重试（最多 3 次）
  const dir4 = mkdtempSync(join(tmpdir(), 'cx-fix1-cancel-'));
  const book4 = openLedger(dir4, () => {});
  t.after(() => { book4.close(); rmSync(dir4, { recursive: true, force: true }); });
  let transientAttempts = 0;
  const retryIntent: Intent = {
    venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', side: 'BUY', qty: '60', price: '49.99',
    reduceOnly: false, orderType: 'LIMIT', tif: 'RPI', text: 'cx-r-33333333-3333-4333-8333-333333333333',
  };
  let retryOrder: Order = { ...retryIntent, id: 'rc-1', at: clock, terminal: false, filled: '0', average: null, status: 'OPEN' };
  book4.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp' };
    s.activePair = ewyPair;
    s.inBatch = true;
    s.pendingId = 'rc-1';
    s.pendingReads = 0;
    s.pendingTrades = {};
    s.job = {
      id: 'job-rc-1', plan: notPlan, status: 'review', message: '', done: '0', batches: 0,
      nextAt: null, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock,
      pending: retryIntent, lastOrders: [],
    };
  });
  await reconcileGenericPending({
    book: book4,
    market: { async read() { throw new Error('unused'); } },
    client: (): CrossExClient => ({
      async account() { return accountOf(clock, { positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '0', GATE_FUTURE_EWY_USDT: '0' } }); },
      async history() { return { orders: [], trades: [] }; },
      async place() { throw new Error('no resend'); },
      async lookup() { return retryOrder; },
      async proveMissing() {},
      async setLeverage() {},
    }),
    now: () => clock,
    pause: async (ms: number) => { clock += ms; },
    stopping: () => false,
    reads: privateReads(book4),
    cancelMaker: async () => {
      transientAttempts++;
      if (transientAttempts === 1) throw new Error('network blip');
      retryOrder = { ...retryOrder, terminal: true, status: 'CANCELLED' };
    },
  });
  assert.equal(transientAttempts, 2);
  assert.equal(book4.state.job?.pending, null);
  assert.equal(book4.state.job?.status, 'paused');

  // 5. P1-3 + P1-4(service.start L205) + P2-6: 真实 openCrossEx 的 L205 双腿预检与 tick() 后台自动撤单恢复 cx- 挂单
  const svcDir = mkdtempSync(join(tmpdir(), 'cx-fix1-svc-'));
  let svcClock = Date.now();
  let startQuotaUsd: number | null = null;
  let svcLiveOrder: Order | null = null;
  const svc = openCrossEx({
    dir: svcDir,
    assertWriter() {},
    now: () => svcClock,
    pause: async (ms: number) => { svcClock += ms; },
    holdLocks: async () => ({ release() {} }),
    checkL205: input => {
      if (input.notionalUsd !== null) startQuotaUsd = input.notionalUsd;
      if (input.notionalUsd !== null && input.notionalUsd > 3000) throw new ContractError(409, 'l205_quota', 'L205 1x vs 4x');
    },
    market: {
      async read() { return { gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', svcClock, ruleOf({ supportRpi: true })), short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', svcClock, ruleOf({ supportRpi: false })) }; },
      async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', svcClock, ruleOf({ supportRpi: false })), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', svcClock, ruleOf({ supportRpi: true })) }; },
    },
    clientFactory: (_creds, _fetch, guard) => ({
      async account() {
        return accountOf(svcClock, {
          leverageBySymbol: { BINANCE_FUTURE_KORU_USDT: '20', GATE_FUTURE_EWY_USDT: '20', DERIBIT_FUTURE_EWY_USDC: '20' },
        });
      },
      async history() { return { orders: [], trades: [] }; },
      async place(intent) {
        guard?.();
        const id = 'svc-live-1';
        svcLiveOrder = { ...intent, id, at: svcClock, terminal: false, filled: '0', average: null, status: 'OPEN' };
        return id;
      },
      async cancel(_intent, orderId) {
        assert.equal(orderId, 'svc-live-1');
        if (svcLiveOrder) svcLiveOrder = { ...svcLiveOrder, terminal: true, status: 'CANCELLED' };
      },
      async lookup(intent) {
        return svcLiveOrder && svcLiveOrder.text === intent.text ? svcLiveOrder : null;
      },
      async proveMissing() {},
      async setLeverage() {},
    }),
  });
  t.after(() => { svc.close(); rmSync(svcDir, { recursive: true, force: true }); });
  await svc.command('setup', {
    confirm: true, requestId: 'fix1-setup', bindingVersion: (await svc.state('BINANCE')).bindingVersion,
    credentials: { key: 'k-0123456789', secret: 's-0123456789' },
  }, 'tester');
  const prev3x = await svc.preview({
    action: 'open', short: 'BINANCE', mode: 'rpi', makerLeg: 'B', pair: ewyPair,
    qty: '10', slice: '10', intervalSec: 60, spreadBps: '0', slippageBps: '20',
    capital: '100000', gateLeverage: '20', shortLeverage: '20', legALeverage: '20', legBLeverage: '20', feeBps: '5', dividend: '0',
  }, 'tester');
  await assert.rejects(
    () => svc.command('start', { confirm: true, requestId: 'fix1-start-l205', previewId: prev3x.previewId, mode: 'rpi', makerLeg: 'B' }, 'tester'),
    /L205 1x vs 4x/,
  );
  assert.ok(startQuotaUsd !== null && startQuotaUsd > 3500);

  // 6. USDC 非 USDT makerLeg='B' 执行：按 USDC/USD 汇率 1.0002 折算并成交完成
  const dir6 = mkdtempSync(join(tmpdir(), 'cx-fix1-usdc-'));
  const book6 = openLedger(dir6, () => {});
  t.after(() => { book6.close(); rmSync(dir6, { recursive: true, force: true }); });
  const usdcPlan: Plan = {
    mode: 'maker', makerLeg: 'B', action: 'open', short: 'BINANCE', pair: bybitUsdcPair,
    qty: '10', slice: '10', intervalSec: 60, spreadBps: '0', slippageBps: '20',
    capital: '100000', gateLeverage: '20', shortLeverage: '20', legALeverage: '20', legBLeverage: '20', feeBps: '5', dividend: '0',
  };
  const usdcOrders = new Map<string, Order>();
  const usdcPos: Record<string, string> = { BINANCE_FUTURE_KORU_USDT: '0', BYBIT_FUTURE_EWY_USDC: '0' };
  const usdcPlaced: Intent[] = [];
  book6.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp' };
    s.activePair = bybitUsdcPair;
    s.job = {
      id: 'job-usdc', plan: usdcPlan, status: 'running', message: '', done: '0', batches: 0,
      nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock, pending: null, lastOrders: [],
    };
  });
  await executePairBatch({
    book: book6,
    market: {
      async read() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock, ruleOf({ supportRpi: false })), short: quoteOf('BYBIT', 'BYBIT_FUTURE_EWY_USDC', '50', clock, ruleOf({ supportRpi: false })) }; },
      async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock, ruleOf({ supportRpi: false })), short: quoteOf('BYBIT', 'BYBIT_FUTURE_EWY_USDC', '50', clock, ruleOf({ supportRpi: false })) }; },
    },
    client: (): CrossExClient => ({
      async account() {
        return accountOf(clock, {
          positions: { GATE: '0', BINANCE: usdcPos.BINANCE_FUTURE_KORU_USDT ?? '0', OKX: '0' },
          positionsBySymbol: { ...usdcPos },
          leverageBySymbol: { BINANCE_FUTURE_KORU_USDT: '20', BYBIT_FUTURE_EWY_USDC: '20' },
        });
      },
      async history() { return { orders: [], trades: [] }; },
      async place(intent) {
        usdcPlaced.push(intent);
        const ord: Order = { ...intent, id: `9100${usdcPlaced.length}`, at: clock, terminal: true, filled: intent.qty, average: intent.price, status: 'FILLED' };
        usdcOrders.set(intent.text, ord);
        const d = intent.side === 'BUY' ? new D(intent.qty) : new D(intent.qty).neg();
        usdcPos[intent.symbol!] = new D(usdcPos[intent.symbol!] ?? '0').plus(d).toFixed();
        return ord.id;
      },
      async lookup(intent) { return usdcOrders.get(intent.text) ?? null; },
      async proveMissing() {},
      async setLeverage() {},
    }),
    now: () => clock,
    pause: async (ms: number) => { clock += ms; },
    stopping: () => false,
    reads: privateReads(book6),
    cancelMaker: async () => {},
  });
  assert.equal(usdcPlaced.length, 2);
  assert.equal(usdcPlaced[0].symbol, 'BYBIT_FUTURE_EWY_USDC');
  assert.equal(usdcPlaced[1].symbol, 'BINANCE_FUTURE_KORU_USDT');
  // legB = floor(10 * 100 * 3 / (50 * 1.0002), 0.1) = 59.9; legA = floor(59.9 * 49.99 * 1.0002 / 3 / 100, 0.1) = 9.9
  assert.equal(usdcPlaced[0].qty, '59.9');
  assert.equal(usdcPlaced[1].qty, '9.9');
  assert.equal(book6.state.job?.done, '9.9');
  assert.equal(book6.state.job?.batches, 1);
});

test('R3 修复回归：openCrossEx.tick() 自动调用 cx- cancelMaker 撤单、拦截错配身份并严守 10 轮预算', async t => {
  const ewyPair: PairConfig = PAIR_PRESETS.find(p => p.id === 'bn-koru-gate-ewy-3x')!;
  const runCase = async (opts: { prefix: string; cancelFn: (orderId: string, cancels: number) => Promise<void>; mutateLookup?: (order: Order | null, tick: number) => Order | null }) => {
    const dir = mkdtempSync(join(tmpdir(), opts.prefix));
    let svcClock = Date.now();
    let cancels = 0;
    let storedOrder: Order | null = null;
    let failOnce = true;
    let tickNo = 0;
    const svc = openCrossEx({
      dir,
      assertWriter() {},
      now: () => svcClock,
      pause: async (ms: number) => { svcClock += ms; },
      holdLocks: async () => ({ release() {} }),
      market: {
        async read() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', svcClock, ruleOf({ supportRpi: false })), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', svcClock, ruleOf({ supportRpi: true })) }; },
        async readPair() { return { gate: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', svcClock, ruleOf({ supportRpi: false })), short: quoteOf('GATE', 'GATE_FUTURE_EWY_USDT', '50', svcClock, ruleOf({ supportRpi: true })) }; },
      },
      clientFactory: (_creds, _fetch, guard) => ({
        async account() {
          return accountOf(svcClock, {
            leverageBySymbol: { BINANCE_FUTURE_KORU_USDT: '20', GATE_FUTURE_EWY_USDT: '20' },
          });
        },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          guard?.();
          storedOrder = { ...intent, id: '900001', at: svcClock, terminal: false, filled: '0', average: null, status: 'OPEN' };
          if (failOnce) { failOnce = false; throw new Error('post-place dropped'); }
          return '900001';
        },
        async cancel(_intent, orderId) {
          cancels++;
          await opts.cancelFn(orderId, cancels);
          if (storedOrder && cancels >= 4 && !opts.mutateLookup) {
            storedOrder = { ...storedOrder, terminal: true, status: 'CANCELLED' };
          }
        },
        async lookup(intent) {
          const base = storedOrder && storedOrder.text === intent.text ? storedOrder : null;
          return opts.mutateLookup ? opts.mutateLookup(base, tickNo) : base;
        },
        async proveMissing() {},
        async setLeverage() {},
      }),
    });
    t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });
    await svc.command('setup', {
      confirm: true, requestId: `${opts.prefix}-setup`, bindingVersion: (await svc.state('BINANCE')).bindingVersion,
      credentials: { key: 'k-0123456789', secret: 's-0123456789' },
    }, 'tester');
    const prev = await svc.preview({
      action: 'open', short: 'BINANCE', mode: 'rpi', makerLeg: 'B', pair: ewyPair,
      qty: '10', slice: '10', intervalSec: 60, spreadBps: '0', slippageBps: '20',
      capital: '100000', gateLeverage: '20', shortLeverage: '20', legALeverage: '20', legBLeverage: '20', feeBps: '5', dividend: '0',
    }, 'tester');
    await svc.command('start', { confirm: true, requestId: `${opts.prefix}-start`, previewId: prev.previewId, mode: 'rpi', makerLeg: 'B' }, 'tester');
    return {
      svc,
      get cancels() { return cancels; },
      advance(ms: number) { svcClock += ms; },
      async tick() { tickNo++; await svc.tick(); },
    };
  };

  // (a) 3 次瞬时撤单失败后留 review + pending，下一轮后台自动撤单结清为 paused
  const okCase = await runCase({
    prefix: 'cx-bg-ok-',
    async cancelFn(orderId, count) {
      assert.equal(orderId, '900001');
      if (count <= 3) throw new Error('transient cancel fail');
    },
  });
  await okCase.tick();
  assert.equal(okCase.cancels, 3);
  assert.equal(okCase.svc.readonlyState().job?.status, 'review');
  assert.ok(okCase.svc.readonlyState().job?.pending);
  okCase.advance(35_000);
  await okCase.tick();
  assert.equal(okCase.cancels, 4);
  assert.equal(okCase.svc.readonlyState().job?.pending, null);
  assert.equal(okCase.svc.readonlyState().job?.status, 'paused');

  // (b) 错配订单号触发 pendingIdentityConflict 后拦截自动撤单与后续后台恢复
  const conflictCase = await runCase({
    prefix: 'cx-bg-conflict-',
    async cancelFn(orderId) {
      assert.equal(orderId, '900001');
      throw new Error('transient cancel fail');
    },
    mutateLookup(order, tickNo) {
      if (!order) return null;
      return tickNo >= 2 ? { ...order, id: '900002' } : order;
    },
  });
  await conflictCase.tick();
  assert.equal(conflictCase.cancels, 3);
  assert.equal(conflictCase.svc.readonlyState().job?.status, 'review');
  conflictCase.advance(35_000);
  await conflictCase.tick(); // lookup 返回冲突 id 900002 -> 写入 pendingIdentityConflict 且不调用 cancel
  assert.equal(conflictCase.cancels, 3);
  conflictCase.advance(35_000);
  await conflictCase.tick(); // needsGenericMakerRecovery 已拦截，仍不调用 cancel
  assert.equal(conflictCase.cancels, 3);
  assert.equal(conflictCase.svc.readonlyState().job?.status, 'review');
  assert.ok(conflictCase.svc.readonlyState().job?.pending);

  // (c) 持续瞬时撤单失败达到 MAX_GENERIC_RECOVERY_ATTEMPTS (10 轮) 后停止后台重试
  const budgetCase = await runCase({
    prefix: 'cx-bg-budget-',
    async cancelFn(orderId) {
      assert.equal(orderId, '900001');
      throw new Error('persistent cancel fail');
    },
  });
  await budgetCase.tick();
  assert.equal(budgetCase.cancels, 3);
  for (let i = 0; i < 10; i++) {
    budgetCase.advance(35_000);
    await budgetCase.tick();
  }
  assert.equal(budgetCase.cancels, 33);
  budgetCase.advance(35_000);
  await budgetCase.tick();
  budgetCase.advance(35_000);
  await budgetCase.tick();
  assert.equal(budgetCase.cancels, 33);
  assert.equal(budgetCase.svc.readonlyState().job?.status, 'review');
  assert.ok(budgetCase.svc.readonlyState().job?.pending);
});

test('同币种等量开仓在确认后失去 USDC 汇率，双 FOK 和两种挂单方向均零发单', async t => {
  const clock = Date.now();
  const a = 'BYBIT_FUTURE_BTC_USDC', b = 'OKX_FUTURE_BTC_USDC';
  const pair: PairConfig = { id: 'bybit-okx-btc', legA: { venue: 'BYBIT', symbol: a, side: 'LONG' },
    legB: { venue: 'OKX', symbol: b, side: 'SHORT' }, ratioMode: 'qty', ratio: '1' };
  const read = async () => ({ gate: quoteOf('BYBIT', a, '100', clock), short: quoteOf('OKX', b, '101', clock) });
  for (const strategy of [{ mode: 'fok' }, { mode: 'maker', makerLeg: 'A' }, { mode: 'maker', makerLeg: 'B' }] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'cx-qty-fx-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    const plan: Plan = { ...strategy, action: 'open', short: 'OKX', pair, qty: '10', slice: '10', intervalSec: 60,
      spreadBps: '0', slippageBps: '20', capital: '100000', gateLeverage: '20', shortLeverage: '20', feeBps: '5', dividend: '0' };
    const acc = accountOf(clock, { positionsBySymbol: { [a]: '0', [b]: '0' }, leverageBySymbol: { [a]: '20', [b]: '20' } });
    assert.deepEqual(computePairPricing(await read(), plan, acc, {}, clock).errors, []);
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = pair;
      s.job = { id: 'job-usdc', plan, status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock, pending: null, lastOrders: [] };
    });
    let sends = 0, reserves = 0;
    await executePairBatch({
      book, market: { read, readPair: read }, now: () => clock, reads: privateReads(book),
      client: (): CrossExClient => ({
        async account() { return { ...acc, assetPrices: { USDT: '1' } }; },
        async place() { sends++; throw Error('unexpected order'); },
        async history() { return { orders: [], trades: [] }; }, async lookup() { return null; },
        async proveMissing() {}, async setLeverage() {},
      }),
      checkL205BeforeOpen() { reserves++; }, pause: async () => {}, stopping: () => false, cancelMaker: async () => {},
    });
    assert.match(book.state.job!.message, /缺少 USDC/);
    assert.deepEqual([book.state.job!.status, book.state.job!.pending, sends, reserves], ['paused', null, 0, 0]);
  }
});

test('同币种 USDC 额度舍入归零禁止开仓，首腿后丢汇率保留残腿，已有仓位仍可双腿只减', async t => {
  const a = 'BYBIT_FUTURE_BTC_USDC', b = 'OKX_FUTURE_BTC_USDC';
  const pair: PairConfig = { id: 'bybit-okx-btc', legA: { venue: 'BYBIT', symbol: a, side: 'LONG' },
    legB: { venue: 'OKX', symbol: b, side: 'SHORT' }, ratioMode: 'qty', ratio: '1' };
  for (const scenario of ['tiny', 'lost', 'close'] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'cx-qty-fx-exec-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    const closing = scenario === 'close';
    let clock = Date.now();
    const read = async () => ({ gate: quoteOf('BYBIT', a, closing ? '102' : '100', clock), short: quoteOf('OKX', b, '101', clock) });
    const positions: Record<string, string> = { [a]: closing ? '10' : '0', [b]: closing ? '-10' : '0' };
    const orders = new Map<string, Order>();
    const plan: Plan = { mode: 'fok', action: closing ? 'close' : 'open', short: 'OKX', pair, qty: '10', slice: '10', intervalSec: 60,
      spreadBps: '0', slippageBps: '20', capital: '100000', gateLeverage: '20', shortLeverage: '20', feeBps: '5', dividend: '0' };
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = pair;
      if (closing) {
        setOwnedSymbol(s, a, '10');
        setOwnedSymbol(s, b, '-10');
      }
      s.job = { id: 'job-usdc', plan, status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock, pending: null, lastOrders: [] };
    });
    const amounts: Array<number | null> = [];
    await executePairBatch({
      book, market: { read, readPair: read }, now: () => clock, reads: privateReads(book),
      client: (guard): CrossExClient => ({
        async account() {
          return accountOf(clock, { positionsBySymbol: { ...positions }, leverageBySymbol: { [a]: '20', [b]: '20' },
            assetPrices: closing || orders.size ? {} : { USDC: scenario === 'tiny' ? '0.000001' : '1' } });
        },
        async place(intent) {
          guard!();
          const id = String(orders.size + 1);
          orders.set(intent.text, { ...intent, id, at: clock, terminal: true, filled: intent.qty, average: intent.price, status: 'FILLED' });
          positions[intent.symbol!] = new D(positions[intent.symbol!]!).plus(intent.side === 'BUY' ? intent.qty : '-' + intent.qty).toFixed();
          return id;
        },
        async history() { return { orders: [], trades: [] }; }, async lookup(intent) { return orders.get(intent.text) ?? null; },
        async proveMissing() {}, async setLeverage() {},
      }),
      checkL205BeforeOpen(_plan, amount) { amounts.push(amount); },
      pause: async ms => { clock += ms; }, stopping: () => false, cancelMaker: async () => {},
    });
    const job = book.state.job!;
    if (scenario === 'tiny') {
      assert.match(job.message, /配额预留名义金额/);
      assert.deepEqual([job.status, orders.size, amounts.length], ['paused', 0, 0]);
    } else if (scenario === 'lost') {
      assert.equal(job.status, 'review', job.message);
      assert.deepEqual([orders.size, ownedQtyFor(book.state, a), ownedQtyFor(book.state, b)], [1, '10', '0']);
      assert.deepEqual(amounts, [1010]);
    } else {
      assert.equal(job.status, 'completed', job.message);
      assert.deepEqual([...orders.values()].map(o => o.reduceOnly), [true, true]);
      assert.deepEqual([ownedQtyFor(book.state, a), ownedQtyFor(book.state, b), amounts.length], ['0', '0', 0]);
    }
  }
});

test('R3: MAGMA 1:1 残腿自动补齐不受开仓 spreadBps 钳制，非 limitOnlyVenue 改 IOC 部分成交并遵守分片上限与回退退避', async t => {
  const bybit = 'BYBIT_FUTURE_MAGMA_USDT';
  const binance = 'BINANCE_FUTURE_MAGMA_USDT';
  const magmaPair: PairConfig = {
    id: 'magma-1-1',
    legA: { venue: 'BYBIT', symbol: bybit, side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: binance, side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '1',
  };
  const magmaRule = ruleOf({ step: '1', tick: '0.0001', min: '1', minNotional: '5', maxLimit: '10000' });
  const dir = mkdtempSync(join(tmpdir(), 'cx-magma-repair-'));
  let book = openLedger(dir, () => {});
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
  let clock = Date.parse('2026-12-30T00:00:00Z');
  const batchId = '11111111-2222-4333-8444-555555555555';
  const plan: Plan = {
    mode: 'maker', makerLeg: 'A', action: 'open', short: 'BINANCE', pair: magmaPair,
    qty: '40', slice: '20', intervalSec: 10, spreadBps: '80', slippageBps: '200',
    capital: '10000', gateLeverage: '5', shortLeverage: '5', feeBps: '5', dividend: '0',
  };
  const firstOrder: Order = {
    venue: 'BYBIT', symbol: bybit, side: 'BUY', qty: '20', price: '1.0000', reduceOnly: false,
    orderType: 'LIMIT', tif: 'POC', text: `cx-m-${batchId}`, id: 'ord-m-1',
    at: clock - 1000, filled: '20', average: '1.0000', terminal: true, status: 'FILLED',
  };
  const positions: Record<string, string> = { [bybit]: '20', [binance]: '0' };
  const orders = new Map<string, Order>([[firstOrder.text, firstOrder]]);
  const placed: Intent[] = [];
  let nextFill = '12';
  let binanceBid = '0.9990';
  let binanceBids: [string, string][] = [['0.9990', '12'], ['0.9700', '20']];
  let bybitBids: [string, string][] = [['0.9995', '8'], ['0.9990', '20']];

  book.update(s => {
    s.binding = { uid: '2001', fingerprint: 'fp-magma' };
    s.activePair = magmaPair;
    setOwnedSymbol(s, bybit, '20');
    setOwnedSymbol(s, binance, '0');
    s.job = {
      id: 'job-magma', plan, status: 'review', message: '', done: '20', startOwned: '0', batches: 0,
      nextAt: null, createdAt: clock - 2000, validUntil: clock + 86_400_000, updatedAt: clock,
      pending: null, lastOrders: [firstOrder],
      autoResume: { attempts: 1, until: clock + 86_400_000, generic: true, tries: 0, reduces: 0 },
      genericRepair: {
        batch: batchId, binding: s.bindingVersion, until: clock + 86_400_000, pair: pairKey(magmaPair),
        beforeA: '0', beforeB: '0', beforeDone: '0', maxA: '20', maxB: '20',
        first: firstOrder, target: '20', hedged: '0', reduced: '0', reductions: 0, priorReductions: 0,
      },
    };
  });

  const makeRuntime = () => ({
    book,
    now: () => clock,
    pause: async (ms: number) => { clock += ms; },
    stopping: () => false,
    reads: privateReads(book),
    cancelMaker: async () => {},
    checkL205BeforeOpen: () => () => {},
    market: {
      read: async () => ({
        gate: { ...quoteOf('BYBIT', bybit, '1.0000', clock, magmaRule), bid: '0.9995', ask: '1.0005', bids: bybitBids, asks: [['1.0005', '40']] as [string, string][] },
        short: { ...quoteOf('BINANCE', binance, binanceBid, clock, magmaRule), bid: binanceBid, ask: '1.0000', bids: binanceBids, asks: [['1.0000', '40']] as [string, string][] },
      }),
      readPair: async () => ({
        gate: { ...quoteOf('BYBIT', bybit, '1.0000', clock, magmaRule), bid: '0.9995', ask: '1.0005', bids: bybitBids, asks: [['1.0005', '40']] as [string, string][] },
        short: { ...quoteOf('BINANCE', binance, binanceBid, clock, magmaRule), bid: binanceBid, ask: '1.0000', bids: binanceBids, asks: [['1.0000', '40']] as [string, string][] },
      }),
    },
    client: (): CrossExClient => ({
      async account() {
        return withPositionEvidence(accountOf(clock, { uid: '2001', positionsBySymbol: { ...positions }, leverageBySymbol: { [bybit]: '5', [binance]: '5' } }));
      },
      async history() { return { orders: [], trades: [] }; },
      async place(intent) {
        placed.push(intent);
        const id = `ord-rep-${placed.length}`;
        const filled = D.min(intent.qty, nextFill).toFixed();
        orders.set(intent.text, {
          ...intent, id, at: clock, filled, average: intent.side === 'SELL' ? '0.9990' : '1.0000',
          terminal: true, status: new D(filled).eq(intent.qty) ? 'FILLED' : 'CANCELLED',
        });
        positions[intent.symbol!] = new D(positions[intent.symbol!]!).plus(intent.side === 'BUY' ? filled : '-' + filled).toFixed();
        return id;
      },
      async lookup(intent) { return orders.get(intent.text) ?? null; },
      async proveMissing() {}, async setLeverage() {},
    }),
  });

  // 1) 盘口低于开仓 spreadBps=80（0.9990 vs 1.0000 仅 -10bp），但在 slippageBps=200（限价 0.9791）内有 12 份深度：
  //    应当发 LIMIT/IOC（cx-i-），部分成交 12，返回 partial_hedged，且 slices=1
  await seedPositions(book, makeRuntime().client().account());
  const r1 = await repairGenericResidual(makeRuntime(), () => {}, false, 3);
  assert.equal(r1, 'partial_hedged');
  assert.equal(placed[0]!.tif, 'IOC');
  assert.ok(placed[0]!.text.startsWith(`cx-i-${batchId}-`));
  assert.ok(new D(placed[0]!.price).lt('0.9900'), '保护限价应基于 slippageBps 而非 spreadBps 硬钳制');
  assert.equal(book.state.job!.genericRepair!.hedged, '12');
  assert.equal(book.state.job!.genericRepair!.slices, 1);

  // 2) 保护价内零深度时仍应拒绝并报深度不足
  binanceBids = [['0.9500', '20']];
  await assert.rejects(repairGenericResidual(makeRuntime(), () => {}, false, 3), /深度不足/);

  // 3) 补齐剩余 8 份
  binanceBids = [['0.9990', '20']];
  nextFill = '8';
  const r2 = await repairGenericResidual(makeRuntime(), () => {}, false, 3);
  assert.equal(r2, 'hedged');
  assert.equal(book.state.job!.genericRepair!.hedged, '20');
  assert.equal(ownedQtyFor(book.state, bybit), '20');
  assert.equal(ownedQtyFor(book.state, binance), '-20');

  // 4) rollback IOC 部分成交返还 reductions 且递增 slices；到达 MAX_GENERIC_REPAIR_SLICES 立即拦截
  const dir2 = mkdtempSync(join(tmpdir(), 'cx-magma-rb-'));
  const book2 = openLedger(dir2, () => {});
  t.after(() => { book2.close(); rmSync(dir2, { recursive: true, force: true }); });
  positions[bybit] = '20';
  positions[binance] = '0';
  placed.length = 0;
  book2.update(s => {
    s.binding = { uid: '2001', fingerprint: 'fp-magma' };
    s.activePair = magmaPair;
    setOwnedSymbol(s, bybit, '20');
    setOwnedSymbol(s, binance, '0');
    s.job = {
      id: 'job-magma-rb', plan, status: 'review', message: '', done: '20', startOwned: '0', batches: 0,
      nextAt: null, createdAt: clock - 2000, validUntil: clock + 86_400_000, updatedAt: clock,
      pending: null, lastOrders: [firstOrder],
      autoResume: { attempts: 1, until: clock + 86_400_000, generic: true, tries: 3, reduces: 0 },
      genericRepair: {
        batch: batchId, binding: s.bindingVersion, until: clock + 86_400_000, pair: pairKey(magmaPair),
        beforeA: '0', beforeB: '0', beforeDone: '0', maxA: '20', maxB: '20',
        first: firstOrder, target: '20', hedged: '0', reduced: '0', reductions: 0, priorReductions: 0,
      },
    };
  });
  const rbRuntime = () => ({ ...makeRuntime(), book: book2, reads: privateReads(book2) });
  await seedPositions(book2, rbRuntime().client().account());
  nextFill = '8';
  const rb1 = await repairGenericResidual(rbRuntime(), () => {}, true, 3);
  assert.equal(rb1, 'partial_reduced');
  assert.equal(placed[0]!.tif, 'IOC');
  assert.ok(placed[0]!.text.startsWith(`cx-br-${batchId}-`));
  assert.equal(book2.state.job!.genericRepair!.reduced, '8');
  assert.equal(book2.state.job!.genericRepair!.reductions, 0);
  assert.equal(book2.state.job!.genericRepair!.slices, 1);

  book2.update(s => { s.job!.genericRepair!.slices = MAX_GENERIC_REPAIR_SLICES; });
  await assert.rejects(repairGenericResidual(rbRuntime(), () => {}, true, 3), /分片次数已达上限/);
});

test('R3: 首轮对冲前无关合约推送不误伤平仓/开仓对冲，本组异动仍立即阻断', async t => {
  const bybit = 'BYBIT_FUTURE_MAGMA_USDT';
  const binance = 'BINANCE_FUTURE_MAGMA_USDT';
  const pair: PairConfig = {
    id: 'magma-push',
    legA: { venue: 'BYBIT', symbol: bybit, side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: binance, side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '1',
  };
  for (const mode of ['open-foreign', 'close-foreign', 'open-self-block'] as const) {
    const dir = mkdtempSync(join(tmpdir(), `cx-push-${mode}-`));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let clock = Date.parse('2026-12-30T01:00:00Z');
    const closing = mode === 'close-foreign';
    const positions: Record<string, string> = { [bybit]: closing ? '10' : '0', [binance]: closing ? '-10' : '0' };
    const orders = new Map<string, Order>();
    const plan: Plan = {
      mode: 'maker', makerLeg: 'A', action: closing ? 'close' : 'open', short: 'BINANCE', pair,
      qty: '10', slice: '10', intervalSec: 60, spreadBps: '-200', slippageBps: '50',
      capital: '10000', gateLeverage: '5', shortLeverage: '5', feeBps: '5', dividend: '0',
    };
    book.update(s => {
      s.binding = { uid: '3001', fingerprint: 'fp-push' };
      s.activePair = pair;
      if (closing) { setOwnedSymbol(s, bybit, '10'); setOwnedSymbol(s, binance, '-10'); }
      s.job = {
        id: `job-${mode}`, plan, status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock, pending: null, lastOrders: [],
      };
    });
    const link = {
      ws: { alive: true, uid: '3001' },
      job: `job-${mode}`,
      binding: book.state.bindingVersion,
      version: 1,
      prices: { track() {}, onUpdate: () => () => {}, snapshot: () => null },
      notify: undefined as undefined | ((channel: string, data: Record<string, unknown>) => void),
      lost: undefined as undefined | (() => void),
    };
    let accCalls = 0;
    let pushed = false;
    const pushRule = ruleOf({ step: '1', tick: '0.0001', min: '1' });
    await executePairBatch({
      book,
      link: link as never,
      now: () => clock,
      pause: async ms => { clock += ms; },
      stopping: () => false,
      reads: privateReads(book),
      cancelMaker: async () => {},
      checkL205BeforeOpen: () => () => {},
      market: {
        isBookCurrent: () => {
          if (orders.size === 1 && mode === 'open-self-block' && !pushed) {
            pushed = true;
            link.notify?.('position', {
              user_id: '3001',
              symbol: bybit,
              position_qty: '5',
              attribute: 'COMMON',
            });
          }
          return true;
        },
        read: async () => ({ gate: quoteOf('BYBIT', bybit, '1', clock, pushRule), short: quoteOf('BINANCE', binance, '1', clock, pushRule) }),
        readPair: async () => {
          if (orders.size === 1 && mode !== 'open-self-block' && !pushed) {
            pushed = true;
            queueMicrotask(() => {
              link.notify?.('position', {
                user_id: '3001',
                symbol: 'BYBIT_FUTURE_ETH_USDT',
                position_qty: '5',
                attribute: 'COMMON',
              });
            });
          }
          return {
            gate: { ...quoteOf('BYBIT', bybit, '1', clock, pushRule), bid: '0.9990', ask: '1.0010', bids: [['0.9990', '5000']], asks: [['1.0010', '5000']] },
            short: { ...quoteOf('BINANCE', binance, '1', clock, pushRule), bid: '1.0000', ask: '1.0020', bids: [['1.0000', '5000']], asks: [['1.0020', '5000']] },
          };
        },
      },
      client: (guard): CrossExClient => ({
        async account() {
          accCalls++;
          return accountOf(clock, { uid: '3001', positionsBySymbol: { ...positions }, leverageBySymbol: { [bybit]: '5', [binance]: '5' }, positionVersion: 'pv-1' });
        },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          guard!();
          const id = `ord-${orders.size + 1}`;
          orders.set(intent.text, { ...intent, id, at: clock, filled: intent.qty, average: intent.price, terminal: true, status: 'FILLED' });
          positions[intent.symbol!] = new D(positions[intent.symbol!]!).plus(intent.side === 'BUY' ? intent.qty : '-' + intent.qty).toFixed();
          return id;
        },
        async lookup(intent) { return orders.get(intent.text) ?? null; },
        async proveMissing() {}, async setLeverage() {},
      }),
    });
    if (mode === 'open-self-block') {
      assert.equal(orders.size, 1, '本组合异动推送仍须阻断首轮对冲: ' + book.state.job!.message);
      assert.equal(book.state.job!.status, 'review');
    } else {
      assert.equal(orders.size, 2, `${mode}: 无关合约推送不得阻断首轮对冲: ${book.state.job!.message}`);
      assert.equal(book.state.job!.status, 'completed', book.state.job!.message);
      if (mode === 'open-foreign') assert.ok(accCalls >= 3, '开仓遇无关合约推送应触发快速复核读账');
    }
  }
});

test('R3: 通用数量配比双腿一键平衡（MAGMA 1:1 只减/补齐/防重放/HL IOC/持仓版本变）', async t => {
  const bybit = 'BYBIT_FUTURE_MAGMA_USDT';
  const binance = 'BINANCE_FUTURE_MAGMA_USDT';
  const magmaPair: PairConfig = {
    id: 'magma-bal',
    legA: { venue: 'BYBIT', symbol: bybit, side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: binance, side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '1',
  };
  const magmaRule = ruleOf({ step: '1', tick: '0.0001', min: '1', minNotional: '5', maxLimit: '10000' });
  const dir = mkdtempSync(join(tmpdir(), 'cx-generic-bal-'));
  let clock = Date.parse('2026-12-30T02:00:00Z');
  const positions: Record<string, string> = { [bybit]: '0', [binance]: '0' };
  const orders = new Map<string, Order>();
  const placed: Intent[] = [];
  let posVer = 'pv-magma-1';
  let firstCall = true;
  const svc = openCrossEx({
    dir,
    assertWriter() {},
    now: () => clock,
    pause: async ms => { clock += ms; },
    holdLocks: async () => ({ release() {} }),
    market: {
      read: async () => ({
        gate: { ...quoteOf('BYBIT', bybit, '1', clock, magmaRule), bid: '0.9990', ask: '1.0010', bids: [['0.9990', '500']], asks: [['1.0010', '500']] },
        short: { ...quoteOf('BINANCE', binance, '1.003', clock, magmaRule), bid: '1.0020', ask: '1.0040', bids: [['1.0020', '500']], asks: [['1.0040', '500']] },
      }),
      readPair: async () => ({
        gate: { ...quoteOf('BYBIT', bybit, '1', clock, magmaRule), bid: '0.9990', ask: '1.0010', bids: [['0.9990', '500']], asks: [['1.0010', '500']] },
        short: { ...quoteOf('BINANCE', binance, '1.003', clock, magmaRule), bid: '1.0020', ask: '1.0040', bids: [['1.0020', '500']], asks: [['1.0040', '500']] },
      }),
      readQuoteBySymbol: async (sym) => sym === bybit
        ? { ...quoteOf('BYBIT', bybit, '1', clock, magmaRule), bid: '0.9990', ask: '1.0010', bids: [['0.9990', '500']], asks: [['1.0010', '500']] }
        : { ...quoteOf('BINANCE', binance, '1.003', clock, magmaRule), bid: '1.0020', ask: '1.0040', bids: [['1.0020', '500']], asks: [['1.0040', '500']] },
    },
    clientFactory: (_c, _f, guard) => ({
      async account() {
        return accountOf(clock, { uid: '4001', positionsBySymbol: { ...positions }, leverageBySymbol: { [bybit]: '5', [binance]: '5' }, positionVersion: posVer });
      },
      async history() { return { orders: [], trades: [] }; },
      async place(intent) {
        guard?.();
        placed.push(intent);
        const id = `ord-bal-${placed.length}`;
        // 第一笔开仓对冲 leg 2 拒单，制造 120 / -110 残腿
        if (firstCall && intent.symbol === binance && intent.qty === '10') {
          firstCall = false;
          throw new OrderRejected('模拟残腿拒单');
        }
        const filled = intent.qty;
        orders.set(intent.text, { ...intent, id, at: clock, filled, average: intent.price, terminal: true, status: 'FILLED' });
        positions[intent.symbol!] = new D(positions[intent.symbol!]!).plus(intent.side === 'BUY' ? filled : '-' + filled).toFixed();
        return id;
      },
      async lookup(intent) { return orders.get(intent.text) ?? null; },
      async proveMissing() {}, async setLeverage() {},
    }),
  });
  t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });
  await svc.command('setup', {
    confirm: true, requestId: 'gb-setup', bindingVersion: (await svc.state('BINANCE', 'tester', { pair: magmaPair })).bindingVersion,
    credentials: { key: 'k-0123456789', secret: 's-0123456789' },
  }, 'tester');
  const plan: Plan = {
    mode: 'fok', action: 'open', short: 'BINANCE', pair: magmaPair,
    qty: '120', slice: '120', intervalSec: 60, spreadBps: '0', slippageBps: '50',
    capital: '10000', gateLeverage: '5', shortLeverage: '5', feeBps: '5', dividend: '0',
  };
  const p1 = await svc.preview(plan, 'tester');
  await svc.command('start', { confirm: true, requestId: 'gb-start1', previewId: p1.previewId, mode: 'fok' }, 'tester');
  await svc.tick(); // 120 / -120
  const st1 = await svc.state('BINANCE', 'tester', { pair: magmaPair });
  assert.equal(st1.job?.status, 'completed', st1.job?.message);
  // 再开 10 并制造腿 B 拒单得 130 / -120 残腿 10
  const p2 = await svc.preview({ ...plan, qty: '10', slice: '10' }, 'tester');
  await svc.command('start', { confirm: true, requestId: 'gb-start2', previewId: p2.previewId, mode: 'fok' }, 'tester');
  await svc.tick(); // 130 / -120 残腿 10
  const stRes = await svc.state('BINANCE', 'tester', { pair: magmaPair });
  assert.equal(stRes.job?.status, 'review');
  assert.equal(stRes.ownedBySymbol?.[bybit], '130');
  assert.equal(stRes.ownedBySymbol?.[binance], '-120');

  // 持仓版本变化 -> 拒绝旧预览
  const bpStale = await svc.balancePreview({ strategy: 'reduce', slippageBps: '50', pair: magmaPair }, 'tester');
  assert.equal(bpStale.venue, 'BYBIT');
  assert.equal(bpStale.qty, '10');
  assert.equal(bpStale.reduceOnly, true);
  assert.equal(bpStale.tif, 'FOK');
  assert.equal(bpStale.quoteCoin, 'USDT');
  posVer = 'pv-magma-2';
  await assert.rejects(
    () => svc.command('balance', { confirm: true, requestId: 'gb-bal-stale', previewId: bpStale.previewId }, 'tester'),
    /持仓身份已变化/,
  );

  // 正常执行只减平仓 -> 120 / -120，且 job.done 从 10 减到 0（不误增到 20！）
  const bpReduce = await svc.balancePreview({ strategy: 'reduce', slippageBps: '50', pair: magmaPair }, 'tester');
  const receipt = await svc.command('balance', { confirm: true, requestId: 'gb-bal-ok', previewId: bpReduce.previewId }, 'tester');
  assert.match(receipt.message, /已一键平衡/);
  const after = await svc.state('BINANCE', 'tester', { pair: magmaPair });
  assert.equal(after.ownedBySymbol?.[bybit], '120');
  assert.equal(after.ownedBySymbol?.[binance], '-120');
  assert.equal(after.job?.done, '0');
  assert.ok(placed.at(-1)!.text.startsWith('cx-br-'));
  assert.equal(placed.at(-1)!.reduceOnly, true);

  // 防重放
  await assert.rejects(
    () => svc.command('balance', { confirm: true, requestId: 'gb-bal-replay', previewId: bpReduce.previewId }, 'tester'),
    /预览失效/,
  );
});

test('R3 复核补测：通用一键平衡 hedge(L205/保证金/杠杆变化)、HL IOC(部分/零成交保现场/收紧深度/拒单/回执不明) 与非1:1配比', async t => {
  const bybit = 'BYBIT_FUTURE_MAGMA_USDT';
  const binance = 'BINANCE_FUTURE_MAGMA_USDT';
  const magmaPair: PairConfig = {
    id: 'magma-hedge-bal',
    legA: { venue: 'BYBIT', symbol: bybit, side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: binance, side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '1',
  };
  const magmaRule = ruleOf({ step: '1', tick: '0.0001', min: '1', minNotional: '5', maxLimit: '10000' });
  const dir = mkdtempSync(join(tmpdir(), 'cx-generic-hedge-'));
  let clock = Date.parse('2026-12-30T03:00:00Z');
  const positions: Record<string, string> = { [bybit]: '0', [binance]: '0' };
  const orders = new Map<string, Order>();
  const placed: Intent[] = [];
  let failSecond = false;
  let available = '400000';
  let bnLev = '5';
  let l205Reject = false;
  let l205Released = 0;
  let l205Calls = 0;

  const svc = openCrossEx({
    dir,
    assertWriter() {},
    now: () => clock,
    pause: async ms => { clock += ms; },
    holdLocks: async () => ({ release() {} }),
    checkL205(_req) {
      l205Calls++;
      if (l205Reject) throw new ContractError(409, 'l205_limit', 'L205 额度已满');
      return () => { l205Released++; };
    },
    market: {
      read: async () => ({
        gate: { ...quoteOf('BYBIT', bybit, '1', clock, magmaRule), bid: '0.9990', ask: '1.0010', bids: [['0.9990', '500']], asks: [['1.0010', '500']] },
        short: { ...quoteOf('BINANCE', binance, '1.003', clock, magmaRule), bid: '1.0020', ask: '1.0040', bids: [['1.0020', '500']], asks: [['1.0040', '500']] },
      }),
      readPair: async () => ({
        gate: { ...quoteOf('BYBIT', bybit, '1', clock, magmaRule), bid: '0.9990', ask: '1.0010', bids: [['0.9990', '500']], asks: [['1.0010', '500']] },
        short: { ...quoteOf('BINANCE', binance, '1.003', clock, magmaRule), bid: '1.0020', ask: '1.0040', bids: [['1.0020', '500']], asks: [['1.0040', '500']] },
      }),
      readQuoteBySymbol: async (sym) => sym === bybit
        ? { ...quoteOf('BYBIT', bybit, '1', clock, magmaRule), bid: '0.9990', ask: '1.0010', bids: [['0.9990', '500']], asks: [['1.0010', '500']] }
        : { ...quoteOf('BINANCE', binance, '1.003', clock, magmaRule), bid: '1.0020', ask: '1.0040', bids: [['1.0020', '500']], asks: [['1.0040', '500']] },
    },
    clientFactory: (_c, _f, guard) => ({
      async account() {
        return accountOf(clock, { uid: '4002', available, positionsBySymbol: { ...positions }, leverageBySymbol: { [bybit]: '5', [binance]: bnLev }, positionVersion: 'pv-h-1' });
      },
      async history() { return { orders: [], trades: [] }; },
      async place(intent) {
        guard?.();
        placed.push(intent);
        if (failSecond && intent.symbol === binance) {
          failSecond = false;
          throw new OrderRejected('模拟对冲拒单');
        }
        const id = `ord-h-${placed.length}`;
        orders.set(intent.text, { ...intent, id, at: clock, filled: intent.qty, average: intent.price, terminal: true, status: 'FILLED' });
        positions[intent.symbol!] = new D(positions[intent.symbol!]!).plus(intent.side === 'BUY' ? intent.qty : '-' + intent.qty).toFixed();
        return id;
      },
      async lookup(intent) { return orders.get(intent.text) ?? null; },
      async proveMissing() {}, async setLeverage() {},
    }),
  });
  t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });
  await svc.command('setup', {
    confirm: true, requestId: 'gh-setup', bindingVersion: (await svc.state('BINANCE', 'tester', { pair: magmaPair })).bindingVersion,
    credentials: { key: 'k-0123456789', secret: 's-0123456789' },
  }, 'tester');
  failSecond = true;
  const p = await svc.preview({
    mode: 'fok', action: 'open', short: 'BINANCE', pair: magmaPair,
    qty: '10', slice: '10', intervalSec: 60, spreadBps: '0', slippageBps: '50',
    capital: '10000', gateLeverage: '5', shortLeverage: '5', feeBps: '5', dividend: '0',
  }, 'tester');
  await svc.command('start', { confirm: true, requestId: 'gh-start', previewId: p.previewId, mode: 'fok' }, 'tester');
  await svc.tick(); // 10 / 0

  // 保证金不足拒绝补齐
  available = '0.5';
  await assert.rejects(() => svc.balancePreview({ strategy: 'hedge', slippageBps: '50', pair: magmaPair }, 'tester'), /保证金不足/);
  available = '400000';

  // L205 拒绝补齐且不发单
  l205Reject = true;
  await assert.rejects(() => svc.balancePreview({ strategy: 'hedge', slippageBps: '50', pair: magmaPair }, 'tester'), /L205/);
  l205Reject = false;

  // 杠杆变化拒绝执行
  const bpLev = await svc.balancePreview({ strategy: 'hedge', slippageBps: '50', pair: magmaPair }, 'tester');
  bnLev = '10';
  await assert.rejects(() => svc.command('balance', { confirm: true, requestId: 'gh-lev', previewId: bpLev.previewId }, 'tester'), /杠杆已变化/);
  bnLev = '5';

  // 正常补齐并核销 L205 配额
  const bpOk = await svc.balancePreview({ strategy: 'hedge', slippageBps: '50', pair: magmaPair }, 'tester');
  const beforeRelease = l205Released;
  const res = await svc.command('balance', { confirm: true, requestId: 'gh-ok', previewId: bpOk.previewId }, 'tester');
  assert.match(res.message, /已一键平衡/);
  assert.ok(placed.at(-1)!.text.startsWith('cx-bh-'));
  assert.equal(placed.at(-1)!.reduceOnly, false);
  assert.ok(l205Calls > 0);
  assert.ok(l205Released > beforeRelease, '补齐完成后须释放 L205 预留');
  assert.deepEqual(positions, { [bybit]: '10', [binance]: '-10' });

  // 非 1:1 配比 (1:3) residualInfoForPair 检查
  const ratioPair: PairConfig = {
    id: 'r-1-3',
    legA: { venue: 'BYBIT', symbol: bybit, side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: binance, side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '3',
  };
  const rInfo = residualInfoForPair({ [bybit]: '2', [binance]: '-5' }, ratioPair);
  assert.equal(rInfo.kind, 'residual');
  if (rInfo.kind === 'residual') {
    assert.equal(rInfo.hedgeOrder.qty, '1');
    assert.equal(rInfo.hedgeOrder.symbol, binance);
    assert.equal(rInfo.reduceOrder.symbol, bybit);
  }

  // Hyperliquid IOC 一键平衡：部分成交 / 零成交保留 genericRepair / 收紧深度拒绝 / 拒单 / 回执不明
  const hl = 'HYPERLIQUID_FUTURE_ETH_USDC';
  const bnEth = 'BINANCE_FUTURE_ETH_USDC';
  const hlPair: PairConfig = {
    id: 'hl-eth', legA: { venue: 'HYPERLIQUID', symbol: hl, side: 'LONG' }, legB: { venue: 'BINANCE', symbol: bnEth, side: 'SHORT' },
    ratioMode: 'qty', ratio: '1',
  };
  const hlRule = ruleOf({ step: '0.1', tick: '0.01', min: '0.1', minNotional: '10', maxLimit: '100', hlMaxNotional: HL_MAX_NOTIONAL });
  const hlBookSpec = { native: 'ETH', value: '1', step: '0.1', tick: '0.01', base: 'ETH', quote: 'USDC', source: 'ws' as const, at: clock };
  const hlQuote = () => ({ ...quoteOf('HYPERLIQUID', hl, '100', clock, hlRule), bookSpec: hlBookSpec, bid: hlBid, ask: '100.10', bids: hlBids, asks: [['100.10', '5']] as [string, string][] });
  const bnQuote = () => ({ ...quoteOf('BINANCE', bnEth, '100', clock, hlRule), bid: '100.00', ask: '100.10', bids: [['100.00', '5']] as [string, string][], asks: [['100.10', '5']] as [string, string][] });
  const dirHl = mkdtempSync(join(tmpdir(), 'cx-hl-bal-'));
  const hlPositions: Record<string, string> = { [hl]: '0', [bnEth]: '0' };
  const hlOrders = new Map<string, Order>();
  let hlBid = '100.00';
  let hlBids: [string, string][] = [['100.00', '2']];
  let hlMode: 'partial' | 'zero' | 'reject' | 'evidence' = 'zero';
  const hlSvc = openCrossEx({
    dir: dirHl, assertWriter() {}, now: () => clock, pause: async ms => { clock += ms; }, holdLocks: async () => ({ release() {} }),
    market: {
      read: async () => ({ gate: hlQuote(), short: bnQuote() }),
      readPair: async () => ({ gate: hlQuote(), short: bnQuote() }),
      readQuoteBySymbol: async (sym) => sym === hl ? hlQuote() : bnQuote(),
    },
    clientFactory: () => ({
      async account() {
        return accountOf(clock, { uid: '4003', positionsBySymbol: { ...hlPositions }, leverageBySymbol: { [hl]: '5', [bnEth]: '5' }, positionVersion: 'pv-hl-1' });
      },
      async history() { return { orders: [], trades: [] }; },
      async place(intent) {
        if (hlMode === 'reject') throw new OrderRejected('模拟 HL 拒单');
        if (hlMode === 'evidence') throw new OrderEvidence();
        const id = `ord-hl-${hlOrders.size + 1}`;
        const filled = hlMode === 'zero' ? '0' : '0.8';
        hlOrders.set(intent.text, { ...intent, id, at: clock, filled, average: filled === '0' ? null : intent.price, terminal: true, status: filled === intent.qty ? 'FILLED' : 'CANCELLED' });
        if (filled !== '0') {
          hlPositions[intent.symbol!] = new D(hlPositions[intent.symbol!]!).plus(intent.side === 'BUY' ? filled : '-' + filled).toFixed();
        }
        return id;
      },
      async lookup(intent) { return hlOrders.get(intent.text) ?? null; },
      async proveMissing() {}, async setLeverage() {},
    }),
  });
  t.after(() => { hlSvc.close(); });
  // 通过账本注入带 genericRepair 的 HL 残腿（2 vs 0）
  await hlSvc.command('setup', {
    confirm: true, requestId: 'hl-setup', bindingVersion: (await hlSvc.state('BINANCE', 'tester', { pair: hlPair })).bindingVersion,
    credentials: { key: 'k-0123456789', secret: 's-0123456789' },
  }, 'tester');
  hlPositions[hl] = '2';
  const hlBook = openLedger(dirHl, () => {});
  const batchHl = '22222222-3333-4444-8555-666666666666';
  const firstHl: Order = {
    venue: 'HYPERLIQUID', symbol: hl, side: 'BUY', qty: '2', price: '100', reduceOnly: false, orderType: 'LIMIT', tif: 'POC',
    text: `cx-m-${batchHl}`, id: 'hl-first', at: clock - 1000, filled: '2', average: '100', terminal: true, status: 'FILLED',
  };
  hlBook.update(s => {
    s.activePair = hlPair;
    setOwnedSymbol(s, hl, '2');
    s.job = {
      id: 'job-hl', plan: { mode: 'maker', action: 'open', short: 'BINANCE', pair: hlPair, qty: '4', slice: '2', intervalSec: 10, spreadBps: '0', slippageBps: '50', capital: '1000', gateLeverage: '5', shortLeverage: '5', feeBps: '5', dividend: '0' },
      status: 'review', message: '', done: '2', startOwned: '0', batches: 0, nextAt: null, createdAt: clock - 1000, validUntil: clock + 86_400_000, updatedAt: clock, pending: null, lastOrders: [firstHl],
      genericRepair: { batch: batchHl, binding: s.bindingVersion, until: clock + 86_400_000, pair: pairKey(hlPair), beforeA: '0', beforeB: '0', beforeDone: '0', maxA: '2', maxB: '2', first: firstHl, target: '2', hedged: '0', reduced: '0', reductions: 0, priorReductions: 0 },
    };
  });
  hlBook.close();
  // 重新打开服务以读入注入账本
  const hlSvc2 = openCrossEx({
    dir: dirHl, assertWriter() {}, now: () => clock, pause: async ms => { clock += ms; }, holdLocks: async () => ({ release() {} }),
    market: {
      read: async () => ({ gate: hlQuote(), short: bnQuote() }),
      readPair: async () => ({ gate: hlQuote(), short: bnQuote() }),
      readQuoteBySymbol: async (sym) => sym === hl ? hlQuote() : bnQuote(),
    },
    clientFactory: () => ({
      async account() {
        return accountOf(clock, { uid: '4003', positionsBySymbol: { ...hlPositions }, leverageBySymbol: { [hl]: '5', [bnEth]: '5' }, positionVersion: 'pv-hl-1' });
      },
      async history() { return { orders: [], trades: [] }; },
      async place(intent) {
        if (hlMode === 'reject') throw new OrderRejected('模拟 HL 拒单');
        if (hlMode === 'evidence') throw new OrderEvidence();
        const id = `ord-hl-${hlOrders.size + 1}`;
        const filled = hlMode === 'zero' ? '0' : '0.8';
        hlOrders.set(intent.text, { ...intent, id, at: clock, filled, average: filled === '0' ? null : intent.price, terminal: true, status: filled === intent.qty ? 'FILLED' : 'CANCELLED' });
        if (filled !== '0') {
          hlPositions[intent.symbol!] = new D(hlPositions[intent.symbol!]!).plus(intent.side === 'BUY' ? filled : '-' + filled).toFixed();
        }
        return id;
      },
      async lookup(intent) { return hlOrders.get(intent.text) ?? null; },
      async proveMissing() {}, async setLeverage() {},
    }),
  });
  t.after(() => { hlSvc2.close(); rmSync(dirHl, { recursive: true, force: true }); });
  hlSvc.close();

  // 收紧深度检查：预览 100.00 限价 99.50；确认时买一跌至 99.00（完全在 99.50 外） -> 拒发
  const bpHlTight = await hlSvc2.balancePreview({ strategy: 'reduce', slippageBps: '50', pair: hlPair }, 'tester');
  assert.equal(bpHlTight.tif, 'IOC');
  hlBid = '99.00'; hlBids = [['99.00', '2']];
  await assert.rejects(() => hlSvc2.command('balance', { confirm: true, requestId: 'hl-tight', previewId: bpHlTight.previewId }, 'tester'), /超出预览保护价/);
  hlBid = '100.00'; hlBids = [['100.00', '2']];

  // IOC 零成交保留 genericRepair
  hlMode = 'zero';
  const bpZero = await hlSvc2.balancePreview({ strategy: 'reduce', slippageBps: '50', pair: hlPair }, 'tester');
  const zRes = await hlSvc2.command('balance', { confirm: true, requestId: 'hl-zero', previewId: bpZero.previewId }, 'tester');
  assert.match(zRes.message, /IOC 未成交/);
  assert.ok((await hlSvc2.state('BINANCE', 'tester', { pair: hlPair })).job?.genericRepair, '零成交手动平衡不得清空 genericRepair');

  // IOC 拒单
  hlMode = 'reject';
  const bpRej = await hlSvc2.balancePreview({ strategy: 'reduce', slippageBps: '50', pair: hlPair }, 'tester');
  await assert.rejects(() => hlSvc2.command('balance', { confirm: true, requestId: 'hl-rej', previewId: bpRej.previewId }, 'tester'), /模拟 HL 拒单/);

  // IOC 部分成交 -> 剩余 1.2
  hlMode = 'partial';
  const bpPart = await hlSvc2.balancePreview({ strategy: 'reduce', slippageBps: '50', pair: hlPair }, 'tester');
  const pRes = await hlSvc2.command('balance', { confirm: true, requestId: 'hl-part', previewId: bpPart.previewId }, 'tester');
  assert.match(pRes.message, /仍有剩余残腿/);
  assert.equal(hlPositions[hl], '1.2');

  // 回执不明 -> 保留 pending 原号
  hlMode = 'evidence';
  const bpEv = await hlSvc2.balancePreview({ strategy: 'reduce', slippageBps: '50', pair: hlPair }, 'tester');
  const evRes = await hlSvc2.command('balance', { confirm: true, requestId: 'hl-ev', previewId: bpEv.previewId }, 'tester');
  assert.match(evRes.message, /无法匹配|保留原号/);
  assert.ok((await hlSvc2.state('BINANCE', 'tester', { pair: hlPair })).job?.pending?.text.startsWith('cx-br-'));
});

test('R3 复核补测：runAutoResume 驱动 partial_hedged/partial_reduced 与分片耗尽立即放弃', async t => {
  const bybit = 'BYBIT_FUTURE_MAGMA_USDT';
  const binance = 'BINANCE_FUTURE_MAGMA_USDT';
  const magmaPair: PairConfig = {
    id: 'magma-ar', legA: { venue: 'BYBIT', symbol: bybit, side: 'LONG' }, legB: { venue: 'BINANCE', symbol: binance, side: 'SHORT' },
    ratioMode: 'qty', ratio: '1',
  };
  const magmaRule = ruleOf({ step: '1', tick: '0.0001', min: '1', minNotional: '5', maxLimit: '10000' });
  const batchId = '33333333-4444-4555-8666-777777777777';
  const dir = mkdtempSync(join(tmpdir(), 'cx-ar-slices-'));
  const book = openLedger(dir, () => {});
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
  let clock = Date.parse('2026-12-30T04:00:00Z');
  const first: Order = {
    venue: 'BYBIT', symbol: bybit, side: 'BUY', qty: '20', price: '1.0000', reduceOnly: false, orderType: 'LIMIT', tif: 'POC',
    text: `cx-m-${batchId}`, id: 'ar-m-1', at: clock - 1000, filled: '20', average: '1.0000', terminal: true, status: 'FILLED',
  };
  book.update(s => {
    s.binding = { uid: '4004', fingerprint: 'fp-ar' };
    s.activePair = magmaPair;
    setOwnedSymbol(s, bybit, '20');
    setOwnedSymbol(s, binance, '0');
    s.job = {
      id: 'job-ar', plan: { mode: 'maker', makerLeg: 'A', action: 'open', short: 'BINANCE', pair: magmaPair, qty: '40', slice: '20', intervalSec: 10, spreadBps: '80', slippageBps: '200', capital: '10000', gateLeverage: '5', shortLeverage: '5', feeBps: '5', dividend: '0' },
      status: 'review', message: '', done: '20', startOwned: '0', batches: 0, nextAt: clock - 1, createdAt: clock - 2000, validUntil: clock + 86_400_000, updatedAt: clock - 1000,
      pending: null, lastOrders: [first],
      autoResume: { attempts: 0, until: clock + 86_400_000, generic: true, tries: 0, reduces: 0, done: '20' },
      genericRepair: {
        batch: batchId, binding: s.bindingVersion, until: clock + 86_400_000, pair: pairKey(magmaPair),
        beforeA: '0', beforeB: '0', beforeDone: '0', maxA: '20', maxB: '20', first, target: '20', hedged: '0', reduced: '8', reductions: 0, priorReductions: 0, slices: 1,
      },
    };
  });
  const orders = new Map<string, Order>([[first.text, first]]);
  const runtime = {
    book, now: () => clock, pause: async (ms: number) => { clock += ms; }, stopping: () => false, reads: privateReads(book), cancelMaker: async () => {},
    checkL205BeforeOpen: () => () => {},
    market: {
      read: async () => ({
        gate: { ...quoteOf('BYBIT', bybit, '1', clock, magmaRule), bid: '0.9995', ask: '1.0005', bids: [['0.9500', '20']] as [string, string][], asks: [['1.0005', '20']] as [string, string][] },
        short: { ...quoteOf('BINANCE', binance, '1', clock, magmaRule), bid: '0.9990', ask: '1.0000', bids: [['0.9990', '20']] as [string, string][], asks: [['1.0000', '20']] as [string, string][] },
      }),
      readPair: async () => ({
        gate: { ...quoteOf('BYBIT', bybit, '1', clock, magmaRule), bid: '0.9995', ask: '1.0005', bids: [['0.9500', '20']] as [string, string][], asks: [['1.0005', '20']] as [string, string][] },
        short: { ...quoteOf('BINANCE', binance, '1', clock, magmaRule), bid: '0.9990', ask: '1.0000', bids: [['0.9990', '20']] as [string, string][], asks: [['1.0000', '20']] as [string, string][] },
      }),
    },
    client: (): CrossExClient => ({
      async account() { return withPositionEvidence(accountOf(clock, { uid: '4004', positionsBySymbol: { [bybit]: '12', [binance]: '0' }, leverageBySymbol: { [bybit]: '5', [binance]: '5' } })); },
      async history() { return { orders: [], trades: [] }; },
      async place() { throw new Error('should not place'); },
      async lookup(intent) { return orders.get(intent.text) ?? null; },
      async proveMissing() {}, async setLeverage() {},
    }),
  };
  // 1) partial_reduced 后遇盘口无深度：reduced > 0 锁定 reduce=true，不误增 tries
  book.update(s => { setOwnedSymbol(s, bybit, '12'); s.job!.done = '12'; });
  await seedPositions(book, runtime.client().account());
  await runAutoResume({ runtime, lock: async () => {}, checkLock: () => {}, guardL205: () => {} });
  assert.equal(book.state.job!.autoResume?.tries ?? 0, 0, 'partial_reduced 后遇深度不足不得误累加 tries');

  // 2) 分片次数耗尽立即 giveUp（撤销 autoResume，不空转 40 次）
  book.update(s => {
    s.job!.genericRepair!.slices = MAX_GENERIC_REPAIR_SLICES;
    s.job!.autoResume!.attempts = 0;
    s.job!.autoResume!.nextAt = clock - 1;
  });
  await runAutoResume({ runtime, lock: async () => {}, checkLock: () => {}, guardL205: () => {} });
  assert.equal(book.state.job!.autoResume, undefined, 'repair_slices_exhausted 须立即放弃自动续跑: ' + book.state.job!.message);
  assert.match(book.state.job!.message, /分片次数已达上限/);
});

test('PEPE B 腿原号恢复不继承上一批退避和减仓决策，三轮回退有界，迟到只减与核仓重启保留冷却', async t => {
  const bn = 'BINANCE_FUTURE_1000PEPE_USDT', ok = 'OKX_FUTURE_PEPE_USDT';
  const pair: PairConfig = { id: 'spread', ratio: '1000', ratioMode: 'qty',
    legA: { venue: 'BINANCE', symbol: bn, side: 'LONG' },
    legB: { venue: 'OKX', symbol: ok, side: 'SHORT' } };
  for (const mode of ['normal', 'deep', 'late', 'restart', 'A'] as const) {
    const depthReturns = mode === 'deep', aFirst = mode === 'A';
    let late = mode === 'late', interrupted = mode === 'restart';
    let clock = 1798623224427;
    const until = clock + 86_400_000;
    const dir = mkdtempSync(join(tmpdir(), 'cx-pepe-recovery-'));
    let book = openLedger(dir, () => {}, undefined, () => clock);
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    const plan = parsePlan({ action: 'open', short: 'OKX', mode: 'maker', makerLeg: aFirst ? 'A' : 'B', pair, qty: '8000000',
      slice: '50000', spreadBps: '2', slippageBps: '10', intervalSec: 2, feeBps: '5', dividend: '0',
      capital: '100000', gateLeverage: '5', shortLeverage: '5', ...(depthReturns && { hedgeOrderType: 'market' }) });
    const positions = { [bn]: '2000000', [ok]: '-2000000000' };
    const placed: Intent[] = [];
    const orders = new Map<string, Order>();
    let deep = false;
    const read = async (): Promise<Market> => {
      const gate = quoteOf('BINANCE', bn, '0.0038469', clock, ruleOf({ step: '1', min: '1', tick: '0.0000001', maxLimit: '500000', maxMarket: '500000' }));
      const short = quoteOf('OKX', ok, '0.0000038468', clock, ruleOf({ step: '1000000', min: '1000000', tick: '0.0000000001', maxLimit: '100000000', maxMarket: '100000000' }));
      return {
        gate: { ...gate, bid: '0.0038468', ask: '0.0038469', bids: [['0.0038468', '100000']], asks: [['0.0038469', deep ? '100000' : '1']] },
        short: { ...short, bid: '0.0000038467', ask: '0.0000038468', bids: [['0.0000038467', aFirst ? '1' : '50000000']], asks: [['0.0000038468', '50000000']] },
      };
    };
    const runtime = (): Parameters<typeof executePairBatch>[0] => ({
      book, now: () => clock, stopping: () => false, pause: async ms => { clock += ms; },
      market: { read, readPair: read }, reads: privateReads(book), checkL205BeforeOpen: () => () => {},
      async cancelMaker() { assert.fail('已核清终态'); },
      client: guard => ({
        async account() {
          if (interrupted && placed.length && !book.state.job?.pending) throw new Error('模拟终态已入账、核仓中断');
          return withPositionEvidence(accountOf(clock, { positionsBySymbol: { ...positions }, leverageBySymbol: { [bn]: '5', [ok]: '5' } }));
        },
        async history() { return { orders: [], trades: [] }; },
        async lookup(i) {
          if (late && i.text.startsWith('cx-br-')) return null;
          return orders.get(i.text) ?? null;
        },
        async place(i) {
          guard!();
          assert.equal(book.state.job?.pending?.text, i.text);
          assert.ok(!orders.has(i.text));
          placed.push(i);
          const id = String(1000 + placed.length);
          orders.set(i.text, { ...i, filled: i.qty, average: i.price, status: 'FILLED', id, at: clock, terminal: true });
          if (i.venue === 'BINANCE') positions[bn] = new D(positions[bn]).plus(i.side === 'BUY' ? i.qty : '-' + i.qty).toFixed();
          else positions[ok] = new D(positions[ok]).plus(i.qty).toFixed();
          return id;
        },
        async proveMissing() {}, async setLeverage() {},
      }),
    });
    const notices: string[] = [];
    const resume = async () => {
      clock = Math.max(clock, autoResumeAt(book.state)!);
      await runAutoResume({ runtime: runtime(), lock: async () => {}, checkLock() {}, guardL205() {}, notify(_, text) { notices.push(text); } });
    };
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fixture' };
      s.activePair = pair;
      setOwnedSymbol(s, bn, positions[bn]);
      setOwnedSymbol(s, ok, positions[ok]);
      s.job = { id: 'job', plan, done: '0', startOwned: '2000000', batches: 0, status: 'running', nextAt: clock,
        updatedAt: clock, createdAt: clock, validUntil: until, message: '', pending: null, lastOrders: [],
        autoResume: { attempts: 12, until, done: '0', reduces: 0, tries: 3, generic: true } };
    });
    for (let round = 0; round < 3; round++) {
      const beforeOrder = runtime().client().account();
      const batch = '12345678-1234-4123-8123-123456789ab' + round;
      const id = String(101 + round), filled = aFirst ? '35000' : round ? '50000000' : '35000000';
      const intent: Intent = { text: 'cx-m-' + batch, venue: 'OKX', symbol: ok, side: 'SELL', reduceOnly: false,
        orderType: 'LIMIT', tif: 'POC', qty: '50000000', price: '0.0000038468' };
      if (aFirst) {
        Object.assign(intent, { venue: 'BINANCE', symbol: bn, side: 'BUY', qty: '50000', price: '0.0038468' });
        positions[bn] = new D(positions[bn]).plus(filled).toFixed();
      } else positions[ok] = new D(positions[ok]).minus(filled).toFixed();
      orders.set(intent.text, { ...intent, id, filled, average: intent.price, at: clock, terminal: true, status: round ? 'FILLED' : 'CANCELLED' });
      book.update(s => {
        s.inBatch = true;
        s.pendingAt = clock; s.pendingId = id;
        const j = s.job!;
        j.status = 'review'; j.updatedAt = clock; j.pending = intent; j.nextAt = null;
        j.genericRepair = { batch, pair: pairKey(pair), binding: s.bindingVersion, until, beforeDone: '0',
          beforeA: '2000000', beforeB: '-2000000000', maxA: '50000', maxB: '50000000',
          reduced: '0', hedged: '0', reductions: 0, priorReductions: round };
      });
      await seedPositions(book, beforeOrder);
      assert.equal(autoResumeAt(book.state), clock);
      const since = clock;
      await resume();
      assert.equal(placed.length, round);
      const first = book.state.job!;
      assert.equal(first.autoResume?.tries, 1, first.message);
      assert.equal(first.autoResume?.residualAt, since);
      if (aFirst) {
        assert.equal(first.done, '35000');
        assert.equal(first.autoResume?.attempts, 1);
        assert.match(first.message, /自动恢复（1\/40）/);
        assert.deepEqual(notices, []);
        clock += 3100;
        await resume();
        assert.equal(book.state.job!.autoResume?.tries, 2);
        await resume();
        assert.equal(book.state.job!.autoResume?.tries, 3);
        assert.equal(placed.length, 0);
        await resume();
        assert.equal(placed.length, 1);
        assert.equal(placed[0]!.reduceOnly, true);
        assert.equal(placed[0]!.symbol, bn);
        assert.equal(book.state.job!.done, '0');
        break;
      }
      assert.equal(first.pushChecks?.[0]?.depth?.fillable, '1');
      assert.equal(first.pushChecks?.[0]?.depth?.limit, '0.0038507');
      assert.equal(autoResumeAt(book.state), clock + 100);
      book.close();
      book = openLedger(dir, () => {}, undefined, () => clock);
      deep = depthReturns;
      for (let i = 0; i < 10 && placed.length === round; i++) await resume();
      assert.equal(placed.length, round + 1, book.state.job!.message);
      const sent = placed.at(-1)!;
      assert.equal(sent.tif, 'IOC');
      assert.equal(sent.orderType, 'LIMIT');
      if (deep) {
        assert.equal(sent.symbol, bn);
        assert.equal(sent.qty, '35000');
        assert.equal(sent.reduceOnly, false);
        assert.ok(new D(sent.price).gt('0.0038469'));
        assert.equal(book.state.job!.done, '35000');
        break;
      }
      assert.ok(clock - since >= 3000);
      assert.equal(sent.symbol, ok);
      assert.equal(sent.qty, filled);
      assert.equal(sent.reduceOnly, true);
      if (late) {
        assert.equal(book.state.job!.pending?.text, sent.text);
        book.update(s => {
          s.job!.genericRepair!.pendingChecks = 8;
          s.job!.autoResume!.nextAt = clock + 20000;
        });
        book.close();
        book = openLedger(dir, () => {}, undefined, () => clock);
        markRestart(book, clock);
        assert.equal(autoResumeAt(book.state), clock);
        await resume();
        assert.equal(book.state.job!.genericRepair!.pendingChecks, 9);
        assert.equal(autoResumeAt(book.state), clock + 30000);
        late = false;
        await resume();
        assert.equal(book.state.job!.pending, null);
      }
      const settledAt = clock;
      if (interrupted) {
        assert.equal(book.state.inBatch, true);
        assert.equal(book.state.job!.pending, null);
        interrupted = false;
        book.close();
        clock += 1000;
        book = openLedger(dir, () => {}, undefined, () => clock);
        markRestart(book, clock);
        await resume();
      }
      assert.equal(placed.length, round + 1);
      assert.equal(book.state.job!.autoResume?.reduces, round + 1);
      assert.equal(autoResumeAt(book.state), settledAt + 15000 * (round + 1), mode + ' ' + book.state.job!.message);
      await resume();
      assert.equal(book.state.job!.status, round === 2 ? 'paused' : 'running', book.state.job!.message);
      if (round === 2) assert.equal(book.state.job!.autoResume, undefined);
    }
  }
});

// 与状态机共用真实 SQLite、原号核对和定价，仅替换账户、行情、交易网关与时钟。
function repairReplay(t: TestContext, opening = false, aFirst = false, ratio = 1000) {
  const dir = mkdtempSync(join(tmpdir(), 'cx-repair-budget-'));
  let at = 1_800_000_000_000;
  const now = () => at;
  const a = ratio === 1000 ? 'BINANCE_FUTURE_1000PEPE_USDT' : 'BINANCE_FUTURE_ETH_USDT';
  const b = ratio === 1000 ? 'OKX_FUTURE_PEPE_USDT' : 'OKX_FUTURE_ETH_USDT';
  const pair: PairConfig = { id: 'spread', ratioMode: 'qty', ratio: String(ratio),
    legA: { venue: 'BINANCE', symbol: a, side: 'LONG' }, legB: { venue: 'OKX', symbol: b, side: 'SHORT' } };
  const plan = parsePlan({ action: opening ? 'open' : 'close', short: 'OKX', mode: 'maker', makerLeg: aFirst ? 'A' : 'B', pair,
    qty: '100000', slice: '50000', spreadBps: '-10', slippageBps: '10', intervalSec: 2, feeBps: '5', dividend: '0',
    capital: '100000', gateLeverage: '5', shortLeverage: '5' });
  const until = at + 86_400_000, positions: Record<string, string> = { [a]: '0', [b]: '0' };
  let book = openLedger(dir, () => {}, undefined, now);
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
  const orders = new Map<string, Order>(), attempts: Intent[] = [];
  const options = { place: 'fill', fill: '10000', firstFill: '', noAdd: false, hidden: false, stale: false, minA: '1', accounts: 0 };
  const account = () => withPositionEvidence(accountOf(at, { positionsBySymbol: { ...positions }, leverageBySymbol: { [a]: '5', [b]: '5' } }));
  const read = async (): Promise<Market> => ({
    gate: { ...quoteOf('BINANCE', a, '0.0038469', at, ruleOf({ step: '1', min: options.minA, tick: '0.0000001', maxLimit: '500000' })),
      bid: '0.0038468', ask: '0.0038469', bids: [['0.0038468', '500000']], asks: [['0.0038469', options.noAdd ? '1' : '500000']] },
    short: { ...quoteOf('OKX', b, '0.0000038468', at, ruleOf({ step: '1000000', min: '1000000', tick: '0.0000000001', maxLimit: '100000000' })),
      ruleAt: options.stale ? at - 30_000 : at, bid: '0.0000038467', ask: '0.0000038468',
      bids: [['0.0000038467', '50000000']], asks: [['0.0000038468', '50000000']] },
  });
  const runtime = (): Parameters<typeof executePairBatch>[0] => ({
    book, now, market: { read, readPair: read }, pause: async ms => { at += ms; },
    reads: privateReads(book, now), stopping: () => false, checkL205BeforeOpen: () => () => {},
    async cancelMaker() { assert.fail('不应撤单'); },
    client: guard => ({
      async account() {
        options.accounts++;
        return account();
      },
      async history() { return { orders: [], trades: [] }; },
      async lookup(i) { return options.hidden ? null : orders.get(i.text) ?? null; },
      async place(i, watch) {
        guard!();
        attempts.push(i);
        assert.equal(book.state.job?.pending?.text, i.text);
        if (options.place === 'timeout') throw new Error('超时');
        if (options.place === 'trade') {
          watch!.record([{ positive: true, filled: '1000', at, tradeId: '73', tradePrice: '0.0038468' }]);
          throw new OrderRejected('拒绝同时发现迟到逐笔');
        }
        if (options.place === 'refused') throw new OrderRejected('明确拒单');
        const id = String(200 + attempts.length);
        const filled = i.tif === 'POC' ? options.firstFill : i.text.startsWith('cx-br-') ? i.qty
          : D.min(i.qty, new D(options.fill).times(aFirst ? 1000 : 1)).toFixed();
        positions[i.symbol!] = new D(positions[i.symbol!]).plus(i.side === 'BUY' ? filled : '-' + filled).toFixed();
        orders.set(i.text, { ...i, id, filled, average: filled === '0' ? null : i.price, at, terminal: true,
          status: filled === i.qty ? 'FILLED' : 'CANCELLED' });
        return id;
      },
      async proveMissing() { assert.fail(); }, async setLeverage() { assert.fail(); },
    }),
  });
  async function seed(done = 0, firstFill = 40000, hedged = 0, priorReductions = 0) {
    const base = opening ? done : 100000 - done;
    const batch = '12345678-1234-4123-8123-123456789ab' + Math.floor(done / 10000);
    const price = aFirst ? '0.0038468' : '0.0000038468';
    const first: Order = { text: 'cx-m-' + batch, venue: aFirst ? 'BINANCE' : 'OKX', symbol: aFirst ? a : b,
      side: opening === aFirst ? 'BUY' : 'SELL', reduceOnly: !opening, orderType: 'LIMIT', tif: 'POC',
      qty: aFirst ? '50000' : String(50000 * ratio), price,
      id: String(100 + done), filled: String(firstFill * (aFirst ? 1 : ratio)), average: price, terminal: true,
      status: 'CANCELLED', at: at - 1000 };
    const deltaA = aFirst ? firstFill : hedged, deltaB = aFirst ? hedged : firstFill * ratio;
    positions[a] = String(base + (opening ? deltaA : -deltaA));
    positions[b] = String(-base * ratio + (opening ? -deltaB : deltaB));
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fixture' };
      s.activePair = pair;
      setOwnedSymbol(s, a, positions[a]!);
      setOwnedSymbol(s, b, positions[b]!);
      s.job = { id: 'job', plan, done: String(done + deltaA), startOwned: '0', batches: 0,
        status: firstFill ? 'review' : 'running', nextAt: null, updatedAt: at, createdAt: at, validUntil: until,
        message: '', pending: null, lastOrders: firstFill ? [first] : [],
        autoResume: { attempts: 1, generic: true, until, done: String(done + deltaA), reduces: priorReductions,
          tries: hedged ? 3 : 0, residual: positions[a] + '/' + positions[b], residualAt: at - 4000 },
        genericRepair: firstFill ? { batch, binding: s.bindingVersion, until, pair: pairKey(pair), beforeDone: String(done),
          beforeA: String(base), beforeB: String(-base * ratio), maxA: '50000', maxB: String(50000 * ratio),
          first, target: String(firstFill * (aFirst ? ratio : 1)), reduced: '0',
          hedged: String(hedged), reductions: 0, priorReductions } : undefined,
      };
    }, undefined, firstFill ? first : undefined);
    if (firstFill) await seedPositions(book, account());
  }
  const resume = async () => {
    at = Math.max(at, autoResumeAt(book.state)!);
    await runAutoResume({ runtime: runtime(), lock: async () => {}, checkLock() {}, guardL205() {} });
  };
  const restart = () => {
    book.close();
    book = openLedger(dir, () => {}, undefined, now);
    markRestart(book, at);
  };
  return { get book() { return book; }, get job() { return book.state.job!; }, runtime, seed, resume, restart, now,
    attempts, options, positions, a, b, orders };
}

test('CX-REPAIR-RATIO 循环小数配比回退只减最大安全整步，留下原比例余量', async t => {
  for (const ratio of [3, 7]) {
    const f = repairReplay(t, true, true, ratio);
    await f.seed(0, 10, 1);
    await f.resume();
    assert.deepEqual(f.attempts.map(i => [i.symbol, i.side, i.qty, i.reduceOnly]), [[f.a, 'SELL', '9', true]], f.job.message);
    assert.equal(f.positions[f.a], '1');
    assert.equal(f.positions[f.b], '-1');
    assert.equal(f.job.done, '1');
    assert.equal(f.job.genericRepair!.slices, 1);
    f.restart();
    await f.resume();
    assert.match(f.job.message, /只减零头.*人工/);
    assert.equal(f.job.autoResume, undefined);
    assert.equal(f.attempts.length, 1);
  }
});

test('CX-REPAIR-STEP 平仓补差和开仓回退先只减整步，余量留本批，重启不重复', async t => {
  for (const mode of ['no-hedge', 'zero', 'partial', 'rollback', 'dust', 'exact', 'late'] as const) {
    const opening = mode === 'rollback';
    const f = repairReplay(t, opening, !opening);
    await f.seed(0, 0);
    f.options.firstFill = opening ? '40000000' : mode === 'exact' ? '40000' : '40500';
    f.options.fill = opening ? '10500' : mode === 'partial' ? '10000' : mode === 'dust' ? '40000' : '0';
    const rt = f.runtime(), read = rt.market.readPair!;
    if (mode === 'no-hedge') rt.market.readPair = async (...args) => {
      const q = await read(...args);
      if (f.attempts.length) q.short.asks = [[q.short.ask!, '1']];
      return q;
    };
    await executePairBatch(rt);
    const sent = f.attempts.length;
    assert.equal(sent, mode === 'no-hedge' ? 1 : 2, f.job.message);
    assert.equal(f.job.genericRepair?.target, opening ? '40000' : '40000000');
    f.options.fill = '50000';
    f.options.noAdd = opening;
    f.options.hidden = mode === 'late';
    if (mode === 'late') {
      await f.resume();
      assert.equal(f.job.pending?.text, f.attempts[sent].text);
      f.restart();
      f.options.hidden = false;
    }
    for (let n = 0; n < 12 && autoResumeAt(f.book.state) !== null; n++) await f.resume();
    const qty = opening ? '29000000' : mode === 'partial' ? '30000000' : '40000000';
    assert.deepEqual(f.attempts.slice(sent).map(i => [i.symbol, i.side, i.qty, i.reduceOnly, i.tif]),
      mode === 'dust' ? [] : [[f.b, 'BUY', qty, true, 'IOC']], mode + ' ' + f.job.message);
    if (mode === 'exact') {
      assert.equal(f.job.status, 'running');
      continue;
    }
    assert.equal(f.job.autoResume, undefined);
    assert.match(f.job.message, /只减零头 500000 .*人工/);
    assert.equal(f.positions[f.a], opening ? '10500' : '59500');
    assert.equal(f.positions[f.b], opening ? '-11000000' : '-60000000');
    const batch = f.job.genericRepair!;
    assert.equal(batch.hedged, opening ? '10500' : '40000000');
    assert.equal(batch.reduced, opening ? qty : '0');
    assert.equal(batch.slices ?? 0, mode === 'dust' ? 0 : opening || mode === 'partial' ? 2 : 1);
    assert.equal(batch.reductions, 0);
    f.restart();
    assert.equal(autoResumeAt(f.book.state), null);
  }
});

test('CX-POS-REPAIR 旧账缺持仓证据、证据错批或错任务只保留原进度，不补差也不回退', async t => {
  for (const mode of ['legacy', 'rollback', 'task', 'batch']) {
    const f = repairReplay(t, true);
    await f.seed(0, 40000, mode === 'rollback' ? 10000 : 0);
    f.book.update(s => {
      const j = s.job!, batch = j.genericRepair!;
      if (mode === 'task') j.id = 'other';
      else if (mode === 'batch') batch.positions!.scope = 'wrong';
      else delete batch.positions;
    });
    f.restart();
    await f.resume();
    assert.equal(f.job.autoResume, undefined);
    assert.match(f.job.message, /持仓身份/);
    assert.equal(f.job.genericRepair?.first?.filled, '40000000');
    assert.equal(f.job.genericRepair?.hedged, mode === 'rollback' ? '10000' : '0');
    assert.deepEqual(f.attempts, []);
    f.restart();
    assert.equal(autoResumeAt(f.book.state), null);
  }
});

test('通用修复预算 · 低于名义额又不整步的零头留原仓，临时缺行情不提前交接，可回退仍走只减', async t => {
  for (const mode of ['dust', 'rollback', 'stale'] as const) {
    const f = repairReplay(t, true);
    await f.seed(0, mode === 'rollback' ? 1000 : 700);
    f.options.stale = mode === 'stale';
    await f.resume();
    assert.equal(f.attempts.length, 0);
    if (mode === 'stale') { assert.ok(f.job.autoResume); continue; }
    if (mode === 'dust') {
      assert.equal(f.options.accounts, 2);
      assert.equal(f.job.autoResume, undefined);
      assert.match(f.job.message, /零头.*人工/);
      assert.equal(f.positions[f.b], '-700000');
      assert.equal(f.job.genericRepair!.first!.filled, '700000');
      f.restart();
      assert.equal(autoResumeAt(f.book.state), null);
    } else {
      for (let i = 0; i < 5 && f.job.autoResume && !f.attempts.length; i++) await f.resume();
      assert.deepEqual(f.attempts.map(i => [i.symbol, i.qty, i.reduceOnly]), [[f.b, '1000000', true]]);
    }
  }
});

test('通用修复预算 · 回减后配平的净进度递增，冷却至少 15 秒，不能继承原地回退次数', async t => {
  const f = repairReplay(t, true);
  let prior = 2;
  for (const done of [0, 10000, 20000]) {
    await f.seed(done, 40000, 10000, prior);
    await f.resume();
    assert.equal(f.job.done, String(done + 10000), f.job.message);
    assert.equal(f.job.autoResume!.reduces, 0);
    assert.equal(autoResumeAt(f.book.state), f.now() + 15000);
    assert.equal(f.attempts.at(-1)?.qty, '30000000');
    prior = f.job.autoResume!.reduces!;
    f.restart();
    await f.resume();
    assert.equal(f.job.status, 'running', f.job.message);
  }
});

test('通用修复预算 · 平仓三次正成交按净敞口发第四笔，重启只核原单，分片上限仍生效', async t => {
  for (const mode of ['normal', 'A', 'late', 'slices'] as const) {
    const f = repairReplay(t, false, mode === 'A');
    await f.seed();
    if (mode === 'late') f.options.hidden = true;
    if (mode === 'slices') f.options.fill = '1000';
    await f.resume();
    if (mode === 'late') {
      assert.equal(f.job.genericRepair!.reductions, 1);
      assert.equal(f.job.pending?.text, f.attempts[0].text);
      f.restart();
      f.options.hidden = false;
    }
    for (let i = 0; i < 9 && f.job.autoResume && f.job.genericRepair?.hedged !== f.job.genericRepair?.target; i++) await f.resume();
    assert.equal(f.job.genericRepair!.slices, mode === 'slices' ? MAX_GENERIC_REPAIR_SLICES : 3);
    assert.equal(new Set(f.attempts.map(i => i.text)).size, f.attempts.length);
    assert.ok(f.attempts.every(i => i.reduceOnly && i.text.startsWith('cx-i-')));
    if (mode === 'slices') {
      assert.equal(f.attempts.length, MAX_GENERIC_REPAIR_SLICES);
      assert.match(f.job.message, /分片次数已达上限/);
      assert.equal(f.job.autoResume, undefined);
    } else {
      assert.deepEqual(f.attempts.map(i => i.qty), mode === 'A'
        ? ['40000000', '30000000', '20000000', '10000000'] : ['40000', '30000', '20000', '10000']);
      assert.equal(f.job.done, '40000', f.job.message);
      assert.equal(f.positions[f.a], '60000');
      assert.equal(f.positions[f.b], '-60000000');
      assert.equal(f.job.genericRepair!.reductions, 1);
    }
  }
});

test('CX-CLOSE-RETRY 平仓只减核零或拒绝后至少等一秒、两秒，重启仍快查未决且不多发', async t => {
  for (const mode of ['zero', 'refused', 'late']) {
    const f = repairReplay(t);
    await f.seed();
    f.options.fill = '0';
    f.options.hidden = mode === 'late';
    if (mode === 'refused') f.options.place = 'refused';
    await f.resume();
    assert.equal(f.attempts.length, 1);
    if (mode === 'late') {
      assert.equal(f.job.pending?.text, f.attempts[0].text);
      assert.equal(f.job.genericRepair?.closeRetryAt, undefined);
      assert.ok(autoResumeAt(f.book.state)! - f.now() < 1000);
      f.restart();
      f.options.hidden = false;
      await f.resume();
      assert.equal(f.job.pending, null);
      assert.equal(f.attempts.length, 1);
    }
    for (const delay of [1000, 2000]) {
      const due = f.now() + delay;
      f.restart();
      assert.equal(autoResumeAt(f.book.state), due, mode);
      await f.resume();
      assert.ok(f.now() >= due);
    }
    if (f.job.autoResume) await f.resume();
    assert.equal(f.attempts.length, 3);
    assert.equal(f.job.autoResume, undefined);
    assert.equal(f.job.pending, null);
  }
});

test('通用修复预算 · 仅退回本单预扣，连续拒绝有上限，未知、逐笔反证和终态核零保留次数', async t => {
  for (const mode of ['refused', 'timeout', 'trade', 'zero', 'partial', 'first'] as const) {
    const f = repairReplay(t);
    await f.seed();
    f.options.place = mode;
    if (mode === 'zero') f.options.fill = '0';
    f.book.update(s => { s.job!.genericRepair!.reductions = 1; });
    if (mode === 'first') {
      // 旧首轮对冲没有只减预扣标记，不能从前一次失败中退一次。
      const i: Intent = { text: 'cx-i-' + f.job.genericRepair!.batch + '-0123456789abcdef', symbol: f.a, venue: 'BINANCE',
        side: 'SELL', price: '0.0038468', qty: '40000', reduceOnly: true, tif: 'IOC', orderType: 'LIMIT' };
      f.book.update(s => { s.job!.pending = i; s.inBatch = true; s.pendingAt = f.now(); s.pendingId = '71'; });
      f.positions[f.a] = '90000';
      f.orders.set(i.text, { ...i, id: '71', at: f.now(), terminal: true, status: 'CANCELLED', filled: '10000', average: i.price });
      await reconcileGenericPending(f.runtime());
      assert.equal(f.job.genericRepair!.reductions, 1);
      assert.equal(f.job.genericRepair!.slices, 1);
      continue;
    }
    await f.resume();
    assert.equal(f.job.genericRepair!.reductions, ['partial', 'refused'].includes(mode) ? 1 : 2, mode);
    if (mode === 'refused') {
      f.restart();
      await f.resume();
      assert.ok(f.job.autoResume);
      await f.resume();
      assert.equal(f.attempts.length, 3);
      assert.equal(f.job.pending, null);
      assert.equal(f.job.autoResume, undefined);
      assert.match(f.job.message, /连续.*未获受理/);
    } else if (mode === 'zero') {
      await f.resume();
      await f.resume();
      assert.equal(f.attempts.length, 2);
      assert.equal(f.job.autoResume, undefined);
      assert.equal(f.job.genericRepair!.reductions, 3);
    } else if (mode === 'timeout' || mode === 'trade') {
      assert.equal(f.job.pending?.text, f.attempts[0].text);
      f.restart();
      if (autoResumeAt(f.book.state) !== null) await f.resume();
      assert.equal(f.attempts.length, 1);
      assert.equal(f.job.genericRepair!.reductions, 2);
    }
  }
});

test('通用修复预算 · 已配平末批不足最小量时暂停保留实际进度，其他报价错误不撤续跑', async t => {
  for (const mode of ['open', 'close', 'notional', 'stale', 'start', 'split'] as const) {
    const f = repairReplay(t, mode !== 'close');
    const done = mode === 'start' ? 0 : mode === 'split' ? 40000 : 99000;
    await f.seed(done, 0);
    f.options.minA = mode === 'start' ? '120000' : mode === 'split' ? '40000' : mode === 'notional' ? '1' : '2000';
    f.options.stale = mode === 'stale';
    await executePairBatch(f.runtime());
    assert.equal(f.attempts.length, 0);
    assert.equal(f.job.done, String(done));
    if (mode === 'open' || mode === 'close' || mode === 'notional') {
      assert.equal(f.job.status, 'paused', f.job.message);
      assert.equal(f.job.autoResume, undefined);
      assert.match(f.job.message, /99000.*100000.*1000.*2000/);
      f.restart();
      assert.equal(autoResumeAt(f.book.state), null);
    } else assert.ok(f.job.autoResume, mode);
  }
});

async function pendingMaker(t: TestContext, bound: boolean) {
  const f = repairReplay(t, true);
  await f.seed(0, 0);
  const start = f.now();
  const intent: Intent = { text: 'cx-m-12345678-1234-4123-8123-123456789ab0', venue: 'OKX', symbol: f.b, side: 'SELL',
    qty: '50000000', price: '0.0000038468', tif: 'POC', reduceOnly: false, orderType: 'LIMIT' };
  const live: Order = { ...intent, id: '811', at: start, filled: '0', average: null, terminal: false, status: 'OPEN' };
  f.orders.set(intent.text, live);
  f.book.update(s => {
    s.job!.status = 'review'; s.job!.pending = intent; s.inBatch = true; s.pendingAt = start; s.pendingId = bound ? live.id : null;
  });
  return { f, start, intent, live };
}

async function cancelReplay(t: TestContext, mode: '100004' | '100007' | '100002' | '100005' | '199999' | 'conflict' | 'limited' | 'settled',
  { cancelMs = 0, limitedMs = 0, renew = false, slowLookup = false } = {}) {
  const { f, start, intent, live } = await pendingMaker(t, true);
  const attempts: number[] = [], lookups: number[] = [];
  const runtime = f.runtime(), client = runtime.client;
  let limitedUntil = 0;
  runtime.client = guard => {
    const api = client(guard), lookup = api.lookup;
    api.readBackoff = () => {
      if (renew && limitedUntil && f.now() >= limitedUntil) limitedUntil = start + 5000;
      return Math.max(0, limitedUntil - f.now());
    };
    api.lookup = async (...args) => {
      lookups.push(f.now() - start);
      if (slowLookup && attempts.length === 2) await runtime.pause(2000);
      return lookup(...args);
    };
    return api;
  };
  const api = createClient({ key: 'fixture', secret: 'fixture' }, async () => assert.fail('禁止 REST 撤单'), () => {}, '1001');
  runtime.cancelMaker = async (i, id) => api.cancel!(i, id, watchEvidence(f.book), {
    uid: '1001', alive: true, close() {},
    async request(channel, payload, check) {
      check();
      assert.equal(channel, 'cancel_order');
      assert.equal(payload, live.id);
      attempts.push(f.now() - start);
      await runtime.pause(cancelMs);
      if (mode === 'conflict') f.orders.set(i.text, { ...live, id: '812' });
      limitedUntil = f.now() + (mode === 'limited' ? 5000 : limitedMs);
      if (mode === 'settled') f.orders.set(i.text, { ...live, terminal: true, status: 'CANCELLED', at: f.now() + 1 });
      return { result: { code: mode.startsWith('1') ? mode : '100004',
        ...(mode === '100005' && { label: 'TRADE_ORDER_NOT_FOUND_ERROR' }) }, payload: '' };
    },
  });
  if (mode === 'settled') await reconcileGenericPending(runtime);
  else await assert.rejects(reconcileGenericPending(runtime));
  assert.equal(f.job.pending?.text, mode === 'settled' ? undefined : intent.text);
  assert.equal(f.attempts.length, 0);
  return { attempts, lookups, elapsed: f.now() - start };
}

test('通用修复预算 · WS 撤单超时与网络错误每秒只重试原号，鉴权、查无、冲突、限频不重撤', async t => {
  for (const mode of ['100004', '100007', '100002', '100005', '199999', 'conflict', 'limited', 'settled'] as const) {
    const { attempts } = await cancelReplay(t, mode);
    assert.deepEqual(attempts, mode === '100004' || mode === '100007' ? [0, 1000, 2000] : [0], mode);
  }
});

test('通用撤余窗口 · 重撤不能延长首撤三秒截止，慢响应后不越窗查撤', async t => {
  const slow = await cancelReplay(t, '100004', { cancelMs: 1250 });
  assert.deepEqual(slow, { attempts: [0, 1500], lookups: [0, 1500], elapsed: 3000 });
  // 窗内已发请求允许返回，不能再查或重撤。
  const late = await cancelReplay(t, '100007', { cancelMs: 1500 });
  assert.deepEqual(late, { attempts: [0, 1750], lookups: [0, 1750], elapsed: 3250 });
  const lookup = await cancelReplay(t, '100004', { slowLookup: true });
  assert.deepEqual(lookup, { attempts: [0, 1000], lookups: [0, 250, 500, 750, 1000, 1250], elapsed: 3250 });
});

test('通用撤余窗口 · 限频跨窗保留原号，窗内解限才可查单，延长限频后停止', async t => {
  const blocked = await cancelReplay(t, 'limited');
  assert.deepEqual(blocked.lookups, [0]);
  assert.deepEqual(blocked.attempts, [0]);
  const recovered = await cancelReplay(t, 'settled', { limitedMs: 1250 });
  assert.deepEqual(recovered, { attempts: [0], lookups: [0, 1250], elapsed: 1250 });
  const renewed = await cancelReplay(t, '100004', { limitedMs: 1250, renew: true });
  assert.deepEqual(renewed, { attempts: [0], lookups: [0], elapsed: 1250 });
  const boundary = await cancelReplay(t, '100004', { limitedMs: 3000 });
  assert.deepEqual(boundary.lookups, [0]);
  assert.deepEqual(boundary.attempts, [0]);
});

test('通用撤余窗口 · 无受理号也按时停查，窗内在途终态可核，迟到活单只保护性首撤', async t => {
  for (const mode of ['boundary', 'late-terminal', 'late-open', 'late-id', 'late-conflict'] as const) {
    const { f, start, intent, live } = await pendingMaker(t, false);
    const runtime = f.runtime(), client = runtime.client, pause = runtime.pause;
    const lookups: number[] = [], cancels: [number, string, string][] = [];
    // 恢复查撤 5 秒，未取得受理号也不能超过另加的 3 秒撤余窗口。
    runtime.client = guard => ({
      ...client(guard),
      async lookup() {
        const at = f.now() - start;
        lookups.push(at);
        if (at < 7500 || (mode === 'boundary' && at < 8000) || mode === 'late-id' || mode === 'late-conflict') return null;
        if (at === 7500) await pause(750);
        return mode === 'late-open' ? live : { ...live, terminal: true, status: 'CANCELLED', at: f.now() };
      },
    });
    runtime.pause = async ms => {
      await pause(ms);
      if ((mode === 'late-id' || mode === 'late-conflict') && f.now() - start === 8000) {
        const watch = watchEvidence(f.book)!;
        watch.record([{ orderId: live.id }]);
        if (mode === 'late-conflict') watch.record([{ identityConflict: true, conflict: true }]);
      }
    };
    runtime.cancelMaker = async (i, id) => { cancels.push([f.now() - start, i.text, id]); };
    const result = await reconcileGenericPending(runtime).then(() => 'settled', () => 'pending');
    assert.deepEqual(lookups, Array.from({ length: 16 }, (_, i) => i * 500), mode);
    assert.equal(result, mode === 'late-terminal' ? 'settled' : 'pending', mode);
    assert.equal(f.job.pending?.text, mode === 'late-terminal' ? undefined : intent.text);
    assert.deepEqual(cancels, mode === 'late-open' || mode === 'late-id'
      ? [[mode === 'late-id' ? 8000 : 8250, intent.text, live.id]] : [], mode);
    assert.equal(f.attempts.length, 0);
  }
});
