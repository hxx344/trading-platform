import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createL205Arbiter, normalizeL205AccountKey, type L205ExecutorQuota } from '../src/service/l205-arbiter.ts';
import { mkdtempSync, readdirSync, rmSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { legacyKoruPair, DEFAULT_REBALANCE_CONFIG, intentSymbol, pairKey, parseSymbolInfo } from '../src/crossex/pair.ts';
import { flat, openLedger, ledgerStore, digest } from '../src/crossex/ledger.ts';
import { portfolioRisk } from '../src/crossex/portfolio-risk.ts';
import { createClient, OrderRejected, ReadFailure } from '../src/crossex/client.ts';
import { legLeverageLimit } from '../src/crossex/pair-leverage.ts';
import { ContractError } from '../src/contracts.ts';
import { classifyHighRiskWrite } from '../src/security/step-up.ts';
import { readTokenAllows, readTokenCrossExStateView } from '../src/read-token.ts';
import { openCrossEx, type Operation, type ServiceOptions } from '../src/crossex/service.ts';
import type { Account, AdlOrder, CrossExClient, LegSpec, Order, PairConfig, Plan, Trade } from '../src/crossex/types.ts';
import type { Quote } from '../src/crossex/market.ts';
import type { ExecutionPrices } from '../src/crossex/maker-market.ts';
import type { PrivatePush } from '../src/crossex/private-stream.ts';
import { withPositionEvidence } from './crossex-positions-fixture.ts';

const pair = (asset: string, venue: 'BINANCE' | 'OKX' = 'BINANCE'): PairConfig => ({
  id: 'custom', ratioMode: 'qty', ratio: '1',
  legA: { venue: 'GATE', side: 'LONG', symbol: 'GATE_FUTURE_' + asset + '_USDT' },
  legB: { venue, side: 'SHORT', symbol: venue + '_FUTURE_' + asset + '_USDT' },
});
const btc = pair('BTC'), eth = pair('ETH'), koru = legacyKoruPair('BINANCE'), okx = legacyKoruPair('OKX');
const trxGate = pair('TRX', 'OKX');
const trx: PairConfig = { ...trxGate, legA: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_TRX_USDT', side: 'LONG' } };
const plan = (p: PairConfig, action: 'open' | 'close' = 'open'): Plan => ({
  pair: p, action, mode: 'fok', short: p.legB.venue === 'OKX' ? 'OKX' : 'BINANCE',
  qty: '10', slice: '10', intervalSec: 10, slippageBps: '5', spreadBps: '-50', capital: '10000',
  gateLeverage: '5', shortLeverage: '5', legALeverage: '5', legBLeverage: '5', feeBps: '5', dividend: '0',
});
async function fixture(t: TestContext, onAdlRead?: () => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'cx-portfolio-'));
  const a: Account = { uid: '12345', at: Date.now(), available: '10000', equity: '10000', initialMargin: '0',
    positions: flat(), positionsBySymbol: {}, openOrders: [], risks: {}, openBlocked: null,
    leverage: { GATE: '5', BINANCE: '5', OKX: '5' },
    leverageBySymbol: Object.fromEntries([btc, eth, koru, okx, trxGate, trx].flatMap(p => [[p.legA.symbol,'5'],[p.legB.symbol,'5']])),
    assetPrices: { USDT: '1' }, assetCoins: ['USDT'] };
  const quote = ({ venue, symbol }: LegSpec): Quote => {
    const [bid, ask] = venue === 'GATE' ? ['9.99','10'] as const : ['10.01','10.02'] as const;
    return { venue, symbol, quoteCoin: 'USDT', at: a.at, bid, ask, bids: [[bid,'10000']], asks: [[ask,'10000']],
      mark: '10', markAt: a.at, capacity: null, capacityAt: a.at, capacityError: null, funding: '0', nextFunding: a.at + 90000,
      ruleAt: a.at, error: null, rule: { min: '0.1', minNotional: '5', step: '0.1', maxLimit: '50000', maxMarket: '1000',
        tick: '0.001', supportCross: true, defaultLeverage: '5', tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }] } };
  };
  const quotes = async (p: PairConfig) => {
    await flags.onMarket?.(p);
    const result = { gate: quote(p.legA), short: quote(p.legB) };
    flags.editQuotes?.(result);
    return result;
  };
  const orders: Order[] = [];
  const flags = { locked: false, calls: 0, lockCount: 0, before: undefined as undefined | ((symbol: string) => Promise<void>),
    adlEvents: [] as AdlOrder[], wrongDetail: false, adlDetails: 0, fills: [] as string[], ticking: false,
    adjust: undefined as CrossExClient['setLeverage'] | undefined, readAccount: undefined as CrossExClient['account'] | undefined,
    onRead: undefined as undefined | (() => Promise<void>), lost: '', changes: 0, reads: [] as string[], targets: [] as string[],
    onFill: undefined as undefined | ((symbol: string, before: string, after: string, at: number) => void),
    onMarket: undefined as undefined | ((p:PairConfig) => Promise<void>),
    editQuotes: undefined as undefined | ((m: {gate: Quote; short: Quote}) => void),
    fundingPage: undefined as CrossExClient['fundingPage'],
    onHistory: undefined as undefined | (() => Promise<void>), trades: [] as Trade[],
    openMaker: undefined as CrossExClient['openMaker'], resting: undefined as undefined | ((o: Order) => void),
    loseQuota: false, renewals: 0, released: 0, fee: undefined as string | undefined };
  const opts: ServiceOptions = {
    dir, now: () => flags.ticking ? ++a.at : a.at, assertWriter() {}, holdLocks: async () => {
      assert.equal(flags.locked, false); flags.lockCount++; flags.locked = true;
      return { release() { flags.locked = false; } };
    },
    pause: async ms => { a.at += ms; }, market: { read: async short => quotes(legacyKoruPair(short)), readPair: quotes,
      readQuoteBySymbol: async (symbol, side) => quote({ symbol, side, venue: parseSymbolInfo(symbol)!.venue }) },
    checkL205(input) {
      if (!input.reserve) return;
      return Object.assign(() => { flags.released++; }, {renew() { flags.renewals++; return !flags.loseQuota; }});
    },
    clientFactory: (_c, _f, guard) => ({
      openMaker: flags.openMaker, fundingPage: flags.fundingPage,
      ...(onAdlRead && {
        adlOrders: async () => flags.adlEvents,
        adlDetail: async id => {
          flags.adlDetails++;
          const event = flags.adlEvents.find(o => o.id === id)!;
          return flags.wrongDetail ? { ...event, id: '777777' } : event;
        },
        adlRank: async () => null,
        adlAccount: async () => {
          const account = structuredClone(a);
          const positions = Object.fromEntries(Object.keys(account.positionsBySymbol!).map(symbol =>
            [symbol, {identity:symbol,updated:account.at}]));
          await onAdlRead();
          return {account,positions};
        },
      }),
      account: async (...args) => { await flags.onRead?.(); return flags.readAccount ? flags.readAccount(...args) : structuredClone(a); },
      history: async () => ({ orders, trades: [] }),
      historyPage: (async (kind, _v, _page, symbol) => {
        flags.reads.push(kind + ':' + symbol);
        await flags.onHistory?.();
        const rows = kind === 'trades' ? flags.trades.filter(o => o.symbol === symbol) : [];
        return {rows,rawCount:rows.length,foreignVenueCount:0,nonKoruCount:0,
          headers:{total:rows.length,offset:0,limit:100,headerInvalid:false,hasContentRange:false}};
      }) as CrossExClient['historyPage'],
      async place(intent) {
        guard!();
        const sym = intentSymbol(intent);
        assert.equal(flags.locked, true);
        flags.calls++;
        await flags.before?.(sym);
        const id = String(1 + orders.length);
        if (flags.resting && (intent.tif === 'POC' || intent.tif === 'RPI')) {
          const o = { ...intent, id, at: a.at, terminal: false, status: 'OPEN', filled: '0', average: null };
          orders.push(o);
          flags.resting(o);
          return id;
        }
        const filled = flags.fills.shift() ?? intent.qty;
        orders.push({ ...intent, id, at: a.at, terminal: true, status: filled === intent.qty ? 'FILLED' : 'CANCELLED',
          filled, average: filled === '0' ? null : intent.price || '10',
          ...(flags.fee && { fee: flags.fee, feeCoin: 'USDT' }) });
        const before = a.positionsBySymbol![sym] ?? '0';
        a.positionsBySymbol![sym] = String(Number(before) + (intent.side === 'BUY' ? 1 : -1) * Number(filled));
        if (filled !== '0') flags.onFill?.(sym, before, a.positionsBySymbol![sym], a.at);
        if (sym.includes('_KORU_')) a.positions[intent.venue as 'GATE' | 'BINANCE' | 'OKX'] = a.positionsBySymbol![sym]!;
        if (sym === flags.lost) throw new Error('lost');
        return id;
      },
      async cancel(intent, id) {
        guard!();
        const o = orders.at(-1)!;
        assert.equal(o.text, intent.text);
        assert.equal(o.id, id);
        Object.assign(o, { terminal: true, status: 'CANCELLED', makerZero: 'cancel', at: a.at });
      },
      async lookup(intent) { return intentSymbol(intent) === flags.lost ? null : orders.find(o => o.text === intent.text) ?? null; },
      async proveMissing() { throw new Error('未获得完整查无证据'); },
      async setLeverage(_venue, _target, symbol) {
        guard!(); flags.changes++; flags.targets.push(symbol!);
        if (flags.adjust) return flags.adjust(_venue, _target, symbol);
        throw new Error('lost leverage reply');
      },
    }),
  };
  let svc = openCrossEx(opts);
  t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });
  const subject = 'mock';
  const command = (op: Operation, data: object, requestId: string = randomUUID()) => svc.command(op, {confirm: true, requestId, ...data}, subject);
  await command('setup', {bindingVersion: svc.readonlyState().bindingVersion, credentials: {key:'fictional-key', secret:'fictional-secret'}});
  const launch = async (p: PairConfig, action: 'open' | 'close' = 'open', patch = {}) => {
    const {previewId} = await svc.preview({ ...plan(p, action), ...patch }, subject);
    return command('start', { previewId, portfolioKey: pairKey(p), mode:'fok' });
  };
  const state = (p: PairConfig) => svc.state('BINANCE', subject, {pair: p});
  const manage = (action: string, rest: object = {}) => {
    const s = svc.readonlyState();
    const version = action === 'handoff-flat' ? s.portfolio!.handoffVersion : s.portfolio!.version;
    return command('portfolio', {action, bindingVersion:s.bindingVersion, version, ...rest});
  };
  return { dir, a, flags, orders, command, launch, state, manage, get svc() { return svc; },
    restart() { svc.close(); svc = openCrossEx(opts); } };
}

// 按全户合约记录实际成交。共享腿增减不换号，清零再开才建立下一段，读账户不生成身份。
async function heldFixture(t: TestContext) {
  const f = await fixture(t);
  const identities: Record<string, [string, string]> = {}, updates: Record<string, number> = {};
  f.flags.onFill = (symbol, before, after, at) => {
    if (after === '0') delete identities[symbol];
    else if (before === '0') identities[symbol] = [String(700 + f.orders.length), String(at)];
    updates[symbol] = at;
  };
  f.flags.readAccount = async () => withPositionEvidence(structuredClone(f.a), Object.fromEntries(
    Object.keys(f.a.positionsBySymbol!).map(symbol => [symbol, identities[symbol] ?? ['', '']]),
  ), updates);
  return Object.assign(f, { identities });
}

async function exitFixture(t: TestContext, onAdlRead?: () => Promise<void>, secondary = false, positionPair = btc) {
  const f = await fixture(t, onAdlRead);
  f.flags.fee = '0.01';
  if (positionPair !== btc) {
    f.a.leverageBySymbol = { ...f.a.leverageBySymbol, [positionPair.legB.symbol]: '5' };
    f.a.assetPrices = { USDT: '1', USDC: '1.001' };
    f.a.assetCoins = ['USDT', 'USDC'];
    f.flags.editQuotes = m => { m.short.quoteCoin = 'USDC'; };
  }
  if (secondary) { await f.launch(eth); await f.svc.tick(); }
  await f.launch(positionPair);
  await f.svc.tick();
  const {uid} = f.a;
  const position = { id: '701', idB: '702', from: f.a.at - 1000, fromB: '', omitTime: '', other: 800, fundingA: '0', fundingB: '0' };
  const portfolioKey = pairKey(positionPair);
  const api = createClient({ key: 'fictional-key', secret: 'fictional-secret' }, async url => {
    const path = new URL(String(url)).pathname.split('crossex/')[1];
    const rows = Object.entries(f.a.positionsBySymbol!).map(([symbol, qty], i) => ({
      symbol, position_qty: qty, user_id: uid, position_side: 'NONE', margin_mode: 'CROSS',
      position_id: symbol === positionPair.legA.symbol ? position.id : symbol === positionPair.legB.symbol ? position.idB : String(position.other + i),
      create_time: position.omitTime === symbol ? undefined : (symbol === positionPair.legB.symbol && position.fromB) || String(position.from),
      update_time: String(f.a.at), leverage: '5', max_leverage: '25',
      mark_price: symbol === positionPair.legA.symbol ? '20' : '5', funding_fee: symbol === positionPair.legA.symbol ? position.fundingA : position.fundingB,
    })).filter(p => p.position_qty !== '0');
    return Response.json(path === 'positions/leverage' ? f.a.leverageBySymbol : path === 'positions' ? rows :
      path === 'accounts' ? { user_id: uid, account_mode: 'CROSS_EXCHANGE', position_mode: 'SINGLE', exchange_type: 'CROSSEX',
        initial_margin: '0', maintenance_margin: '0', maintenance_margin_rate: '0', initial_margin_rate: '0',
        available_margin: '10000', margin_balance: '10000' } : []);
  }, undefined, uid, undefined, () => Object.keys(f.a.leverageBySymbol!));
  f.flags.readAccount = async (...args) => Object.assign(await api.account(...args), { at: f.a.at },
    positionPair === btc ? {} : {assetPrices: f.a.assetPrices, assetCoins: f.a.assetCoins});
  const preview = (rules: NonNullable<Plan['exit']>, patch: Partial<Plan> = {}) =>
    f.svc.preview({ ...plan(positionPair, 'close'), slice: '5', ...patch, exit: rules }, 'mock');
  const start = async (rules: NonNullable<Plan['exit']>, patch: Partial<Plan> = {}) => {
    const {previewId, exitUntil} = await preview(rules, patch);
    await f.command('start', { previewId, exitUntil, portfolioKey, mode: patch.mode ?? 'fok' });
    return exitUntil!;
  };
  const job = async () => (await f.state(positionPair)).job!;
  return { f, position, preview, start, job, portfolioKey };
}

test('历史资金费读取期间其他配对成交仍可核账，同量换仓不沿用先前的归属', async t => {
  const { f, position, portfolioKey } = await exitFixture(t);
  f.a.at += 1000;
  const at = f.a.at - 100, { bindingVersion } = await f.state(btc);
  let replace = false;
  f.flags.fundingPage = async (_from, _to, _page, symbol, mode) => {
    assert.equal(mode, 'display');
    assert.equal(symbol, undefined);
    if (replace) {
      position.id = '711';
      f.a.at += 1000;
      await f.state(btc);
    } else {
      await f.launch(eth);
      await f.svc.tick();
    }
    const rows = [{ id: '1', user_id: f.a.uid, statement_type: 'FUNDING_FEE', change: '0.12', coin: 'USDT',
      symbol: btc.legA.symbol, exchange_type: 'CROSSEX', business_id: '701_' + at, create_time: String(at + 10) }];
    return {rows, headers: { total: 1, offset: 0, limit: 1000, headerInvalid: false, hasContentRange: false }};
  };
  const read = () => f.svc.fundingHistory(portfolioKey, bindingVersion, 7);
  const first = await read();
  assert.deepEqual(first.total, { USDT: '0.12' });
  assert.equal(first.complete, true);
  assert.equal(f.orders.length, 4);
  replace = true;
  const changed = await read();
  assert.deepEqual(changed.total, {});
  assert.equal(changed.ownershipPending, true);
  assert.deepEqual(changed.periods[0]?.a, { USDT: '0.12' });
  assert.equal(changed.periods[0]?.verified, false);
  assert.equal(f.orders.length, 4);
});

test('历史资金费核对期间新增共享腿，即使本组执行版本没变也不再认领', async t => {
  const { f, portfolioKey } = await exitFixture(t);
  const sibling = pair('BTC', 'OKX');
  f.a.leverageBySymbol![sibling.legB.symbol] = '5';
  f.a.at += 1000;
  const before = await f.state(btc), at = f.a.at - 100;
  f.flags.fundingPage = async () => {
    await f.launch(sibling);
    await f.svc.tick();
    const rows = [{ id: '1', user_id: f.a.uid, statement_type: 'FUNDING_FEE', change: '-0.07', coin: 'USDT',
      symbol: btc.legA.symbol, exchange_type: 'GATE', business_id: '701_' + at, create_time: String(at + 10) }];
    return {rows, headers: { total: 1, offset: 0, limit: 1000, headerInvalid: false, hasContentRange: false }};
  };
  const result = await f.svc.fundingHistory(portfolioKey, before.bindingVersion, 7);
  assert.equal((await f.state(btc)).revision, before.revision);
  assert.equal(f.a.positionsBySymbol![btc.legA.symbol], '20');
  assert.deepEqual(result.total, {});
  assert.equal(result.ownershipPending, true);
  assert.equal(result.periods[0]?.verified, false);
});

const splitBatch = { qty: '10', slice: '5', intervalSec: 1 };
const peerB = { ...btc, legA: { ...btc.legA, venue: 'OKX' as const, symbol: 'OKX_FUTURE_BTC_USDT' } };

async function splitResidual(t: TestContext, action: 'open' | 'close', shared = false, fill = '0') {
  const ctx = await exitFixture(t);
  const { f, job } = ctx;
  if (shared) {
    f.a.leverageBySymbol![peerB.legA.symbol] = '5';
    await f.launch(peerB);
    await f.svc.tick();
    assert.equal(f.a.positionsBySymbol![btc.legB.symbol], '-20');
  }
  if (action === 'open') {
    await f.launch(btc, 'close');
    await f.svc.tick();
    assert.equal((await job()).status, 'completed');
  }
  f.flags.fills = ['5', fill];
  await f.launch(btc, action, splitBatch);
  await f.svc.tick();
  const prior = await job();
  assert.equal(prior.status, 'review', prior.message);
  assert.equal(prior.genericRepair?.hedged, fill);
  const calls = f.flags.calls;
  const recover = async () => {
    f.restart();
    f.a.at += 5000;
    await f.svc.tick();
    return job();
  };
  return { ...ctx, calls, recover, prior };
}

