import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Decimal from '../src/vendor/decimal.mjs';
import { createClient, OrderRejected, projectAccountEvidence } from '../src/crossex/client.ts';
import { privateReads } from '../src/crossex/evidence.ts';
import { computePairPricing, executePairBatch, reconcileGenericPending } from '../src/crossex/generic-exec.ts';
import { parsePlan } from '../src/crossex/guards.ts';
import { analyzeCrossExHistory } from '../src/crossex/history.ts';
import { openLedger } from '../src/crossex/ledger.ts';
import type { Market, Quote, Rule } from '../src/crossex/market.ts';
import { canUseGenericMarketHedge, genericMarketHedgeIssue, ownedQtyFor, pairModeIssue, usesGenericMarketHedge } from '../src/crossex/pair.ts';
import type { PrivatePush } from '../src/crossex/private-stream.ts';
import { openCrossEx } from '../src/crossex/service.ts';
import type { Account, Intent, Order, PairConfig, Plan, Venue } from '../src/crossex/types.ts';

const D = Decimal.clone({ precision: 64 });

const MAGMA_PAIR: PairConfig = {
  id: 'bybit-bn-magma-1x',
  label: 'Bybit MAGMA 多 + BN MAGMA 空 (1:1)',
  legA: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_MAGMA_USDT', side: 'LONG' },
  legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_MAGMA_USDT', side: 'SHORT' },
  ratioMode: 'qty',
  ratio: '1',
};

function makeRule(over: Partial<Rule> = {}): Rule {
  return {
    step: '1',
    min: '1',
    minNotional: '5',
    tick: '0.0001',
    maxLimit: '100000',
    maxMarket: '50000',
    defaultLeverage: '5',
    supportRpi: false,
    supportCross: true,
    tiers: [{ min: '0', max: '1000000', leverage: '20', maintenance: '0.01', deduction: '0' }],
    ...over,
  };
}

function makeQuote(
  venue: Venue,
  symbol: string,
  price: string,
  now: number,
  over: Partial<Quote> = {},
): Quote {
  const bid = over.bid ?? new D(price).minus('0.0001').toFixed();
  const ask = over.ask ?? new D(price).plus('0.0001').toFixed();
  return {
    venue,
    symbol,
    quoteCoin: 'USDT',
    at: now,
    bids: [[bid, '10000']],
    asks: [[ask, '10000']],
    bid,
    ask,
    mark: price,
    markAt: now,
    funding: '0.0001',
    nextFunding: now + 3600_000,
    rule: makeRule(),
    ruleAt: now,
    capacity: null,
    capacityAt: now,
    capacityError: null,
    error: null,
    ...over,
  };
}

function makeAccount(now: number, over: Partial<Account> = {}): Account {
  return {
    uid: '1001',
    at: now,
    equity: '5000',
    initialMargin: '100',
    available: '4000',
    leverage: { GATE: '20', BINANCE: '20', OKX: '12' },
    positions: { GATE: '0', BINANCE: '0', OKX: '0' },
    leverageBySymbol: {
      BYBIT_FUTURE_MAGMA_USDT: '10',
      BINANCE_FUTURE_MAGMA_USDT: '10',
    },
    positionsBySymbol: {
      BYBIT_FUTURE_MAGMA_USDT: '0',
      BINANCE_FUTURE_MAGMA_USDT: '0',
    },
    positionVersion: 'pv-1',
    assetPrices: { USDT: '1' },
    assetCoins: ['USDT'],
    openOrders: [],
    risks: {},
    openBlocked: null,
    ...over,
  };
}

async function buildAccountWithMeta(now: number, avail = '4000', posA = '0', posB = '0', posVer = 'pv-1') {
  const rows: Record<string, unknown>[] = [];
  if (posA !== '0') {
    rows.push({
      user_id: '1001', position_id: 'pid-a', symbol: 'BYBIT_FUTURE_MAGMA_USDT', exchange_type: 'BYBIT',
      business_type: 'FUTURE', margin_mode: 'CROSS', position_side: 'NONE', position_mode: 'SINGLE',
      position_qty: posA, position_value: new D(posA).abs().times('0.5').toFixed(),
      leverage: '10', max_leverage: '20', create_time: String(now - 5000), update_time: String(now - 100),
    });
  }
  if (posB !== '0') {
    rows.push({
      user_id: '1001', position_id: 'pid-b', symbol: 'BINANCE_FUTURE_MAGMA_USDT', exchange_type: 'BINANCE',
      business_type: 'FUTURE', margin_mode: 'CROSS', position_side: 'NONE', position_mode: 'SINGLE',
      position_qty: posB, position_value: new D(posB).abs().times('0.5').toFixed(),
      leverage: '10', max_leverage: '20', create_time: String(now - 5000), update_time: String(now - 100),
    });
  }
  const client = createClient({ key: 'k-0123456789', secret: 's-0123456789' }, async url => {
    const u = String(url);
    const json = (body: unknown) => new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json', date: new Date(now).toUTCString() },
    });
    if (u.includes('/crossex/accounts')) {
      return json({
        user_id: '1001', position_mode: 'SINGLE', account_mode: 'CROSS_EXCHANGE', exchange_type: 'CROSSEX',
        margin_balance: '5000', initial_margin: '100', initial_margin_rate: '50',
        maintenance_margin: '10', maintenance_margin_rate: '500', available_margin: avail,
        assets: [{
          coin: 'USDT', exchange_type: 'CROSSEX', available_balance: avail, balance: '5000',
          equity: '5000', futures_initial_margin: '100', futures_maintenance_margin: '10',
          liability: '0', borrowing_initial_margin: '0', borrowing_maintenance_margin: '0', price: '1',
        }],
      });
    }
    if (u.includes('/crossex/positions/leverage')) {
      return json({
        BYBIT_FUTURE_MAGMA_USDT: '10',
        BINANCE_FUTURE_MAGMA_USDT: '10',
      });
    }
    if (u.includes('/crossex/positions')) return json(rows);
    if (u.includes('/crossex/open_orders')) return json([]);
    if (u.includes('/crossex/account/risk_limits') || u.includes('/crossex/rule/risk_limits')) {
      return json([
        { symbol: 'BYBIT_FUTURE_MAGMA_USDT', tiers: [{ tier: '1', min_risk_limit_value: '0', max_risk_limit_value: '1000000', leverage_max: '20', maintenance_rate: '0.01', quick_cal_amount: '0' }] },
        { symbol: 'BINANCE_FUTURE_MAGMA_USDT', tiers: [{ tier: '1', min_risk_limit_value: '0', max_risk_limit_value: '1000000', leverage_max: '20', maintenance_rate: '0.01', quick_cal_amount: '0' }] },
      ]);
    }
    return json([]);
  }, undefined, '1001', undefined, () => ['BYBIT_FUTURE_MAGMA_USDT', 'BINANCE_FUTURE_MAGMA_USDT']);
  const acc = await client.account();
  const tagged: Account = { ...acc, at: now, positionVersion: posVer };
  projectAccountEvidence(acc, tagged);
  return tagged;
}

