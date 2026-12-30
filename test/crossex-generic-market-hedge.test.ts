import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Decimal from '../src/vendor/decimal.mjs';
import { confirmedRouterFailure, createClient, OrderRejected, projectAccountEvidence } from '../src/crossex/client.ts';
import { hedgeQuality } from '../src/crossex/hedge-quality.ts';
import { privateReads } from '../src/crossex/evidence.ts';
import { computePairPricing, executePairBatch, reconcileGenericPending } from '../src/crossex/generic-exec.ts';
import { parsePlan } from '../src/crossex/guards.ts';
import { analyzeCrossExHistory } from '../src/crossex/history.ts';
import { openLedger } from '../src/crossex/ledger.ts';
import type { Market, Quote, Rule } from '../src/crossex/market.ts';
import { canUseGenericMarketHedge, genericMarketHedgeIssue, ownedQtyFor, pairKey, pairModeIssue, usesGenericMarketHedge } from '../src/crossex/pair.ts';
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
                transaction_id: 'tr-first-1', symbol: MAGMA_PAIR.legA.symbol,
                exchange_type: 'BYBIT', business_type: 'FUTURE', position_side: 'NONE', position_mode: 'SINGLE',
                side: 'BUY', reduce_only: 'false', price: firstOrderRef!.price, qty: '100',
                create_time: String(firstOrderRef!.at),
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
      // 首腿成交后，对冲腿 REST 仅返回 60 股（< 100 股，>= minSecond=11）；topInside=false 时盘口首档 0.4800 越过 200bp 限价 0.4909
      return {
        gate: makeQuote('BYBIT', MAGMA_PAIR.legA.symbol, '0.5', clock),
        short: makeQuote('BINANCE', MAGMA_PAIR.legB.symbol, '0.501', clock, topInside
          ? { bid: '0.5009', ask: '0.5011', bids: [['0.5009', '60']], asks: [['0.5011', '1000']] }
          : { bid: '0.5009', ask: '0.5011', bids: [['0.4800', '50']], asks: [['0.5011', '1000']] }),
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
    let routerBusy = false;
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
        ...(routerBusy && { state: 'FAIL', executed_qty: '0', executed_avg_price: '0',
          reason: JSON.stringify({ label: 'NOT_BEST_ACCOUNT_ROUTER', message: 'busy' }) }),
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
    routerBusy = true;
    const failure = await client.lookup(intent, '900101');
    assert.equal(failure?.status, 'FAIL');
    assert.equal(confirmedRouterFailure(failure!), false, '市价原单无权触发限价缩量');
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

  // 禁止双 FOK、limitOnlyVenue（Aster/HL/Lighter）、错配 PEPE、Korea、Legacy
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
  for (const leg of ['A', 'B'] as const) {
    assert.equal(genericMarketHedgeIssue(pepePair, 'maker', leg), undefined);
    assert.equal(canUseGenericMarketHedge(pepePair, 'rpi', leg), true);
    assert.match(genericMarketHedgeIssue({ ...pepePair, ratio: '1' }, 'maker', leg) ?? '', /PEPE/);
    assert.match(genericMarketHedgeIssue({ ...pepePair, legA: { ...pepePair.legA, side: 'SHORT' } }, 'maker', leg) ?? '', /PEPE/);
    assert.equal(canUseGenericMarketHedge(pepePair, 'fok', leg), false);
  }
  const legacyPair: PairConfig = {
    id: 'gate-bn-koru-1x', ratioMode: 'qty', ratio: '1',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT', side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SHORT' },
  };
  assert.ok(pairModeIssue(legacyPair, 'maker', 'A', undefined, 'market'));
  // P1-3 / P3-1：所有名义配比（含内置 bn-koru-bn-ewy-3x / bn-koru-okx-ewy-3x 与自定义 notional）及只读场所均禁市价对冲
  for (const blockedPair of [
    {
      id: 'bn-koru-bn-ewy-3x', ratioMode: 'notional' as const, ratio: '3',
      legA: { venue: 'BINANCE' as const, symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SHORT' as const },
      legB: { venue: 'BINANCE' as const, symbol: 'BINANCE_FUTURE_EWY_USDT', side: 'LONG' as const },
    },
    {
      id: 'bn-koru-okx-ewy-3x', ratioMode: 'notional' as const, ratio: '3',
      legA: { venue: 'BINANCE' as const, symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SHORT' as const },
      legB: { venue: 'OKX' as const, symbol: 'OKX_FUTURE_EWY_USDT', side: 'LONG' as const },
    },
    {
      id: 'custom-notional', ratioMode: 'notional' as const, ratio: '1',
      legA: { venue: 'BYBIT' as const, symbol: 'BYBIT_FUTURE_MAGMA_USDT', side: 'LONG' as const },
      legB: { venue: 'BINANCE' as const, symbol: 'BINANCE_FUTURE_MAGMA_USDT', side: 'SHORT' as const },
    },
  ]) {
    assert.match(genericMarketHedgeIssue(blockedPair, 'maker', 'A') ?? '', /名义配比/);
    assert.ok(pairModeIssue(blockedPair, 'maker', 'A', undefined, 'market'));
  }
  const readOnlyPair: PairConfig = {
    id: 'deribit-bn-btc', ratioMode: 'qty', ratio: '1',
    legA: { venue: 'DERIBIT', symbol: 'DERIBIT_FUTURE_BTC_USDT', side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_BTC_USDT', side: 'SHORT' },
  };
  assert.match(genericMarketHedgeIssue(readOnlyPair, 'maker', 'A') ?? '', /仅供查看行情/);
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
    assert.ok(!Object.hasOwn(placed[1], 'hedgeReferencePx'));
    assert.equal(book.currentExecutions(10).at(-1)!.hedgeReferencePx, makerLeg === 'A' ? '0.4879' : '0.5131');
    const q = hedgeQuality(book.recentExecutions(10_000), book.state.bindingVersion, 0)!;
    assert.deepEqual([q.batches, q.filled, q.priced, q.meanBps], [1, 1, 1, '0.0000']);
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

  // P2-4：pause -> edit-plan / resume 的 confirmHedgeOrderType 409 校验
  await svc.command('control', { requestId: 'req-pause-1', confirm: true, action: 'pause', jobId: ok.jobId }, 'subj-1');
  const stPaused = await svc.state('BINANCE', 'subj-1', { pair: MAGMA_PAIR });
  await assert.rejects(
    svc.command('control', {
      requestId: 'req-edit-bad', confirm: true, action: 'edit-plan', jobId: ok.jobId,
      uid: stPaused.account!.uid, bindingVersion: stPaused.bindingVersion, revision: stPaused.revision,
      remaining: '100', qty: '100',
      mode: 'maker', slice: '100', intervalSec: 60, spreadBps: '0', slippageBps: '150',
    }, 'subj-1'),
    /请重新确认对冲方式/,
  );
  await svc.command('control', {
    requestId: 'req-edit-ok', confirm: true, action: 'edit-plan', jobId: ok.jobId,
    uid: stPaused.account!.uid, bindingVersion: stPaused.bindingVersion, revision: stPaused.revision,
    remaining: '100', qty: '100',
    mode: 'maker', hedgeOrderType: 'market', slice: '100', intervalSec: 60, spreadBps: '0', slippageBps: '150',
  }, 'subj-1');
  const stEdited = await svc.state('BINANCE', 'subj-1', { pair: MAGMA_PAIR });
  await assert.rejects(
    svc.command('control', {
      requestId: 'req-resume-bad', confirm: true, action: 'resume', jobId: ok.jobId,
      uid: stEdited.account!.uid, revision: stEdited.revision, remaining: '100', mode: 'maker',
    }, 'subj-1'),
    /请重新确认对冲方式/,
  );
  await svc.command('control', {
    requestId: 'req-resume-ok', confirm: true, action: 'resume', jobId: ok.jobId,
    uid: stEdited.account!.uid, revision: stEdited.revision, remaining: '100', mode: 'maker', hedgeOrderType: 'market',
  }, 'subj-1');
});

function makeMockLink(job: string, binding: string, read: () => Promise<Market>) {
  const link: {
    job: string; binding: string; version: number; reconnects: number; lastGroup: Order[]; close(): void;
    ws: { uid: string; alive: boolean; close(): void; request(): undefined };
    prices: {
      track(): void; onUpdate(): () => void; snapshot(): undefined;
      refreshProtection(): Promise<boolean>; latest(m: Market): Market; guard(): void;
      read(): Promise<Market>; hedge(): undefined; needsProtection(): boolean;
      adverseAt(): number; onTicker(): () => void; close(): void; reservation(): undefined;
    };
    notify?: PrivatePush; lost?: () => void;
  } = {
    job, binding, version: 1, reconnects: 0, lastGroup: [], close() {},
    ws: { uid: '1001', alive: true, close() {}, request: () => undefined },
    prices: {
      track() {}, onUpdate: () => () => {}, snapshot: () => undefined,
      refreshProtection: async () => false, latest: m => m, guard() {},
      read, hedge: () => undefined, needsProtection: () => false, adverseAt: () => 0, onTicker: () => () => {},
      close() {}, reservation: () => undefined,
    },
  };
  return link;
}

test('R3 审查补测：usertrades 协议冲突/累计超量/改写 fail-closed，与合法分笔去重回声', async t => {
  for (const kind of ['valid-split', 'cum-overflow', 'id-rewrite', 'bad-reduce-only', 'bad-business', 'bad-price'] as const) {
    const dir = mkdtempSync(join(tmpdir(), `cx-tr-${kind}-`));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let clock = 1798000700000;
    const plan: Plan = {
      mode: 'maker', action: 'open', short: 'BINANCE', pair: MAGMA_PAIR,
      qty: '100', slice: '100', intervalSec: 60, spreadBps: '0', slippageBps: '100',
      capital: '5000', gateLeverage: '10', shortLeverage: '10', legALeverage: '10', legBLeverage: '10',
      feeBps: '5', dividend: '0',
    };
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = MAGMA_PAIR;
      s.job = {
        id: 'job-tr-' + kind, plan, status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock,
        pending: null, lastOrders: [],
      };
    });
    const mkt: Market = {
      gate: makeQuote('BYBIT', MAGMA_PAIR.legA.symbol, '0.5', clock),
      short: makeQuote('BINANCE', MAGMA_PAIR.legB.symbol, '0.501', clock),
    };
    const link = makeMockLink('job-tr-' + kind, book.state.bindingVersion, async () => mkt);
    const placed: Intent[] = [];
    const orders = new Map<string, Order>();
    let posA = '0', posB = '0';
    let firstOrderRef: Order | null = null;
    await executePairBatch({
      book, link,
      market: { read: async () => mkt, readPair: async () => mkt },
      checkL205BeforeOpen: () => () => {},
      client: guard => ({
        async account() {
          return makeAccount(clock, { positionsBySymbol: { [MAGMA_PAIR.legA.symbol]: posA, [MAGMA_PAIR.legB.symbol]: posB } });
        },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          if (placed.length === 1 && firstOrderRef) {
            const base = {
              user_id: '1001', order_id: firstOrderRef.id, text: firstOrderRef.text,
              symbol: MAGMA_PAIR.legA.symbol, exchange_type: 'BYBIT', business_type: 'FUTURE',
              position_side: 'NONE', position_mode: 'SINGLE', side: 'BUY', reduce_only: 'false',
              price: firstOrderRef.price, create_time: String(firstOrderRef.at),
            };
            if (kind === 'valid-split') {
              link.notify?.('usertrades', { ...base, transaction_id: 't1', qty: '60' }, clock);
              link.notify?.('usertrades', { ...base, transaction_id: 't1', qty: '60' }, clock); // 同号重复回声
              link.notify?.('usertrades', { ...base, transaction_id: 't2', qty: '40' }, clock); // 累计=100
            } else if (kind === 'cum-overflow') {
              link.notify?.('usertrades', { ...base, transaction_id: 't1', qty: '60' }, clock);
              link.notify?.('usertrades', { ...base, transaction_id: 't2', qty: '60' }, clock); // 累计120>100
            } else if (kind === 'id-rewrite') {
              link.notify?.('usertrades', { ...base, transaction_id: 't1', qty: '60' }, clock);
              link.notify?.('usertrades', { ...base, transaction_id: 't1', qty: '70' }, clock); // 同号改量
            } else if (kind === 'bad-reduce-only') {
              link.notify?.('usertrades', { ...base, transaction_id: 't1', qty: '50', reduce_only: 'true' }, clock);
            } else if (kind === 'bad-business') {
              link.notify?.('usertrades', { ...base, transaction_id: 't1', qty: '50', business_type: 'SPOT' }, clock);
            } else if (kind === 'bad-price') {
              link.notify?.('usertrades', { ...base, transaction_id: 't1', qty: '50', price: '0' }, clock);
            }
          }
          try {
            guard!();
          } catch {
            throw new OrderRejected('CrossEx 发送前检查未通过，请求未发出');
          }
          placed.push(intent);
          const id = String(placed.length);
          const order: Order = { ...intent, id, at: clock, filled: intent.qty, average: intent.price || '0.501', terminal: true, status: 'FILLED' };
          if (placed.length === 1) { firstOrderRef = order; posA = '100'; } else posB = '-100';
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
    if (kind === 'valid-split') {
      assert.equal(placed.length, 2, book.state.job!.message);
      assert.equal(book.state.job!.status, 'completed');
    } else {
      assert.equal(placed.length, 1, `kind=${kind} 必须阻断第二腿`);
      assert.equal(book.state.job!.status, 'review');
    }
  }
});

test('R3 审查补测：P1-2 !observed 期间 readPairMarket 收到 critical 推送必阻断；外合约推送有界重试 2 次后阻断', async t => {
  // 1) P1-2: link.notify 存活但 streamLost（!observed），readPairMarket 期间推送低余额且 REST 返回旧快照，recheckAccount 必阻断
  {
    const dir = mkdtempSync(join(tmpdir(), 'cx-p12-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let clock = 1798000800000;
    const plan: Plan = {
      mode: 'maker', action: 'open', short: 'BINANCE', pair: MAGMA_PAIR,
      qty: '100', slice: '100', intervalSec: 60, spreadBps: '0', slippageBps: '100',
      capital: '5000', gateLeverage: '10', shortLeverage: '10', legALeverage: '10', legBLeverage: '10',
      feeBps: '5', dividend: '0',
    };
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = MAGMA_PAIR;
      s.job = {
        id: 'job-p12', plan, status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock,
        pending: null, lastOrders: [],
      };
    });
    const mkt = () => ({
      gate: makeQuote('BYBIT', MAGMA_PAIR.legA.symbol, '0.5', clock),
      short: makeQuote('BINANCE', MAGMA_PAIR.legB.symbol, '0.501', clock),
    });
    const placed: Intent[] = [];
    const orders = new Map<string, Order>();
    let posA = '0', posB = '0', marketReads = 0, accReads = 0, pushedCritical = false;
    const readPair = async (): Promise<Market> => {
      marketReads++;
      if (marketReads === 3 && !pushedCritical) {
        pushedCritical = true;
        // 处于 !observed 刷新行情窗口（verifiedChanges 已冻结），推送 critical 低余额，但 REST 滞后仍返健康账户
        link.notify?.('asset', {
          user_id: '1001', coin: 'USDT', exchange_type: 'CROSSEX',
          available_balance: '1', balance: '10', equity: '10',
          futures_initial_margin: '9', futures_maintenance_margin: '1',
          liability: '0', borrowing_initial_margin: '0', borrowing_maintenance_margin: '0', price: '1',
        }, clock);
      }
      return mkt();
    };
    const link = makeMockLink('job-p12', book.state.bindingVersion, readPair);
    await executePairBatch({
      book, link,
      market: { read: readPair, readPair },
      checkL205BeforeOpen: () => () => {},
      client: guard => ({
        async account() {
          accReads++;
          if (accReads === 2) {
            // 首腿成交后标记断流并滞后 2.5s，触发 refreshFirst + readPairMarket + recheckAccount
            link.ws.alive = false;
            clock += 2500;
          }
          return makeAccount(clock, { positionsBySymbol: { [MAGMA_PAIR.legA.symbol]: posA, [MAGMA_PAIR.legB.symbol]: posB } });
        },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          guard!();
          placed.push(intent);
          const id = String(placed.length);
          const order: Order = { ...intent, id, at: clock, filled: intent.qty, average: intent.price, terminal: true, status: 'FILLED' };
          if (placed.length === 1) posA = '100'; else posB = '-100';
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
    assert.equal(pushedCritical, true, '必须实际在 readPairMarket 期间注入 critical 推送');
    assert.equal(placed.length, 1, 'readPairMarket 期间到达的 critical 推送不得被 recheckAccount 吞掉');
    assert.equal(book.state.job!.status, 'review');
  }

  // 2) P2-4：外合约推送触发有界 2 次 recheckAccount 重试，持续到达第 3 次时耗尽并阻断第二腿
  {
    const dir = mkdtempSync(join(tmpdir(), 'cx-foreign-retry-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let clock = 1798000810000;
    const plan: Plan = {
      mode: 'maker', action: 'open', short: 'BINANCE', pair: MAGMA_PAIR,
      qty: '100', slice: '100', intervalSec: 60, spreadBps: '0', slippageBps: '100',
      capital: '5000', gateLeverage: '10', shortLeverage: '10', legALeverage: '10', legBLeverage: '10',
      feeBps: '5', dividend: '0',
    };
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = MAGMA_PAIR;
      s.job = {
        id: 'job-foreign-retry', plan, status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock,
        pending: null, lastOrders: [],
      };
    });
    const mkt = () => ({
      gate: makeQuote('BYBIT', MAGMA_PAIR.legA.symbol, '0.5', clock),
      short: makeQuote('BINANCE', MAGMA_PAIR.legB.symbol, '0.501', clock),
    });
    const link = makeMockLink('job-foreign-retry', book.state.bindingVersion, async () => mkt());
    const placed: Intent[] = [];
    const orders = new Map<string, Order>();
    let posA = '0', posB = '0', accReads = 0;
    const pushForeign = () => link.notify?.('position', {
      user_id: '1001', position_id: 'pid-btc', symbol: 'BINANCE_FUTURE_BTC_USDT', exchange_type: 'BINANCE',
      business_type: 'FUTURE', margin_mode: 'CROSS', position_side: 'NONE', position_mode: 'SINGLE',
      position_qty: '1', position_value: '90000', leverage: '10', max_leverage: '20',
      create_time: String(clock - 1000), update_time: String(clock - 50),
    }, clock);
    await executePairBatch({
      book, link,
      market: { read: async () => mkt(), readPair: async () => mkt() },
      checkL205BeforeOpen: () => () => {},
      client: guard => ({
        async account() {
          accReads++;
          if (accReads >= 2 && accReads <= 5) {
            // 每次核账/重试期间均再推一条无关合约，耗尽 2 次有界重试
            pushForeign();
          }
          return makeAccount(clock, { positionsBySymbol: { [MAGMA_PAIR.legA.symbol]: posA, [MAGMA_PAIR.legB.symbol]: posB } });
        },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          try { guard!(); } catch { throw new OrderRejected('CrossEx 发送前检查未通过，请求未发出'); }
          placed.push(intent);
          const id = String(placed.length);
          const order: Order = { ...intent, id, at: clock, filled: intent.qty, average: intent.price, terminal: true, status: 'FILLED' };
          if (placed.length === 1) posA = '100'; else posB = '-100';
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
    assert.equal(placed.length, 1, '持续外合约推送耗尽 2 次重试后必须阻断第二腿');
    assert.equal(book.state.job!.status, 'review');
  }
});

test('R3 审查补测：P2-2 BUY 市价对冲容量含滑点上界、P2-3 非整步长 IOC 截断拦截、P1-3 名义组合禁 allowPartialIoc 及条件退出市价平仓', async t => {
  const now = 1798000900000;
  // 1) P2-2: makerLeg='B' BUY 市价对冲：estLast=0.5001 * 100 = 50.01 <= capacity=50.5，但叠加 200bp 滑点=51.01 > 50.5，预试算必须报错
  const mkPlanB = parsePlan({
    action: 'open', short: 'BINANCE', pair: MAGMA_PAIR, mode: 'maker', makerLeg: 'B', hedgeOrderType: 'market',
    qty: '100', slice: '100', intervalSec: 60, spreadBps: '0', slippageBps: '200',
    capital: '5000', gateLeverage: '10', shortLeverage: '10', legALeverage: '10', legBLeverage: '10',
    feeBps: '5', dividend: '0',
  });
  const capMkt: Market = {
    gate: makeQuote('BYBIT', MAGMA_PAIR.legA.symbol, '0.5', now, { capacity: '50.5' }),
    short: makeQuote('BINANCE', MAGMA_PAIR.legB.symbol, '0.501', now),
  };
  const pricedCap = computePairPricing(capMkt, mkPlanB, makeAccount(now), {}, now);
  assert.ok(pricedCap.errors.some(e => e.includes('可开额度不足')), 'BUY 市价对冲预试算须纳入滑点冲击上界');

  // 2) P2-3: allowPartialIoc 对非整步长可见深度按 step 取整校验（step=1, minNotional=5, limit=0.4909 -> minSecond=10.185 -> up=11; visible=10.6 -> down=10 < 11 -> 拦截）
  {
    const dir = mkdtempSync(join(tmpdir(), 'cx-p23-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let clock = now;
    const plan = parsePlan({
      mode: 'maker', action: 'open', short: 'BINANCE', pair: MAGMA_PAIR,
      qty: '100', slice: '100', intervalSec: 60, spreadBps: '0', slippageBps: '200',
      capital: '5000', gateLeverage: '10', shortLeverage: '10', legALeverage: '10', legBLeverage: '10',
      feeBps: '5', dividend: '0',
    });
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = MAGMA_PAIR;
      s.job = { id: 'job-p23', plan, status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock, pending: null, lastOrders: [] };
    });
    let calls = 0, posA = '0', posB = '0';
    const placed: Intent[] = [];
    const orders = new Map<string, Order>();
    const readPair = async (): Promise<Market> => {
      calls++;
      return {
        gate: makeQuote('BYBIT', MAGMA_PAIR.legA.symbol, '0.5', clock),
        short: makeQuote('BINANCE', MAGMA_PAIR.legB.symbol, '0.501', clock, calls === 1 ? {} : {
          bid: '0.5009', ask: '0.5011', bids: [['0.5009', '10.6']], asks: [['0.5011', '1000']],
        }),
      };
    };
    await executePairBatch({
      book, market: { read: readPair, readPair }, checkL205BeforeOpen: () => () => {},
      client: guard => ({
        async account() { return makeAccount(clock, { positionsBySymbol: { [MAGMA_PAIR.legA.symbol]: posA, [MAGMA_PAIR.legB.symbol]: posB } }); },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          guard!(); placed.push(intent); const id = String(placed.length);
          const o: Order = { ...intent, id, at: clock, filled: intent.qty, average: intent.price, terminal: true, status: 'FILLED' };
          if (placed.length === 1) posA = '100'; else posB = '-100';
          orders.set(intent.text, o); return id;
        },
        async lookup(intent) { return orders.get(intent.text) ?? null; },
        async proveMissing() {}, async setLeverage() {},
      }),
      now: () => clock, pause: async ms => { clock += ms; }, stopping: () => false, reads: privateReads(book), async cancelMaker() {},
    });
    assert.equal(placed.length, 1, '非整步长可见深度向下取整不足最小整步长时必须阻断');
    assert.match(book.state.job!.message, /深度不足/);
  }

  // 3) P1-3: 名义配比组合禁用 allowPartialIoc（可见深度不足整量直接阻断）
  {
    const dir = mkdtempSync(join(tmpdir(), 'cx-p13-notional-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let clock = now;
    const notionalPair: PairConfig = {
      id: 'bn-koru-bn-ewy-3x', ratioMode: 'notional', ratio: '3',
      legA: { venue: 'BYBIT', symbol: MAGMA_PAIR.legA.symbol, side: 'LONG' },
      legB: { venue: 'BINANCE', symbol: MAGMA_PAIR.legB.symbol, side: 'SHORT' },
    };
    const plan = parsePlan({
      mode: 'maker', action: 'open', short: 'BINANCE', pair: notionalPair,
      qty: '100', slice: '100', intervalSec: 60, spreadBps: '0', slippageBps: '200',
      capital: '5000', gateLeverage: '10', shortLeverage: '10', legALeverage: '10', legBLeverage: '10',
      feeBps: '5', dividend: '0',
    });
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = notionalPair;
      s.job = { id: 'job-p13', plan, status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock, pending: null, lastOrders: [] };
    });
    let calls = 0, posA = '0', posB = '0';
    const placed: Intent[] = [];
    const orders = new Map<string, Order>();
    const readPair = async (): Promise<Market> => {
      calls++;
      return {
        gate: makeQuote('BYBIT', notionalPair.legA.symbol, '0.5', clock),
        short: makeQuote('BINANCE', notionalPair.legB.symbol, '0.501', clock, calls === 1 ? {} : {
          bid: '0.5009', ask: '0.5011', bids: [['0.5009', '120']], asks: [['0.5011', '1000']],
        }),
      };
    };
    await executePairBatch({
      book, market: { read: readPair, readPair }, checkL205BeforeOpen: () => () => {},
      client: guard => ({
        async account() { return makeAccount(clock, { positionsBySymbol: { [notionalPair.legA.symbol]: posA, [notionalPair.legB.symbol]: posB } }); },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          guard!(); placed.push(intent); const id = String(placed.length);
          const o: Order = { ...intent, id, at: clock, filled: intent.qty, average: intent.price, terminal: true, status: 'FILLED' };
          if (placed.length === 1) posA = '100'; else posB = '-120';
          orders.set(intent.text, o); return id;
        },
        async lookup(intent) { return orders.get(intent.text) ?? null; },
        async proveMissing() {}, async setLeverage() {},
      }),
      now: () => clock, pause: async ms => { clock += ms; }, stopping: () => false, reads: privateReads(book), async cancelMaker() {},
    });
    assert.equal(placed.length, 1, '名义配比组合禁用 allowPartialIoc，可见深度不足整量须阻断');
    assert.match(book.state.job!.message, /深度不足/);
  }

  // 4) 条件退出（plan.exit）与通用市价对冲（hedgeOrderType: 'market'）共存的只减平仓执行
  {
    const dir = mkdtempSync(join(tmpdir(), 'cx-exit-mk-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let clock = now;
    const exitPlan = parsePlan({
      mode: 'maker', action: 'close', short: 'BINANCE', pair: MAGMA_PAIR, hedgeOrderType: 'market',
      exit: { days: 1, closeSpreadBps: '-100' },
      qty: '100', slice: '100', intervalSec: 60, spreadBps: '-100', slippageBps: '100',
      capital: '5000', gateLeverage: '10', shortLeverage: '10', legALeverage: '10', legBLeverage: '10',
      feeBps: '5', dividend: '0',
    });
    assert.equal(exitPlan.hedgeOrderType, 'market');
    assert.equal(exitPlan.exit?.days, 1);
    const initExitAcc = await buildAccountWithMeta(clock, '4000', '100', '-100');
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = MAGMA_PAIR;
      s.ownedBySymbol = { [MAGMA_PAIR.legA.symbol]: '100', [MAGMA_PAIR.legB.symbol]: '-100' };
      s.job = {
        id: 'job-exit-mk', plan: exitPlan, status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock,
        pending: null, lastOrders: [],
        conditionalExit: {
          binding: s.bindingVersion, pair: pairKey(MAGMA_PAIR), until: clock + 86_400_000,
          positionVersion: initExitAcc.positionVersion!, baseA: '100', baseB: '100',
        },
      };
    });
    const mkt: Market = {
      gate: makeQuote('BYBIT', MAGMA_PAIR.legA.symbol, '0.502', clock),
      short: makeQuote('BINANCE', MAGMA_PAIR.legB.symbol, '0.501', clock),
    };
    const placed: Intent[] = [];
    const orders = new Map<string, Order>();
    let posA = '100', posB = '-100';
    await executePairBatch({
      book, portfolioScope: 'scope-1', market: { read: async () => mkt, readPair: async () => mkt }, checkL205BeforeOpen: () => () => {},
      client: guard => ({
        async account() { return buildAccountWithMeta(clock, '4000', posA, posB); },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          guard!(); placed.push(intent); const id = String(placed.length);
          const o: Order = { ...intent, id, at: clock, filled: intent.qty, average: intent.price || '0.5011', terminal: true, status: 'FILLED' };
          if (placed.length === 1) posA = '0'; else posB = '0';
          orders.set(intent.text, o); return id;
        },
        async lookup(intent) { return orders.get(intent.text) ?? null; },
        async proveMissing() {}, async setLeverage() {},
      }),
      now: () => clock, pause: async ms => { clock += ms; }, stopping: () => false, reads: privateReads(book), async cancelMaker() {},
    });
    assert.equal(placed.length, 2, book.state.job!.message);
    assert.equal(placed[0]!.reduceOnly, true);
    assert.equal(placed[1]!.reduceOnly, true);
    assert.equal(placed[1]!.orderType, 'MARKET');
    assert.equal(placed[1]!.price, '');
    assert.equal(book.state.job!.status, 'completed', book.state.job!.message);
  }
});

test('R3 复审补强：onBeforeSettle 跨期接管首腿 pendingTrades（同号合法/改量、跨期超量与残缺 fail-closed）', async t => {
  for (const mode of ['cross-ok', 'cross-rewrite', 'cross-overflow', 'cross-incomplete'] as const) {
    const dir = mkdtempSync(join(tmpdir(), `cx-pretr-${mode}-`));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let clock = 1798000950000;
    const plan = parsePlan({
      mode: 'maker', action: 'open', short: 'BINANCE', pair: MAGMA_PAIR,
      qty: '100', slice: '100', intervalSec: 60, spreadBps: '0', slippageBps: '100',
      capital: '5000', gateLeverage: '10', shortLeverage: '10', legALeverage: '10', legBLeverage: '10',
      feeBps: '5', dividend: '0',
    });
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = MAGMA_PAIR;
      s.job = {
        id: 'job-pretr-' + mode, plan, status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock,
        pending: null, lastOrders: [],
      };
    });
    const mkt: Market = {
      gate: makeQuote('BYBIT', MAGMA_PAIR.legA.symbol, '0.5', clock),
      short: makeQuote('BINANCE', MAGMA_PAIR.legB.symbol, '0.501', clock),
    };
    const link = makeMockLink('job-pretr-' + mode, book.state.bindingVersion, async () => mkt);
    const placed: Intent[] = [];
    const orders = new Map<string, Order>();
    let posA = '0', posB = '0';
    let firstOrderRef: Order | null = null;
    await executePairBatch({
      book, link,
      market: { read: async () => mkt, readPair: async () => mkt },
      checkL205BeforeOpen: () => () => {},
      client: guard => ({
        async account() {
          return makeAccount(clock, { positionsBySymbol: { [MAGMA_PAIR.legA.symbol]: posA, [MAGMA_PAIR.legB.symbol]: posB } });
        },
        async history() { return { orders: [], trades: [] }; },
        async place(intent, watch) {
          if (placed.length === 1 && firstOrderRef) {
            const base = {
              user_id: '1001', order_id: firstOrderRef.id, text: firstOrderRef.text,
              symbol: MAGMA_PAIR.legA.symbol, exchange_type: 'BYBIT', business_type: 'FUTURE',
              position_side: 'NONE', position_mode: 'SINGLE', side: 'BUY', reduce_only: 'false',
              price: firstOrderRef.price, create_time: String(firstOrderRef.at),
            };
            if (mode === 'cross-ok') {
              link.notify?.('usertrades', { ...base, transaction_id: 'tr-pre-1', qty: '60' }, clock);
              link.notify?.('usertrades', { ...base, transaction_id: 'tr-post-2', qty: '40' }, clock);
            } else if (mode === 'cross-rewrite') {
              link.notify?.('usertrades', { ...base, transaction_id: 'tr-pre-1', qty: '65' }, clock);
            } else if (mode === 'cross-overflow') {
              link.notify?.('usertrades', { ...base, transaction_id: 'tr-post-2', qty: '50' }, clock);
            } else {
              link.notify?.('usertrades', { ...base, transaction_id: 'tr-post-2', qty: '10' }, clock);
            }
          }
          try { guard!(); } catch { throw new OrderRejected('CrossEx 发送前检查未通过，请求未发出'); }
          placed.push(intent);
          const id = String(placed.length);
          const order: Order = { ...intent, id, at: clock, filled: intent.qty, average: intent.price, terminal: true, status: 'FILLED' };
          if (placed.length === 1) {
            firstOrderRef = order;
            posA = '100';
            // 模拟首腿 pending 期间写入 book.evidence.pendingTrades，结算时由 onBeforeSettle 接管
            watch?.record([mode === 'cross-incomplete'
              ? { tradeId: 'tr-pre-bad', orderId: id, filled: '60', at: clock, positive: true }
              : { tradeId: 'tr-pre-1', orderId: id, filled: '60', tradePrice: intent.price, at: clock, positive: true }]);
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
      async cancelMaker() {},
    });
    if (mode === 'cross-ok') {
      assert.equal(placed.length, 2, book.state.job!.message);
      assert.equal(book.state.job!.status, 'completed');
    } else {
      assert.equal(placed.length, 1, `mode=${mode} 跨期异常/超量/残缺必须阻断第二腿`);
      assert.equal(book.state.job!.status, 'review');
    }
  }
});