test('CX-POS-REPAIR 平仓残腿同量换号后重启不得只减新空仓或共享腿', async t => {
  for (const shared of [false, true]) {
    const { f, position, calls, recover, prior } = await splitResidual(t, 'close', shared);
    position.idB = '799';
    const after = await recover();
    assert.equal(f.flags.calls, calls, JSON.stringify(f.orders.at(-1)));
    assert.equal(after.autoResume, undefined);
    assert.match(after.message, /持仓身份/);
    assert.equal(after.status, 'review');
    assert.deepEqual(after.genericRepair, { ...prior.genericRepair, residualChecks: 1 });
    assert.equal(f.a.positionsBySymbol![btc.legB.symbol], shared ? '-20' : '-10');
    await recover();
    assert.equal(f.flags.calls, calls);
  }
});

test('CX-POS-INITIAL 首腿取价前锁定目标腿，迟到旧快照不能批准同量换仓后的首单', async t => {
  for (const change of ['same', 'newer', 'same-ms', 'other-leg'] as const) {
    const { f, job, position } = await exitFixture(t);
    await f.launch(btc, 'close', splitBatch);
    const calls = f.flags.calls, read = f.flags.readAccount!;
    let observed = false;
    f.flags.readAccount = async (...args) => {
      const old = await read(...args);
      if (observed) return old;
      observed = true;
      if (change === 'newer') f.a.at += 200;
      if (change === 'other-leg') position.idB = '799';
      else if (change !== 'same') { position.id = '799'; position.from++; }
      await f.state(btc);
      return old;
    };
    await f.svc.tick();
    const after = await job();
    assert.ok(observed);
    const sent = f.orders.slice(calls).map(o => [o.side, o.qty, o.reduceOnly]);
    assert.deepEqual(sent, change === 'same' ? [['SELL', '5', true], ['BUY', '5', true]] : [], change);
    if (change === 'same') continue;
    assert.equal(after.autoResume, undefined);
    assert.equal(after.pending, null);
    assert.equal(after.done, '0');
    assert.equal(f.a.positionsBySymbol![btc.legA.symbol], '10');
    assert.equal(f.a.positionsBySymbol![btc.legB.symbol], '-10');
    f.restart();
    f.a.at += 5000;
    await f.svc.tick();
    assert.equal(f.flags.calls, calls);
  }
});

type ConcurrentChange = 'id-only' | 'time-only' | 'same-id' | 'other-partial' | 'same' | 'other' | 'full' | 'flat';
async function concurrentPosition(t: TestContext, initial: boolean, change: ConcurrentChange, delta = 0) {
  const unchanged = change === 'same' || change === 'other' || change === 'other-partial';
  const { f, position, job } = initial ? await exitFixture(t) : await splitResidual(t, 'close', true);
  if (initial) {
    f.a.leverageBySymbol![peerB.legA.symbol] = '5';
    await f.launch(peerB);
    await f.svc.tick();
    await f.launch(btc, 'close', splitBatch);
  } else f.restart();
  f.a.at += 5000;
  const calls = f.flags.calls + Number(initial), read = f.flags.readAccount!;
  let quoted = false, observed = false;
  f.flags.onMarket = async p => { if (pairKey(p) === pairKey(btc) && f.flags.calls === calls) quoted = true; };
  f.flags.readAccount = async (...args) => {
    const prior = await read(...args);
    if (observed || !quoted || f.flags.calls !== calls) return prior;
    observed = true;
    f.a.at += Math.max(delta, 0);
    const before = { ...position };
    if (change === 'other' || change === 'other-partial') position.other++;
    if (change === 'other-partial') position.omitTime = peerB.legA.symbol;
    if (change === 'id-only') position.omitTime = btc.legB.symbol;
    if (change === 'time-only') position.idB = '';
    if (change === 'flat') f.a.positionsBySymbol![btc.legB.symbol] = '0';
    if (change === 'same-id' || change === 'time-only') position.fromB = String(position.from + 1);
    if (change === 'full' || change === 'id-only') position.idB = '799';
    // 另一条读取先返回。其快照可以与迟到快照同毫秒，甚至采样更早。
    f.flags.readAccount = async (...params) => {
      const concurrent = await read(...params);
      if (delta === -1) concurrent.at--;
      return concurrent;
    };
    await f.state(change === 'time-only' ? peerB : btc);
    if (change === 'flat') f.a.positionsBySymbol![btc.legB.symbol] = '-20';
    Object.assign(position, before);
    return prior;
  };
  await f.svc.tick();
  const after = await job();
  assert.ok(observed, after.message);
  assert.equal(f.flags.calls, calls + Number(unchanged), JSON.stringify({ initial, delta, change, msg: after.message }));
  assert.equal(f.a.positionsBySymbol![btc.legB.symbol], unchanged ? '-15' : '-20');
  if (!unchanged) {
    assert.equal(after.autoResume, undefined);
    assert.equal(after.genericRepair?.hedged, '0');
    assert.equal(after.pending, null);
    f.restart();
    f.a.at += 5000;
    await f.svc.tick();
    assert.equal(f.flags.calls, calls);
  } else {
    const order = f.orders.at(-1)!;
    assert.deepEqual([order.symbol, order.side, order.qty, order.reduceOnly], [btc.legB.symbol, 'BUY', '5', true]);
  }
}

test('CX-POS-EPOCH 并发读到共享腿换号后旧快照不得批准首轮或修复，对其他合约换号不误拦', async t => {
  for (const initial of [false, true]) for (const delta of [200, 0, -1, null]) {
    await concurrentPosition(t, initial, delta === null ? 'other' : 'full', delta ?? 200);
  }
});

test('CX-POS-PARTIAL 共享腿异号缺建仓时间或时间变化缺编号，旧读数不能授权首轮只减', async t => {
  for (const change of ['id-only', 'time-only', 'same-id', 'same'] as const) await concurrentPosition(t, true, change);
});

test('CX-POS-PARTIAL 重启补差保留共享腿单字段反证，其他合约缺字段不误拦', async t => {
  for (const change of ['id-only', 'time-only', 'same-id', 'other-partial'] as const) await concurrentPosition(t, false, change);
});

test('CX-POS-INITIAL 共享腿曾全平后旧持仓不能授权在途补单，全平核实后允许同号新计划', async t => {
  for (const initial of [false, true]) await concurrentPosition(t, initial, 'flat', -1);
  const { f, job } = await exitFixture(t);
  await f.launch(btc, 'close');
  await f.svc.tick();
  assert.equal((await job()).status, 'completed');
  const calls = f.flags.calls;
  await f.launch(btc, 'open', splitBatch);
  await f.svc.tick();
  assert.deepEqual(f.orders.slice(calls).map(o => [o.side, o.qty, o.reduceOnly]),
    [['BUY', '5', false], ['SELL', '5', false]]);
  assert.equal((await job()).done, '5');
});

test('CX-POS-EPOCH 全平后合法新开只认首次仓号，核仓先见异号再读回原号不得增空', async t => {
  for (const restart of [false, true]) for (const changed of [false, true]) {
    const { f, position, job } = await exitFixture(t);
    await f.launch(btc, 'close');
    await f.svc.tick();
    if (restart) f.restart();
    f.a.at += 2000;
    await f.launch(btc, 'open', splitBatch);
    const calls = f.flags.calls, read = f.flags.readAccount!;
    position.id = '731';
    position.idB = '732';
    position.from = f.a.at;
    let seen = false;
    f.flags.readAccount = async (...args) => {
      const prior = await read(...args);
      if (seen || f.flags.calls !== calls + 1) return prior;
      seen = true;
      if (changed) position.id = '733';
      await f.state(btc);
      position.id = '731';
      return prior;
    };
    await f.svc.tick();
    const after = await job();
    assert.ok(seen);
    assert.equal(f.flags.calls, calls + (changed ? 1 : 2), JSON.stringify({ restart, changed, msg: after.message }));
    assert.equal(f.a.positionsBySymbol![btc.legB.symbol], changed ? '0' : '-5');
    if (changed) assert.equal(after.autoResume, undefined);
  }
});

test('CX-POS-REPAIR 新开首腿换号或部分对冲腿换创建时间后重启不得再增空', async t => {
  for (const partial of [false, true]) {
    const { f, position, calls, recover } = await splitResidual(t, 'open', false, partial ? '2' : '0');
    if (partial) position.fromB = String(position.from + 1);
    else position.id = '799';
    const after = await recover();
    assert.equal(f.flags.calls, calls, JSON.stringify(f.orders.at(-1)));
    assert.equal(after.autoResume, undefined);
    assert.equal(after.genericRepair?.hedged, partial ? '2' : '0');
    assert.equal(after.done, '5');
  }
});

test('CX-POS-REPAIR 新开首腿首次核仓失败或创建时间晚于成交不得追认', async t => {
  for (const missing of [true, false]) {
    const { f, position, job } = await exitFixture(t);
    await f.launch(btc, 'close');
    await f.svc.tick();
    await f.launch(btc, 'open', splitBatch);
    const calls = f.flags.calls;
    f.flags.onRead = async () => {
      if (f.flags.calls === calls) return;
      if (missing) throw new Error('核仓中断');
      f.a.at += 50;
      position.from = f.a.at;
    };
    await f.svc.tick();
    f.flags.onRead = undefined;
    assert.equal(f.flags.calls, calls + 1);
    assert.equal((await job()).genericRepair?.first?.filled, '5');
    position.id = '799';
    f.restart();
    f.a.at += 5000;
    await f.svc.tick();
    assert.equal(f.flags.calls, calls + 1);
    assert.equal((await job()).autoResume, undefined);
  }
});

test('CX-POS-REPAIR 缺少已知编号、取价中换仓或外部归零后重开均永久停止本批修复', async t => {
  for (const mode of ['lost', 'during-quote', 'flat', 'shared-only']) {
    const { f, position, calls, recover } = await splitResidual(t, mode === 'shared-only' ? 'open' : 'close', mode === 'shared-only');
    if (mode === 'lost') position.idB = '';
    if (mode === 'during-quote') f.flags.onMarket = async () => {
      await new Promise(resolve => setImmediate(resolve));
      position.idB = '801';
    };
    if (mode === 'flat') f.a.positionsBySymbol![btc.legB.symbol] = '0';
    if (mode === 'shared-only') position.idB = '810';
    const after = await recover();
    assert.equal(f.flags.calls, calls, mode);
    assert.equal(after.autoResume, undefined, mode);
    assert.equal(after.genericRepair?.hedged, '0');
    f.flags.onMarket = undefined;
    position.idB = '702';
    f.a.positionsBySymbol![btc.legB.symbol] = '-10';
    await recover();
    assert.equal(f.flags.calls, calls, mode);
  }
});

test('CX-POS-REPAIR 共享腿只减不碰其他组，补差新建空腿部分成交后重启只补剩余', async t => {
  const shared = await splitResidual(t, 'close', true);
  shared.position.other++;
  await shared.recover();
  assert.equal(shared.f.flags.calls, shared.calls + 1);
  const close = shared.f.orders.at(-1)!;
  assert.deepEqual([close.symbol, close.side, close.qty, close.reduceOnly], [btc.legB.symbol, 'BUY', '5', true]);
  assert.equal(shared.f.a.positionsBySymbol![btc.legB.symbol], '-15');
  assert.equal((await shared.f.state(peerB)).account!.positionsBySymbol![btc.legB.symbol], '-10');

  for (const replace of [false, true]) {
    const { f, position, calls, recover, prior } = await splitResidual(t, 'open');
    assert.equal(prior.genericRepair?.positions?.b, null);
    f.flags.fills = ['2'];
    const partial = await recover();
    assert.equal(partial.genericRepair?.hedged, '2', partial.message);
    assert.ok(partial.genericRepair?.positions?.b);
    assert.equal(partial.genericRepair?.positions?.a, prior.genericRepair?.positions?.a);
    if (replace) position.idB = '711';
    const after = await recover();
    assert.equal(f.flags.calls, calls + (replace ? 1 : 2), after.message);
    assert.deepEqual(f.orders.slice(calls).map(o => [o.qty, o.filled]), replace ? [['5', '2']] : [['5', '2'], ['3', '3']]);
    assert.equal(after.genericRepair?.hedged, replace ? '2' : '5');
  }
});

test('CX-POS-REPAIR 起点缺证不能事后认领，正常尾批首腿已平仍可只减另一腿', async t => {
  for (const missing of [false, true]) {
    const { f, position, job } = await exitFixture(t);
    if (missing) position.idB = '';
    await f.launch(btc, 'close', splitBatch);
    f.flags.fills = missing ? ['5', '0'] : ['5', '5', '5', '0'];
    await f.svc.tick();
    if (!missing) {
      f.a.at += 2000;
      await f.svc.tick();
      assert.equal(f.a.positionsBySymbol![btc.legA.symbol], '0');
    }
    const prior = await job(), calls = f.flags.calls;
    assert.equal(prior.genericRepair?.hedged, '0', prior.message);
    const read = f.flags.readAccount!;
    let lagged = false;
    if (!missing) f.flags.readAccount = async (...args) => {
      if (lagged || f.flags.calls === calls) return read(...args);
      lagged = true;
      f.a.positionsBySymbol![btc.legB.symbol] = '-5';
      try { return await read(...args); }
      finally { f.a.positionsBySymbol![btc.legB.symbol] = '0'; }
    };
    position.idB = '702';
    f.restart();
    f.a.at += 5000;
    await f.svc.tick();
    assert.equal(f.flags.calls, missing ? calls : calls + 1);
    if (missing) {
      assert.equal((await job()).autoResume, undefined);
      assert.equal(f.a.positionsBySymbol![btc.legB.symbol], '-10');
    } else {
      assert.equal(lagged, true);
      assert.equal((await job()).genericRepair?.hedged, '5');
      assert.ok((await job()).autoResume);
      assert.equal(f.a.positionsBySymbol![btc.legB.symbol], '0');
      assert.equal(f.orders.at(-1)?.reduceOnly, true);
    }
  }
});

test('CX-POS-REPAIR 首腿数量滞后期间已见共享合约换号，随后读回旧号仍不得续发', async t => {
  const { f, position, job } = await exitFixture(t);
  f.a.leverageBySymbol![peerB.legA.symbol] = '5';
  await f.launch(peerB);
  await f.svc.tick();
  await f.launch(btc, 'close', splitBatch);
  const calls = f.flags.calls, read = f.flags.readAccount!;
  let changed = false;
  f.flags.readAccount = async (...args) => {
    if (changed || f.flags.calls !== calls + 1) return read(...args);
    changed = true;
    position.idB = '712';
    f.a.positionsBySymbol![btc.legA.symbol] = '10';
    try { return await read(...args); }
    finally {
      position.idB = '702';
      f.a.positionsBySymbol![btc.legA.symbol] = '5';
    }
  };
  await f.svc.tick();
  assert.equal(changed, true);
  assert.equal(f.flags.calls, calls + 1);
  assert.equal((await job()).autoResume, undefined);
  f.restart();
  f.a.at += 5000;
  await f.svc.tick();
  assert.equal(f.flags.calls, calls + 1);
  assert.equal(f.a.positionsBySymbol![btc.legB.symbol], '-20');
});

test('条件退出要确认绝对期限，1/3/7 天仅限等待，撤权和暂停禁止续期或修改', async t => {
  const { f, preview, job, portfolioKey } = await exitFixture(t);
  const {previewId, exitUntil} = await preview({ days: 3, closeSpreadBps: '10' });
  assert.equal(exitUntil, f.a.at + 3 * 86400000);
  for (const patch of [{}, { exitUntil: exitUntil! + 1 }, { exitUntil, restoreClose: true }, { exitUntil, continuousReprice: true }]) {
    await assert.rejects(f.command('start', {previewId, portfolioKey, ...patch}), /只减授权/);
  }
  await f.command('start', { previewId, exitUntil, portfolioKey });
  await f.svc.tick();
  f.a.at += 86400001;
  await f.svc.tick();
  const j = await job();
  assert.equal(j.status, 'running', j.message);
  assert.equal(j.conditionalExit?.trigger, undefined);
  assert.equal(j.autoResume, undefined);
  assert.equal(f.orders.length, 2);
  await f.command('control', { action: 'pause', jobId: j.id });
  const s = await f.state(btc);
  const args = { jobId: j.id, uid: f.a.uid, remaining: '10', revision: s.revision };
  await assert.rejects(f.command('control', { ...args, action: 'resume' }), /不可修改或续期/);
  await assert.rejects(f.command('control', { ...args, action: 'edit-plan', bindingVersion: s.bindingVersion,
    qty: '9', slice: '1', intervalSec: 10, spreadBps: '0', slippageBps: '5' }), /不可修改或续期/);
  await f.command('control', { jobId: j.id, action: 'stop' });
  assert.equal((await job()).status, 'stopped');
  assert.equal(f.orders.length, 2);
});

test('条件退出价差按卖多买空的首批深度锁存，24 小时后仍能触发，余批遵守原计划且仅减', async t => {
  const { f, start, job } = await exitFixture(t);
  const until = await start({days: 7, closeSpreadBps: '-29', negativePeriods: 2});
  await f.svc.tick();
  assert.equal((await job()).conditionalExit?.trigger, undefined);
  f.a.at += 2 * 86400000;
  f.flags.editQuotes = ({ gate }) => { gate.bid = '9.994'; gate.bids = [['9.994','1'],['9.990','100']]; };
  await f.svc.tick();
  assert.equal(f.orders.length, 2, '仅一档达标不启动');
  f.a.at += 11000;
  f.flags.editQuotes = ({ gate }) => { gate.bid = '9.994'; gate.bids = [['9.994','100']]; };
  const at = f.a.at;
  await f.svc.tick();
  const partial = await job();
  assert.equal(partial.done, '5', partial.message);
  assert.match(partial.conditionalExit!.trigger!.reason, /首批可成交平仓价差/);
  assert.equal(partial.conditionalExit?.until, until);
  assert.equal(partial.validUntil, at + 86400000);
  f.flags.editQuotes = undefined;
  f.a.at += 11000;
  await f.svc.tick();
  assert.equal((await job()).status, 'completed', (await job()).message);
  assert.deepEqual(f.orders.slice(2).map(o=>[o.side, o.qty, o.reduceOnly]),
    [['SELL','5',true],['BUY','5',true],['SELL','5',true],['BUY','5',true]]);
});