test('阶段一：首腿成交后同户 !all 无害资产/持仓/回声推送不误杀对冲，异常与断链仍 fail-closed 拦截', async t => {
  for (const scenario of ['harmless', 'low-avail', 'foreign-pos', 'ws-lost'] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'cx-push-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let clock = 1798000000000;
    const plan: Plan = {
      mode: 'maker', action: 'open', short: 'BINANCE', pair: MAGMA_PAIR,
      qty: '100', slice: '100', intervalSec: 60, spreadBps: '0', slippageBps: '200',
      capital: '5000', gateLeverage: '10', shortLeverage: '10', legALeverage: '10', legBLeverage: '10',
      feeBps: '5', dividend: '0',
    };
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = MAGMA_PAIR;
      s.job = {
        id: 'job-push-' + scenario, plan, status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock,
        pending: null, lastOrders: [],
      };
    });

    const link: {
      job: string; binding: string; version: number;
      ws: { uid: string; alive: boolean; close(): void; request(): undefined };
      prices: {
        track(): void; onUpdate(): () => void; snapshot(): undefined;
        refreshProtection(): Promise<boolean>; latest(m: Market): Market; guard(): void;
        read(): Promise<Market>; hedge(): undefined; needsProtection(): boolean;
        adverseAt(): number; onTicker(): () => void; close(): void; reservation(): undefined;
      };
      notify?: PrivatePush; lost?: () => void;
    } = {
      job: 'job-push-' + scenario,
      binding: book.state.bindingVersion,
      version: 1,
      ws: { uid: '1001', alive: true, close() {}, request: () => undefined },
      prices: {
        track() {}, onUpdate: () => () => {}, snapshot: () => undefined,
        refreshProtection: async () => false, latest: m => m, guard() {},
        read: async () => ({ gate: makeQuote('BYBIT', MAGMA_PAIR.legA.symbol, '0.5', clock), short: makeQuote('BINANCE', MAGMA_PAIR.legB.symbol, '0.501', clock) }),
        hedge: () => undefined, needsProtection: () => false, adverseAt: () => 0, onTicker: () => () => {},
        close() {}, reservation: () => undefined,
      },
    };

    const placed: Intent[] = [];
    const orders = new Map<string, Order>();
    let posA = '0', posB = '0';
    let firstOrderRef: Order | undefined;
    let pushedOnce = false;
    const readPair = async (): Promise<Market> => ({
      gate: makeQuote('BYBIT', MAGMA_PAIR.legA.symbol, '0.5', clock),
      short: makeQuote('BINANCE', MAGMA_PAIR.legB.symbol, '0.501', clock),
    });

    await executePairBatch({
      book,
      link: link as unknown as Parameters<typeof executePairBatch>[0]['link'],
      market: { read: readPair, readPair },
      checkL205BeforeOpen: () => () => {},
      client: guard => ({
        async account() {
          const acc = await buildAccountWithMeta(clock, '4000', posA, posB, posA === '0' ? 'pv-0' : 'pv-1');
          return acc;
        },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          if (placed.length === 1 && !pushedOnce) {
            pushedOnce = true;
            // 在 intentSecond 落盘 pending 后、beforeSend guard 之前注入推送
            if (scenario === 'harmless') {
              // 1) 同户其他组合 !all 无害 USDT 资产刷新
              link.notify?.('asset', {
                user_id: '1001', coin: 'USDT', exchange_type: 'CROSSEX',
                available_balance: '3900', balance: '5000', equity: '5000',
                futures_initial_margin: '120', futures_maintenance_margin: '12',
                liability: '0', borrowing_initial_margin: '0', borrowing_maintenance_margin: '0', price: '1',
              }, clock);
              // 2) 本组无变化持仓推送
              link.notify?.('position', {
                user_id: '1001', position_id: 'pid-a', symbol: 'BYBIT_FUTURE_MAGMA_USDT', exchange_type: 'BYBIT',
                business_type: 'FUTURE', margin_mode: 'CROSS', position_side: 'NONE', position_mode: 'SINGLE',
                position_qty: '100', position_value: '50', leverage: '10', max_leverage: '20',
                create_time: String(clock - 5000), update_time: String(clock - 50),
              }, clock);
              // 3) 首腿延迟终态回声 + 逐笔回声
              link.notify?.('order', {
                user_id: '1001', order_id: firstOrderRef!.id, text: firstOrderRef!.text,
                symbol: MAGMA_PAIR.legA.symbol, exchange_type: 'BYBIT', business_type: 'FUTURE',
                attribute: 'COMMON', position_side: 'NONE', side: 'BUY', reduce_only: 'false',
                type: 'LIMIT', time_in_force: 'POC', qty: '100', price: firstOrderRef!.price,
                state: 'FILLED', executed_qty: '100', executed_avg_price: firstOrderRef!.average,
                update_time: String(firstOrderRef!.at),
              }, clock);
              link.notify?.('usertrades', {
                user_id: '1001', order_id: firstOrderRef!.id, text: firstOrderRef!.text,
                symbol: MAGMA_PAIR.legA.symbol, side: 'BUY', qty: '100', create_time: String(firstOrderRef!.at),
              }, clock);
            } else if (scenario === 'low-avail') {
              link.notify?.('asset', {
                user_id: '1001', coin: 'USDT', exchange_type: 'CROSSEX',
                available_balance: '1', balance: '10', equity: '10',
                futures_initial_margin: '9', futures_maintenance_margin: '1',
                liability: '0', borrowing_initial_margin: '0', borrowing_maintenance_margin: '0', price: '1',
              }, clock);
            } else if (scenario === 'foreign-pos') {
              link.notify?.('position', {
                user_id: '1001', position_id: 'pid-ext', symbol: 'BINANCE_FUTURE_BTC_USDT', exchange_type: 'BINANCE',
                business_type: 'FUTURE', margin_mode: 'CROSS', position_side: 'NONE', position_mode: 'SINGLE',
                position_qty: '1', position_value: '90000', leverage: '10', max_leverage: '20',
                create_time: String(clock - 1000), update_time: String(clock - 50),
              }, clock);
            } else if (scenario === 'ws-lost') {
              link.ws.alive = false;
              link.lost?.();
            }
          }
          try {
            guard!();
          } catch (err) {
            if (scenario === 'ws-lost') {
              assert.match((err as Error).message, /对冲前行情或账户已过期（.*推送|私有 WS 流已中断/);
            } else if (scenario !== 'harmless') {
              assert.match((err as Error).message, /对冲前行情或账户已过期（对冲前收到未预期账户或委托推送）/);
            }
            throw new OrderRejected('CrossEx 发送前检查未通过，请求未发出');
          }
          placed.push(intent);
          const id = String(placed.length);
          const order: Order = {
            ...intent, id, at: clock, filled: intent.qty,
            average: intent.price || '0.501', terminal: true, status: 'FILLED',
          };
          if (placed.length === 1) {
            firstOrderRef = order;
            posA = '100';
          } else {
            posB = '-100';
          }
          orders.set(intent.text, order);
          return id;
        },
        async lookup(intent) { return orders.get(intent.text) ?? null; },
        async proveMissing() {},
        async setLeverage() {},
      }),
      now: () => clock,
      pause: async ms => { clock += ms; },
      stopping: () => false,
      reads: privateReads(book),
      async cancelMaker() { assert.fail('无需撤单'); },
    });

    if (scenario === 'harmless') {
      assert.equal(placed.length, 2, book.state.job!.message);
      assert.equal(book.state.job!.status, 'completed', book.state.job!.message);
      assert.equal(ownedQtyFor(book.state, MAGMA_PAIR.legA.symbol), '100');
      assert.equal(ownedQtyFor(book.state, MAGMA_PAIR.legB.symbol), '-100');
    } else {
      assert.equal(placed.length, 1, `scenario=${scenario} 应阻断第二腿`);
      assert.equal(book.state.job!.status, 'review');
      assert.equal(book.state.inBatch, true, 'P2-21：首腿成交后二次 guard 阻断仍保留 inBatch');
    }
  }
});

