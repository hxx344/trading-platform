import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createClient, NON_FATAL_REJECTION } from '../src/crossex/client.ts';
import { privateReads } from '../src/crossex/evidence.ts';
import { executeBatch, type Runtime } from '../src/crossex/execution.ts';
import { executePairBatch } from '../src/crossex/generic-exec.ts';
import { ledgerStore, openLedger } from '../src/crossex/ledger.ts';
import { lighterOrderIssue } from '../src/crossex/lighter-rules.ts';
import { executionPrices } from '../src/crossex/maker-market.ts';
import type { Market, MarketFeed, Quote, Rule } from '../src/crossex/market.ts';
import { computePairPricing, pairWaitRisk } from '../src/crossex/pair-pricing.ts';
import { fxRateForCoin, legacyKoruPair, resolvePair } from '../src/crossex/pair.ts';
import { portfolioRisk } from '../src/crossex/portfolio-risk.ts';
import type { Account, CrossExClient, Intent, Job, Order, PairConfig, Plan, Venue } from '../src/crossex/types.ts';

const NOW = 1_780_000_000_000;

function baseRule(overrides: Partial<Rule> = {}): Rule {
  return {
    step: '1',
    min: '1',
    minNotional: '5',
    tick: '0.01',
    maxLimit: '10000',
    maxMarket: '5000',
    defaultLeverage: '10',
    supportRpi: true,
    supportCross: true,
    tiers: [{ min: '0', max: '1000000', leverage: '50', maintenance: '0.01', deduction: '0' }],
    ...overrides,
  };
}

function makeQuote(venue: Venue, symbol: string, px: string, at: number, overrides: Partial<Quote> = {}): Quote {
  const quoteCoin = symbol.endsWith('_USDC') ? 'USDC' : 'USDT';
  const bid = px;
  const ask = (Number(px) + 0.01).toFixed(2);
  return {
    venue,
    symbol,
    quoteCoin,
    at,
    bid,
    ask,
    bids: [[bid, '10000']],
    asks: [[ask, '10000']],
    mark: px,
    markAt: at,
    funding: '0',
    nextFunding: at + 3_600_000,
    rule: baseRule(),
    ruleAt: at,
    capacity: '500000',
    capacityAt: at,
    capacityError: null,
    error: null,
    ...(venue === 'GATE' || venue === 'OKX' ? { bookSpec: { at, value: '1', native: symbol } } : {}),
    ...overrides,
  };
}

function makeAccount(at: number, overrides: Partial<Account> = {}): Account {
  return {
    uid: '1001',
    at,
    available: '10000',
    equity: '10000',
    initialMargin: '0',
    maintenanceMargin: '0',
    openBlocked: null,
    openOrders: [],
    positions: { GATE: '0', BINANCE: '0', OKX: '0' },
    positionsBySymbol: {},
    leverage: { GATE: '10', BINANCE: '10', OKX: '10' },
    leverageBySymbol: {},
    risks: {},
    risksBySymbol: {},
    assetCoins: ['USDT', 'USDC'],
    assetPrices: { USDT: '1', USDC: '1' },
    positionVersion: 'flat',
    ...overrides,
  };
}

test('Lighter 限价单规格核验：拦截低于 min_base_amount (rule.min) 的开仓与只减委托', () => {
  const q = makeQuote('LIGHTER', 'LIGHTER_FUTURE_TRUMP_USDC', '10', NOW, {
    rule: baseRule({ step: '0.01', min: '3', minNotional: '10', tick: '0.0001', maxLimit: '10000', maxMarket: '0' }),
    bookSpec: {
      at: NOW,
      value: '1',
      native: 'TRUMP:15',
      step: '0.01',
      tick: '0.0001',
      lighter: { minQuote: '10', maxQuote: '50000', maxBase: '50000', maxPrice: '10000', reduceOnly: false },
    },
  });
  // 名义额 2.5 * 10 = 25 >= 10，但数量 2.5 < rule.min (3) -> 开仓与只减均须拦截
  assert.match(lighterOrderIssue(q, '2.5', '10', false) ?? '', /超出合约规格/);
  assert.match(lighterOrderIssue(q, '2.5', '10', true) ?? '', /超出合约规格/);
  assert.equal(lighterOrderIssue(q, '3', '10', false), undefined);
  assert.equal(lighterOrderIssue(q, '3', '10', true), undefined);
});