test('跨币条件退出首批后缺汇率，不得按等价假设触发余批', async t => {
  const mixed: PairConfig = { ...btc, legB: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_BTC_USDC', side: 'SHORT' } };
  const {f, start, job} = await exitFixture(t, undefined, false, mixed);
  await start({ days: 3, closeSpreadBps: '-50' });
  await f.svc.tick();
  const first = await job();
  assert.equal(first.done, '5', first.message);
  assert.equal(f.orders.length, 4);
  f.a.at += 11_000;
  f.a.assetPrices = {USDT: '1'};
  await f.svc.tick();
  const stopped = await job();
  assert.equal(stopped.status, 'paused', stopped.message);
  assert.match(stopped.message, /汇率/);
  assert.equal(stopped.done, '5');
  assert.equal(f.orders.length, 4);
});

test('跨日条件触发缩短执行窗不使已打开的全户急停失效，旧版本不能停止新任务', async t => {
  const {f, start, job} = await exitFixture(t);
  const prior = f.svc.readonlyState().portfolio!.version;
  await start({days: 7, closeSpreadBps: '-40'});
  const version = f.svc.readonlyState().portfolio!.version;
  assert.notEqual(prior, version);
  await f.svc.tick();
  assert.equal((await job()).done, '5');
  assert.equal(f.svc.readonlyState().portfolio!.version, version);
  await assert.rejects(f.manage('halt', { version: prior }));
  await f.manage('halt', { version });
  f.a.at += 11_000;
  await f.svc.tick();
  assert.notEqual((await job()).status, 'running');
  assert.equal(f.orders.length, 4);
});

test('条件退出净收益不采信标记价，整仓深度、双腿费用或资金费证据缺失不触发', async t => {
  const { f, position, start, job } = await exitFixture(t);
  await start({days: 1, netProfitUsd: '1'});
  await f.svc.tick();
  assert.equal(f.orders.length, 2);
  position.fundingA = '1.25';
  f.a.at += 11000;
  await f.svc.tick();
  assert.equal(f.orders.length, 2);
  f.a.at += 11000;
  position.fundingA = '10';
  position.fundingB = '';
  await f.svc.tick();
  assert.equal(f.orders.length, 2);
  f.a.at += 11000;
  position.fundingB = '-0.1';
  f.flags.editQuotes = ({gate}) => { gate.bids = [['9.99','5']]; };
  await f.svc.tick();
  assert.equal(f.orders.length, 2);
  f.a.at += 11000;
  f.flags.editQuotes = undefined;
  await f.svc.tick();
  const j = await job();
  assert.equal(j.done, '5', j.message);
  assert.match(j.conditionalExit!.trigger!.reason, /整组估算净收益/);
});

test('条件退出到期或同量换仓禁发，预览后换号、在途身份改变均中止', async t => {
  for (const mode of ['expiry', 'before', 'after', 'hedge']) {
    const { f, preview, job, position, portfolioKey } = await exitFixture(t);
    const {previewId, exitUntil} = await preview({days: 1, closeSpreadBps: '-40'});
    const launch = () => f.command('start', { previewId, exitUntil, portfolioKey });
    if (mode === 'before') {
      position.id = '711';
      await assert.rejects(launch(), /持仓状态已变化/);
    } else {
      await launch();
      if (mode === 'expiry') f.a.at = exitUntil!;
      if (mode === 'after') position.id = '711';
      if (mode === 'hedge') f.flags.before = async () => { position.id = '711'; };
      await f.svc.tick();
      const j = await job();
      assert.equal(j.status, mode === 'expiry' ? 'stopped' : mode === 'after' ? 'paused' : 'review', j.message);
    }
    assert.equal(f.orders.length, mode === 'hedge' ? 3 : 2);
  }
});

test('条件退出重启和降级不续跑，主组和次组均持久化停止，原号未决只核单不重发', async t => {
  for (const mode of ['primary', 'secondary', 'pending']) {
    const {f, start, job} = await exitFixture(t, undefined, mode === 'secondary');
    if (mode === 'pending') f.flags.lost = btc.legA.symbol;
    await start({days: 1, closeSpreadBps: mode === 'pending' ? '-40' : '5'});
    await f.svc.tick();
    const original = await job();
    const count = f.orders.length;
    if (mode === 'pending') assert.ok(original.pending);
    else assert.equal(original.status, 'running', original.message);
    const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'), { readOnly: true });
    try {
      const root = JSON.parse(String(db.prepare('SELECT payload FROM ledger').get()!.payload));
      const states = [root, ...Object.values<{state: typeof root}>(root._portfolio?.groups ?? {}).map(r => r.state)];
      const stored = states.find(r => r.job?.id === original.id).job;
      assert.equal(stored.stopRequested, true);
      assert.equal(stored.status, mode === 'pending' ? 'review' : 'stopped');
      assert.equal(stored.autoResume, undefined);
    } finally { db.close(); }
    f.restart();
    f.a.at += 11000;
    await f.svc.tick();
    const j = await job();
    assert.equal(j.status, mode === 'pending' ? 'review' : 'stopped', j.message);
    assert.equal(j.pending?.text, original.pending?.text);
    assert.equal(f.orders.length, count);
  }
});

for (const replaced of ['', '同量换仓', '出现挂单']) test(replaced ? '条件退出查账期间' + replaced + '不得触发或发首腿' :
  '条件退出仅用最近同周期双腿净额，单腿缺失、错期、重复流水、未结算和分页不全均不触发', async t => {
  const {f, start, job, position} = await exitFixture(t);
  const hour = 3600000;
  // Keep all samples inside a single settlement period, even when tests start near the hour.
  const last = Math.floor(f.a.at / hour) * hour + 4 * hour;
  f.a.at = last + 10 * 60_000;
  let mode = 'single', reads = 0;
  f.flags.editQuotes = m => {
    for (const q of [m.gate, m.short]) Object.assign(q, {
      intervalHours: mode === 'interval' && q === m.gate ? 8 : 1, fundingAt: f.a.at, nextFunding: last + hour,
    });
  };
  f.flags.fundingPage = async (...args) => {
    reads++;
    assert.equal(args.length, 3, '自动退出不得传页面兼容选项或查历史持仓');
    if (mode === 'offline') throw new ReadFailure('offline', false, true, undefined, 'network');
    const rows = [last, last - hour].flatMap((at, i) =>
      [btc.legA, btc.legB].map(({venue, symbol}, n) => ({
        id: String(10 + i * 2 + n), statement_type: 'FUNDING_FEE', user_id: f.a.uid, exchange_type: venue, symbol,
        business_id: String(701 + n) + (mode === 'booking' ? '' : '_' + String(at - (mode === 'gap' && i ? hour : 0))),
        create_time: String(at + 1000), coin: 'USDT', change: n ? '1' : mode === 'positive' && i ? '0' : '-2',
      })));
    if (mode === 'single') rows.pop();
    if (mode === 'opaque') rows[0]!.id = 'ledger-101';
    if (mode === 'exponent') rows[0]!.change = '-2E0';
    if (mode === 'colon') rows[0]!.business_id = '701:' + last;
    if (mode === 'account-venue') Object.assign(rows[0]!, { exchange_type: 'CROSSEX' });
    if (mode === 'other-coin') rows.push({ ...rows[0]!, id: '91', coin: 'KRAKEN_USD', exchange_type: 'KRAKEN',
      symbol: 'KRAKEN_FUTURE_ETH_USD', business_id: '1234' });
    if (mode === 'duplicate') rows.push({...rows[0]!, id: '99'});
    if (mode === 'repeat') rows.push(rows[0]!);
    if (mode === 'both' && replaced === '同量换仓') position.id = '711';
    if (mode === 'both' && replaced === '出现挂单') {
      const read = f.flags.readAccount!;
      f.flags.readAccount = async (...args) => Object.assign(await read(...args), {
        openOrders: [{...f.orders[0]!, id: 'external-1', text: 'external', status: 'OPEN', terminal: false, filled: '0'}],
      });
    }
    return {rows, headers: { total: rows.length, offset: 0, limit: 100, headerInvalid: mode === 'page', hasContentRange: false }};
  };
  await start({ days: 1, negativePeriods: 2 });
  for (const sample of ['single','gap','duplicate','repeat','booking','positive','page','interval',
    'opaque','exponent','colon','account-venue','other-coin','offline']) {
    mode = sample;
    await f.svc.tick();
    const j = await job();
    assert.equal(j.status, 'running', j.message);
    assert.equal(j.conditionalExit?.trigger, undefined, mode);
    assert.equal(f.orders.length, 2);
    f.a.at += 61000;
  }
  assert.equal(reads, 13, '条件退出每个可核对周期仅查一次，网络故障不补读');
  mode = 'both';
  await f.svc.tick();
  const j = await job();
  if (replaced) {
    assert.equal(j.conditionalExit?.trigger, undefined);
    assert.equal(j.status, 'paused', j.message);
    assert.equal(f.orders.length, 2);
    return;
  }
  assert.equal(j.done, '5', j.message);
  assert.match(j.conditionalExit!.trigger!.reason, /净资金费连续 2 期为负/);
});

test('条件退出拒绝共享归属和已有 ADL 保护，不撤销原授权', async t => {
  const { f, portfolioKey, preview } = await exitFixture(t, async () => {});
  await f.svc.pollAdl();
  const s = await f.state(btc);
  f.a.positionVersion = s.account!.positionVersion;
  await f.command('rebalance-config', { portfolioKey, bindingVersion: s.bindingVersion,
    revision: s.revision, authorizationEpoch: s.portfolio!.authorizationEpoch,
    config:{adl: true, pair: portfolioKey, positionVersion: f.a.positionVersion}});
  await assert.rejects(preview({days: 1, closeSpreadBps: '-40'}), /ADL 保护冲突/);
  assert.equal((await f.state(btc)).adl?.enabled, true);
  assert.equal(f.orders.length, 2);

  const second = await exitFixture(t);
  const sibling = pair('BTC', 'OKX');
  second.f.a.leverageBySymbol![sibling.legB.symbol] = '5';
  const read = second.f.flags.readAccount;
  second.f.flags.readAccount = undefined;
  await second.f.launch(sibling);
  await second.f.svc.tick();
  second.f.flags.readAccount = read;
  await assert.rejects(second.preview({days: 1, closeSpreadBps: '-40'}), /独占/);
});

test('条件退出 Maker 等待期遇 ADL、原号核零后迟到成交或到期即停发，核零单撤余', async t => {
  for (const mode of ['adl', 'late', 'deadline']) {
    const {f, start, job} = await exitFixture(t);
    let push!: PrivatePush;
    f.flags.openMaker = async notify => {
      push = notify;
      return { ws: { uid: f.a.uid, alive: true, close() {}, request: () => undefined },
        prices: { track() {}, onUpdate: () => () => {}, close() {} } as unknown as ExecutionPrices };
    };
    f.flags.resting = o => {
      if (mode !== 'deadline') push('position', { user_id: f.a.uid, symbol: o.symbol }, f.a.at);
    };
    const until = await start({ days: 1, closeSpreadBps: mode === 'adl' ? '100' : '-40' }, {mode: 'maker'});
    if (mode === 'deadline') f.a.at = until - 1000;
    await f.svc.tick();
    if (mode === 'adl') {
      assert.equal(f.orders.length, 2);
      push('position', {user_id: f.a.uid, symbol: btc.legA.symbol, attribute: 'ADL'}, f.a.at);
    } else {
      assert.equal(f.orders.length, 3, (await job()).message);
      const o = f.orders[2]!;
      assert.equal(o.reduceOnly, true);
      assert.equal(o.status, 'CANCELLED');
      if (mode === 'late') push('usertrades', {user_id: f.a.uid, text: o.text, qty: '1'}, f.a.at);
      else assert.ok(o.at <= until + 1000, '跨越授权截止后禁止继续常驻');
    }
    f.a.at += 20000;
    await f.svc.tick();
    const j = await job();
    assert.equal(j.status, mode === 'adl' ? 'paused' : mode === 'late' ? 'review' : 'stopped', j.message);
    assert.equal(f.orders.length, mode === 'adl' ? 2 : 3);
  }
});

test('条件退出 RPI 核零后原号或交易所编号出现迟到成交，批间锁定待核，重启和写库失败不丢失', async t => {
  for (const via of ['text', 'id', 'hold', 'partial']) {
    const {f, start, job, portfolioKey} = await exitFixture(t);
    let push!: PrivatePush;
    f.flags.editQuotes = ({gate}) => { gate.rule!.supportRpi = true; };
    f.flags.openMaker = async notify => {
      push = notify;
      return { ws: { uid: f.a.uid, alive: true, close() {}, request: () => undefined },
        prices: { track() {}, onUpdate: () => () => {}, close() {} } as unknown as ExecutionPrices };
    };
    f.flags.resting = o => push('position', { user_id: f.a.uid, symbol: o.symbol }, f.a.at);
    await start({ days: 1, closeSpreadBps: '-40' }, {mode: 'rpi'});
    await f.svc.tick();
    const active = await job();
    assert.equal(active.status, 'running', active.message);
    const o = f.orders[2]!;
    assert.equal(o.tif, 'RPI');
    assert.match(o.text, /^cx-r-/);
    assert.equal(o.reduceOnly, true);
    assert.equal(o.status, 'CANCELLED');
    assert.equal(o.filled, '0');
    const row = { user_id: f.a.uid, order_id: o.id, symbol: o.symbol, exchange_type: o.venue, qty: '1' };
    push('usertrades', { ...row, symbol: eth.legA.symbol }, f.a.at);
    assert.equal((await job()).status, 'running');
    const fail = via === 'hold' || via === 'partial';
    const lock = fail ? new DatabaseSync(join(f.dir, 'crossex-koru.sqlite')) : undefined;
    try {
      lock?.exec('BEGIN IMMEDIATE');
      push('usertrades', via === 'id' ? row : {user_id: f.a.uid, text: o.text, qty: '1'}, f.a.at);
    } finally { lock?.close(); }
    if (fail) {
      const markers = readdirSync(f.dir).filter(name => name.endsWith('.hold'));
      assert.equal(markers.length, 1);
      if (via === 'partial') truncateSync(join(f.dir, markers[0]!));
    } else {
      f.a.at += 20000;
      await f.svc.tick();
      assert.equal((await job()).status, 'review');
      assert.equal(f.orders.length, 3);
    }
    f.restart();
    f.a.at += 20000;
    await f.svc.tick();
    const s = await f.state(btc);
    assert.equal(s.job!.status, 'review', s.job!.message);
    assert.ok(s.job!.message.includes(via === 'partial' ? '全部挂单' : o.text), s.job!.message);
    assert.equal(s.job!.autoResume, undefined);
    assert.equal(f.orders.length, 3);
    const stop = {action: 'stop', jobId: active.id, portfolioKey, revision: s.revision};
    await assert.rejects(f.command('control', {...stop, revision: s.revision - 1}), /账户或任务状态已变化/);
    await f.command('control', stop);
    assert.equal((await job()).status, 'stopped');
  }
});

for (const scenario of ['原仓', '换仓', '首腿全平', '原号冲突'] as const) {
  test('条件退出残腿一键平衡只允许核清原仓后另行确认只减 · ' + scenario, async t => {
    const { f, start, job, portfolioKey, position } = await exitFixture(t);
    const balance = (strategy: 'reduce' | 'hedge') =>
      f.svc.balancePreview({ strategy, slippageBps: '50', pair: btc, portfolioKey }, 'mock');
    if (scenario === '原号冲突') {
      let push!: PrivatePush;
      f.flags.editQuotes = ({gate}) => { gate.rule!.supportRpi = true; };
      f.flags.openMaker = async notify => {
        push = notify;
        return { ws: { uid: f.a.uid, alive: true, close() {}, request: () => undefined },
          prices: { track() {}, onUpdate: () => () => {}, close() {} } as unknown as ExecutionPrices };
      };
      f.flags.resting = o => push('position', { user_id: f.a.uid, symbol: o.symbol }, f.a.at);
      await start({days: 1, closeSpreadBps: '-40'}, { mode: 'rpi' });
      await f.svc.tick();
      const prior = f.orders[2]!;
      assert.equal(prior.filled, '0');
      f.flags.resting = undefined;
      f.a.at += 20000;
      f.flags.editQuotes = ({gate, short}) => {
        gate.rule!.supportRpi = true;
        if (f.orders.length === 4) {
          push('usertrades', {user_id: f.a.uid, text: prior.text, qty: '1'}, f.a.at);
          short.halted = true;
        }
      };
    } else {
      await start({days: 1, closeSpreadBps: '-40'}, { slice: scenario === '首腿全平' ? '10' : '5' });
      f.flags.before = async sym => { if (sym === btc.legB.symbol) throw new OrderRejected('模拟对冲拒单'); };
    }
    await f.svc.tick();
    f.flags.before = undefined;
    f.flags.editQuotes = undefined;
    const j = await job();
    assert.equal(j.status, 'review', j.message);
    assert.equal(j.pending, null);
    assert.equal(f.orders.at(-1)!.reduceOnly, true);
    assert.equal(f.orders.at(-1)!.filled, scenario === '首腿全平' ? '10' : '5');
    const calls = f.flags.calls;
    f.restart();
    if (scenario === '原号冲突') {
      assert.match((await job()).message, /迟到推送/);
      assert.equal((await f.state(btc)).balanceCloseReview, true);
      for (const strategy of ['reduce', 'hedge'] as const) await assert.rejects(balance(strategy), /原号冲突/);
      const s = await f.state(btc);
      await f.command('control', {action: 'stop', jobId: j.id, portfolioKey, revision: s.revision});
      assert.equal((await job()).status, 'stopped');
      assert.equal((await f.state(btc)).balanceCloseReview, undefined);
    }
    if (scenario === '换仓') {
      position.idB = '712';
      await assert.rejects(balance('reduce'), /身份或归属/);
      assert.equal(f.flags.calls, calls);
      return;
    }
    await assert.rejects(balance('hedge'), /条件退出.*只减/);
    const bp = await balance('reduce');
    assert.equal(bp.reduceOnly, true);
    assert.equal(f.flags.calls, calls);
    await f.command('balance', {previewId: bp.previewId, portfolioKey});
    assert.equal(f.flags.calls, calls + 1);
    const order = f.orders.at(-1)!;
    assert.equal(order.reduceOnly, true);
    assert.match(order.text, /^cx-br-/);
    assert.equal(order.symbol, btc.legB.symbol);
    assert.equal(order.qty, scenario === '首腿全平' ? '10' : '5');
  });
}

test('条件退出运行、暂停及停止后均不能据此开启 ADL 自动只减', async t => {
  const {f, start, job, portfolioKey} = await exitFixture(t, async () => {});
  await start({days: 1, closeSpreadBps: '40'});
  const jobId = (await job()).id;
  for (const action of ['', 'pause', 'stop']) {
    if (action) await f.command('control', {action, jobId, portfolioKey});
    await f.svc.pollAdl();
    const s = await f.state(btc);
    assert.equal(s.adl?.canArm, false);
    await assert.rejects(f.command('rebalance-config', {portfolioKey, bindingVersion: s.bindingVersion,
      revision: s.revision, authorizationEpoch: s.portfolio!.authorizationEpoch,
      config: {adl: true, pair: portfolioKey, positionVersion: s.account!.positionVersion}}), /均不能开启 ADL 自动只减/);
    assert.equal((await f.state(btc)).adl?.enabled, false);
    assert.equal(f.orders.length, 2);
  }
});

test('开仓仅普通 Maker 分批任务的启动或继续确认可授予持续追价，旧命令重放不扩大授权', async t => {
  const f = await fixture(t);
  const portfolioKey = pairKey(btc);
  const p = { ...plan(btc), mode: 'maker' as const, slice: '2' };
  for (const patch of [{ slice: '10' }, { mode: 'fok' }]) {
    const { previewId } = await f.svc.preview({ ...p, ...patch }, 'mock');
    await assert.rejects(f.command('start', { previewId, portfolioKey, mode: patch.mode ?? p.mode, continuousReprice: true }),
      /请重新确认持续追价条件/);
    assert.ok(!(await f.state(btc)).job);
  }
  const { previewId } = await f.svc.preview(p, 'mock');
  const start = { previewId, portfolioKey, mode: p.mode };
  const { jobId } = await f.command('start', start, 'old-maker-start');
  await assert.rejects(f.command('start', { ...start, continuousReprice: true }, 'old-maker-start'), /请求编号/);
  assert.equal((await f.state(btc)).job!.autoResume?.continuousRepriceUntil, undefined);
  await f.command('control', { action: 'pause', jobId, portfolioKey });
  const paused = await f.state(btc);
  const resume = { action: 'resume', jobId, portfolioKey, mode: p.mode, uid: f.a.uid, remaining: p.qty, revision: paused.revision };
  await assert.rejects(f.command('control', { ...resume, continuousReprice: 'true' }), /请重新确认持续追价条件/);
  assert.equal((await f.state(btc)).job!.status, 'paused');
  await f.command('control', { ...resume, continuousReprice: true });
  const resumed = (await f.state(btc)).job!;
  assert.equal(resumed.autoResume?.continuousRepriceUntil, resumed.validUntil);
  await f.manage('pause-opens');
  assert.equal((await f.state(btc)).job!.autoResume, undefined);
  f.restart();
  const saved = (await f.state(btc)).job!;
  assert.equal(saved.status, 'paused');
  assert.equal(saved.autoResume, undefined);
  assert.equal(f.orders.length, 0);
});

test('只减平仓在启动或继续时确认持续追价，单批不授予自动恢复，旧命令不继承', async t => {
  for (const single of [true, false]) {
    const f = await fixture(t);
    await f.launch(btc);
    await f.svc.tick();
    const portfolioKey = pairKey(btc);
    const p = { ...plan(btc, 'close'), mode: 'maker' as const, slice: single ? '10' : '2' };
    const { previewId } = await f.svc.preview(p, 'mock');
    const start = { previewId, portfolioKey, mode: p.mode, continuousReprice: true };
    const { jobId } = await f.command('start', start);
    const approved = async () => {
      const j = (await f.state(btc)).job!;
      assert.equal(j.status, 'running');
      assert.equal(j.singleCloseRepriceUntil, single ? j.validUntil : undefined);
      assert.equal(j.autoResume?.continuousRepriceUntil, single ? undefined : j.validUntil);
      assert.equal(j.autoResume?.restoreClose, undefined);
      if (single) assert.equal(j.autoResume, undefined);
    };
    await approved();
    const pause = async () => {
      await f.command('control', { action: 'pause', jobId, portfolioKey });
      const paused = await f.state(btc);
      assert.equal(paused.job!.autoResume, undefined);
      assert.equal(paused.job!.singleCloseRepriceUntil, undefined);
      return { action: 'resume', jobId, portfolioKey, mode: p.mode, uid: f.a.uid, remaining: p.qty, revision: paused.revision };
    };
    const resume = await pause();
    await f.command('control', resume, 'old-close-resume');
    await assert.rejects(f.command('control', { ...resume, continuousReprice: true }, 'old-close-resume'), /请求编号/);
    const old = (await f.state(btc)).job!;
    assert.equal(old.singleCloseRepriceUntil, undefined);
    assert.equal(old.autoResume?.continuousRepriceUntil, undefined);
    await f.command('control', { ...await pause(), continuousReprice: true });
    await approved();
    f.restart();
    const saved = (await f.state(btc)).job!;
    assert.equal(saved.status, 'paused');
    assert.equal(saved.singleCloseRepriceUntil, undefined);
    assert.equal(saved.autoResume?.continuousRepriceUntil, single ? undefined : saved.validUntil);
    if (single) assert.equal(saved.autoResume, undefined);
    assert.equal(f.orders.length, 2);
  }
});

async function restingClose(t: TestContext, single: boolean) {
  const f = await fixture(t);
  await f.launch(btc);
  await f.svc.tick();
  let push!: PrivatePush;
  f.flags.openMaker = async notify => {
    push = notify;
    return { ws: { uid: f.a.uid, alive: true, close() {}, request: () => undefined },
      prices: { track() {}, onUpdate: () => () => {}, close() {} } as unknown as ExecutionPrices };
  };
  f.flags.resting = o => push('position', { user_id: f.a.uid, symbol: o.symbol }, f.a.at);
  const { previewId } = await f.svc.preview({ ...plan(btc, 'close'), mode: 'maker', slice: single ? '10' : '2' }, 'mock');
  const portfolioKey = pairKey(btc);
  const { jobId } = await f.command('start', { previewId, portfolioKey, mode: 'maker', continuousReprice: true });
  const emit: PrivatePush = (...args) => push(...args);
  return { f, push: emit, jobId, portfolioKey };
}

test('只减核零后原号迟到成交或身份冲突阻止按滞后仓位重挂，保留新单撤查和人工交接', async t => {
  for (const single of [true, false]) for (const timing of ['idle', 'active', 'disputed'] as const) {
    const { f, push, jobId, portfolioKey } = await restingClose(t, single);
    const n = timing === 'disputed' ? 9 : 24;
    for (let i = 1; i <= n; i++) {
      await f.svc.tick();
      const j = (await f.state(btc)).job!;
      assert.equal(j.status, 'running', j.message);
      assert.equal(f.orders.length, 2 + i, j.message);
      assert.equal(j.chaseCount, 0);
      f.a.at += 500;
    }
    const first = f.orders[2]!;
    const row = { user_id: f.a.uid, symbol: first.symbol, order_id: first.id, side: first.side };
    push('order', { ...row, text: first.text, state: 'CANCELLED', executed_qty: '0' }, f.a.at);
    push('usertrades', { ...row, symbol: eth.legA.symbol, qty: '1' }, f.a.at);
    assert.equal((await f.state(btc)).job!.status, 'running');
    if (timing === 'idle') {
      push('usertrades', { user_id: f.a.uid, symbol: first.symbol, client_order_id: first.text, qty: '1' }, f.a.at);
    } else if (timing === 'disputed') {
      push('order', { ...row, text: first.text, order_id: '9876', executed_qty: '0' }, f.a.at);
    } else {
      f.flags.resting = () => {
        push('order', { ...row, executed_qty: '1' }, f.a.at);
        f.flags.lost = btc.legA.symbol;
      };
      await f.svc.tick();
      assert.equal((await f.state(btc)).job!.pending?.text, f.orders.at(-1)!.text);
      f.flags.lost = '';
    }
    const count = 2 + n + Number(timing === 'active');
    await f.svc.tick();
    assert.equal(f.orders.length, count);
    f.restart();
    f.a.at += 31000;
    await f.svc.tick();
    const j = (await f.state(btc)).job!;
    assert.equal(j.status, 'review', j.message);
    assert.ok(j.message.includes(first.text), j.message);
    assert.equal(j.nextAt, null);
    assert.equal(j.pending, null);
    assert.equal(j.done, '0');
    assert.equal(j.autoResume, undefined);
    assert.equal(j.singleCloseRepriceUntil, undefined);
    assert.equal(f.orders.length, count);
    assert.ok(f.orders.slice(2).every(o => o.status === 'CANCELLED' && o.filled === '0'));
    const revision = (await f.state(btc)).revision;
    const stop = { action: 'stop', jobId, portfolioKey, revision };
    await assert.rejects(f.command('control', { ...stop, revision: revision - 1 }), /账户或任务状态已变化/);
    const stopped = await f.command('control', stop, 'checked-close');
    assert.deepEqual(await f.command('control', stop, 'checked-close'), stopped);
    await assert.rejects(f.command('control', { ...stop, revision: revision + 1 }, 'checked-close'), /请求编号/);
    assert.equal((await f.state(btc)).job!.status, 'stopped');
  }
});

test('旧停止先发后收到冲突不能解除待核，单组交接须确认新版本并双读空仓', async t => {
  const { f, push, jobId, portfolioKey } = await restingClose(t, false);
  await f.svc.tick();
  const before = await f.state(btc);
  const stop = { action: 'stop', jobId, portfolioKey };
  const early = f.command('control', stop, 'before-late-close');
  push('usertrades', { user_id: f.a.uid, text: f.orders[2]!.text, qty: '1' }, f.a.at);
  await assert.rejects(early, /账户或任务状态已变化/);
  const held = await f.state(btc);
  assert.equal(held.job!.status, 'review');
  assert.equal(held.job!.autoResume, undefined);
  assert.ok(held.revision > before.revision);
  f.a.at += 12_000;
  f.a.positionsBySymbol = {};
  const handoff = { action: 'handoff', jobId, portfolioKey };
  await assert.rejects(f.command('control', handoff), /账户或任务状态已变化/);
  await assert.rejects(f.command('control', { ...handoff, revision: before.revision }), /账户或任务状态已变化/);
  const at = f.a.at;
  await f.command('control', { ...handoff, revision: held.revision });
  assert.ok(f.a.at >= at + 3000);
  assert.equal((await f.state(btc)).job!.status, 'stopped');
  assert.equal(f.orders.length, 3);
});

test('停机排空后仍保留上一张核零原单的迟到反证，只能核清后人工停止', async t => {
  const { f, push, jobId, portfolioKey } = await restingClose(t, false);
  await f.svc.tick();
  const first = f.orders[2]!;
  f.a.at += 500;
  f.flags.resting = () => {
    push('usertrades', { user_id: f.a.uid, text: first.text, qty: '1' }, f.a.at);
    f.svc.beginStop();
  };
  await f.svc.tick();
  assert.equal(f.orders.at(-1)!.status, 'CANCELLED');
  f.restart();
  const j = (await f.state(btc)).job!;
  assert.equal(j.status, 'review', j.message);
  assert.ok(j.message.includes(first.text));
  assert.equal(j.autoResume, undefined);
  assert.equal(f.orders.length, 4);
  await f.command('control', { action: 'stop', jobId, portfolioKey, revision: (await f.state(btc)).revision });
  assert.equal((await f.state(btc)).job!.status, 'stopped');
});

test('迟到成交与核零冲突写库失败，同进程恢复或直接重启均拦截，双读空仓后可人工交接', async t => {
  for (const mode of ['recover', 'restart', 'partial'] as const) {
    const { f, push } = await restingClose(t, false);
    await f.svc.tick();
    const o = f.orders[2]!;
    const lock = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
    try {
      lock.exec('BEGIN IMMEDIATE');
      push('usertrades', { user_id: f.a.uid, text: o.text, qty: '1' }, f.a.at);
    } finally { lock.close(); }
    const markers = () => readdirSync(f.dir).filter(name => name.endsWith('.hold'));
    assert.equal(markers().length, 1);
    if (mode === 'partial') truncateSync(join(f.dir, markers()[0]!));
    if (mode === 'recover') {
      await f.svc.tick();
      const recovered = (await f.state(btc)).job!;
      assert.equal(markers().length, 0);
      assert.equal(recovered.status, 'review');
      assert.ok(recovered.message.includes(o.text));
      assert.equal(recovered.autoResume, undefined);
      assert.equal(f.orders.length, 3);
    }
    f.restart();
    assert.equal(markers().length, 0);
    f.a.at += 12000;
    await f.svc.tick();
    const j = (await f.state(btc)).job!;
    assert.equal(j.status, 'review', j.message);
    assert.ok(j.message.includes(mode === 'partial' ? '全部挂单' : o.text), j.message);
    assert.equal(j.autoResume, undefined);
    assert.equal(f.orders.length, 3);
    await assert.rejects(f.manage('handoff-flat'));
    assert.equal((await f.state(btc)).job!.status, 'review');
    f.a.positionsBySymbol = {};
    await f.manage('handoff-flat');
    assert.equal((await f.state(btc)).job!.status, 'stopped');
  }
});

test('单批只减的追价授权在 ADL 持仓推送或全户急停时撤销', async t => {
  const f = await fixture(t);
  await f.launch(btc);
  await f.launch(eth);
  await f.svc.tick();
  for (const p of [btc, eth]) {
    const { previewId } = await f.svc.preview({ ...plan(p, 'close'), mode: 'maker' }, 'mock');
    await f.command('start', { previewId, portfolioKey: pairKey(p), mode: 'maker', continuousReprice: true });
    assert.ok((await f.state(p)).job!.singleCloseRepriceUntil);
  }
  let revoked = false;
  f.flags.openMaker = async notify => {
    notify('position', { user_id: f.a.uid, symbol: btc.legA.symbol, attribute: 'ADL' }, f.a.at);
    revoked = f.svc.readonlyState().portfolio!.pairs.some(r => r.job?.status === 'running' && !r.job.singleCloseRepriceUntil);
    throw new ReadFailure('推送后中断');
  };
  await f.svc.tick();
  assert.equal(revoked, true);
  for (const p of [btc, eth]) {
    const s = await f.state(p);
    assert.equal(s.job!.singleCloseRepriceUntil, undefined);
    await f.command('control', { action: 'resume', jobId: s.job!.id, portfolioKey: pairKey(p), mode: 'maker',
      remaining: '10', revision: s.revision, uid: f.a.uid, continuousReprice: true });
    assert.ok((await f.state(p)).job!.singleCloseRepriceUntil);
  }
  f.svc.haltPortfolio('stop-close-reprice', 'mock');
  f.restart();
  for (const p of [btc, eth]) {
    const saved = (await f.state(p)).job!;
    assert.equal(saved.status, 'stopped');
    assert.equal(saved.singleCloseRepriceUntil, undefined);
    assert.equal(saved.autoResume, undefined);
  }
  assert.equal(f.orders.length, 4);
});

test('跨组合并发开仓使用一个 UID 锁，原号独立，两组可分别核仓和退出', async t => {
  const f = await fixture(t);
  const [v1, v2] = await Promise.all([btc, eth].map(p => f.svc.preview(plan(p), 'mock')));
  assert.ok(v1 && v2);
  const commands = [v1, v2].map(v => ({previewId:v.previewId, mode:'fok', portfolioKey:pairKey(v.plan.pair!)}));
  const starts = await Promise.all(commands.map((v,i) => f.command('start', v, 'start-' + i)));
  assert.notEqual(starts[0]?.jobId, starts[1]?.jobId);
  const first = new Set<string>();
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  f.flags.before = async sym => {
    if (!sym.startsWith('GATE')) return;
    first.add(sym);
    if (first.size === 2) release();
    await barrier;
  };
  const tick = f.svc.tick();
  await new Promise(resolve => setImmediate(resolve));
  release();
  await tick;
  assert.equal(first.size, 2, JSON.stringify(f.svc.readonlyState().portfolio));
  assert.equal(f.flags.lockCount, 1);
  for (const p of [btc, eth]) {
    const s = await f.state(p);
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(s.ownedBySymbol?.[p.legA.symbol], '10');
    assert.equal(s.account?.positionsBySymbol?.[p.legB.symbol], '-10');
  }
  assert.equal(f.svc.readonlyState().residualOwned, false);
  assert.equal(f.svc.readonlyState().portfolio?.reservedUsd, '0.00');
  assert.deepEqual(f.svc.l205Claims().symbols, ['BTCUSDT','ETHUSDT']);
  f.restart();
  assert.equal((await f.state(eth)).job?.id, starts[1]?.jobId);
  assert.deepEqual(await f.command('start',commands[1]!, 'start-1'), starts[1]);
  await assert.rejects(f.command('start',commands[0]!, 'start-1'), /请求编号/);
  await f.launch(btc, 'close');
  await f.svc.tick();
  assert.equal(f.a.positionsBySymbol![btc.legA.symbol], '0');
  assert.equal(f.a.positionsBySymbol![eth.legA.symbol], '10');
  assert.equal(f.orders.length, 6);
  assert.ok(f.orders.slice(4).every(o => o.reduceOnly));
});

test('账户记录按当前绑定聚合已入账对冲，跨组合可见，收起时不统计且重启不重复', async t => {
  const f = await fixture(t);
  await f.launch(btc);
  await f.svc.tick();
  const quick = await f.svc.state('BINANCE', 'mock', { pair: btc, history: false });
  assert.equal(quick.hedgeQuality, undefined);
  const q = (await f.state(eth)).hedgeQuality!;
  assert.equal(q.batches, 1);
  assert.equal(q.firstFilled, 1);
  assert.equal(q.filled, 1);
  assert.equal(q.priced, 1);
  assert.ok(q.meanBps !== null && Number.isFinite(Number(q.meanBps)));
  f.restart();
  assert.deepEqual((await f.state(btc)).hedgeQuality, q);
  assert.equal(f.orders.length, 2);
});

test('组合只读状态用同绑定终态取实收费率，无需历史请求，未选中行也显示独占资金费', async t => {
  const f = await fixture(t);
  f.flags.fee = '0.01';
  await f.launch(btc);
  await f.svc.tick();
  const symbols = [btc.legA.symbol, btc.legB.symbol];
  f.a.positionDetailsBySymbol = {
    [symbols[0]!]: { qty: '10', markPrice: '10', fundingFee: '0.08' },
    [symbols[1]!]: { qty: '-10', markPrice: '10', fundingFee: '-0.03' },
  };
  f.restart();
  const state = (pair: PairConfig) => f.svc.state('BINANCE', 'mock', { pair, history: false });
  const s = await state(btc);
  assert.equal(s.historyLoaded, false);
  assert.equal(s.feeSamples?.bindingVersion, s.bindingVersion);
  assert.deepEqual(s.feeSamples?.entries.map(e => e.symbol), symbols);
  assert.ok(s.feeSamples?.entries.every(e => e.role === 'taker' && e.coin === 'USDT' && Number(e.bps) > 0));
  const other = await state(eth);
  assert.deepEqual(other.feeSamples?.entries, []);
  const held = other.portfolio!.pairs.find(r => r.key === pairKey(btc))!;
  assert.equal(held.holding?.fundingUsd, '0.05');
  assert.equal(held.holding?.cycle, undefined, '没有持仓周期证据，不能填入累计交易收益');
  assert.equal(f.orders.length, 2);
});

test('先持有 BTC 再开旧 KORU，平 BTC 时 KORU 仍配平，重启不串组', async t => {
  const f = await heldFixture(t);
  for (const p of [btc, koru]) { await f.launch(p); await f.svc.tick(); }
  assert.equal(f.orders.length, 4);
  assert.equal(f.svc.readonlyState().residualOwned, false);
  f.restart();
  await f.launch(btc, 'close'); await f.svc.tick();
  assert.equal(f.a.positions.GATE, '10');
  assert.equal(f.a.positionsBySymbol![btc.legA.symbol], '0');
  assert.equal(f.svc.readonlyState().residualOwned, false);
  await assert.rejects(f.command('setup', { credentials:null, bindingVersion:f.svc.readonlyState().bindingVersion }));
  assert.equal(f.flags.locked, true);
});

test('共用 Gate 多仓分组持有，交集排队且只平本组，单向账户拒绝反向开仓', async t => {
  const f = await heldFixture(t);
  await f.launch(koru); await f.launch(okx);
  await f.svc.tick();
  assert.equal(f.orders.length, 2);
  await f.svc.tick();
  assert.equal(f.orders.length, 4, JSON.stringify(f.svc.readonlyState().portfolio));
  assert.equal(f.a.positions.GATE, '20');
  assert.equal((await f.state(okx)).account?.positions.GATE, '10');
  const reversed = { ...btc, legA: {...koru.legA,side:'SHORT' as const} };
  await assert.rejects(f.launch(reversed), /共享合约/);
  f.restart();
  await f.launch(okx, 'close'); await f.svc.tick();
  assert.deepEqual(f.a.positions, {GATE:'10',BINANCE:'-10',OKX:'0'});
  assert.equal((await f.state(koru)).account?.positions.GATE, '10');
  f.a.positions.GATE = '8'; f.a.positionsBySymbol![koru.legA.symbol] = '8';
  await assert.rejects(f.launch(koru,'close'));
});

test('共享腿部分平仓后保留本组开仓参数，重启后加仓只发增量并重验底仓和限额', async t => {
  const f = await fixture(t);
  const sibling = pair('BTC', 'OKX');
  f.a.leverageBySymbol![sibling.legB.symbol] = '5';
  for (const p of [btc, sibling]) {
    await f.launch(p, 'open', { spreadBps: p === btc ? '-31' : '-25', intervalSec: 17, feeBps: '2.6' });
    await f.svc.tick();
  }
  for (const qty of ['2', '1']) {
    await f.launch(btc, 'close', { qty, slice: qty, slippageBps: '12' });
    await f.svc.tick();
  }
  const saved = (await f.state(btc)).job?.previousOpen;
  f.restart();
  const before = await f.state(btc);
  assert.equal(before.job?.status, 'completed');
  assert.deepEqual(before.job?.previousOpen, saved);
  assert.deepEqual(before.job?.previousOpen, {
    mode: 'fok', qty: '10', slice: '10', intervalSec: 17, spreadBps: '-31', slippageBps: '5', feeBps: '2.6', dividend: '0',
  });
  assert.equal(before.account?.positionsBySymbol?.[btc.legA.symbol], '7');
  assert.equal(f.orders.length, 8);
  const add = { qty: '3', slice: '3' };
  const old = [];
  for (const p of [btc, sibling]) {
    const { previewId } = await f.svc.preview({ ...plan(p), ...add }, 'mock');
    old.push({ previewId, portfolioKey: pairKey(p), mode: 'fok' });
  }
  await f.command('setup', { bindingVersion: before.bindingVersion, credentials: { key: 'second-fixture-key', secret: 'second-fixture-secret' } });
  assert.notEqual((await f.state(btc)).bindingVersion, before.bindingVersion);
  for (const item of old) await assert.rejects(f.command('start', item), /预览失效/);
  assert.deepEqual((await f.state(btc)).job?.previousOpen, saved);
  f.a.positionsBySymbol![btc.legA.symbol] = '18';
  await assert.rejects(f.launch(btc, 'open', add), /持仓|归属|仓位/);
  f.a.positionsBySymbol![btc.legA.symbol] = '17';
  assert.equal(f.orders.length, 8);
  f.a.positionVersion = 'held';
  await f.launch(btc, 'open', add);
  const started = (await f.state(btc)).job!;
  assert.equal(started.startOwned, '7');
  assert.equal(started.done, '0');
  assert.equal(started.previousOpen, undefined);
  await assert.rejects(f.launch(btc, 'open', add));
  await f.svc.tick();
  assert.deepEqual(f.orders.slice(8).map(o => [intentSymbol(o), o.qty, o.side]), [
    [btc.legA.symbol, '3', 'BUY'], [btc.legB.symbol, '3', 'SELL'],
  ]);
  const after = await f.state(btc);
  assert.equal(after.job?.status, 'completed');
  assert.equal(after.job?.done, '3');
  assert.equal(after.account?.positionsBySymbol?.[btc.legA.symbol], '10');
  assert.equal(f.a.positionsBySymbol![btc.legA.symbol], '20');
  assert.equal((await f.state(sibling)).job?.plan.spreadBps, '-25');
  assert.equal((await f.state(sibling)).account?.positionsBySymbol?.[sibling.legB.symbol], '-10');
  // 额度在每批发送前按两腿底仓加本批名义预留。
  await f.manage('limits', { limits: { concurrency: 3, maxPairUsd: '240', maxTotalUsd: '0' } });
  await f.launch(btc, 'open', add);
  await f.svc.tick();
  assert.match((await f.state(btc)).job!.message, /限额/);
  assert.equal(f.orders.length, 10);
});

for (const action of ['open', 'close'] as const) test((action === 'close' ? '平仓' : '加仓') + '受理重读本组持仓，同量换仓、身份丢失、读取失败或预览过期均不能启动', async t => {
  const f = await heldFixture(t);
  await f.launch(koru);
  await f.svc.tick();
  const first = (await f.state(koru)).job!;
  assert.equal(first.status, 'completed');
  const original = { ...f.identities };
  for (const change of ['replaced', 'missing', 'offline', 'expired']) {
    const { previewId } = await f.svc.preview(plan(koru, action), 'mock');
    const confirm = () => f.command('start', { previewId, portfolioKey: pairKey(koru), mode: 'fok' });
    f.flags.onRead = async () => {
      if (change === 'offline') throw new Error('offline');
      if (change === 'expired') f.a.at += 30001;
      if (change === 'missing') for (const leg of [koru.legA, koru.legB]) delete f.identities[leg.symbol];
      if (change === 'replaced') f.identities[koru.legA.symbol] = ['999', original[koru.legA.symbol][1]];
    };
    await assert.rejects(confirm(), change === 'offline' ? /CrossEx 请求失败/ : change === 'expired' ? /预览失效/ : /持仓状态已变化/);
    f.flags.onRead = undefined;
    Object.assign(f.identities, original);
    await assert.rejects(confirm(), /预览失效/);
    assert.equal((await f.state(koru)).job?.id, first.id);
    assert.equal(f.orders.length, 2);
  }
});

test('保存、独立暂停、急停与限额持久化，过期全局命令和未知委托不能放行', async t => {
  const f = await fixture(t);
  const initial = f.svc.readonlyState();
  await f.manage('save', {pair: btc});
  await f.manage('limits', {limits: {concurrency: 1, maxTotalUsd:'100', maxPairUsd:'0'}});
  await assert.rejects(f.command('portfolio', {action:'remove',pair:btc,bindingVersion:initial.bindingVersion,version:0}));
  await f.launch(btc);
  await f.launch(eth);
  await f.svc.tick();
  assert.equal(f.orders.length, 0);
  assert.match((await f.state(btc)).job!.message, /限额/);
  await f.manage('pause-opens');
  assert.ok(f.svc.readonlyState().portfolio!.pairs.every(r => r.job?.status === 'paused'));
  await f.manage('halt');
  f.restart();
  const rows = f.svc.readonlyState().portfolio!;
  assert.notEqual(rows.version, initial.portfolio!.version);
  assert.equal(rows.limits.maxTotalUsd, '100');
  assert.equal(rows.pairs.filter(r => r.job?.status === 'stopped').length, 2);
  await f.manage('remove',{pair:btc});
  assert.equal(f.svc.readonlyState().portfolio!.pairs.find(r => r.key===pairKey(btc))?.saved ?? false, false);
});

test('并发增仓原子预留保证金，余额只能承载一组时另一组停在发单前', async t => {
  const f = await fixture(t);
  f.a.available = '60';
  await f.launch(btc);
  await f.launch(eth);
  await f.svc.tick();
  assert.equal(f.orders.length, 2, JSON.stringify(f.svc.readonlyState().portfolio));
  assert.equal(new Set(f.orders.map(o => o.symbol?.split('_')[2])).size,1);
  assert.ok(f.svc.readonlyState().portfolio!.pairs.some(r => r.job?.status === 'paused'));
});

test('旧版已混合的额外持仓不能由 KORU 开仓或平仓命令认领', async t => {
  const f = await heldFixture(t);
  await f.launch(koru); await f.svc.tick();
  f.svc.close();
  const ledger = openLedger(f.dir, () => {});
  ledger.update(s => { s.ownedBySymbol = { ...s.ownedBySymbol, [btc.legA.symbol]:'3' }; });
  ledger.close();
  f.a.positionsBySymbol![btc.legA.symbol] = '3';
  // 旧库混入的是有独立仓号的原仓，即使身份齐全也不能由 KORU 认领。
  f.identities[btc.legA.symbol] = ['803', String(f.a.at - 1000)];
  f.restart();
  await assert.rejects(f.launch(koru), /两腿持仓不匹配/);
  await assert.rejects(f.launch(koru,'close'), /两腿持仓不匹配/);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function maxRequest(f: Fixture, p: PairConfig) {
  const s = await f.state(p);
  return { uid: s.account!.uid, portfolioKey: pairKey(p), bindingVersion: s.bindingVersion, revision: s.revision,
    ...(s.account!.positionVersion && { positionVersion: s.account!.positionVersion }),
    maxPair: (['A', 'B'] as const).map(side =>
      legLeverageLimit(p, side, side === 'A' ? s.market.gate : s.market.short, s.account, s.now).limit!.approval) };
}

test('上限杠杆按实仓专属档逐腿回读，原号重放不再发送，嵌套参数受原号保护', async t => {
  const f = await fixture(t);
  await f.launch(btc); await f.svc.tick();
  f.a.positionVersion = 'same-position';
  f.a.positionMaxLeverageBySymbol = { [btc.legA.symbol]: '12' };
  f.a.risksBySymbol = { [btc.legB.symbol]: [
    { min: '0', max: '90', leverage: '50', maintenance: '0.005', deduction: '0' },
    { min: '90', max: '400', leverage: '15', maintenance: '0.01', deduction: '0' },
  ] };
  const payload = await maxRequest(f, btc);
  assert.deepEqual(payload.maxPair.map(a => [a.expectedPosition, a.leverage, a.maxNotional]),
    [['10', '12', '999999'], ['-10', '15', '400']]);
  const seen: string[] = [];
  f.flags.adjust = async (_, target, symbol) => {
    const ledger = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'), { readOnly: true });
    try {
      const raw = ledger.prepare('SELECT payload FROM ledger').get()!;
      seen.push(JSON.parse(String(raw.payload)).leverage.symbol);
    } finally { ledger.close(); }
    f.a.leverageBySymbol![symbol!] = target;
  };
  const receipt = await f.command('leverage', payload, 'pair-max');
  assert.match(receipt.message, /两腿杠杆已核实.*12×.*15×/);
  assert.deepEqual(seen, [btc.legA.symbol, btc.legB.symbol]);
  assert.equal((await f.state(btc)).pendingLeverage, null);
  f.restart();
  assert.deepEqual(await f.command('leverage', payload, 'pair-max'), receipt);
  payload.maxPair[1]!.leverage = '8';
  await assert.rejects(f.command('leverage', payload, 'pair-max'), /请求编号/);
  assert.deepEqual(f.flags.targets, seen);
  assert.equal(f.orders.length, 2);
});

test('第二腿上限、绑定或同量换仓漂移均在首发前拦截，过期确认不能改成单腿执行', async t => {
  const f = await fixture(t);
  const payload = await maxRequest(f, btc);
  await assert.rejects(f.command('leverage', { ...payload, bindingVersion: 'old' }), /重新确认/);
  await assert.rejects(f.command('leverage', { ...payload, maxPair: payload.maxPair.slice(0, 1) }), /重新确认/);
  f.a.positionVersion = 'replaced';
  await assert.rejects(f.command('leverage', payload), /重新确认/);
  delete f.a.positionVersion;
  payload.maxPair[1]!.maxNotional = '8888';
  await assert.rejects(f.command('leverage', payload), /重新确认/);
  await f.launch(trxGate);
  await assert.rejects(f.command('leverage', await maxRequest(f, trx)), /OKX TRX.*开仓任务执行中/);
  assert.deepEqual(f.flags.targets, []);
});

test('首腿达标跳过，明确拒绝与第二腿部分完成分开返回，重试只改未达标合约', async t => {
  const f = await fixture(t);
  f.flags.adjust = async () => { throw new OrderRejected('rejected'); };
  await assert.rejects(f.command('leverage', await maxRequest(f, btc), 'deny'), /拒绝调整/);
  assert.equal(f.svc.status('leverage', 'deny', 'mock').state, 'rejected');
  f.flags.adjust = async (_, target, symbol) => {
    if (symbol === btc.legB.symbol) throw new OrderRejected('rejected');
    f.a.leverageBySymbol![symbol!] = target;
  };
  const req = await maxRequest(f, btc);
  const partial = await f.command('leverage', req, 'partial');
  assert.match(partial.message, /BINANCE_FUTURE_BTC_USDT 杠杆未调整.*拒绝调整杠杆.*GATE_FUTURE_BTC_USDT 25× 已核实/);
  assert.deepEqual(await f.command('leverage', req, 'partial'), partial);
  assert.equal((await f.state(btc)).pendingLeverage, null);
  f.flags.adjust = async (_, target, symbol) => { f.a.leverageBySymbol![symbol!] = target; };
  await f.command('leverage', await maxRequest(f, btc));
  await f.command('leverage', await maxRequest(f, btc));
  assert.deepEqual(f.flags.targets, [btc.legA.symbol, btc.legA.symbol, btc.legB.symbol, btc.legB.symbol]);
});

test('上限杠杆在每次取价后才核账户，等待期间同量换仓不续发', async t => {
  for (const n of [1, 2]) {
    const f = await fixture(t);
    const req = await maxRequest(f, btc);
    f.flags.adjust = async (_, target, symbol) => { f.a.leverageBySymbol![symbol!] = target; };
    let reads = 0;
    f.flags.onMarket = async () => {
      if (++reads !== n) return;
      await new Promise(resolve => setImmediate(resolve));
      f.a.positionVersion = 'replaced-during-quote';
    };
    const result = f.command('leverage', req);
    if (n === 1) await assert.rejects(result, /重新确认/);
    else assert.match((await result).message, /已核实.*未派发/);
    assert.deepEqual(f.flags.targets, n === 1 ? [] : [btc.legA.symbol]);
  }
});

test('上限杠杆拒绝单组合真实解析中的截断空页和未跟踪外仓，首发、续发、自动与人工核实都要完整列表', async t => {
  for (const endpoint of ['positions', 'open_orders', 'external', 'unknown', 'malformed']) for (const afterFirst of [false, true]) {
    const f = await fixture(t);
    const req = await maxRequest(f, btc);
    const uid = f.a.uid;
    const funds = { user_id: uid, account_mode: 'CROSS_EXCHANGE', position_mode: 'SINGLE', exchange_type: 'CROSSEX',
      initial_margin: '0', maintenance_margin: '0', maintenance_margin_rate: '0', initial_margin_rate: '0',
      available_margin: '10000', margin_balance: '10000' };
    let incomplete = !afterFirst;
    const pagination = endpoint === 'positions' || endpoint === 'open_orders';
    const external = { user_id: uid, position_side: 'LONG', position_qty: endpoint === 'malformed' ? 'bad' : '1',
      symbol: endpoint === 'external' ? 'BINANCE_FUTURE_SOL_USDT' : 'OTHER_FUTURE_SOL_USDT' };
    const refusal = endpoint === 'external' ? /实际持仓.*SOL.*禁止操作外部仓位/ :
      endpoint === 'malformed' ? /CrossEx 返回的金额、价格或数量无效/ : /CrossEx 返回数据缺失或异常/;
    const api = createClient({ key: 'fictional-key', secret: 'fictional-secret' }, async url => {
      const path = new URL(String(url)).pathname.split('crossex/')[1];
      const data = path === 'positions/leverage' ? f.a.leverageBySymbol : path === 'accounts' ? funds :
        path === 'positions' && incomplete && !pagination ? [external] : [];
      return Response.json(data, { headers: path === endpoint && incomplete ? { 'x-pagination-total': '1' } : {} });
    }, undefined, uid, undefined, () => Object.keys(f.a.leverageBySymbol!));
    f.flags.readAccount = async (...args) => ({ ...await api.account(...args), at: f.a.at });
    f.flags.adjust = async (_, target, symbol) => { f.a.leverageBySymbol![symbol!] = target; incomplete = true; };
    if (!afterFirst && pagination) {
      await assert.rejects(api.account(undefined, undefined, { requireComplete: true }), { detail: 'CrossEx 挂单或持仓列表不完整，无法核实组合归属' });
    }
    const change = f.command('leverage', req, 'max-truncated');
    if (!afterFirst) {
      await assert.rejects(change, refusal);
      assert.deepEqual(f.flags.targets, []);
      continue;
    }
    assert.match((await change).message, /待核实/);
    f.a.at += 121000;
    await f.svc.tick();
    const current = await f.state(btc);
    assert.equal(current.pendingLeverage?.requestId, 'max-truncated');
    const settle = { pendingRequestId: 'max-truncated', portfolioKey: pairKey(btc), uid, revision: current.revision, observed: '25' };
    await assert.rejects(f.command('settle-leverage', settle), refusal);
    incomplete = false;
    await f.command('settle-leverage', settle);
    assert.equal((await f.state(btc)).pendingLeverage, null);
    assert.deepEqual(f.flags.targets, [btc.legA.symbol]);
  }
});

test('上限杠杆临发拦截、授权与风险拒绝区分固定文案，首次未调保留合约和另一腿状态', async t => {
  for (const message of ['CrossEx 发送前检查未通过，请求未发出', 'CrossEx 拒绝授权，请检查密钥、交易权限与时间']) {
    const f = await fixture(t);
    f.flags.adjust = async () => { throw new OrderRejected(message); };
    await assert.rejects(f.command('leverage', await maxRequest(f, btc)), new RegExp(message));
    assert.equal((await f.state(btc)).notice, btc.legA.symbol + ' 杠杆未调整，' + message + '。' + btc.legB.symbol + ' 未派发');
    assert.deepEqual(f.flags.targets, [btc.legA.symbol]);
  }
});

test('上限杠杆恢复重核另一腿，人工结清同步更新原号和状态，重启不续发', async t => {
  for (const mode of ['manual-first', 'manual-second', 'auto-second']) {
    const f = await fixture(t);
    const req = await maxRequest(f, btc);
    f.flags.adjust = async (_, target, symbol) => {
      if (mode === 'manual-first') throw new Error('lost');
      f.a.leverageBySymbol![symbol!] = target;
      if (symbol === btc.legB.symbol) throw new Error('lost');
    };
    assert.match((await f.command('leverage', req, mode)).message, /待核实/);
    f.restart();
    f.a.leverageBySymbol![btc.legA.symbol] = '5';
    f.a.at += 121000;
    if (mode === 'auto-second') await f.svc.tick();
    else {
      const posted = await f.command('settle-leverage', { pendingRequestId: mode, portfolioKey: pairKey(btc),
        uid: f.a.uid, revision: (await f.state(btc)).revision, observed: mode === 'manual-first' ? '5' : '25' });
      assert.match(posted.message, /已人工核实/);
    }
    f.restart();
    assert.equal((await f.state(btc)).pendingLeverage, null);
    const replay = await f.command('leverage', req, mode);
    assert.doesNotMatch(replay.message, /待核实|GATE_FUTURE_BTC_USDT 25× 已核实/);
    assert.match(replay.message, mode === 'manual-first' ? /BINANCE_FUTURE_BTC_USDT 未派发/ : /GATE_FUTURE_BTC_USDT 杠杆已变化/);
    const status = f.svc.status('leverage', mode, 'mock');
    assert.ok(status.state === 'accepted' && status.result?.state === 'available');
    assert.deepEqual(status.result.value, replay);
    assert.equal(f.flags.changes, mode === 'manual-first' ? 1 : 2);
  }
});

test('上限杠杆待核时已跳过或已核实的另一腿只说明派发前状态，重启与轮询不误报当前倍数', async t => {
  for (const skipped of [true, false]) {
    const f = await fixture(t);
    if (skipped) f.a.leverageBySymbol![btc.legA.symbol] = '25';
    const req = await maxRequest(f, btc);
    f.flags.adjust = async (_, target, symbol) => {
      f.a.leverageBySymbol![btc.legA.symbol] = symbol === btc.legB.symbol ? '5' : target;
    };
    const id = 'pending-history';
    const receipt = await f.command('leverage', req, id);
    assert.match(receipt.message, /BINANCE_FUTURE_BTC_USDT 25× 待核实，.*派发前 GATE_FUTURE_BTC_USDT 25× .*当前倍数请复核/);
    assert.match(receipt.message, skipped ? /已达标，跳过/ : /已核实/);
    f.restart();
    f.a.at += 31000;
    await f.svc.tick();
    const current = await f.state(btc);
    assert.equal(current.pendingLeverage?.requestId, id);
    assert.equal(current.notice, receipt.message);
    const status = f.svc.status('leverage', id, 'mock');
    assert.ok(status.state === 'accepted' && status.result?.state === 'available');
    assert.deepEqual(status.result.value, receipt);
    assert.deepEqual(await f.command('leverage', req, id), receipt);
    assert.equal(f.flags.changes, skipped ? 1 : 2);
  }
});

test('两腿调整时第一腿未回读、丢回执或第二腿超时均保留原号，重启只核实不续发', async t => {
  for (const mode of ['lag', 'lost-first', 'lost-second']) {
    const f = await fixture(t);
    const req = await maxRequest(f, btc);
    f.flags.adjust = async (_, target, symbol) => {
      if (mode === 'lag') return;
      f.a.leverageBySymbol![symbol!] = target;
      if (mode === 'lost-first' || f.flags.changes === 2) throw new Error('timeout');
    };
    const n = mode === 'lost-second' ? 2 : 1;
    const receipt = await f.command('leverage', req, mode);
    assert.match(receipt.message, /待核实/);
    assert.equal(f.flags.changes, n);
    f.restart();
    const pending = (await f.state(btc)).pendingLeverage!;
    assert.equal(pending.requestId, mode);
    assert.equal(pending.symbol, req.maxPair[n - 1]!.symbol);
    assert.deepEqual(await f.command('leverage', req, mode), receipt);
    f.a.leverageBySymbol![pending.symbol!] = '25';
    f.a.at += 31000; await f.svc.tick();
    assert.equal((await f.state(btc)).pendingLeverage, null);
    const recovered = await f.command('leverage', req, mode);
    assert.match(recovered.message, n === 1 ? /未派发/ : /已核实/);
    assert.equal(f.flags.changes, n);
  }
});

test('第一腿回读中持仓身份、另一腿档位或急停代次变化，均不再发送', async t => {
  for (const mode of ['position', 'tier', 'stop']) {
    const f = await fixture(t);
    const req = await maxRequest(f, btc);
    f.flags.adjust = async (_, target, symbol) => {
      f.a.leverageBySymbol![symbol!] = target;
      if (mode === 'position') f.a.positionVersion = 'changed';
      if (mode === 'tier') f.a.risksBySymbol = { [btc.legB.symbol]: [
        { min: '0', max: '200', leverage: '20', maintenance: '0.01', deduction: '0' }] };
      if (mode === 'stop') f.svc.preemptInFlight();
    };
    const receipt = await f.command('leverage', req);
    assert.match(receipt.message, /未派发/);
    assert.deepEqual(f.flags.targets, [btc.legA.symbol]);
  }
});

test('TRX 只阻止另一组合占用的 OKX 腿，Bybit 腿可调，启动和暂停均给出组合及原因', async t => {
  const f = await fixture(t);
  const { jobId } = await f.launch(trxGate);
  const adjust = (leg: LegSpec, requestId: string) => f.command('leverage', {
    portfolioKey: pairKey(trx), uid: f.a.uid, venue: leg.venue, symbol: leg.symbol,
    expectedLeverage: '5', leverage: '6',
  }, requestId);
  const running = await f.state(trx);
  assert.equal(running.leverageBlocked, null);
  assert.equal(running.leverageConflicts?.[trx.legA.symbol], undefined);
  const shared = running.leverageConflicts![trx.legB.symbol][0];
  assert.match(shared, /OKX TRX\/USDT.*Gate TRX\/USDT 多.*OKX TRX\/USDT 空.*数量 1:1.*开仓任务执行中/);
  await assert.rejects(adjust(trx.legB, 'overlap-running'), {message: shared});
  await f.command('control', { portfolioKey: pairKey(trxGate), jobId, action: 'pause' });
  await assert.rejects(adjust(trx.legB, 'overlap-paused'), /OKX TRX.*任务已暂停/);
  await assert.rejects(adjust(trx.legB, 'overlap-running'), {message: shared});
  assert.equal(f.flags.changes, 0);
  await adjust(trx.legA, 'bybit-only');
  await adjust(trx.legA, 'bybit-only');
  assert.deepEqual(f.flags.targets, [trx.legA.symbol]);
  assert.equal((await f.state(trxGate)).job?.status, 'paused');
  assert.equal(f.orders.length, 0);
});

async function armedGroup(t: TestContext, p = btc, read = async () => {}) {
  const f = await fixture(t, read);
  f.a.positionVersion = 'group-id';
  await f.launch(p);
  await f.svc.tick();
  await f.svc.pollAdl();
  const s = await f.state(p);
  const portfolioKey = pairKey(p);
  await f.command('rebalance-config', { portfolioKey, bindingVersion: s.bindingVersion, revision: s.revision,
    config: { adl: true, pair: portfolioKey, positionVersion: s.account!.positionVersion } });
  return { f, portfolioKey, async observe() {
    f.a.at += 100;
    f.flags.adlEvents.push({ id: '440', symbol: p.legA.symbol, side: 'SELL', filled: '4', created: f.a.at, at: f.a.at });
    f.a.positionsBySymbol![p.legA.symbol] = '6';
    await f.svc.pollAdl();
    assert.equal((await f.state(p)).adl?.incident?.status, 'checking');
  } };
}

async function pairLeverageDuringAdl(t: TestContext, leg: 'A' | 'B', duringRead: boolean) {
  const { f, observe } = await armedGroup(t);
  const payload = await maxRequest(f, btc);
  const target = leg === 'A' ? btc.legA.symbol : btc.legB.symbol;
  const requestId = 'max-' + leg + '-adl';
  const adjusted = leg === 'A' ? [btc.legA.symbol] : [btc.legA.symbol, btc.legB.symbol];
  f.flags.ticking = true;
  f.flags.adjust = async (_venue, value, symbol) => {
    f.a.leverageBySymbol![symbol!] = value;
    if (symbol !== target) return;
    if (!duringRead) throw new Error('lost reply');
    f.flags.readAccount = async () => {
      const stale = structuredClone(f.a);
      f.flags.readAccount = undefined;
      await observe();
      return stale;
    };
  };
  await f.command('leverage', payload, requestId);
  assert.deepEqual(f.flags.targets, adjusted);
  assert.equal(f.svc.readonlyState().pendingLeverage?.requestId, requestId, 'ADL 到达后旧仓回读不能核销杠杆');
  if (!duringRead) await observe();
  await f.svc.tick();
  const state = await f.state(btc);
  assert.equal(state.adl?.incident?.status, 'done', JSON.stringify(state.adl?.incident));
  assert.equal(state.pendingLeverage, null);
  assert.ok(f.flags.adlDetails >= 2);
  assert.deepEqual(f.flags.targets, adjusted);
  assert.equal(f.orders.length, 3);
  assert.equal(f.orders[2]!.qty, '4');
  assert.equal(f.orders[2]!.reduceOnly, true);
}

test('两腿上限杠杆首腿或末腿丢失回执，递增时钟下 ADL 仍按原请求双读核清且不再派发杠杆', async t => {
  for (const leg of ['A', 'B'] as const) await pairLeverageDuringAdl(t, leg, false);
});

test('两腿上限杠杆首腿或末腿回读中发生 ADL，旧仓快照不得清除原请求或派发下一腿', async t => {
  for (const leg of ['A', 'B'] as const) await pairLeverageDuringAdl(t, leg, true);
});

test('同组 ADL 遇未决杠杆先核原号、历史与两份归属实仓，目标未生效或读取失败不发保护单', async t => {
  for (const mode of ['ok', 'wait', 'failed', 'wrong', 'deadline', 'stop']) {
    let fail = false;
    const { f, portfolioKey, observe } = await armedGroup(t, btc, async () => {
      if (fail) throw new ReadFailure('network', false, true);
    });
    const s = await f.state(btc);
    await f.command('leverage', { portfolioKey, uid: f.a.uid, revision: s.revision, expectedPosition: '10',
      positionVersion: s.account!.positionVersion, venue: 'GATE', symbol: btc.legA.symbol, expectedLeverage: '5', leverage: '6' }, 'lev-adl');
    assert.equal(f.svc.readonlyState().pendingLeverage?.requestId, 'lev-adl');
    await observe();
    fail = mode === 'failed';
    f.flags.wrongDetail = mode === 'wrong';
    if (!['wait', 'stop', 'deadline'].includes(mode)) f.a.leverageBySymbol![btc.legA.symbol] = '6';
    await f.svc.tick();
    if (mode !== 'ok') {
      assert.equal(f.orders.length, 2, mode);
      assert.equal(f.svc.readonlyState().pendingLeverage?.requestId, 'lev-adl');
      if (mode !== 'wrong') assert.equal((await f.state(btc)).adl?.incident?.status, 'checking', mode);
      if (mode === 'stop') await f.manage('halt');
      fail = false;
      f.a.leverageBySymbol![btc.legA.symbol] = '6';
      f.a.at += mode === 'deadline' ? 90_000 : 500;
      await f.svc.tick();
    }
    const state = await f.state(btc);
    const pass = ['ok', 'wait', 'failed'].includes(mode);
    assert.equal(state.adl?.incident?.status, pass ? 'done' : 'review', mode + ' ' + JSON.stringify(state.adl));
    assert.equal(f.flags.changes, 1);
    assert.equal(f.orders.length, pass ? 3 : 2);
    if (pass) {
      assert.equal(state.pendingLeverage, null);
      assert.ok(f.flags.adlDetails >= 2, '核清杠杆后须重新查 ADL 原号');
      assert.equal(f.orders[2]!.qty, '4');
      assert.equal(f.orders[2]!.reduceOnly, true);
    }
  }
});

test('同组 ADL 先查普通调仓原号，短时查无保留授权，核清后只处理净敞口', async t => {
  const p: PairConfig = { ...btc, ratioMode: 'notional' };
  const { f, portfolioKey, observe } = await armedGroup(t, p);
  const s = await f.state(p);
  await f.command('rebalance-config', { portfolioKey, bindingVersion: s.bindingVersion, revision: s.revision,
    activePair: p, config: { ...DEFAULT_REBALANCE_CONFIG, enabled: true, mode: 'interval' } });
  f.flags.editQuotes = m => { m.gate.mark = '20'; };
  f.flags.lost = p.legB.symbol;
  await f.svc.tick();
  const pending = f.svc.readonlyState().rebalance?.pending;
  assert.ok(pending, JSON.stringify(f.svc.readonlyState().rebalance));
  assert.equal(f.orders.length, 3);
  f.flags.editQuotes = undefined;
  await observe();
  await f.svc.tick();
  const checking = await f.state(p);
  assert.equal(checking.adl?.incident?.status, 'checking', JSON.stringify(checking.adl));
  assert.equal(checking.rebalance?.pending?.clientOrderId, pending.clientOrderId);
  assert.equal(f.orders.length, 3);
  f.flags.lost = '';
  f.a.at += 500;
  await f.svc.tick();
  const after = await f.state(p);
  // 普通调仓时名义配比不同，已产生额外偏差。ADL 不能借机多减事件量之外的仓位。
  assert.equal(after.adl?.incident?.status, 'review', JSON.stringify(after.adl));
  assert.equal(after.adl?.incident?.stopReason, 'cap');
  assert.equal(after.adl?.incident?.reduced, '4');
  assert.equal(after.rebalance?.pending, null);
  assert.equal(f.orders.filter(o => o.text === pending.clientOrderId).length, 1);
  assert.ok(f.orders.slice(3).every(o => o.reduceOnly && o.symbol === p.legB.symbol));
  assert.equal(f.a.positionsBySymbol![p.legB.symbol], '-16');
});

test('后台 ADL 满成原号核清时同事务清零连续零成和部分成交，不重复只减', async t => {
  const { f, observe } = await armedGroup(t);
  await observe();
  f.flags.fills.push('1', '0');
  await f.svc.tick();
  f.a.at += 500;
  await f.svc.tick();
  f.flags.lost = btc.legB.symbol;
  f.a.at += 500;
  await f.svc.tick();
  const read = () => {
    const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'), { readOnly: true });
    try {
      const row = JSON.parse(String(db.prepare('SELECT payload FROM ledger').get()!.payload));
      return [row.adl.recovery.zeroFillStreak, row.adl.recovery.partialStreak, row.adl.reducedTotal];
    } finally { db.close(); }
  };
  assert.deepEqual(read(), [1, 1, '1']);
  assert.equal(f.orders.length, 5);
  assert.ok(f.svc.readonlyState().rebalance?.pending);
  f.flags.lost = '';
  f.a.at += 500;
  await f.svc.tick();
  assert.deepEqual(read(), [0, 0, '4']);
  assert.equal(f.orders.length, 5);
  assert.equal(f.a.positionsBySymbol![btc.legB.symbol], '-6');
});

test('账户写锁忙碌拒绝留痕，组合交接和单笔命令均按原载荷重放，同号在途仍返回 503', async t => {
  const f = await fixture(t);
  const owner = { uid: f.a.uid, venue: 'GATE', expectedLeverage: '5', leverage: '7' };
  const setup = { bindingVersion: f.svc.readonlyState().bindingVersion, credentials: null };
  const handoff = { bindingVersion: setup.bindingVersion, version: 'stale-version', action: 'handoff-flat' };
  let release!: () => void, notify!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const read = new Promise<void>(resolve => { notify = resolve; });
  f.flags.onRead = async () => { notify(); await pending; };
  const first = f.command('leverage', owner, 'busy-owner');
  await read;
  try {
    await assert.rejects(f.command('leverage', owner, 'busy-owner'), (e: ContractError) => e.code === 'busy');
    assert.equal(f.svc.status('leverage', 'busy-owner', 'mock').state, 'unknown');
    for (const [op, body] of [['setup', setup], ['portfolio', handoff], ['balance', {previewId: 'p'}]] as const) {
      await assert.rejects(f.command(op, body, 'busy-' + op), /正在处理|正在执行/);
      assert.equal(f.svc.status(op, 'busy-' + op, 'mock').state, 'rejected');
    }
  } finally { release(); await first; }
  assert.equal(f.svc.status('leverage', 'busy-owner', 'mock').state, 'accepted');
  f.restart();
  await assert.rejects(f.command('portfolio', handoff, 'busy-portfolio'), /正在处理|正在执行/);
  await assert.rejects(f.command('portfolio', { ...handoff, version: 'other' }, 'busy-portfolio'), /请求编号/);
  await assert.rejects(f.command('setup', setup, 'busy-setup'), /正在处理|正在执行/);
  await assert.rejects(f.command('balance', {previewId: 'p'}, 'busy-balance'), /正在处理|正在执行/);
});

test('同时提交仍只允许一个账户写者，指出占用的组合，完成后仅按合约检查', async t => {
  const f = await fixture(t);
  await f.state(koru);
  let release!: () => void, onRead!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const reading = new Promise<void>(resolve => { onRead = resolve; });
  f.flags.onRead = async () => { onRead(); await blocked; };
  const owner = { portfolioKey: pairKey(koru), uid: f.a.uid, venue: 'GATE', expectedLeverage: '5', leverage: '7' };
  const first = f.command('leverage', owner);
  await reading;
  const second = { portfolioKey: pairKey(eth), uid: f.a.uid, venue: 'GATE',
    symbol: eth.legA.symbol, expectedLeverage: '5', leverage: '6' };
  try {
    f.flags.onRead = undefined;
    await f.state(eth);
    const denied = f.command('leverage', second, 'busy-second');
    const third = f.command('leverage', owner, 'busy-third');
    assert.equal(f.svc.status('leverage', 'busy-second', 'mock').state, 'unknown');
    assert.throws(() => f.svc.seal({ operation: 'leverage', requestId: 'busy-second', confirm: true }, 'mock'), /仍在处理中/);
    await Promise.all([
      assert.rejects(denied, /Gate KORU.*Binance KORU.*正在提交账户操作/),
      assert.rejects(third, /其他操作正在处理中，本次未派发/),
    ]);
    assert.equal(f.svc.status('leverage', 'busy-second', 'mock').state, 'rejected');
    assert.equal(f.svc.status('leverage', 'busy-third', 'mock').state, 'rejected');
  } finally { release(); await first; }
  await assert.rejects(f.command('leverage', second, 'busy-second'), /正在提交账户操作/);
  await assert.rejects(f.command('leverage', owner, 'busy-third'), /其他操作正在处理中，本次未派发/);
  await assert.rejects(f.command('leverage', { ...second, leverage: '7' }, 'busy-second'), /请求编号/);
  await f.command('leverage', second);
  assert.deepEqual(f.flags.targets, [koru.legA.symbol, eth.legA.symbol]);
});

test('命令历史裁剪和重启保留每组未决杠杆的受理回执，禁止误封存和异载重放', async t => {
  const f = await fixture(t);
  const change = (p: PairConfig) => ({ portfolioKey: pairKey(p), uid: f.a.uid, venue: 'GATE',
    symbol: p.legA.symbol, expectedLeverage: '5', leverage: '6' });
  const pending = [];
  for (const p of [koru, btc]) {
    await f.state(p);
    const id = 'pending-' + p.legA.symbol;
    pending.push({ id, p, receipt: await f.command('leverage', change(p), id) });
  }
  const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
  try {
    db.exec('BEGIN IMMEDIATE');
    const insert = db.prepare('INSERT INTO commands VALUES(?,?,?,?,?,?,?)');
    for (let n = 0; n < 510; n++) insert.run('pad-' + n, 'start', digest('mock'), 'sealed', f.a.at, null, '原请求已封存，不得派发');
    db.exec('COMMIT');
  } finally { db.close(); }
  for (let i = 0; i < 64; i++) await f.manage('save', { pair: eth });
  f.restart();
  assert.equal(f.svc.status('start', 'pad-0', 'mock').state, 'unknown');
  for (const { id, p, receipt } of pending) {
    assert.equal(f.svc.status('leverage', id, 'mock').state, 'accepted', id);
    assert.equal(f.svc.seal({ operation: 'leverage', requestId: id, confirm: true }, 'mock').state, 'accepted');
    assert.deepEqual(await f.command('leverage', change(p), id), receipt);
    await assert.rejects(f.command('leverage', change(eth), id), /请求编号/);
  }
  assert.equal(f.flags.changes, 2);
});

test('共享同向持仓逐组提示，旧 KORU 省略合约也不能调其他组持有的腿', async t => {
  const f = await heldFixture(t);
  for (const p of [koru, okx]) { await f.launch(p); await f.svc.tick(); }
  const state = await f.state(eth);
  const conflicts = state.leverageConflicts![koru.legA.symbol];
  assert.equal(conflicts.length, 2);
  assert.ok(conflicts.some(m => /Binance KORU.*持有该合约仓位/.test(m)));
  assert.ok(conflicts.some(m => /OKX KORU.*持有该合约仓位/.test(m)));
  await assert.rejects(f.command('leverage', { portfolioKey: pairKey(eth), uid: f.a.uid,
    venue: 'GATE', leverage: '6', expectedLeverage: '5' }), /Gate KORU.*持有该合约仓位/);
  assert.equal(f.flags.changes, 0);
  assert.equal((await f.state(koru)).leverageConflicts![koru.legA.symbol].length, 1);
});

test('无关合约调整未决不打断已预留批次的第二腿，仍禁止新开仓', async t => {
  const f = await fixture(t);
  await f.launch(btc);
  await f.state(eth);
  f.flags.before = async symbol => {
    if (symbol !== btc.legA.symbol) return;
    const other = await f.state(eth);
    assert.match(other.leverageConflicts![btc.legA.symbol][0], /委托未结清/);
    assert.ok(Number(other.portfolio!.reservedUsd) > 0);
    await f.command('leverage', { portfolioKey: pairKey(eth), uid: f.a.uid, venue: 'GATE',
      symbol: eth.legA.symbol, expectedLeverage: '5', leverage: '6' });
  };
  await f.svc.tick();
  assert.deepEqual(f.flags.targets, [eth.legA.symbol]);
  assert.deepEqual(f.orders.map(intentSymbol), [btc.legA.symbol, btc.legB.symbol]);
  const done = await f.state(btc);
  assert.equal(done.job?.status, 'completed');
  assert.match(done.account!.openBlocked!, /其他组合杠杆/);
  assert.equal(done.leverageBlocked, null);
  await assert.rejects(f.launch(koru), /全户风险/);
});

test('不同合约的未决降杠杆跨重启扣减新增保证金，逐个原号结清互不覆盖', async t => {
  const f = await heldFixture(t);
  for (const p of [btc, koru]) { await f.launch(p); await f.svc.tick(); }
  f.a.available = '50';
  async function lower(p: PairConfig, requestId: string) {
    const state = await f.state(p);
    return f.command('leverage', { portfolioKey: pairKey(p), uid: f.a.uid, venue: 'GATE',
      symbol: p.legA.symbol, expectedLeverage: '5', expectedPosition: '10', revision: state.revision,
      positionVersion: state.account!.positionVersion, leverage: '2' }, requestId);
  }
  await lower(btc, 'btc-lower');
  f.restart();
  const s = await f.state(koru);
  assert.equal(s.leverageBlocked, null);
  assert.equal(s.account?.available, '20');
  assert.equal(s.portfolio!.reservedUsd, '30.00');
  assert.match(s.leverageConflicts![btc.legA.symbol][0], /BTC.*杠杆变更待核实/);
  await assert.rejects(lower(koru, 'insufficient'), /Gate BTC.*已预留保证金.*可用保证金不足/);
  assert.equal(f.flags.changes, 1);
  f.a.available = '61';
  await lower(koru, 'koru-lower');
  assert.deepEqual(f.flags.targets, [btc.legA.symbol, koru.legA.symbol]);
  f.restart();
  assert.equal((await f.state(btc)).pendingLeverage?.requestId, 'btc-lower');
  assert.equal('additionalMargin' in (await f.state(btc)).pendingLeverage!, false);
  assert.equal((await f.state(koru)).pendingLeverage?.requestId, 'koru-lower');
  f.a.at += 121000;
  const current = await f.state(koru);
  await f.command('settle-leverage', { pendingRequestId: 'koru-lower', portfolioKey: pairKey(koru),
    uid: f.a.uid, revision: current.revision, positionVersion: current.account!.positionVersion, observed: '5' });
  assert.equal((await f.state(koru)).pendingLeverage, null);
  assert.equal((await f.state(btc)).pendingLeverage?.requestId, 'btc-lower');
  assert.equal(f.flags.changes, 2);
});

test('其他组同 UID 的杠杆调整超时，跨重启只允许核清原号后再调整', async t => {
  const f = await fixture(t);
  const change = async (p: PairConfig, n: string, current: string) => {
    await f.state(p);
    return f.command('leverage', {portfolioKey:pairKey(p), uid:f.a.uid, venue:'GATE', symbol:koru.legA.symbol,
      leverage:n, expectedLeverage:current});
  };
  await change(koru,'6','5');
  assert.equal(f.flags.changes,1);
  const pending = f.svc.readonlyState().pendingLeverage;
  assert.ok(pending?.requestId);
  await assert.rejects(change(okx,'7','5'), /Gate KORU.*Binance KORU.*杠杆变更待核实/);
  f.restart();
  assert.equal((await f.state(koru)).pendingLeverage?.requestId,pending.requestId);
  await assert.rejects(change(okx,'7','5'), /Gate KORU.*Binance KORU.*杠杆变更待核实/);
  assert.equal(f.flags.changes,1);
  f.a.leverage.GATE = f.a.leverageBySymbol![koru.legA.symbol] = '6';
  f.a.at += 3000;
  await f.svc.tick();
  assert.equal(f.svc.readonlyState().pendingLeverage,null);
  await change(okx,'7','6');
  assert.equal(f.flags.changes,2);
});

test('全户历史覆盖次组和已平仓合约，急停前在网络延迟的启用调仓确认失效', async t => {
  const f = await fixture(t);
  await f.launch(btc); await f.svc.tick();
  await f.svc.history({},'mock');
  assert.equal(f.flags.reads.includes('trades:' + eth.legA.symbol),false);
  await f.launch(eth); await f.svc.tick();
  await f.svc.history({},'mock');
  for (const leg of [eth.legA,eth.legB]) for (const kind of ['orders','trades']) assert.ok(f.flags.reads.includes(kind + ':' + leg.symbol));
  const s = await f.state(eth);
  const enable = {portfolioKey:pairKey(eth), activePair:eth, bindingVersion:s.bindingVersion, revision:s.revision,
    config:{...DEFAULT_REBALANCE_CONFIG,enabled:true}};
  await f.manage('halt');
  f.restart();
  await assert.rejects(f.command('rebalance-config',enable),/调仓账户或状态已变化/);
  assert.equal((await f.state(eth)).rebalance?.config.enabled,false);
  await f.launch(eth,'close'); await f.svc.tick();
  f.flags.reads.length = 0;
  await f.svc.history({refresh:true},'mock');
  assert.ok(f.flags.reads.includes('trades:' + eth.legB.symbol));
});

test('历史在途读遇组合新增不共用旧结果，次组活单不能充当终态配对', async t => {
  const f = await fixture(t);
  await f.launch(btc); await f.svc.tick();
  let release!:()=>void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  f.flags.onHistory = () => pending;
  const old = assert.rejects(f.svc.history({},'mock'),/变化/);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(f.flags.reads.length);
  await f.launch(eth); await f.svc.tick();
  const o = f.orders.find(x=>x.symbol===eth.legA.symbol)!;
  f.a.openOrders = [{...o, status:'OPEN', terminal:false, filled:'1'}];
  f.flags.trades.push({id:'991',venue:'GATE',symbol:eth.legA.symbol,orderId:o.id,side:'BUY',qty:'1',price:'10',at:f.a.at});
  await f.state(eth);
  const latest = f.svc.history({view:'unmatched'},'mock');
  release(); await old;
  const result = await latest;
  assert.ok(f.flags.reads.includes('trades:' + eth.legB.symbol));
  assert.equal(result.openOrdersIncluded,true);
  assert.equal(result.unmatched[0]?.reason,'non-terminal');
});

test('预热历史后异模式等待期间新增组合，普通读与已到底的加载更多都拒绝返回旧缓存', async t => {
  const f = await fixture(t);
  await f.launch(btc); await f.svc.tick();
  await f.svc.history({}, 'mock');
  f.flags.reads.length = 0;
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  f.flags.onHistory = () => barrier;
  const refresh = f.svc.history({ refresh: true }, 'mock');
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(f.flags.reads.length);
  const waiting = Promise.allSettled([refresh, f.svc.history({}, 'mock'), f.svc.history({ loadMore: true }, 'mock')]);
  try {
    await new Promise(resolve => setImmediate(resolve));
    await f.launch(eth); await f.svc.tick();
  } finally { release(); }
  for (const result of await waiting) {
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason.status, 409);
    assert.match(result.reason.message, /变化/);
  }
  assert.ok(!f.flags.reads.includes('trades:' + eth.legA.symbol));
  await f.svc.history({}, 'mock');
  assert.ok(f.flags.reads.includes('trades:' + eth.legA.symbol));
});

test('历史刷新鉴权失败与合约集合变化同时发生，移除新增组后不可重新命中失效缓存', async t => {
  const f = await fixture(t);
  await f.launch(btc); await f.svc.tick();
  await f.svc.history({}, 'mock');
  f.flags.reads.length = 0;
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  f.flags.onHistory = async () => { await barrier; throw new ReadFailure('鉴权失败',true); };
  const flight = f.svc.history({refresh:true}, 'mock');
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(f.flags.reads.length);
    const s = await f.state(eth);
    await f.command('rebalance-config',{portfolioKey:pairKey(eth),activePair:eth,bindingVersion:s.bindingVersion,
      revision:s.revision,config:{enabled:false}});
  } finally { release(); }
  const result = await flight.catch((err:unknown) => err);
  await f.manage('remove',{pair:eth});
  f.flags.onHistory = undefined;
  f.flags.reads.length = 0;
  await f.svc.history({}, 'mock');
  assert.ok(f.flags.reads.includes('trades:' + btc.legA.symbol), '凭据失效后再次读取必须重新查询');
  assert.ok(result instanceof ContractError);
  assert.equal(result.status,502);
  assert.equal(result.code,'crossex_auth_failed');
});

test('编号组合指令执行二验分类，拒绝只读和跨会话回执，双腿同符号异配比可区分', async t => {
  const f = await fixture(t);
  for (const path of ['/api/crossex/portfolio','/api/trade-requests/v1/write/crossex/portfolio']) {
    assert.equal(classifyHighRiskWrite('POST', path)?.canonicalPath,'/api/crossex/portfolio');
    assert.equal(readTokenAllows(new URL(path,'http://x')),false);
  }
  const body = {action:'save',pair:btc,confirm:true,bindingVersion:f.svc.readonlyState().bindingVersion,
    version:f.svc.readonlyState().portfolio!.version};
  await assert.rejects(f.svc.command('portfolio',body,'mock'));
  await f.command('portfolio',body,'save-btc');
  await assert.rejects(f.svc.command('portfolio',{...body,requestId:'save-btc'},'other'));
  assert.notEqual(f.svc.status('portfolio','save-btc','other').state,'accepted');
  await f.manage('save',{pair:{...btc,ratio:'2'}});
  const v = readTokenCrossExStateView(f.svc.readonlyState()) as {portfolio:{pairs:Record<string,unknown>[]}};
  assert.deepEqual(v.portfolio.pairs.map(p => p.ratio),['1','2']);
  assert.equal(v.portfolio.pairs[0]?.sideA,'LONG');
  assert.doesNotMatch(JSON.stringify(v.portfolio),/save-btc|bindingVersion|jobId|lastOrders|sessionScope|fingerprint|fictional/);
});

test('共享仓交接需全户两轮原始实仓恰好等于其余组，全部已平可原子交接', async t => {
  for (const all of [false,true]) {
    const f = await heldFixture(t);
    await f.launch(koru); await f.svc.tick(); await f.launch(okx); await f.svc.tick();
    const s = await f.state(koru);
    f.a.at += 12_000;
    const handoff = () => all ? f.manage('handoff-flat') : f.command('control', {action:'handoff',
      portfolioKey:pairKey(koru),jobId:s.job!.id,bindingVersion:s.bindingVersion,revision:s.revision,version:s.portfolio!.handoffVersion});
    await assert.rejects(handoff());
    f.a.positions.GATE = f.a.positionsBySymbol![koru.legA.symbol] = all ? '0' : '10';
    f.a.positions.BINANCE = f.a.positionsBySymbol![koru.legB.symbol] = '0';
    if (all) f.a.positions.OKX = f.a.positionsBySymbol![okx.legB.symbol] = '0';
    await handoff();
    f.restart();
    assert.equal((await f.state(koru)).owned.GATE,'0');
    assert.equal((await f.state(okx)).owned.GATE,all?'0':'10');
    assert.equal(f.orders.length,4);
  }
});

test('运行中的服务动态接入第二组，切换查看不终止任务，停机等待各组退出', async t => {
  const f = await fixture(t);
  const run = f.svc.run({ stopped: () => false, notReady: () => null, pause: () => new Promise(() => {}) });
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  try {
    await settle();
    await f.launch(btc);
    await settle();
    await f.launch(eth);
    await f.state(btc);
    for (let i = 0; i < 200 && f.svc.readonlyState().portfolio!.pairs.some(p => p.job?.status !== 'completed'); i++) {
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.equal(f.orders.length, 4);
    assert.equal(f.flags.lockCount, 1);
    const rows = f.svc.readonlyState().portfolio!.pairs;
    assert.ok(rows.every(p => p.job?.status === 'completed'), JSON.stringify(rows.map(p => [p.job?.status, p.job?.message])));
  } finally { f.svc.beginStop(); await run; }
});

test('两组读账户途中暂停全部开仓，只停开仓且可继续，平仓余批不中断', async t => {
  const f = await fixture(t);
  await f.launch(btc); await f.svc.tick();
  await f.launch(btc, 'close', {slice:'5'});
  await f.launch(eth);
  let release!: () => void, reads = 0;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  f.flags.onRead = () => { reads++; return barrier; };
  const tick = f.svc.tick();
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 2);
    await f.manage('pause-opens');
  } finally { f.flags.onRead = undefined; release(); await tick; }
  assert.equal((await f.state(btc)).job?.status, 'running');
  const other = await f.state(eth);
  assert.equal(other.job?.status, 'paused');
  assert.equal(f.orders.length, 4);
  assert.ok(f.orders.slice(2).every(o => o.reduceOnly));
  f.a.at += 12_000;
  await f.svc.tick();
  assert.equal((await f.state(btc)).job?.status, 'completed');
  await f.command('control', {action:'resume', jobId:other.job!.id, uid:f.a.uid, mode:'fok',
    remaining:'10', revision:other.revision, portfolioKey:pairKey(eth)});
  await f.svc.tick();
  assert.equal((await f.state(eth)).job?.status, 'completed');
});