test('阶段一：recheckAccount 触发重读时同步 verifiedChanges、刷新快照时钟且保留较严可用额与结构化档位比较', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-recheck-'));
  const book = openLedger(dir, () => {});
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
  let clock = 1798000100000;
  const plan: Plan = {
    mode: 'fok', action: 'open', short: 'BINANCE', pair: MAGMA_PAIR,
    qty: '100', slice: '100', intervalSec: 60, spreadBps: '0', slippageBps: '100',
    capital: '5000', gateLeverage: '10', shortLeverage: '10', legALeverage: '10', legBLeverage: '10',
    feeBps: '5', dividend: '0',
  };
  book.update(s => {
    s.binding = { uid: '1001', fingerprint: 'fp' };
    s.activePair = MAGMA_PAIR;
    s.job = {
      id: 'job-recheck', plan, status: 'running', message: '', done: '0', batches: 0,
      nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock,
      pending: null, lastOrders: [],
    };
  });

  const placed: Intent[] = [];
  const orders = new Map<string, Order>();
  let posA = '0', posB = '0', accReads = 0;
  const readPair = async (): Promise<Market> => ({
    gate: makeQuote('BYBIT', MAGMA_PAIR.legA.symbol, '0.5', clock),
    short: makeQuote('BINANCE', MAGMA_PAIR.legB.symbol, '0.501', clock),
  });

  await executePairBatch({
    book,
    market: { read: readPair, readPair },
    checkL205BeforeOpen: () => () => {},
    client: guard => ({
      async account() {
        accReads++;
        // 第 2 次读账（首腿核仓）：滞后 2.5s 触发 refreshFirst + recheckAccount，且返回不同键序的 risksBySymbol
        if (accReads === 2) {
          clock += 2500;
          return makeAccount(clock - 4000, {
            available: '3800',
            positionsBySymbol: { [MAGMA_PAIR.legA.symbol]: posA, [MAGMA_PAIR.legB.symbol]: posB },
            risksBySymbol: {
              [MAGMA_PAIR.legB.symbol]: [{ min: '0', max: '1000000', leverage: '20', maintenance: '0.01', deduction: '0' }],
            },
          });
        }
        // 第 3 次读账（recheckAccount）：再过 2.5s，若沿用旧 Math.min(next.at, hedgeAcc.at) 必超 6s 过期！
        if (accReads === 3) {
          clock += 2500;
          return makeAccount(clock, {
            available: '4200',
            positionsBySymbol: { [MAGMA_PAIR.legA.symbol]: posA, [MAGMA_PAIR.legB.symbol]: posB },
            risksBySymbol: {
              [MAGMA_PAIR.legB.symbol]: [{ deduction: '0', maintenance: '0.01', leverage: '20', max: '1000000', min: '0' }],
            },
          });
        }
        return makeAccount(clock, {
          positionsBySymbol: { [MAGMA_PAIR.legA.symbol]: posA, [MAGMA_PAIR.legB.symbol]: posB },
        });
      },
      async history() { return { orders: [], trades: [] }; },
      async place(intent) {
        guard!();
        placed.push(intent);
        const id = String(placed.length);
        const order: Order = { ...intent, id, at: clock, filled: intent.qty, average: intent.price, terminal: true, status: 'FILLED' };
        if (placed.length === 1) posA = '100';
        else posB = '-100';
        orders.set(intent.text, order);
        return id;
      },
      async lookup(intent) { return orders.get(intent.text) ?? null; },
      async proveMissing() {},
      async setLeverage() {},
    }),
    now: () => clock,
    pause: async ms => { clock += ms; },
    stopping: () => false,
    reads: privateReads(book),
    async cancelMaker() {},
  });

  assert.equal(placed.length, 2, book.state.job!.message);
  assert.equal(book.state.job!.status, 'completed', book.state.job!.message);
});