test('通用双腿首腿异步 REJECT/FAIL：无 receipts 场景致命拒单立即暂停，未归类 FAIL 累计 3 次熔断撤权，FOK 流动性未成交保持续跑', async () => {
  const pair: PairConfig = {
    id: 'bybit-bn-eth',
    legA: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_ETH_USDT', side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '1',
  };

  async function runScenario(opts: {
    mode: Plan['mode'];
    action: Plan['action'];
    qty: string;
    slice: string;
    autoResume?: boolean;
    orderStatus: Order['status'];
    rejection?: string;
    ticks?: number;
  }) {
    const dir = mkdtempSync(join(tmpdir(), 'cx-audit-first-'));
    const book = openLedger(dir, () => {});
    let clock = NOW;
    const placed: Intent[] = [];
    try {
      const ownedBySymbol = opts.action === 'close'
        ? { [pair.legA.symbol]: '20', [pair.legB.symbol]: '-20' }
        : { [pair.legA.symbol]: '0', [pair.legB.symbol]: '0' };
      const validUntil = clock + 3_600_000;
      const plan: Plan = {
        pair,
        mode: opts.mode,
        action: opts.action,
        short: 'BINANCE',
        qty: opts.qty,
        slice: opts.slice,
        intervalSec: 5,
        spreadBps: '-50',
        slippageBps: '30',
        capital: '10000',
        gateLeverage: '10',
        shortLeverage: '10',
        legALeverage: '10',
        legBLeverage: '10',
        feeBps: '5',
        dividend: '0',
      };
      book.update(s => {
        s.binding = { uid: '1001', fingerprint: 'fp-1' };
        s.activePair = pair;
        s.ownedBySymbol = { ...ownedBySymbol };
        s.job = {
          id: 'job-1',
          status: 'running',
          plan,
          done: '0',
          batches: 0,
          nextAt: null,
          validUntil,
          pending: null,
          lastOrders: [],
          message: '运行中',
          createdAt: clock,
          updatedAt: clock,
          ...(opts.autoResume ? { autoResume: { generic: true, until: validUntil, attempts: 0, done: '0' } } : {}),
        };
      });

      const market: Market = {
        gate: makeQuote('BYBIT', pair.legA.symbol, '100', clock),
        short: makeQuote('BINANCE', pair.legB.symbol, '100.2', clock),
      };
      const account = makeAccount(clock, {
        positionsBySymbol: { ...ownedBySymbol },
        leverageBySymbol: { [pair.legA.symbol]: '10', [pair.legB.symbol]: '10' },
      });
      const runtime: Runtime = {
        book,
        now: () => clock,
        pause: async ms => { clock += ms; },
        stopping: () => false,
        reads: privateReads(book),
        cancelMaker: async () => {},
        market: {
          read: async () => market,
          readPair: async () => ({
            gate: { ...market.gate, at: clock, markAt: clock, ruleAt: clock, capacityAt: clock },
            short: { ...market.short, at: clock, markAt: clock, ruleAt: clock, capacityAt: clock },
          }),
        },
        client: (guard): CrossExClient => ({
          account: async () => ({ ...account, at: clock }),
          history: async () => ({ orders: [], trades: [] }),
          place: async intent => {
            guard?.();
            placed.push(intent);
            return String(8000 + placed.length);
          },
          lookup: async (intent, orderId) => ({
            ...intent,
            id: orderId ?? '8001',
            at: clock,
            terminal: true,
            status: opts.orderStatus,
            filled: '0',
            average: null,
            ...(opts.rejection ? { rejection: opts.rejection } : {}),
          }),
          proveMissing: async () => {},
          setLeverage: async () => {},
        }),
      };

      const loops = opts.ticks ?? 1;
      for (let i = 0; i < loops; i++) {
        if (i > 0 && book.state.job?.status === 'paused' && book.state.job.autoResume) {
          book.update(s => { s.job!.status = 'running'; });
        }
        if (book.state.job?.status !== 'running') break;
        await executePairBatch(runtime);
      }
      return { job: book.state.job!, placedCount: placed.length };
    } finally {
      book.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 1. 双 FOK 开仓首腿异步致命拒单 -> 第 1 批立即暂停并保留拒单原因（不继续保持 running 死循环）
  const fokFatal = await runScenario({
    mode: 'fok', action: 'open', qty: '10', slice: '10',
    orderStatus: 'REJECT', rejection: '可用保证金不足，委托已拒绝',
  });
  assert.equal(fokFatal.placedCount, 1);
  assert.equal(fokFatal.job.status, 'paused');
  assert.equal(fokFatal.job.nextAt, null);
  assert.match(fokFatal.job.message, /可用保证金不足，委托已拒绝/);

  // 2. RPI 平仓首腿异步 FAIL 致命拒单 -> 第 1 批立即暂停
  const rpiCloseFatal = await runScenario({
    mode: 'rpi', action: 'close', qty: '20', slice: '10', autoResume: true,
    orderStatus: 'FAIL', rejection: 'CrossEx 专户未获 RPI 做市权限，委托已拒绝，未切换模式',
  });
  assert.equal(rpiCloseFatal.placedCount, 1);
  assert.equal(rpiCloseFatal.job.status, 'paused');
  assert.equal(rpiCloseFatal.job.nextAt, null);
  assert.match(rpiCloseFatal.job.message, /未获 RPI 做市权限/);

  // 3. 单批 Maker 开仓（qty === slice，无 receipts）首腿异步未知 FAIL -> 立即暂停，不无授权连跑
  const singleMakerFail = await runScenario({
    mode: 'maker', action: 'open', qty: '10', slice: '10',
    orderStatus: 'FAIL', ticks: 3,
  });
  assert.equal(singleMakerFail.placedCount, 1);
  assert.equal(singleMakerFail.job.status, 'paused');
  assert.equal(singleMakerFail.job.unknownRejects?.count, 1);

  // 4. 分批任务连续 3 笔未归类异步 FAIL -> 累计 unknownRejects=3 并撤销 autoResume 熔断暂停
  const splitUnknownFail = await runScenario({
    mode: 'fok', action: 'open', qty: '30', slice: '10', autoResume: true,
    orderStatus: 'FAIL', ticks: 4,
  });
  assert.equal(splitUnknownFail.placedCount, 3);
  assert.equal(splitUnknownFail.job.status, 'paused');
  assert.equal(splitUnknownFail.job.unknownRejects?.count, 3);
  assert.equal(splitUnknownFail.job.autoResume, undefined);
  assert.match(splitUnknownFail.job.message, /连续 3 笔 REJECT/);

  // 5. 正向对照：双 FOK 首腿 NON_FATAL_REJECTION（流动性不足）保持 running 按间隔重试
  const fokLiquidityMiss = await runScenario({
    mode: 'fok', action: 'open', qty: '10', slice: '10',
    orderStatus: 'REJECT', rejection: NON_FATAL_REJECTION,
  });
  assert.equal(fokLiquidityMiss.placedCount, 1);
  assert.equal(fokLiquidityMiss.job.status, 'running');
  assert.equal(fokLiquidityMiss.job.unknownRejects, undefined);
  assert.equal(fokLiquidityMiss.job.nextAt, NOW + 5000);
});

test('KORU Maker/RPI 多组合共享专户：批内逾 6s 续挂子单刷新 priceRisk，不按 2× 无杠杆名义额误停或虚扣保证金', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-audit-koru-risk-'));
  let clock = NOW;
  const store = ledgerStore();
  const koruPair = legacyKoruPair('BINANCE');
  const peerPair: PairConfig = {
    id: 'bybit-bn-btc',
    legA: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_BTC_USDT', side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_BTC_USDT', side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '1',
  };
  const primaryBook = openLedger(dir, () => {}, undefined, () => clock, undefined, store, 'primary');
  const peerBook = openLedger(dir, () => {}, undefined, () => clock, undefined, store, 'peer', peerPair);
  try {
    const validUntil = clock + 3_600_000;
    const plan: Plan = {
      mode: 'maker',
      action: 'open',
      short: 'BINANCE',
      qty: '20',
      slice: '20',
      intervalSec: 5,
      spreadBps: '0',
      slippageBps: '20',
      capital: '1000',
      gateLeverage: '20',
      shortLeverage: '20',
      feeBps: '5',
      dividend: '0',
    };
    primaryBook.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp-shared' };
      s.activePair = koruPair;
      s.portfolio = {
        version: 1,
        limits: { maxTotalUsd: '0', maxPairUsd: '0', concurrency: 2 },
        saved: [{ ...peerPair, id: 'peer' }],
      };
      s.job = {
        id: 'job-koru',
        status: 'running',
        plan,
        startOwned: '0',
        done: '0',
        batches: 0,
        nextAt: null,
        validUntil,
        pending: null,
        lastOrders: [],
        message: '运行中',
        createdAt: clock,
        updatedAt: clock,
      };
    });
    peerBook.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp-shared' };
      s.activePair = peerPair;
      s.ownedBySymbol = { [peerPair.legA.symbol]: '1', [peerPair.legB.symbol]: '-1' };
    });

    const risk = portfolioRisk(store, () => clock);
    assert.equal(risk.peers('primary').length, 1);

    // 20 股 × $100 = $2,000 单边名义额（2× 无杠杆名义额 = $4,000 > available $1,000，20× 杠杆真实保证金约 $220 < $1,000）
    let gateBid = '99.90';
    let gateAsk = '100.00';
    let shortBid = '100.20';
    let shortAsk = '100.25';
    const positions = { GATE: '0', BINANCE: '0', OKX: '0' };
    const orders = new Map<string, Order>();
    const observedMargins: string[] = [];
    let makerPlaces = 0;

    const readMarket = async (): Promise<Market> => ({
      gate: makeQuote('GATE', 'GATE_FUTURE_KORU_USDT', gateBid, clock, {
        bid: gateBid,
        ask: gateAsk,
        bids: [[gateBid, '500']],
        asks: [[gateAsk, '500']],
        mark: '100.00',
      }),
      short: makeQuote('BINANCE', 'BINANCE_FUTURE_KORU_USDT', shortBid, clock, {
        bid: shortBid,
        ask: shortAsk,
        bids: [[shortBid, '500']],
        asks: [[shortAsk, '500']],
        mark: '100.20',
      }),
    });

    const readAccount = (): Account => {
      const acc = makeAccount(clock, {
        available: '1000',
        equity: '1200',
        positions: { ...positions },
        positionsBySymbol: {
          GATE_FUTURE_KORU_USDT: positions.GATE,
          BINANCE_FUTURE_KORU_USDT: positions.BINANCE,
          OKX_FUTURE_KORU_USDT: positions.OKX,
        },
        leverage: { GATE: '20', BINANCE: '20', OKX: '20' },
      });
      risk.observe('primary', acc);
      return acc;
    };

    const runtime: Runtime = {
      book: primaryBook,
      now: () => clock,
      pause: async ms => {
        clock += ms;
        // 第 1 张子单挂满 > 6s 后将空腿买一上移触发有利追价撤单，使批内在 > 6s 时进入第 2 张续挂子单
        if (makerPlaces === 1 && clock - NOW >= 6500) {
          gateBid = '100.00';
          gateAsk = '100.10';
          shortBid = '100.40';
          shortAsk = '100.45';
        }
      },
      stopping: () => false,
      reads: privateReads(primaryBook),
      portfolioScope: 'primary',
      priceRisk: (p, m, a) => risk.priceRisk('primary', p, m, a),
      checkL205BeforeOpen: (p, notionalUsd, reserve = true, singleMargin) => {
        const release = risk.reserve('primary', resolvePair(p), notionalUsd, reserve, () => () => {}, singleMargin);
        const current = store.reservations.get('primary');
        if (current) observedMargins.push(current.margin);
        return release;
      },
      cancelMaker: async (_intent, orderId) => {
        const existing = [...orders.values()].find(o => o.id === orderId);
        if (existing && !existing.terminal) {
          orders.set(existing.text, { ...existing, status: 'CANCELLED', terminal: true, at: clock });
        }
      },
      market: {
        read: readMarket,
        readQuote: async venue => (venue === 'GATE' ? (await readMarket()).gate : (await readMarket()).short),
      },
      client: (guard): CrossExClient => ({
        account: async () => readAccount(),
        history: async () => ({ orders: [], trades: [] }),
        place: async intent => {
          guard?.();
          const id = String(9000 + orders.size + 1);
          if (intent.venue === 'GATE') {
            makerPlaces++;
            if (makerPlaces === 1) {
              orders.set(intent.text, {
                ...intent, id, at: clock, terminal: false, status: 'OPEN', filled: '0', average: null,
              });
            } else {
              positions.GATE = '20';
              orders.set(intent.text, {
                ...intent, id, at: clock, terminal: true, status: 'FILLED', filled: intent.qty, average: intent.price,
              });
            }
          } else {
            positions.BINANCE = '-20';
            orders.set(intent.text, {
              ...intent,
              id,
              at: clock,
              terminal: true,
              status: 'FILLED',
              filled: intent.qty,
              average: shortBid,
              price: '',
              orderType: 'MARKET',
              tif: 'IOC',
            });
          }
          return id;
        },
        lookup: async intent => orders.get(intent.text) ?? null,
        subscribe: async () => () => {},
        cancel: async (_intent, orderId) => {
          const existing = [...orders.values()].find(o => o.id === orderId);
          if (existing && !existing.terminal) {
            orders.set(existing.text, { ...existing, status: 'CANCELLED', terminal: true, at: clock });
          }
        },
        proveMissing: async () => {},
        setLeverage: async () => {},
      }),
    };

    await executeBatch(runtime);
    const job = primaryBook.state.job!;
    assert.equal(makerPlaces, 2, `应在 >6s 追价后成功发出第 2 张子单，实际状态: ${job.status} / ${job.message}`);
    assert.equal(job.status, 'completed', job.message);
    assert.equal(job.done, '20');
    assert.equal(observedMargins.length, 2);
    for (const m of observedMargins) {
      assert.ok(Number(m) > 0 && Number(m) < 500, `预留保证金应按 20× 杠杆真实占用计算而非 2× 名义额 $4000，实际: ${m}`);
    }
  } finally {
    peerBook.close();
    primaryBook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('completeAccount 计价币汇率与持币集合核验：USDT 跨所冲突/异户/带错/超上限均 fail-closed，异户资产不注入 assetCoins', async () => {
  const creds = { key: 'test-key-12345678', secret: 'test-secret-1234567890abcdef' };
  const uid = '19';
  const validUsdt = {
    user_id: uid, coin: 'USDT', exchange_type: 'CROSSEX', price: '1.00',
    equity: '1000', available_balance: '1000', balance: '1000',
    futures_initial_margin: '0', futures_maintenance_margin: '0',
    borrowing_initial_margin: '0', borrowing_maintenance_margin: '0', liability: '0',
  };
  const validUsdtBn = { ...validUsdt, exchange_type: 'BINANCE', price: '1' };

  async function readAssets(assets: unknown[]) {
    const client = createClient(
      creds,
      async input => {
        const url = new URL(String(input));
        const path = url.pathname.replace(/^.*\/crossex\//, '');
        if (path === 'accounts') {
          return Response.json({
            user_id: uid,
            position_mode: 'SINGLE',
            account_mode: 'CROSS_EXCHANGE',
            exchange_type: 'CROSSEX',
            margin_balance: '1000',
            available_margin: '1000',
            initial_margin: '0',
            maintenance_margin: '0',
            initial_margin_rate: '0',
            maintenance_margin_rate: '0',
            assets,
          });
        }
        if (path === 'positions/leverage') {
          return Response.json({ GATE_FUTURE_KORU_USDT: '5', BINANCE_FUTURE_KORU_USDT: '5', OKX_FUTURE_KORU_USDT: '5' });
        }
        return Response.json([]);
      },
      undefined,
      uid,
    );
    return client.account();
  }

  // 正向：跨所一致 USDT 汇率不受行序影响
  for (const rows of [[validUsdt, validUsdtBn], [validUsdtBn, validUsdt]]) {
    const acc = await readAssets(rows);
    assert.equal(fxRateForCoin('USDT', acc.assetPrices), '1');
  }

  // 负向：冲突价格、异户、未知场所、错误标签、零价、重复同所均与行序无关地 fail-closed 为 null
  for (const bad of [
    { ...validUsdtBn, price: '0.85' },
    { ...validUsdtBn, user_id: '20', price: '0.1' },
    { ...validUsdtBn, exchange_type: 'UNKNOWN', price: '1' },
    { ...validUsdtBn, label: 'ERROR', price: '1' },
    { ...validUsdtBn, price: '0' },
    { ...validUsdt, price: '1' },
  ]) {
    for (const rows of [[validUsdt, bad], [bad, validUsdt]]) {
      const acc = await readAssets(rows);
      assert.equal(fxRateForCoin('USDT', acc.assetPrices), null);
    }
  }

  // 资产行数超过 128 上限时 USDT 与 USDC 均 fail-closed
  const overflow = await readAssets([validUsdt, ...Array(128).fill(validUsdtBn)]);
  assert.equal(fxRateForCoin('USDT', overflow.assetPrices), null);
  assert.equal(fxRateForCoin('USDC', overflow.assetPrices), null);

  // 异户或带错的 USDC 行不得污染 assetCoins 绕过逐仓非 USDT 缺币拦截
  const foreignUsdc = await readAssets([
    validUsdt,
    { ...validUsdt, user_id: '20', exchange_type: 'BYBIT', coin: 'USDC', price: '1' },
    { ...validUsdt, label: 'ERROR', exchange_type: 'GATE', coin: 'USDC', price: '1' },
  ]);
  assert.deepEqual(foreignUsdc.assetCoins, ['USDT']);
  const isoPair: PairConfig = {
    id: 'gate-bybit-btc',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_BTC_USDT', side: 'LONG' },
    legB: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_BTC_USDC', side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '1',
  };
  const isoMarket: Market = {
    gate: makeQuote('GATE', isoPair.legA.symbol, '100', NOW),
    short: makeQuote('BYBIT', isoPair.legB.symbol, '100.1', NOW, {
      rule: baseRule({ supportCross: false }),
    }),
  };
  const isoPlan: Plan = {
    pair: isoPair,
    mode: 'maker',
    action: 'open',
    short: 'BINANCE',
    qty: '10',
    slice: '5',
    intervalSec: 5,
    spreadBps: '0',
    slippageBps: '20',
    capital: '1000',
    gateLeverage: '5',
    shortLeverage: '5',
    legALeverage: '5',
    legBLeverage: '5',
    feeBps: '5',
    dividend: '0',
  };
  const priced = computePairPricing(
    isoMarket,
    isoPlan,
    { ...foreignUsdc, assetPrices: { USDT: '1', USDC: '1' }, leverageBySymbol: { [isoPair.legA.symbol]: '5', [isoPair.legB.symbol]: '5' } },
    {},
    NOW,
  );
  assert.match(priced.errors.join('；'), /仅支持逐仓模式.*USDC/);
});

test('pairWaitRisk 计入通用市价对冲滑点缓冲，且首腿成交后 checkHedgeRisk 拦截对冲腿逐仓非 USDT 缺币', async () => {
  const pair: PairConfig = {
    id: 'gate-bybit-market',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_SOL_USDT', side: 'SHORT' },
    legB: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_SOL_USDT', side: 'LONG' },
    ratioMode: 'qty',
    ratio: '1',
  };
  const plan: Plan = {
    pair,
    mode: 'maker',
    makerLeg: 'A',
    hedgeOrderType: 'market',
    action: 'open',
    short: 'BINANCE',
    qty: '50',
    slice: '10',
    intervalSec: 5,
    spreadBps: '0',
    slippageBps: '250', // 2.5% 滑点：50× 杠杆下买侧市价对冲额外浮亏缓冲显著高于基础 2% IM
    capital: '160',
    gateLeverage: '50',
    shortLeverage: '50',
    legALeverage: '50',
    legBLeverage: '50',
    feeBps: '5',
    dividend: '0',
  };
  const unavailableGate = makeQuote('GATE', pair.legA.symbol, '100', NOW, {
    at: 0, bid: null, ask: null, bids: [], asks: [], bookUnavailable: true,
  });
  const bybitQuote = makeQuote('BYBIT', pair.legB.symbol, '100', NOW);
  const acc = makeAccount(NOW, {
    available: '260', // 够双腿无滑点基础 IM (~$215)，但不足覆盖市价买对冲 2.5% 滑点缓冲 (~$345)
    leverageBySymbol: { [pair.legA.symbol]: '50', [pair.legB.symbol]: '50' },
  });
  assert.match(pairWaitRisk({ gate: unavailableGate, short: bybitQuote }, plan, acc, {}, '0') ?? '', /可用保证金不足/);

  // 买侧市价对冲最坏名义额 50 * 100 * 1.025 = 5125 > capacity 5050 -> 盘口等待期亦须立即否决
  const tightCapMarket: Market = {
    gate: unavailableGate,
    short: { ...bybitQuote, capacity: '5050' },
  };
  const richAcc = { ...acc, available: '10000' };
  assert.match(pairWaitRisk(tightCapMarket, plan, richAcc, {}, '0') ?? '', /可开额度不足/);

  // 首腿成交后对冲腿规则切为 supportCross=false 且账户缺失 USDC -> 转 review 不发欠币逐仓单
  const crossPair: PairConfig = {
    id: 'gate-bybit-usdc',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', side: 'LONG' },
    legB: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_ETH_USDC', side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '1',
  };
  const dir = mkdtempSync(join(tmpdir(), 'cx-audit-hedge-iso-'));
  const book = openLedger(dir, () => {});
  let clock = NOW;
  const placed: Intent[] = [];
  try {
    const validUntil = clock + 3_600_000;
    const crossPlan: Plan = {
      ...plan,
      pair: crossPair,
      hedgeOrderType: 'ioc',
      slippageBps: '20',
      gateLeverage: '10',
      shortLeverage: '10',
      legALeverage: '10',
      legBLeverage: '10',
    };
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp-iso' };
      s.activePair = crossPair;
      s.ownedBySymbol = { [crossPair.legA.symbol]: '0', [crossPair.legB.symbol]: '0' };
      s.job = {
        id: 'job-iso',
        status: 'running',
        plan: crossPlan,
        done: '0',
        batches: 0,
        nextAt: null,
        validUntil,
        pending: null,
        lastOrders: [],
        message: '运行中',
        createdAt: clock,
        updatedAt: clock,
      };
    });
    let firstFilled = false;
    const runtime: Runtime = {
      book,
      now: () => clock,
      pause: async ms => { clock += ms; },
      stopping: () => false,
      reads: privateReads(book),
      cancelMaker: async () => {},
      market: {
        read: async () => ({
          gate: makeQuote('GATE', crossPair.legA.symbol, '100', clock),
          short: makeQuote('BYBIT', crossPair.legB.symbol, '100.2', clock, {
            rule: baseRule({ supportCross: !firstFilled }),
          }),
        }),
        readPair: async () => ({
          gate: makeQuote('GATE', crossPair.legA.symbol, '100', clock),
          short: makeQuote('BYBIT', crossPair.legB.symbol, '100.2', clock, {
            rule: baseRule({ supportCross: !firstFilled }),
          }),
        }),
      },
      client: (guard): CrossExClient => ({
        account: async () => makeAccount(clock, {
          assetCoins: ['USDT'], // 无 USDC 持币：首腿发单前 supportCross=true 放行，首腿成交后 supportCross=false 必须拦截对冲单
          assetPrices: { USDT: '1', USDC: '1' },
          positionsBySymbol: {
            [crossPair.legA.symbol]: firstFilled ? '10' : '0',
            [crossPair.legB.symbol]: '0',
          },
          leverageBySymbol: { [crossPair.legA.symbol]: '10', [crossPair.legB.symbol]: '10' },
          positionVersion: firstFilled ? 'pos-a' : 'flat',
        }),
        history: async () => ({ orders: [], trades: [] }),
        place: async intent => {
          guard?.();
          placed.push(intent);
          firstFilled = true;
          return String(7000 + placed.length);
        },
        lookup: async (intent, orderId) => ({
          ...intent,
          id: orderId ?? '7001',
          at: clock,
          terminal: true,
          status: 'FILLED',
          filled: intent.qty,
          average: intent.price,
        }),
        proveMissing: async () => {},
        setLeverage: async () => {},
      }),
    };

    await executePairBatch(runtime);
    assert.equal(placed.length, 1, '对冲腿切逐仓且缺 USDC 时不得发出第 2 腿委托');
    assert.equal(book.state.job?.status, 'review');
    assert.match(book.state.job?.message ?? '', /仅支持逐仓模式.*USDC/);
  } finally {
    book.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('executionPrices：REST 回退盘口瞬时失败不污染既有 protection，WS 恢复后立即重刷 protection 退出全量 REST 回退', async t => {
  let clock = NOW;
  t.mock.method(Date, 'now', () => clock);

  class FakeWs {
    onopen?: () => void;
    onmessage?: (ev: { data: string }) => void;
    onclose?: () => void;
    onerror?: () => void;
    send() {}
    close() {}
    push(msg: unknown) {
      this.onmessage?.({ data: JSON.stringify(msg) });
    }
  }

  let pubSocket: FakeWs | undefined;
  const prices = executionPrices(url => {
    const ws = new FakeWs();
    if (url.includes('/ws/crossex/public')) pubSocket = ws;
    queueMicrotask(() => ws.onopen?.());
    return ws as unknown as WebSocket;
  });
  t.after(() => prices.close());

  const plan: Plan = {
    mode: 'maker',
    action: 'open',
    short: 'BINANCE',
    qty: '10',
    slice: '10',
    intervalSec: 5,
    spreadBps: '0',
    slippageBps: '20',
    capital: '1000',
    gateLeverage: '5',
    shortLeverage: '5',
    feeBps: '5',
    dividend: '0',
  };

  let protectionCalls = 0;
  let fullReadCalls = 0;
  let failRestBook = true;

  const feed: MarketFeed = {
    protection: async () => {
      protectionCalls++;
      return {
        gate: makeQuote('GATE', 'GATE_FUTURE_KORU_USDT', '10', clock, { at: 0, bid: null, ask: null, bids: [], asks: [], mark: null, markAt: 0 }),
        short: makeQuote('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '10.05', clock, { at: 0, bid: null, ask: null, bids: [], asks: [], mark: null, markAt: 0 }),
      };
    },
    read: async () => {
      fullReadCalls++;
      return {
        gate: makeQuote('GATE', 'GATE_FUTURE_KORU_USDT', '10', clock),
        short: failRestBook
          ? makeQuote('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '10.05', clock, {
              at: 0, bid: null, ask: null, bids: [], asks: [], bookUnavailable: true, error: '盘口或合约乘数不可用',
            })
          : makeQuote('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '10.05', clock),
      };
    },
  };

  // 1) 首读时 WS 尚无深度且 REST 盘口 503：回退快照带 error，不应锁死后续 WS 恢复
  const first = await prices.read(feed, plan, true);
  assert.equal(first.short.error, '盘口或合约乘数不可用');
  assert.equal(protectionCalls, 1);
  assert.equal(fullReadCalls, 1);

  // 2) 200ms 后 WS 推送双腿实时深度与标记价：snapshot 立即可用，无需再调全量 feed.read
  clock += 200;
  for (const sym of ['GATE_FUTURE_KORU_USDT', 'BINANCE_FUTURE_KORU_USDT']) {
    pubSocket!.push({
      channel: 'order_book_20',
      event: 'update',
      result: { s: sym, ts: clock, b: [['10.00', '100']], a: [['10.01', '100']] },
    });
    pubSocket!.push({
      channel: 'mark_price',
      event: 'update',
      time_ms: clock,
      result: { s: sym, mp: '10.00' },
    });
  }
  const live = await prices.read(feed, plan, false);
  assert.equal(live.short.error, null);
  assert.equal(live.short.bid, '10');
  assert.equal(fullReadCalls, 1, '已有有效 protection 且 WS 已恢复时不应再次回退全量 REST read');

  // 3) 若 track 注入了带 error 的残缺快照，needsProtection 必须立即为 true，并在下次 read 时走轻量 protection 重刷而非卡死
  prices.track(feed, plan, first);
  assert.equal(prices.needsProtection(plan), true);
  const healed = await prices.read(feed, plan, false);
  assert.equal(healed.short.error, null);
  assert.equal(protectionCalls, 2);
  assert.equal(fullReadCalls, 1);
});