test('平台急停覆盖各组，拒绝过期预览、同号异参和过期全户指令，重启不再派发', async t => {
  const f = await fixture(t);
  const stale = f.svc.readonlyState();
  await f.launch(btc); await f.launch(eth);
  const wrong = {action:'pause-opens', bindingVersion:stale.bindingVersion, version:stale.portfolio!.version};
  await assert.rejects(f.command('portfolio', wrong, 'outdated'));
  assert.equal(f.svc.status('portfolio','outdated','mock').state, 'rejected');
  assert.throws(() => f.svc.haltPortfolio('outdated','mock'));
  const cached = await f.svc.preview(plan(koru), 'mock');
  assert.equal(f.svc.haltPortfolio('global-stop','mock'), 2);
  assert.equal(f.svc.haltPortfolio('global-stop','mock'), 0);
  await assert.rejects(f.command('start', {previewId:cached.previewId, mode:'fok', portfolioKey:pairKey(koru)}));
  f.restart(); await f.svc.tick();
  assert.equal(f.flags.calls, 0);
  assert.ok(f.svc.readonlyState().portfolio!.pairs.every(r => r.job?.status === 'stopped'));
  await f.command('setup', {credentials:null,bindingVersion:stale.bindingVersion});
  assert.equal(f.svc.readonlyState().portfolio?.pairs.length, 0);
  assert.equal(f.flags.locked, false);
});