test('阶段一：Maker LIMIT/IOC 在保护价内可见深度 >= minSecond 但档位截断时先发 IOC 降敞口，首档越界或双 FOK 仍阻断', async t => {
  for (const mode of ['maker', 'fok'] as const) for (const topInside of [true, false] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'cx-depth-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let clock = 1798000200000;
    const plan: Plan = {
      mode, action: 'open', short: 'BINANCE', pair: MAGMA_PAIR,
      qty: '100', slice: '100', intervalSec: 60, spreadBps: '0', slippageBps: '200',
      capital: '5000', gateLeverage: '10', shortLeverage: '10', legALeverage: '10', legBLeverage: '10',
      feeBps: '5', dividend: '0',
    };
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = MAGMA_PAIR;
      s.job = {
        id: `job-depth-${mode}-${topInside}`, plan, status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock,
        pending: null, lastOrders: [],
      };
    });

    const placed: Intent[] = [];
    const orders = new Map<string, Order>();
    let posA = '0', posB = '0';
    let marketCalls = 0;
    const readPair = async (): Promise<Market> => {
      marketCalls++;
      if (marketCalls === 1) {
        return {
          gate: makeQuote('BYBIT', MAGMA_PAIR.legA.symbol, '0.5', clock),
          short: makeQuote('BINANCE', MAGMA_PAIR.legB.symbol, '0.501', clock),
        };
      }
      // 首腿成交后，对冲腿 REST 仅返回 60 股（< 100 股，>= minSecond=11）
      return {
        gate: makeQuote('BYBIT', MAGMA_PAIR.legA.symbol, '0.5', clock),
        short: makeQuote('BINANCE', MAGMA_PAIR.legB.symbol, '0.501', clock, topInside
          ? { bid: '0.5009', ask: '0.5011', bids: [['0.5009', '60']], asks: [['0.5011', '1000']] }
          : { bid: '0.5009', ask: '0.5011', bids: [['0.4800', '5']], asks: [['0.5011', '1000']] }),
      };
    };

    await executePairBatch({
      book,
      market: { read: readPair, readPair },
      checkL205BeforeOpen: () => () => {},
      client: guard => ({
        async account() {
          return makeAccount(clock, { positionsBySymbol: { [MAGMA_PAIR.legA.symbol]: posA, [MAGMA_PAIR.legB.symbol]: posB } });
        },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          guard!();
          placed.push(intent);
          const id = String(placed.length);
          const filled = placed.length === 1 ? intent.qty : '60';
          const order: Order = { ...intent, id, at: clock, filled, average: intent.price, terminal: true, status: filled === intent.qty ? 'FILLED' : 'CANCELLED' };
          if (placed.length === 1) posA = '100';
          else posB = '-60';
          orders.set(intent.text, order);
          return id;
        },
        async lookup(intent) { return orders.get(intent.text) ?? null; },
        async proveMissing() {},
        async setLeverage() {},
      }),
      now: () => clock,
      pause: async ms => { clock += ms; },
      stopping: () => false,
      reads: privateReads(book),
      async cancelMaker() {},
    });

    if (mode === 'maker' && topInside) {
      assert.equal(placed.length, 2, 'Maker LIMIT/IOC 应尝试吃掉保护价内可见深度降敞口');
      assert.equal(placed[1].orderType, 'LIMIT');
      assert.equal(placed[1].tif, 'IOC');
      assert.equal(ownedQtyFor(book.state, MAGMA_PAIR.legB.symbol), '-60');
      assert.equal(book.state.job!.status, 'review');
    } else {
      assert.equal(placed.length, 1, `mode=${mode} topInside=${topInside} 应本地阻断`);
      assert.equal(book.state.job!.status, 'review');
      assert.match(book.state.job!.message, /深度不足/);
    }
  }
});