test('回执丢失跨重启保留预留和原号，旧写者不能覆盖多组合账本或直接解绑', async t => {
  const f = await fixture(t);
  await f.manage('save',{pair:eth});
  f.flags.lost = btc.legA.symbol;
  await f.launch(btc); await f.svc.tick();
  const before = f.svc.readonlyState();
  assert.ok(before.job?.pending?.text);
  assert.ok(Number(before.portfolio!.reservedUsd) > 0);
  assert.equal(f.svc.pendingQuotas().length, 1);
  const db = new DatabaseSync(join(f.dir,'crossex-koru.sqlite'));
  try {
    for (const update of ["payload", "json_set(payload,'$.binding',null)"]) {
      assert.throws(() => db.exec('UPDATE ledger SET revision=revision+1, payload=' + update), /upgraded writer/);
    }
  } finally { db.close(); }
  f.restart(); f.a.at += 90_000;
  await f.svc.tick();
  const after = f.svc.readonlyState();
  assert.equal(after.job?.pending?.text, before.job.pending.text);
  assert.equal(after.portfolio!.reservedUsd, before.portfolio!.reservedUsd);
  assert.equal(f.svc.pendingQuotas().length, 1);
  assert.equal(f.flags.calls, 1);
});

test('并发设为一组时慢行情让出名额，两组平仓发单串行', async t => {
  const f = await fixture(t);
  await f.manage('limits',{limits:{concurrency:1,maxPairUsd:'0',maxTotalUsd:'0'}});
  await f.launch(btc); await f.launch(eth);
  for (const opening of [true,false]) {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    if (opening) f.flags.onMarket = async p => { if (p.legA.symbol === btc.legA.symbol) await blocked; };
    else {
      await f.launch(btc,'close'); await f.launch(eth,'close');
      f.flags.before = async () => blocked;
    }
    const tick = f.svc.tick();
    try {
      for (let i=0; i<40 && f.flags.calls < (opening?1:5); i++) await new Promise(resolve => setTimeout(resolve,10));
      if (opening) assert.equal(f.orders[0]?.symbol,eth.legA.symbol);
      else {
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(f.flags.calls,5);
      }
    } finally { release(); f.flags.onMarket = undefined; f.flags.before = undefined; await tick; }
    assert.equal(f.orders.length,opening?4:8);
  }
  assert.ok(f.orders.slice(4).every(o => o.reduceOnly));
});

test('仅推进批次不改变停发目标，交接和任务授权仍有严格版本', async t => {
  const f = await heldFixture(t);
  await f.launch(btc,'open',{slice:'5'});
  const before = f.svc.readonlyState();
  await f.svc.tick();
  const after = f.svc.readonlyState();
  assert.equal(before.portfolio!.version,after.portfolio!.version);
  assert.notEqual(before.portfolio!.handoffVersion,after.portfolio!.handoffVersion);
  await f.command('portfolio',{action:'halt',version:before.portfolio!.version,bindingVersion:before.bindingVersion});
  assert.equal(f.svc.readonlyState().job?.status,'stopped');
});

test('多组冲突交接须绑定确认时的全组版本，另一组变化即拒绝进入原号核对', async t => {
  const f = await fixture(t);
  await f.launch(btc); await f.launch(eth); await f.svc.tick();
  const s = await f.state(btc);
  const other = await f.state(eth);
  const request = { action:'handoff-conflict', jobId:s.job!.id, uid:f.a.uid, portfolioKey:pairKey(btc), revision:s.revision };
  await f.command('rebalance-config', {portfolioKey:pairKey(eth),activePair:eth,bindingVersion:other.bindingVersion,
    revision:other.revision,config:{enabled:false}});
  const fresh = await f.state(btc);
  assert.equal(s.revision, fresh.revision);
  assert.notEqual(s.portfolio!.handoffVersion, fresh.portfolio!.handoffVersion);
  for (const jobId of [request.jobId,'rebalance']) {
    await assert.rejects(f.command('control',{...request, jobId}), /组合、持仓或账户已变化/);
    await assert.rejects(f.command('control',{...request, jobId, version:s.portfolio!.handoffVersion}), /组合、持仓或账户已变化/);
  }
  await assert.rejects(f.command('control',{...request,version:fresh.portfolio!.handoffVersion}), /全部未决委托均处于冲突态/);
  assert.equal((await f.state(btc)).revision,s.revision);
});