test('阶段一与阶段二：client.ts 识别价格保护带拒单码、放行四所 cx-i 市价单、禁 limitOnly 且兼容 L233 参考价回显', async () => {
  const now = 1798000300000;
  const uuid = '11111111-2222-4333-8444-555555555555';

  // 1. 价格保护带拒单码识别（-4016 / -4024 / -4131 / PERCENT_PRICE）
  for (const [rawReason, expectedPattern] of [
    ['-4016: Price higher than multiplier up', /价格保护带（-4016）/],
    [JSON.stringify({ code: -4024, msg: 'Price less than multiplier down' }), /价格保护带（-4024）/],
    ['code: -4131, msg: MARKET_ORDER_REJECT', /价格保护带（-4131）/],
    ['PERCENT_PRICE', /PERCENT_PRICE/],
  ] as const) {
    const intent: Intent = {
      venue: 'BINANCE', symbol: 'BINANCE_FUTURE_MAGMA_USDT', side: 'SELL',
      qty: '100', price: '0.49', reduceOnly: false, orderType: 'LIMIT', tif: 'IOC',
      text: `cx-i-${uuid}-0123456789abcdef`,
    };
    const client = createClient({ key: 'k-0123456789', secret: 's-0123456789' }, async () => new Response(JSON.stringify({
      user_id: '1001', order_id: '900001', text: intent.text, symbol: intent.symbol,
      exchange_type: 'BINANCE', business_type: 'FUTURE', attribute: 'COMMON',
      position_side: 'NONE', side: 'SELL', reduce_only: 'false', type: 'LIMIT',
      time_in_force: 'IOC', qty: '100', price: '0.49', state: 'REJECT',
      executed_qty: '0', reason: rawReason, update_time: String(now),
    }), { status: 200 }), () => {}, '1001');
    const order = await client.lookup(intent, '900001');
    assert.ok(order);
    assert.match(order.rejection ?? '', expectedPattern);
  }

  // 2. 四所 cx-i MARKET/IOC 放行与 L233 非零参考价回显归一
  for (const venue of ['GATE', 'BINANCE', 'OKX', 'BYBIT'] as const) {
    const sym = `${venue}_FUTURE_MAGMA_USDT`;
    const intent: Intent = {
      venue, symbol: sym, side: 'SELL', qty: '100', price: '', reduceOnly: false,
      orderType: 'MARKET', tif: 'IOC', text: `cx-i-${uuid}-abcdef0123456789`,
    };
    let postedBody: Record<string, unknown> | undefined;
    const client = createClient({ key: 'k-0123456789', secret: 's-0123456789' }, async (url, init) => {
      if (init?.method === 'POST') {
        postedBody = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ order_id: '900101', text: intent.text }), { status: 200 });
      }
      return new Response(JSON.stringify({
        user_id: '1001', order_id: '900101', text: intent.text, symbol: sym,
        exchange_type: venue, business_type: 'FUTURE', attribute: 'COMMON',
        position_side: 'NONE', side: 'SELL', reduce_only: 'false', type: 'MARKET',
        time_in_force: 'IOC', qty: '100', price: '0.4985', state: 'FILLED',
        executed_qty: '100', executed_avg_price: '0.4970', update_time: String(now),
      }), { status: 200 });
    }, () => {}, '1001');
    const id = await client.place(intent);
    assert.equal(id, '900101');
    assert.equal(postedBody?.type, 'MARKET');
    assert.equal(postedBody?.time_in_force, 'IOC');
    assert.equal('price' in (postedBody ?? {}), false, 'MARKET 请求体不得传 price');
    const settled = await client.lookup(intent, '900101');
    assert.ok(settled);
    assert.equal(settled.orderType, 'MARKET');
    assert.equal(settled.price, '', 'L233：非零参考价归一为空串');
    assert.equal(settled.average, '0.497');
  }

  // 3. 禁止 Hyperliquid / Lighter / Aster 及 legacy OKX 发 MARKET 单
  const client = createClient({ key: 'k-0123456789', secret: 's-0123456789' }, async () => {
    assert.fail('非法 MARKET 意图不得发出网络请求');
  }, () => {}, '1001');
  for (const bad of [
    { venue: 'HYPERLIQUID' as const, symbol: 'HYPERLIQUID_FUTURE_BTC_USDC', text: `cx-i-${uuid}-0000000000000001` },
    { venue: 'LIGHTER' as const, symbol: 'LIGHTER_FUTURE_BTC_USDC', text: `cx-i-${uuid}-0000000000000002` },
    { venue: 'ASTER' as const, symbol: 'ASTER_FUTURE_MAGMA_USDT', text: `cx-i-${uuid}-0000000000000003` },
    { venue: 'OKX' as const, symbol: 'OKX_FUTURE_KORU_USDT', text: `koru-i-${uuid}-0000000000000004` },
  ]) {
    await assert.rejects(
      client.place({ ...bad, side: 'SELL', qty: '10', price: '', reduceOnly: false, orderType: 'MARKET', tif: 'IOC' }),
      OrderRejected,
    );
  }
});

test('阶段二：parsePlan / pairModeIssue 校验通用市价对冲白名单并保持缺省摘要兼容', () => {
  const baseRaw = {
    action: 'open', short: 'BINANCE', pair: MAGMA_PAIR, mode: 'maker',
    qty: '100', slice: '100', intervalSec: 60, spreadBps: '0', slippageBps: '30',
    capital: '5000', gateLeverage: '10', shortLeverage: '10', legALeverage: '10', legBLeverage: '10',
    feeBps: '5', dividend: '0',
  };
  const iocPlan = parsePlan(baseRaw);
  assert.equal('hedgeOrderType' in iocPlan, false, '缺省不落盘 hedgeOrderType');
  const iocExplicit = parsePlan({ ...baseRaw, hedgeOrderType: 'ioc' });
  assert.equal('hedgeOrderType' in iocExplicit, false);
  const mkPlanA = parsePlan({ ...baseRaw, hedgeOrderType: 'market' });
  assert.equal(mkPlanA.hedgeOrderType, 'market');
  assert.equal(usesGenericMarketHedge(mkPlanA), true);
  const mkPlanB = parsePlan({ ...baseRaw, makerLeg: 'B', hedgeOrderType: 'market' });
  assert.equal(usesGenericMarketHedge(mkPlanB), true);
  assert.equal(canUseGenericMarketHedge(MAGMA_PAIR, 'maker', 'A'), true);
  assert.equal(canUseGenericMarketHedge(MAGMA_PAIR, 'maker', 'B'), true);

  // 禁止双 FOK、limitOnlyVenue（Aster/HL/Lighter）、PEPE、Korea、Legacy
  assert.throws(() => parsePlan({ ...baseRaw, mode: 'fok', hedgeOrderType: 'market' }), /仅普通 Maker 或 RPI/);
  const asterPair: PairConfig = {
    id: 'bybit-aster-magma', ratioMode: 'qty', ratio: '1',
    legA: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_MAGMA_USDT', side: 'LONG' },
    legB: { venue: 'ASTER', symbol: 'ASTER_FUTURE_MAGMA_USDT', side: 'SHORT' },
  };
  assert.throws(() => parsePlan({ ...baseRaw, pair: asterPair, hedgeOrderType: 'market' }), /Aster 不支持市价对冲/);
  // Aster 作挂单腿（makerLeg='B'），对冲腿是 Bybit -> 允许 Bybit 市价对冲！
  assert.equal(canUseGenericMarketHedge(asterPair, 'maker', 'B'), true);
  const pepePair: PairConfig = {
    id: 'pepe', ratioMode: 'qty', ratio: '1000',
    legA: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_1000PEPE_USDT', side: 'LONG' },
    legB: { venue: 'OKX', symbol: 'OKX_FUTURE_PEPE_USDT', side: 'SHORT' },
  };
  assert.match(genericMarketHedgeIssue(pepePair, 'maker', 'A') ?? '', /PEPE/);
  const legacyPair: PairConfig = {
    id: 'gate-bn-koru-1x', ratioMode: 'qty', ratio: '1',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT', side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SHORT' },
  };
  assert.ok(pairModeIssue(legacyPair, 'maker', 'A', undefined, 'market'));
});