test('急停写库失败后纯浏览次组不可用旧版本启用，恢复后必须确认新授权代次', async t => {
  const f = await fixture(t);
  await f.launch(btc);
  const before = await f.state(eth);
  const request = {portfolioKey:pairKey(eth),activePair:eth,bindingVersion:before.bindingVersion,
    revision:before.revision,authorizationEpoch:before.portfolio!.authorizationEpoch, config:{...DEFAULT_REBALANCE_CONFIG,enabled:true}};
  const db = new DatabaseSync(join(f.dir,'crossex-koru.sqlite'));
  try {
    db.exec("CREATE TRIGGER fail_stop BEFORE UPDATE ON ledger BEGIN SELECT RAISE(ABORT,'disk unavailable'); END;");
    assert.throws(() => f.svc.haltPortfolio('fault-to-stop','mock'));
    db.exec('DROP TRIGGER fail_stop');
    await assert.rejects(f.command('rebalance-config',request));
  } finally { db.close(); }
  await f.svc.tick();
  await assert.rejects(f.command('rebalance-config',request));
  const current = await f.state(eth);
  assert.notEqual(current.portfolio!.authorizationEpoch,request.authorizationEpoch);
  await f.command('rebalance-config',{...request,revision:current.revision,authorizationEpoch:current.portfolio!.authorizationEpoch});
  assert.equal((await f.state(eth)).rebalance?.config.enabled,true);
});