test('阶段二：通用双腿市价对冲完整执行（双向开仓+200bp不误杀保证金）及全部 R3 失败路径', async t => {
  const now = 1798000400000;
  // 1. 定价校验：maxMarket 缺失或超限阻断，正常时对冲腿限价置 null 且保留 shortEstimate
  const mkt = {
    gate: makeQuote('BYBIT', MAGMA_PAIR.legA.symbol, '0.5', now),
    short: makeQuote('BINANCE', MAGMA_PAIR.legB.symbol, '0.501', now, { rule: makeRule({ maxMarket: '50' }) }),
  };
  const mkPlan = parsePlan({
    action: 'open', short: 'BINANCE', pair: MAGMA_PAIR, mode: 'maker', hedgeOrderType: 'market',
    qty: '100', slice: '100', intervalSec: 60, spreadBps: '0', slippageBps: '200',
    capital: '5000', gateLeverage: '10', shortLeverage: '10', legALeverage: '10', legBLeverage: '10',
    feeBps: '5', dividend: '0',
  });
  const acc = makeAccount(now);
  const capped = computePairPricing(mkt, mkPlan, acc, {}, now);
  assert.ok(capped.errors.some(e => e.includes('单笔超过市价上限 50')));

  const mktOk = {
    gate: makeQuote('BYBIT', MAGMA_PAIR.legA.symbol, '0.5', now),
    short: makeQuote('BINANCE', MAGMA_PAIR.legB.symbol, '0.501', now),
  };
  const pricedA = computePairPricing(mktOk, mkPlan, acc, {}, now);
  assert.equal(pricedA.errors.length, 0, pricedA.errors.join('; '));
  assert.ok(pricedA.gateLimit);
  assert.equal(pricedA.shortLimit, null);
  assert.equal(pricedA.shortEstimate, '0.5009');

  const mkPlanB = parsePlan({
    action: 'open', short: 'BINANCE', pair: MAGMA_PAIR, mode: 'maker', makerLeg: 'B', hedgeOrderType: 'market',
    qty: '100', slice: '100', intervalSec: 60, spreadBps: '0', slippageBps: '200',
    capital: '5000', gateLeverage: '10', shortLeverage: '10', legALeverage: '10', legBLeverage: '10',
    feeBps: '5', dividend: '0',
  });
  const pricedB = computePairPricing(mktOk, mkPlanB, acc, {}, now);
  assert.equal(pricedB.errors.length, 0, pricedB.errors.join('; '));
  assert.equal(pricedB.gateLimit, null);
  assert.ok(pricedB.shortLimit);
  assert.equal(pricedB.shortEstimate, '0.5001');

  // 2. 实盘替身执行：首腿成交后盘口越过 200 bp 且保证金贴边，MARKET/IOC 直接对冲成功（支持 makerLeg='A' 与 'B'）
  for (const makerLeg of ['A', 'B'] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'cx-mk-exec-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let clock = now;
    const plan = makerLeg === 'A' ? mkPlan : mkPlanB;
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = MAGMA_PAIR;
      s.job = {
        id: 'job-mk-' + makerLeg, plan, status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock,
        pending: null, lastOrders: [],
      };
    });
    const placed: Intent[] = [];
    const orders = new Map<string, Order>();
    let posA = '0', posB = '0', reads = 0;
    const readPair = async (): Promise<Market> => {
      reads++;
      if (reads === 1) return mktOk;
      // 首腿成交后对冲腿滑移 2.5%（超过 200 bp），但仍有完整可见深度
      return makerLeg === 'A'
        ? {
          gate: makeQuote('BYBIT', MAGMA_PAIR.legA.symbol, '0.5', clock),
          short: makeQuote('BINANCE', MAGMA_PAIR.legB.symbol, '0.488', clock, {
            bid: '0.4879', ask: '0.4881', bids: [['0.4879', '1000']], asks: [['0.4881', '1000']],
          }),
        }
        : {
          gate: makeQuote('BYBIT', MAGMA_PAIR.legA.symbol, '0.513', clock, {
            bid: '0.5129', ask: '0.5131', bids: [['0.5129', '1000']], asks: [['0.5131', '1000']],
          }),
          short: makeQuote('BINANCE', MAGMA_PAIR.legB.symbol, '0.501', clock),
        };
    };
    await executePairBatch({
      book,
      market: { read: readPair, readPair },
      checkL205BeforeOpen: () => () => {},
      client: guard => ({
        async account() {
          // 首腿成交后仅剩 6.5 USDT：10x 杠杆开 50 USDT 约需 5.3 USDT（若按 200 bp 限价则需 6.3+，若更高杠杆更紧）
          return makeAccount(clock, {
            available: placed.length === 0 ? '500' : '6.5',
            positionsBySymbol: { [MAGMA_PAIR.legA.symbol]: posA, [MAGMA_PAIR.legB.symbol]: posB },
          });
        },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          guard!();
          placed.push(intent);
          const id = String(placed.length);
          const order: Order = {
            ...intent, id, at: clock, filled: intent.qty,
            average: intent.price || (makerLeg === 'A' ? '0.4879' : '0.5131'),
            terminal: true, status: 'FILLED',
          };
          if (intent.symbol === MAGMA_PAIR.legA.symbol) posA = '100';
          else posB = '-100';
          orders.set(intent.text, order);
          return id;
        },
        async lookup(intent) { return orders.get(intent.text) ?? null; },
        async proveMissing() {},
        async setLeverage() {},
      }),
      now: () => clock,
      pause: async ms => { clock += ms; },
      stopping: () => false,
      reads: privateReads(book),
      async cancelMaker() {},
    });
    assert.equal(placed.length, 2, book.state.job!.message);
    assert.equal(placed[1].orderType, 'MARKET');
    assert.equal(placed[1].tif, 'IOC');
    assert.equal(placed[1].price, '');
    assert.equal(book.state.job!.status, 'completed', book.state.job!.message);
  }

  // 3. 失败路径：可见深度不足、RISK_CHECK_MARKET_FORBIDDEN、发单超时未知原号恢复
  for (const failure of ['thin-book', 'market-forbidden', 'timeout-recover'] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'cx-mk-fail-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let clock = now;
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = MAGMA_PAIR;
      s.job = {
        id: 'job-mk-fail-' + failure, plan: mkPlan, status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock,
        pending: null, lastOrders: [],
      };
    });
    const placed: Intent[] = [];
    const orders = new Map<string, Order>();
    let posA = '0', posB = '0', reads = 0, lookupAfterTimeout = 0;
    const readPair = async (): Promise<Market> => {
      reads++;
      if (reads === 1 || failure !== 'thin-book') return mktOk;
      return {
        gate: makeQuote('BYBIT', MAGMA_PAIR.legA.symbol, '0.5', clock),
        short: makeQuote('BINANCE', MAGMA_PAIR.legB.symbol, '0.501', clock, { bids: [['0.5009', '40']] }),
      };
    };
    const runtime = (): Parameters<typeof executePairBatch>[0] => ({
      book,
      market: { read: readPair, readPair },
      checkL205BeforeOpen: () => () => {},
      client: guard => ({
        async account() {
          return makeAccount(clock, { positionsBySymbol: { [MAGMA_PAIR.legA.symbol]: posA, [MAGMA_PAIR.legB.symbol]: posB } });
        },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          guard!();
          if (placed.length === 1 && failure === 'market-forbidden') {
            throw new OrderRejected('当前合约或账户禁止市价委托，委托已拒绝', true, false, 'RISK_CHECK_MARKET_FORBIDDEN');
          }
          placed.push(intent);
          const id = String(placed.length);
          if (placed.length === 2 && failure === 'timeout-recover') {
            // 模拟发单超时：交易所其实已经全成
            posB = '-100';
            orders.set(intent.text, { ...intent, id, at: clock, filled: intent.qty, average: '0.5008', terminal: true, status: 'FILLED' });
            throw new Error('CrossEx 写入结果未知，请按原请求核对');
          }
          const order: Order = { ...intent, id, at: clock, filled: intent.qty, average: intent.price || '0.5009', terminal: true, status: 'FILLED' };
          if (placed.length === 1) posA = '100';
          else posB = '-100';
          orders.set(intent.text, order);
          return id;
        },
        async lookup(intent) {
          if (failure === 'timeout-recover' && intent.orderType === 'MARKET') {
            lookupAfterTimeout++;
            if (lookupAfterTimeout <= 3) return null; // 批内 3 次查无，保留 pending
          }
          return orders.get(intent.text) ?? null;
        },
        async proveMissing() {},
        async setLeverage() {},
      }),
      now: () => clock,
      pause: async ms => { clock += ms; },
      stopping: () => false,
      reads: privateReads(book),
      async cancelMaker() {},
    });
    await executePairBatch(runtime());
    if (failure === 'thin-book') {
      assert.equal(placed.length, 1, '可见深度不足整量严禁发裸市价单');
      assert.equal(book.state.job!.status, 'review');
      assert.match(book.state.job!.message, /可见盘口深度不足以覆盖市价对冲/);
    } else if (failure === 'market-forbidden') {
      assert.equal(placed.length, 1, '禁止市价委托时绝不静默回落限价单');
      assert.equal(book.state.job!.status, 'review');
      assert.equal(book.state.inBatch, true);
      assert.match(book.state.job!.message, /禁止市价委托/);
    } else {
      // 超时未知保留原号 pending，后续按原号核清结清不重发
      assert.equal(book.state.job!.status, 'review');
      assert.equal(book.state.job!.pending?.orderType, 'MARKET');
      await reconcileGenericPending(runtime());
      assert.equal(placed.length, 2, '原号恢复绝不重发市价单');
      assert.equal(book.state.job!.status, 'completed');
      assert.equal(ownedQtyFor(book.state, MAGMA_PAIR.legB.symbol), '-100');
    }
  }
});