test('急停后主次组都被移除，旧组的授权即使碰巧等于新主组版本也不能启用', async t => {
  const f = await fixture(t);
  const disabled = async (p:PairConfig) => {
    const s = await f.state(p);
    return f.command('rebalance-config',{portfolioKey:pairKey(p),activePair:p,bindingVersion:s.bindingVersion,
      revision:s.revision,config:{...DEFAULT_REBALANCE_CONFIG,enabled:false}});
  };
  await disabled(btc);
  const r = (await f.state(btc)).revision;
  for (let i=0;i<r+3;i++) await disabled(eth);
  const s = await f.state(eth);
  await f.manage('halt');
  await f.manage('remove',{pair:eth}); await f.manage('remove',{pair:btc});
  const fresh = await f.state(eth);
  assert.equal(s.revision,fresh.revision);
  const request = {portfolioKey:pairKey(eth),activePair:eth,bindingVersion:s.bindingVersion,revision:s.revision,
    config:{...DEFAULT_REBALANCE_CONFIG,enabled:true}};
  await assert.rejects(f.command('rebalance-config',request));
  await assert.rejects(f.command('rebalance-config',{...request,authorizationEpoch:s.portfolio!.authorizationEpoch}));
  assert.equal((await f.state(eth)).rebalance?.config.enabled,false);
});

test('部分调仓更新按生效开关验权，移除重建后同版本的旧确认不能清掉新组日限额', async t => {
  const f = await fixture(t);
  const config = async (p:PairConfig) => {
    const s = await f.state(p);
    return {portfolioKey:pairKey(p),activePair:p,bindingVersion:s.bindingVersion,revision:s.revision,
      authorizationEpoch:s.portfolio!.authorizationEpoch};
  };
  await f.command('rebalance-config',{...await config(btc),config:{enabled:false}});
  const r = (await f.state(btc)).revision;
  for (let i=0;i<r+4;i++) await f.command('rebalance-config',{...await config(eth),config:{enabled:false}});
  const old = await config(eth);
  await f.manage('halt');
  await f.manage('remove',{pair:eth}); await f.manage('remove',{pair:btc});
  await f.command('rebalance-config',{...await config(eth),config:{enabled:true,maxDailyAddUsd:200}});
  const current = await config(eth);
  assert.equal(current.revision,old.revision);
  assert.notEqual(current.authorizationEpoch,old.authorizationEpoch);
  for (const authorizationEpoch of [undefined, old.authorizationEpoch]) {
    await assert.rejects(f.command('rebalance-config',{...old,authorizationEpoch,config:{maxDailyAddUsd:null}}),/重新确认/);
    const s = await f.state(eth);
    assert.equal(s.rebalance?.config.enabled,true);
    assert.equal(s.rebalance?.config.maxDailyAddUsd,200);
    assert.equal(s.revision,current.revision);
  }
  await assert.rejects(f.command('rebalance-config',{...current,config:{enabled:1}}),/布尔值/);
  await f.command('rebalance-config',{...current,config:{maxDailyAddUsd:150}});
  assert.equal((await f.state(eth)).rebalance?.config.maxDailyAddUsd,150);
  await f.command('rebalance-config',{...old,config:{enabled:false}});
  assert.equal((await f.state(eth)).rebalance?.config.enabled,false);
});

test('另一组原单证据未落盘时，启用中的部分调仓修改保留原日限额，仍可明确关闭', async t => {
  const f = await fixture(t);
  await f.launch(btc);
  const request = async (config:object) => {
    const s = await f.state(eth);
    return f.command('rebalance-config',{portfolioKey:pairKey(eth),activePair:eth,bindingVersion:s.bindingVersion,
      revision:s.revision,authorizationEpoch:s.portfolio!.authorizationEpoch, config});
  };
  await request({enabled:true,maxDailyAddUsd:200});
  const db = new DatabaseSync(join(f.dir,'crossex-koru.sqlite'));
  try {
    f.flags.before=async sym=>{
      assert.equal(sym,btc.legA.symbol);
      db.exec("CREATE TRIGGER fail_evidence BEFORE UPDATE ON ledger BEGIN SELECT RAISE(ABORT,'disk unavailable'); END;");
    };
    await f.svc.tick();
    db.exec('DROP TRIGGER fail_evidence');
    assert.equal(f.svc.readonlyState().ledgerBlocked,true);
    await assert.rejects(request({maxDailyAddUsd:null}),/全户风险或持仓归属尚未核实/);
    assert.equal((await f.state(eth)).rebalance?.config.maxDailyAddUsd,200);
    await request({enabled:false});
    assert.equal((await f.state(eth)).rebalance?.config.enabled,false);
  } finally { db.close(); }
});

test('开启 ADL 等待实仓时另一组证据落盘失败，本组版本和仓位未变化也拒绝授权', async t => {
  let release!: () => void, reads = 0;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture(t,async () => { reads++; await barrier; });
  await f.launch(eth); await f.svc.tick();
  f.a.positionVersion = 'eth-position';
  await f.launch(btc);
  await f.svc.pollAdl();
  const s = await f.state(eth);
  const enable = f.command('rebalance-config',{portfolioKey:pairKey(eth),bindingVersion:s.bindingVersion,
    revision:s.revision,authorizationEpoch:s.portfolio!.authorizationEpoch,
    config:{adl:true,pair:pairKey(eth),positionVersion:f.a.positionVersion}});
  const db = new DatabaseSync(join(f.dir,'crossex-koru.sqlite'));
  try {
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(reads,1);
    f.flags.before=async sym=>{
      assert.equal(sym,btc.legA.symbol);
      db.exec("CREATE TRIGGER fail_evidence BEFORE UPDATE ON ledger BEGIN SELECT RAISE(ABORT,'disk unavailable'); END;");
    };
    await f.svc.tick();
    db.exec('DROP TRIGGER fail_evidence');
    assert.equal(f.svc.readonlyState().ledgerBlocked,true);
  } finally { db.close(); release(); }
  await assert.rejects(enable,/全户风险或持仓归属尚未核实/);
  const after = await f.state(eth);
  assert.equal(after.revision,s.revision);
  assert.equal(after.adl?.enabled,false);
});

test('排队首腿在急停或续租失败后立即明确未发，另一组无回执也不阻塞原号释放', async t => {
  for (const lost of [false,true]) {
    const f=await fixture(t);
    await f.manage('limits',{limits:{concurrency:1,maxPairUsd:'0',maxTotalUsd:'0'}});
    await f.launch(btc); await f.launch(eth);
    let release!:()=>void, sent='';
    const barrier = new Promise<void>(resolve=>{release=resolve;});
    f.flags.before=async sym=>{sent=sym;await barrier;};
    const tick=f.svc.tick();
    try {
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(f.flags.calls,1);
      const id=pairKey(sent===btc.legA.symbol?eth:btc);
      const waiting=()=>f.svc.readonlyState().portfolio!.pairs.find(p=>p.key===id)!;
      assert.ok(waiting().job?.pending);
      if (lost) {
        f.flags.loseQuota=true; f.a.at+=16_000; await f.svc.tick();
        assert.equal(f.flags.renewals,2);
      } else await f.manage('halt');
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(waiting().job?.pending,null);
      assert.equal(waiting().pending,false);
      assert.equal(Number(waiting().reservedUsd),0);
      assert.equal(f.flags.released,1);
      assert.equal(f.flags.calls,1);
    } finally { f.flags.before=undefined;release();await tick; }
  }
});

test('全户急停写库失败仍断发，标记保留至存储恢复和重启，旧授权不能续跑', async t => {
  for (const reboot of [false,true]) {
    const f = await heldFixture(t);
    await f.launch(btc,'open',{slice:'5'}); await f.launch(eth,'open',{slice:'5'});
    await f.svc.tick();
    assert.equal(f.orders.length,4);
    const db = new DatabaseSync(join(f.dir,'crossex-koru.sqlite'));
    try {
      db.exec("CREATE TRIGGER fail_stop BEFORE UPDATE ON ledger BEGIN SELECT RAISE(ABORT,'disk unavailable'); END;");
      assert.throws(() => f.svc.haltPortfolio('halt-on-failure','mock'));
      assert.equal(f.svc.readonlyState().ledgerBlocked,true);
      db.exec('DROP TRIGGER fail_stop');
    } finally { db.close(); }
    if (reboot) f.restart();
    f.a.at += 40_000; await f.svc.tick();
    f.restart(); f.a.at += 40_000; await f.svc.tick();
    assert.equal(f.orders.length,4);
    assert.ok(f.svc.readonlyState().portfolio!.pairs.every(r => r.job?.status === 'stopped' && !r.job.autoResume));
  }
});

test('满 32 组后仍可从未持有的默认组合查看、急停和释放组位', async t => {
  const f = await fixture(t);
  await f.launch(btc);
  await f.manage('halt');
  f.svc.close();
  const store = ledgerStore();
  const root = openLedger(f.dir, () => {}, undefined, Date.now, undefined, store);
  for (let i=1;i<32;i++) {
    const p = pair('COIN'+i);
    const child = openLedger(f.dir, () => {}, undefined, Date.now, undefined, store, digest(pairKey(p)),p);
    child.update(s => { s.job={...root.state.job!,id:randomUUID(),plan:plan(p)}; });
    child.close();
  }
  root.close();
  f.restart();
  const view = await f.state(koru);
  assert.equal(view.job,null);
  assert.equal(view.portfolio?.full,true);
  assert.equal(view.portfolio!.pairs.length,32);
  await assert.rejects(f.launch(koru),/上限/);
  await f.manage('halt');
  await f.manage('remove',{pair:btc});
  assert.equal((await f.state(koru)).portfolio!.full,false);
  await f.launch(koru);
  assert.equal((await f.state(koru)).job?.status,'running');
});

test('补齐只占新增单腿额度，续租丢失后阻断新增委托并保留已成交减险', async t => {
  const f = await fixture(t);
  f.svc.close();
  const store = ledgerStore();
  const b = openLedger(f.dir, () => {}, undefined, Date.now, undefined, store);
  try {
    b.update(s => {
      s.activePair = koru; s.owned.GATE = '10';
      s.ownedBySymbol = {[koru.legA.symbol]:'10'};
      s.portfolio = {version:1,limits:{concurrency:1,maxPairUsd:'199',maxTotalUsd:'200'},saved:[]};
    });
    const risk = portfolioRisk(store,() => f.a.at);
    const q = {mark:'10',markAt:f.a.at};
    risk.observe('primary',f.a);
    risk.record(koru,{gate:q,short:q} as unknown as import('../src/crossex/market.ts').Market);
    let releases = 0;
    const acquire = () => Object.assign(() => { releases++; },{renew:()=>false});
    const reserve = () => risk.reserve('primary',koru,100,true,acquire,'20');
    assert.throws(reserve,/限额/);
    b.update(s => {s.portfolio!.limits.maxPairUsd='200';});
    const guard = risk.guardLeverageMargin('second', btc.legA.symbol);
    guard();
    reserve();
    assert.throws(guard, /已变化/);
    assert.equal(risk.view().reservedUsd,'20.00');
    f.a.at += 16_000;
    let lost = '';
    risk.renew(id => {lost = id;});
    assert.equal(lost,'primary');
    const intent = {venue:'BINANCE' as const,side:'SELL' as const,qty:'10',price:'10',reduceOnly:false,text:'koru-f-test'};
    assert.throws(() => risk.guardOrder('primary',b.state,intent),/未核实/);
    risk.guardOrder('primary',b.state,{...intent,text:'koru-i-test'});
    risk.leave('primary');
    assert.equal(releases,1);
  } finally { b.close(); }
});

test('调仓增仓无开仓任务，入队前或排队中续租失败均立即退队并释放预留', async t => {
  for (const before of [true,false]) {
    const f = await fixture(t);
    f.svc.close();
    const store = ledgerStore();
    const b = openLedger(f.dir, () => {}, undefined, Date.now, undefined, store);
    try {
      b.update(s => {
        s.activePair = koru;
        s.portfolio = {version:1,limits:{concurrency:1,maxPairUsd:'0',maxTotalUsd:'0'},saved:[]};
      });
      assert.equal(b.state.job,null);
      const risk = portfolioRisk(store,() => f.a.at);
      const intent = {venue:'BINANCE' as const,side:'SELL' as const,qty:'10',price:'10',reduceOnly:false,text:'cx-reb-test'};
      assert.equal(risk.dispatch('other', intent, () => false),undefined);
      let releases = 0, outcome = 'waiting';
      const release = risk.reserve('primary',koru,100,true,() => Object.assign(() => { releases++; },{renew:()=>false}),'20');
      const lose = () => { f.a.at+=16_000; risk.renew(id => assert.equal(id,'primary')); };
      if (before) lose();
      const send = async () => risk.dispatch('primary',intent,()=>false);
      const waiting = send().then(() => { outcome='sent'; }, err => { outcome=err.message; }).finally(() => release?.());
      if (!before) lose();
      try {
        await new Promise(resolve => setImmediate(resolve));
        assert.match(outcome,/未核实/);
        assert.equal(releases,1);
        assert.equal(Number(risk.view().reservedUsd),0);
      } finally { risk.leave('other'); await waiting; }
    } finally { b.close(); }
  }
});

test('平台额度以预留组原号去重，短期租约过期后未决批次仍按模块和账户占额', () => {
  let now = Date.now();
  const jobs: L205ExecutorQuota[] = [];
  const a = normalizeL205AccountKey('gate-crossex','12345');
  const arbiter = createL205Arbiter({dbPath:':memory:', now:() => now, readExecutorQuotas: () => jobs});
  try {
    arbiter.setQuota({module:'crossex',maxNotionalUsd:150});
    arbiter.setQuota({venue:'gate-crossex',accountKey:a,maxNotionalUsd:150});
    const input = {module:'crossex' as const, moduleNotionalUsd:100, reason:'test',
      legs:[{venue:'gate-crossex',accountKey:a,symbol:'BTCUSDT',notionalUsd:100}]};
    const hold = arbiter.reserveOrderQuota(input);
    assert.ok(hold.ok);
    jobs.push({module:'crossex',notionalUsd:100,accounts:new Set([a]),reservationId:hold.reservationId});
    for (const elapsed of [0,90_000]) {
      now += elapsed;
      const s = arbiter.snapshot();
      assert.equal(s.activeReservationCount, 1);
      assert.deepEqual(s.quotas.map(q => q.usedNotionalUsd),[100,100]);
      assert.equal(arbiter.reserveOrderQuota(input).ok,false);
    }
    jobs.length = 0;
    assert.equal(arbiter.snapshot().activeReservationCount,0);
  } finally { arbiter.close(); }
});