test('阶段二：history.ts 正确配对通用四所市价对冲批次并校验 service.ts confirmHedgeOrderType', async t => {
  const now = 1798000500000;
  const batchId = '22222222-3333-4444-8555-666666666666';
  const analysis = analyzeCrossExHistory([
    {
      id: 'm-1', venue: 'BINANCE', symbol: 'BINANCE_FUTURE_MAGMA_USDT', side: 'SELL',
      qty: '100', price: '0.501', reduceOnly: false, orderType: 'LIMIT', tif: 'POC',
      text: `cx-m-${batchId}`, status: 'FILLED', terminal: true, filled: '100', average: '0.501', at: now,
    },
    {
      id: 'h-1', venue: 'BYBIT', symbol: 'BYBIT_FUTURE_MAGMA_USDT', side: 'BUY',
      qty: '100', price: '', reduceOnly: false, orderType: 'MARKET', tif: 'IOC',
      text: `cx-i-${batchId}-0123456789abcdef`, status: 'FILLED', terminal: true, filled: '100', average: '0.5005', at: now + 50,
    },
  ], []);
  assert.equal(analysis.pairs.length, 1);
  assert.equal(analysis.pairs[0]!.hedgeOrderType, 'MARKET');
  assert.equal(analysis.pairs[0]!.mode, 'maker');

  // service.ts confirmHedgeOrderType 强校验：开启 market 预览后，start 缺少 hedgeOrderType: 'market' 必拒 409
  const dir = mkdtempSync(join(tmpdir(), 'cx-svc-mk-'));
  const mkt = {
    gate: makeQuote('BYBIT', MAGMA_PAIR.legA.symbol, '0.5', now),
    short: makeQuote('BINANCE', MAGMA_PAIR.legB.symbol, '0.501', now),
  };
  const svc = openCrossEx({
    dir,
    now: () => now,
    assertWriter: () => {},
    market: { read: async () => mkt, readPair: async () => mkt },
    clientFactory: () => ({
      async account() { return makeAccount(now); },
      async history() { return { orders: [], trades: [] }; },
      async place() { return 'ord-1'; },
      async lookup() { return null; },
      async proveMissing() {},
      async setLeverage() {},
    }),
    holdLocks: async () => ({ release() {} }),
    pause: async () => {},
  });
  t.after(async () => { await svc.close(); rmSync(dir, { recursive: true, force: true }); });
  await svc.command('setup', {
    requestId: 'req-setup-1',
    confirm: true,
    bindingVersion: (await svc.state('BINANCE')).bindingVersion,
    credentials: { key: 'test-key-123456', secret: 'test-secret-123456' },
  }, 'subj-1');
  const preview = await svc.preview({
    action: 'open', short: 'BINANCE', pair: MAGMA_PAIR, mode: 'maker', hedgeOrderType: 'market',
    qty: '100', slice: '100', intervalSec: 60, spreadBps: '0', slippageBps: '200',
    capital: '5000', gateLeverage: '10', shortLeverage: '10', legALeverage: '10', legBLeverage: '10',
    feeBps: '5', dividend: '0',
  }, 'subj-1');
  assert.equal(preview.plan.hedgeOrderType, 'market');
  assert.equal(preview.pricing.shortLimit, null);
  assert.equal(preview.pricing.shortEstimate, '0.5009');
  await assert.rejects(
    svc.command('start', { requestId: 'req-start-bad', confirm: true, previewId: preview.previewId, mode: 'maker' }, 'subj-1'),
    /请重新确认对冲方式/,
  );
  const ok = await svc.command('start', {
    requestId: 'req-start-ok', confirm: true, previewId: preview.previewId, mode: 'maker', hedgeOrderType: 'market',
  }, 'subj-1');
  assert.ok(ok.jobId);
});
