import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSeedEvents, autoEntryTerms, parseEventInput } from '../src/exdiv-arb/calendar.ts';
import { openExDivStore, defaultExDivSettings } from '../src/exdiv-arb/store.ts';
import { matchRoutes, navTarget, priceRoute, requiredNavDay } from '../src/exdiv-arb/cross-pricing.ts';
import { createCrossDesk, parseNav } from '../src/exdiv-arb/cross-desk.ts';
import { createExDivEngine } from '../src/exdiv-arb/executor.ts';
import { createHlXyzClient } from '../src/exdiv-arb/hl-xyz-client.ts';
import { createExDivAccounts } from '../src/exdiv-arb/accounts.ts';
import { createExDivMarketFeed } from '../src/exdiv-arb/market-feed.ts';
import type { ExDivAutoRule } from '../src/exdiv-arb/types.ts';
import type { CatalogItem, LegSpec, Order, Venue, Account, Intent } from '../src/crossex/types.ts';
import type { Quote } from '../src/crossex/market.ts';
import { openCrossEx } from '../src/crossex/service.ts';
import { parsePairConfig, pairKey, DEFAULT_REBALANCE_CONFIG } from '../src/crossex/pair.ts';
import { closeWindow, computeRebalanceMetrics } from '../src/crossex/rebalance.ts';

const now = Date.parse('2026-12-22T23:01Z');
const e = { ...buildSeedEvents(now).find(x => x.leg1.symbol === 'SQQQUSDT')!,
  enabled: true, crossTerms: { confirmed: true, bybitExempt: false, gateS: 0.47 } };
const nav = { day: '2026-12-22', SQQQ: 40, TQQQ: 54 };
const settings = { ...defaultExDivSettings(now), mode: 'live' as const, defaultNotionalUsd: 1000 };
function item(venue: Venue, base: string, tag?: string): CatalogItem {
  const quote = venue === 'HYPERLIQUID' ? 'USDC' : 'USDT';
  return { venue, base, quote, tag, symbol: [venue, 'FUTURE', base, quote].join('_'), step: '0.01', tick: '0.01',
    min: '0.01', minNotional: '5', maxLimit: '10000', maxMarket: '5000', defaultLeverage: '5', supportRpi: false, supportCross: true };
}
const catalog = (['BINANCE', 'BYBIT', 'OKX'] as const).flatMap(v => [item(v, 'SQQQ'), item(v, 'TQQQ')])
  .concat(item('GATE', 'SQQQ'), item('GATE', 'TQQQX'), item('DERIBIT', 'SQQQ'));
const routes = matchRoutes(e, catalog), dual = routes[0]!;
function quote(l: LegSpec, t = now): Quote {
  const n = l.symbol.includes('SQQQ') ? 40 : 54, bid = String(n - 0.01), ask = String(n + 0.01);
  return { venue: l.venue, symbol: l.symbol, at: t, mark: String(n), markAt: t, indexPrice: String(n),
    bid, ask, bids: [[bid, '5000']], asks: [[ask, '5000']], nextFunding: t + 3600000, funding: '0',
    intervalHours: 4, fundingAt: t, capacity: null, capacityAt: t, capacityError: null,
    ruleAt: t, error: null, quoteCoin: 'USDT', rule: { step: '0.01', tick: '0.01', min: '0.01', minNotional: '5',
      maxLimit: '10000', maxMarket: '5000', defaultLeverage: '5', supportCross: true,
      tiers: [{ min: '0', max: '100000', leverage: '20', maintenance: '0.02', deduction: '0' }] } };
}
const data = (r = dual) => ({ nav, market: { gate: quote(r.pair.legA), short: quote(r.pair.legB) }, index: new Map<string, Quote>() });

test('CrossEx 仅采纳可交易的精确合约，QQ 双空、同股、反向，以及原 A/B/C', () => {
  assert.equal(routes.length, 15);
  assert.equal(routes.filter(r => r.kind === 'dual' && r.pair.legA.venue === r.pair.legB.venue).length, 3);
  assert(!routes.some(r => /DERIBIT|TQQQX/.test(r.key)));
  assert.equal(matchRoutes(e, [catalog[0]!, catalog[0]!, catalog[1]!]).length, 0);
  for (const path of ['A', 'B', 'C']) {
    const x = buildSeedEvents(now).find(x => x.path === path && x.leg1.symbol !== 'SQQQUSDT')!;
    const base = x.leg1.symbol.replace(/^xyz:/, '').replace(/USDT$/, '');
    const items = [item(path === 'C' ? 'HYPERLIQUID' : 'BINANCE', base, 'xyz'), item('BINANCE', x.leg2.symbol.slice(0, -4))];
    assert.equal(matchRoutes(x, items)[0]?.kind, path);
    if (path === 'C') assert.equal(matchRoutes(x, [{ ...items[0]!, tag: '' }, items[1]!]).length, 0);
  }
});

test('QQ 导入净值校验交易日、半日市与扣息，外部参数不能伪造净值配比', () => {
  const csv = 'Date,ProShares Name,Ticker,NAV,Prior NAV\r\n12/22/2026,Test,SQQQ,40,41';
  assert.equal(parseNav(csv, 'SQQQ', nav.day), 40);
  assert.throws(() => parseNav(csv, 'TQQQ', nav.day));
  assert.throws(() => parseNav(csv, 'SQQQ', '2026-12-23'));
  assert.equal(requiredNavDay(Date.parse('2026-12-24T17:59Z')), '2026-12-23');
  assert.equal(requiredNavDay(Date.parse('2026-12-24T18:00Z')), '2026-12-24');
  assert.equal(requiredNavDay(Date.parse('2026-12-25T20:00Z')), '2026-12-24');
  assert(Math.abs(Number(navTarget(e, now, nav)) - (40 - 0.473) / (54 - 0.156)) < 1e-10);
  assert.throws(() => navTarget(e, now, { ...nav, day: '2026-12-21' }));
  const pair = { ...dual.pair, navQtyRatio: '2' };
  assert.equal(parsePairConfig(pair).navQtyRatio, undefined);
  assert(closeWindow(pair, DEFAULT_REBALANCE_CONFIG, now));
  assert(!closeWindow(pair, DEFAULT_REBALANCE_CONFIG, now + 3600000));
});

test('入场和退出按两侧深度，资金费按方向与实际结算时点，缺失和过期不作零值', () => {
  const d = data(), compute = () => priceRoute(dual, e, settings, null, now, d, 1000);
  d.market.gate.funding = '-0.0001';
  d.market.short.nextFunding = e.cutoffUtcMs + 3600000;
  const p = compute();
  assert.equal(p.a.count, 1);
  assert.equal(p.b.count, 0);
  assert.equal(p.blocked, null);
  assert.equal(p.a.shares, '24.99');
  assert.equal(p.b.shares, '18.34');
  assert(Math.abs(p.fundingUsd - 0.09996) < 1e-8);
  assert(Math.abs(p.netUsd - (p.grossUsd - p.feeUsd - p.fundingUsd - p.frictionUsd - p.reserveUsd)) < 1e-8);
  assert.equal(p.rewardRisk, p.netUsd / p.lossUsd);
  for (const patch of [{ funding: null }, { intervalHours: undefined }, { capacity: '1' }, { at: now - 2100 },
    { markAt: now - 12000 }, { asks: [] }, { nextFunding: now }, { intervalUntil: now }]) {
    d.market.gate = { ...quote(dual.pair.legA), ...patch };
    assert.throws(compute);
  }
  const collect = routes.find(x => x.kind === 'collect')!;
  const c = data(collect);
  c.market.gate.rule!.step = '0.3';
  c.market.short.rule!.step = '0.2';
  c.market.gate.funding = '0.001';
  const earned = priceRoute(collect, e, settings, null, now, c, 1000);
  assert.equal(earned.a.shares, '24.6');
  assert.equal(earned.a.shares, earned.b.shares);
  assert.equal(earned.grossUsd, 24.6 * 0.47);
  assert(earned.fundingUsd > 0);
  const carry = routes.find(x => x.kind === 'carry')!;
  const reverse = priceRoute(carry, e, settings, null, now, data(carry), 1000);
  assert.equal(reverse.grossUsd, 0);
  assert.equal(reverse.exitAt, e.cutoffUtcMs - 3600000);
  const bybit = routes.find(x => x.key.includes('BYBIT'))!;
  assert.match(priceRoute(bybit, e, settings, null, now, data(bybit), 1000).blocked!, /Bybit/);
  assert.match(priceRoute(dual, { ...e, crossTerms: undefined }, settings, null, now, data(), 1000).blocked!, /待确认/);
});

const korea = parseEventInput({ path: 'A', name: 'KORU', exDate: e.exDate, leg1Symbol: 'KORUUSDT',
  leg2Symbol: 'EWYUSDT', hedgeRatio: 3, leg1DividendUsd: 8, crossTerms: e.crossTerms }, now);
const all = [...catalog, item('BINANCE', 'SLOW'), item('BINANCE', 'KORU'), item('GATE', 'EWY'), item('BYBIT', 'EWY')];

async function fixture(t: TestContext, start = now, initialNav = 40) {
  const dir = mkdtempSync(join(tmpdir(), 'div-cx-'));
  let clock = start;
  const store = openExDivStore(dir, () => clock);
  for (const seed of store.listEvents()) if (seed.id !== e.id) store.upsertEvent({ ...seed, enabled: false });
  store.upsertEvent(e);
  store.saveSettings(settings);
  const alerts: string[] = [], sent: Intent[] = [], orders: Order[] = [], positions: Record<string, string> = {};
  const ctrl = new AbortController();
  const hooks = { stale: false, before: () => {}, navS: initialNav, max: '10000', move: false, cap: null as string | null,
    lockBusy: false, leverageCalls: 0, leverage: '5',
    pair: dual.pair, shift: '', exitStep: '', maxB: '', highBid: false, partial: false, quotas: [] as number[], slow: false, observe: () => {} };
  const account = (): Account => ({ uid: '1001', at: clock, equity: '500000', initialMargin: '0', maintenanceMargin: '0',
    available: '400000', leverage: { GATE: '5', BINANCE: '5', OKX: '5' }, positions: { GATE: '0', BINANCE: positions.BINANCE_FUTURE_KORU_USDT ?? '0', OKX: '0' },
    positionsBySymbol: { ...positions }, leverageBySymbol: Object.fromEntries(all.map(c => [c.symbol, c.symbol === dual.pair.legA.symbol ? hooks.leverage : '5'])),
    assetPrices: { USDT: '1' }, assetCoins: ['USDT'], openOrders: [], risks: {}, openBlocked: null, positionVersion: 'pv' });
  const read = async () => {
    const gate = quote(hooks.pair.legA, clock), short = quote(hooks.pair.legB, clock);
    gate.rule!.maxLimit = hooks.max;
    short.rule!.maxLimit = hooks.maxB || hooks.max;
    if (hooks.exitStep) for (const q of [gate, short]) q.rule!.min = q.rule!.step = hooks.exitStep;
    if (sent.length && hooks.shift === 'mark') gate.mark = '52';
    if (sent.length && hooks.shift === 'step') short.rule!.step = '1';
    if (hooks.shift === 'early') short.rule!.step = '0.1';
    if (sent.length && hooks.shift === 'bid') Object.assign(short,
      { bid: '51', ask: '51.01', bids: [['51', '5000']], asks: [['51.01', '5000']] });
    if (hooks.move) Object.assign(gate, { indexPrice: '38', mark: '38', bid: '37.99', ask: '38.01',
      bids: [['37.99', '5000']], asks: [['38.01', '5000']] });
    if (hooks.highBid) Object.assign(short, { bid: '60', ask: '60.01', bids: [['60', '5000']], asks: [['60.01', '5000']] });
    short.capacity = hooks.cap;
    return { gate, short };
  };
  let desk!: ReturnType<typeof createCrossDesk>;
  const startService = () => openCrossEx({ dir, assertWriter() {}, now: () => clock, dividendDesk: () => desk,
    checkL205: input => { if (input.reserve && input.notionalUsd) hooks.quotas.push(input.notionalUsd); },
    pause: async ms => { clock += ms; }, holdLocks: async () => {
      if (hooks.lockBusy) throw Error('UID busy');
      return { release() {} };
    },
    market: { read, readPair: read, async readQuoteBySymbol(symbol, side) {
      if (hooks.slow && symbol.includes('SLOW')) { hooks.observe(); clock += 7000; }
      return quote({ venue: symbol.split('_')[0] as Venue, symbol, side }, clock);
    } },
    clientFactory: (_c, _f, guard) => ({
      async account() { return account(); }, async history() { return { orders: [], trades: [] }; },
      async place(intent) {
        hooks.before();
        guard?.();
        sent.push(intent);
        const id = String(sent.length);
        const symbol = intent.symbol!;
        const filled = hooks.partial ? '0.3' : intent.qty;
        positions[symbol] = (Number(positions[symbol] ?? 0) + (intent.side === 'BUY' ? 1 : -1) * Number(filled)).toFixed(2);
        orders.push({ ...intent, id, status: hooks.partial ? 'CANCELLED' : 'FILLED', filled, average: symbol.includes('SQQQ') ? '40' : hooks.highBid ? '60' : '54', terminal: true, at: clock });
        return id;
      },
      async lookup(i) { return orders.find(o => o.text === i.text) ?? null; },
      async cancel() {}, async proveMissing() {},
      async setLeverage() { guard?.(); hooks.leverageCalls++; throw Error('unknown result'); },
    }) });
  let cx = startService();
  t.after(() => { ctrl.abort(); cx.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  cx.catalog = async () => ({ items: all, updatedAt: clock, stale: hooks.stale, error: null, totalMatches: 9, totalCrossPerps: 9 });
  desk = createCrossDesk(store, () => cx, () => clock, (_, text) => alerts.push(text), async url => {
    const ticker = url.includes('SQQQ') ? 'SQQQ' : 'TQQQ';
    return new Response('Date,ProShares Name,Ticker,NAV,Prior NAV\n12/' + requiredNavDay(clock).slice(-2) +
      '/2026,Test,' + ticker + ',' + (ticker === 'SQQQ' ? hooks.navS : 54) + ',40');
  });
  const actor = 'session';
  await cx.command('setup', { requestId: 'setup', confirm: true, bindingVersion: cx.readonlyState().bindingVersion,
    credentials: { key: 'fake-0123456789', secret: 'fake-0123456789' } }, actor);
  const refresh = () => desk.refresh(ctrl.signal);
  await refresh();
  const body = { binding: cx.readonlyState().bindingVersion, revision: settings.revision, route: dual.key, balance: true,
    eventId: e.id, terms: autoEntryTerms(e) };
  const preview = () => desk.preview(body, actor);
  const submit = async () => cx.command('start', { previewId: (await preview()).previewId, mode: 'fok', requestId: 'order', confirm: true }, actor);
  const rule: ExDivAutoRule = { eventId: e.id, id: 'r', enabled: true, mode: 'live', entryTerms: autoEntryTerms(e),
    entryLeadMinutes: 4320, entryStopBeforeMinutes: 5, minNetYieldBp: 1, maxNegFundingBp: 50, sliceNotionalUsd: 1000,
    maxTotalNotionalUsd: 2000, exitAfterCutoffMinutes: 15, confirmUnverifiedExemption: false,
    lastAction: null, lastError: null, lastEvaluatedAt: null, updatedAt: clock };
  const authorize = () => store.upsertAutoRule({ ...rule, crossAuthorization: desk.authorize(e, { ...body, token: '' }) });
  function restart() {
    const catalog = cx.catalog;
    cx.close();
    cx = startService();
    cx.catalog = catalog;
  }
  return { get cx() { return cx; }, restart, store, dir, account, hooks, alerts, desk, preview, submit, body, sent, refresh, rule, authorize, advance(t: number) { clock = t; } };
}

test('真实账本桥接只认本会话，目录失效、设置变更及发单瞬间撤权阻断首腿', async t => {
  const h = await fixture(t);
  assert.equal(h.alerts.length, 1);
  const preview = await h.preview();
  assert.equal(preview.b, '18.34');
  await assert.rejects(h.cx.command('start', { requestId: 'wrong', previewId: preview.previewId, confirm: true, mode: 'fok' }, 'other'));
  h.hooks.stale = true;
  await h.refresh();
  assert.equal(h.desk.view().rows.length, 0);
  await assert.rejects(h.preview());
  h.hooks.stale = false;
  await h.refresh();
  await h.submit();
  h.hooks.before = () => h.store.saveSettings({ ...settings, revision: 2 });
  await h.cx.tick();
  assert.equal(h.sent.length, 0);
});

test('双 FOK 真实执行链使用净值股数，非授权旧规则不发，累计达到上限后只减退出', async t => {
  const h = await fixture(t);
  h.store.upsertAutoRule(h.rule);
  await h.refresh();
  assert.equal(h.cx.readonlyState().job, null);
  h.authorize();
  await h.refresh();
  assert.equal(h.cx.readonlyState().job?.status, 'running', h.store.getAutoRuleByEvent(e.id)?.lastError ?? '');
  await h.cx.tick();
  assert.equal(h.cx.readonlyState().job?.status, 'completed', h.cx.readonlyState().job?.message);
  assert.deepEqual(h.sent.map(i => i.qty), ['24.99', '18.34']);
  assert.equal(pairKey(h.cx.readonlyState().activePair!), pairKey(dual.pair));
  await h.refresh();
  await h.cx.tick();
  assert.equal(h.sent.length, 4, h.cx.readonlyState().job?.message);
  await h.refresh();
  assert.equal(h.cx.readonlyState().job?.status, 'completed');
  h.advance(e.cutoffUtcMs + 16 * 60000);
  await h.refresh();
  await h.cx.tick();
  assert.equal(h.sent.length, 6, h.store.getAutoRuleByEvent(e.id)?.lastError ?? h.cx.readonlyState().job?.message);
  assert(h.sent.slice(4).every(i => i.reduceOnly));
});

for (const settledFirst of [false, true]) {
  test('#283 已配对除息持仓到期只减，杠杆原号在退出' + (settledFirst ? '前' : '后') + '核实', async t => {
    const h = await fixture(t);
    h.authorize();
    await h.refresh();
    await h.cx.tick();
    const { symbol, venue } = dual.pair.legA;
    const original = h.cx.readonlyState();
    assert.equal(original.job?.status, 'completed');
    const mandate = original.dividendPosition!.dividendMandate!;
    const lock = 'cross-owner/' + mandate.token;
    await h.cx.command('leverage', { requestId: 'pending-lev', confirm: true, uid: h.account().uid, symbol, venue,
      leverage: '10', expectedLeverage: '5', expectedPosition: h.account().positionsBySymbol![symbol],
      positionVersion: h.account().positionVersion, revision: original.revision }, 'session');
    assert.equal(h.cx.readonlyState().pendingLeverage?.requestId, 'pending-lev');
    await h.refresh();
    assert.equal(h.cx.readonlyState().job?.id, original.job?.id, '未到期不得继续下一批开仓');
    assert.match(h.desk.view().liveBlock!, /杠杆/);
    h.advance(mandate.exitAt);
    h.hooks.lockBusy = true;
    h.restart();
    await h.cx.tick();
    await h.refresh();
    assert.equal(h.store.getMeta(lock), 'first-open');
    assert.equal(h.cx.readonlyState().job?.id, original.job?.id);
    assert.equal(h.cx.l205Claims().lockMissing, true);
    assert.match(h.store.getAutoRuleByEvent(e.id)!.lastError!, /账户锁/);
    h.hooks.lockBusy = false;
    if (settledFirst) h.hooks.leverage = '10';
    h.advance(mandate.exitAt + 4000);
    await h.cx.tick();
    assert.equal(h.cx.l205Claims().lockMissing, false);
    assert.equal(h.cx.readonlyState().pendingLeverage?.requestId, settledFirst ? undefined : 'pending-lev');
    const read = h.cx.readonlyState;
    for (const block of [{ ledgerBlocked: true }, { pendingId: 'unknown' }, { iocId: 'unknown' }, { inBatch: true }]) {
      h.cx.readonlyState = () => ({ ...read(), ...block });
      await h.refresh();
      assert.equal(h.store.getMeta(lock), 'first-open');
      assert.match(h.store.getAutoRuleByEvent(e.id)!.lastError!, /账本、批次或委托/);
    }
    h.cx.readonlyState = read;
    await h.refresh();
    const exit = h.cx.readonlyState().job!;
    assert.equal(exit.plan.action, 'close', h.store.getAutoRuleByEvent(e.id)?.lastError ?? '到期未交接退出');
    assert.equal(exit.plan.dividendMandate?.parentId, original.job!.id);
    assert.equal(h.store.getAutoRuleByEvent(e.id)?.lastError, null);
    assert.equal(h.store.getMeta(lock), original.job!.id + '-exit');
    await h.cx.command('control', { requestId: 'pause-exit', confirm: true, jobId: exit.id, action: 'pause' }, 'session');
    await h.refresh();
    await h.cx.tick();
    assert.equal(h.cx.readonlyState().job?.status, 'paused');
    assert.equal(h.sent.length, 2);
    await h.cx.command('control', { requestId: 'resume-exit', confirm: true, jobId: exit.id, action: 'resume',
      uid: h.account().uid, remaining: exit.plan.qty, mode: 'fok', revision: h.cx.readonlyState().revision }, 'session');
    await h.cx.tick();
    assert.equal(h.cx.readonlyState().job?.status, 'completed', h.cx.readonlyState().job?.message);
    assert.equal(h.cx.readonlyState().pendingLeverage?.requestId, settledFirst ? undefined : 'pending-lev');
    h.hooks.leverage = '10';
    h.restart();
    await h.cx.tick();
    await h.refresh();
    await h.refresh();
    assert.equal(h.cx.readonlyState().pendingLeverage, null);
    assert.equal(h.cx.readonlyState().job?.id, exit.id);
    assert.equal(h.hooks.leverageCalls, 1);
    assert.equal(h.sent.length, 4);
    assert(h.sent.slice(2).every(i => i.reduceOnly));
    assert.deepEqual(h.sent.slice(2).map(i => i.qty), h.sent.slice(0, 2).map(i => i.qty));
  });
}

test('跨日收盘只调第二腿，等待新净值且同日不重复', async t => {
  const h = await fixture(t, Date.parse('2026-12-21T23:00Z'));
  h.authorize();
  await h.refresh();
  await h.cx.tick();
  assert.equal(h.sent.length, 2, h.store.getAutoRuleByEvent(e.id)?.lastError ?? h.cx.readonlyState().job?.message);
  h.advance(Date.parse('2026-12-22T21:01Z'));
  await h.cx.tick();
  assert.equal(h.sent.length, 2);
  h.hooks.navS = 44;
  h.store.upsertAutoRule({ ...h.store.getAutoRuleByEvent(e.id)!, maxTotalNotionalUsd: 1000 });
  await h.refresh();
  h.advance(Date.parse('2026-12-22T21:02Z'));
  await h.cx.tick();
  assert.equal(h.sent.length, 3, JSON.stringify(h.cx.readonlyState().rebalance));
  assert.equal(h.sent[2]!.symbol, dual.pair.legB.symbol);
  h.advance(Date.parse('2026-12-22T21:03Z'));
  await h.cx.tick();
  assert.equal(h.sent.length, 3);
});

test('C 先退出不计分红，xyz 实时换市场或缺少原生身份时阻断', () => {
  const c = parseEventInput({ path: 'C', name: 'C', exDate: e.exDate, cutoffUtcMs: e.cutoffUtcMs - 3600000,
    leg1Symbol: 'xyz:EWY', leg2Symbol: 'EWYUSDT', hedgeRatio: 1, leg1DividendUsd: 1, binanceDividendUsd: 1 }, now);
  const r = matchRoutes(c, [item('HYPERLIQUID', 'EWY', 'xyz'), item('BINANCE', 'EWY')])[0]!;
  const d = { ...data(r), fx: { USDC: '1' } };
  const run = () => priceRoute(r, c, settings, null, now, d, 1000);
  assert.throws(run, /分市场/);
  d.market.gate.bookSpec = { at: now, value: '1', native: 'para:EWY' };
  assert.throws(run, /分市场/);
  d.market.gate.bookSpec.native = 'xyz:EWY';
  assert.equal(run().grossUsd, 0);
  assert.match(run().blocked!, /早于/);
});

test('A 走指数而非标记，Bybit 对冲、持久化配比、1% 漂移和单批保护价', () => {
  const input = { path: 'A', name: 'KORU', exDate: e.exDate, leg1Symbol: 'KORUUSDT',
    leg2Symbol: 'EWYUSDT', hedgeRatio: 3, leg1DividendUsd: 8, crossTerms: e.crossTerms };
  const a = parseEventInput(input, now);
  assert.throws(() => parseEventInput({ ...input, hedgeRatio: 1.123456789 }, now), /8 位/);
  const r = matchRoutes(a, [item('BINANCE', 'KORU'), item('BYBIT', 'EWY')])[0]!;
  const d = data(r);
  d.market.gate.indexPrice = '56.7';
  const p = priceRoute(r, a, settings, null, now, d, 1000);
  assert.equal(Number(p.indexQtyRatio), 3.15);
  assert.equal(p.blocked, null);
  assert.match(priceRoute(r, a, settings, null, now, d, 1000, p.a.shares, '3').blocked!, /偏离/);
  const g = routes.find(x => x.kind === 'collect')!;
  const gd = data(g);
  const gp = priceRoute(g, e, settings, null, now, gd, 1000);
  assert(Number(gp.a.shares) * 40.15 <= 1000);
  assert.match(priceRoute(g, e, settings, null, now, gd, 1000, '24.99').blocked!, /额度/);
});

test('累计退出超过双腿上限时按实时最大可减股数分批并归零', async t => {
  const h = await fixture(t);
  h.hooks.max = '30';
  h.authorize();
  for (let i = 0; i < 2; i++) { await h.refresh(); await h.cx.tick(); }
  assert.equal(h.sent.length, 4);
  h.advance(e.cutoffUtcMs + 16 * 60000);
  await h.refresh();
  await h.cx.tick();
  assert.equal(h.sent[4]?.qty, '30');
  h.advance(e.cutoffUtcMs + 17 * 60000);
  await h.cx.tick();
  assert.equal(h.sent.length, 8, h.cx.readonlyState().job?.message);
  assert(h.sent.slice(4).every(i => i.reduceOnly && Number(i.qty) <= 30));
  assert.equal(h.cx.readonlyState().dividendPosition, undefined);
});

test('手动确认后盘口下移不可放宽卖出限价，首腿为零', async t => {
  const h = await fixture(t);
  await h.submit();
  assert(h.cx.readonlyState().job?.plan.dividendMandate?.confirmed?.limitA);
  h.hooks.move = true;
  await h.cx.tick();
  assert.equal(h.sent.length, 0);
  assert.equal(h.cx.readonlyState().job?.status, 'paused');
});

test('首腿已成后急停阻止第二腿增仓并保留核对状态', async t => {
  const h = await fixture(t);
  await h.submit();
  h.hooks.before = () => { if (h.sent.length) h.cx.preemptInFlight(); };
  await h.cx.tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.cx.readonlyState().job?.status, 'review');
  assert(h.cx.readonlyState().dividendPosition);
});

test('配平可按原配置关闭，不能通过通用调仓覆盖净值目标', async t => {
  const h = await fixture(t);
  await h.submit();
  await assert.rejects(h.cx.command('rebalance-config', { requestId: 'alter', confirm: true,
    config: { enabled: true, tierGuard: 'trim_anchor', slippageBps: 300 } }, 'session'), /净值/);
  await h.cx.tick();
  const prior = h.cx.readonlyState().rebalance!.config;
  assert(prior.enabled);
  assert.equal(prior.minDeltaUsd, 10);
  await assert.rejects(h.cx.rebalancePreview({ pair: dual.pair }, 'session'), /净值/);
  await h.cx.command('rebalance-config', { config: { ...prior, enabled: false }, requestId: 'off', confirm: true }, 'session');
  assert.equal(h.cx.readonlyState().rebalance!.config.enabled, false);
});

test('NAV 增空按最坏成交额封顶并预留配额，部分成交不可占用当日完成标记', async t => {
  const h = await fixture(t, Date.parse('2026-12-21T23:00Z'));
  h.rule.maxTotalNotionalUsd = 1000;
  h.authorize(); await h.refresh(); await h.cx.tick();
  h.advance(Date.parse('2026-12-22T21:03Z'));
  Object.assign(h.hooks, { highBid: true, navS: 44, partial: true, cap: '54' });
  await h.refresh(); await h.cx.tick();
  assert.equal(h.sent[2]?.qty, '0.9', h.cx.readonlyState().rebalance?.lastResult?.message);
  assert.equal(h.hooks.quotas.at(-1), 54);
  assert.equal(h.cx.readonlyState().rebalance?.lastResult?.status, 'partial', JSON.stringify(h.cx.readonlyState().rebalance?.pending));
  assert.equal(h.cx.readonlyState().rebalance?.lastAutoNyDate, null);
  Object.assign(h.hooks, { highBid: false, partial: false, cap: null });
  h.advance(Date.parse('2026-12-22T21:05Z'));
  await h.cx.tick();
  assert.equal(h.cx.readonlyState().rebalance?.lastAutoNyDate, nav.day);
});

test('普通部分平仓保留除息归属，阻止混仓，原自动退出只减剩余实仓', async t => {
  const h = await fixture(t);
  h.authorize(); await h.refresh(); await h.cx.tick();
  const start = async (action: 'open' | 'close') => {
    const p = await h.cx.preview({ action, mode: 'fok', short: 'BINANCE', pair: dual.pair, qty: '1', slice: '1',
      capital: '0', intervalSec: 1, gateLeverage: '5', shortLeverage: '5', feeBps: '5', dividend: '0',
      spreadBps: '-10000', slippageBps: '35' }, 'session');
    return h.cx.command('start', { requestId: action, confirm: true, mode: 'fok', previewId: p.previewId }, 'session');
  };
  await start('close'); await h.cx.tick();
  assert.equal(h.desk.view().job?.eventId, e.id);
  assert.equal(Number(h.desk.view().job?.a), -23.99);
  await assert.rejects(start('open'), /混合开仓/);
  h.advance(e.cutoffUtcMs + 16 * 60000);
  await h.refresh(); await h.cx.tick();
  assert.equal(h.sent[4]?.qty, '23.99');
  assert(h.sent.slice(4).every(i => i.reduceOnly));
  assert.equal(h.cx.readonlyState().dividendPosition, undefined);
});

test('旧规则确认不能替其他专户或手动单豁免，九位旧比例和远期慢源不阻断近期提醒', async t => {
  const h = await fixture(t);
  h.store.saveSettings({ ...settings, exemptSymbols: [] });
  h.store.upsertAutoRule({ ...h.rule, confirmUnverifiedExemption: true });
  await assert.rejects(h.preview(), /豁免/);
  h.store.saveSettings(settings);
  h.store.upsertEvent({ ...e, id: 'bad-legacy', path: 'A', leg2: { ...e.leg2, notionalRatio: 1.123456789 } });
  h.store.upsertEvent(korea);
  h.store.upsertEvent({ ...e, id: 'slow-hedge', path: 'A', cutoffUtcMs: e.cutoffUtcMs + 86400000,
    leg2: { ...e.leg2, symbol: 'SLOWUSDT' } });
  h.alerts.length = 0;
  h.hooks.slow = true;
  let timely = false;
  h.hooks.observe = () => { timely = h.alerts.length === 2 && h.alerts.some(s => s.includes('KORU')); };
  await h.refresh();
  assert(timely);
  assert(h.desk.view().rows.some(r => r.eventId === e.id));
});

test('飞书交接失败后原号换入最新达标组合，过期文本不随后台重放', async t => {
  const { store } = await fixture(t);
  const pending = { category: 'exdiv-arb-progress' as const, key: 'cx-opp:test:1', extraKeys: [], opportunityGated: true,
    deliveryKey: 'original', text: '旧组合', createdAt: now, expiresAt: now + 5000 };
  store.stagePendingAlertHandoff(pending);
  const result = store.stagePendingAlertHandoff({ ...pending, text: '最新组合', deliveryKey: 'new', createdAt: now + 6000, expiresAt: now + 11000 });
  assert.equal(result.record.text, '最新组合');
  assert.equal(result.record.deliveryKey, 'original');
  assert.deepEqual(store.listPendingAlertHandoffs(), [result.record]);
  store.acknowledgeAlertHandoff(result.record.deliveryKey, [pending.key], now + 6001);
  assert(store.wasAlertSentRecently(pending.key, 14400000, now + 6002));
  assert.equal(store.listPendingAlertHandoffs().length, 0);
});

test('已停止的分批自动退出在刷新和后续时钟推进后均不重启', async t => {
  const h = await fixture(t);
  h.hooks.max = '30';
  h.authorize();
  for (let i = 0; i < 2; i++) { await h.refresh(); await h.cx.tick(); }
  h.advance(e.cutoffUtcMs + 16 * 60000);
  await h.refresh(); await h.cx.tick();
  const job = h.cx.readonlyState().job!;
  assert.equal(job.done, '30');
  await h.cx.command('control', { confirm: true, requestId: 'stop', jobId: job.id, action: 'stop' }, 'session');
  h.advance(e.cutoffUtcMs + 17 * 60000);
  await h.refresh(); await h.cx.tick();
  assert.equal(h.cx.readonlyState().job?.id, job.id);
  assert.equal(h.cx.readonlyState().job?.status, 'stopped');
  assert.equal(h.sent.length, 6);

  const p = await h.cx.preview({ action: 'close', mode: 'fok', short: 'BINANCE', pair: dual.pair, qty: '1', slice: '1',
    capital: '0', intervalSec: 1, gateLeverage: '5', shortLeverage: '5', feeBps: '5', dividend: '0',
    spreadBps: '-10000', slippageBps: '35' }, 'session');
  const manual = await h.cx.command('start', { requestId: 'manual', confirm: true, mode: 'fok', previewId: p.previewId }, 'session');
  await h.cx.tick();
  assert.equal(h.sent.length, 8);
  assert.equal(h.cx.readonlyState().job?.status, 'completed');
  assert.equal(Number(h.desk.view().job?.a), -18.98);
  const at = e.cutoffUtcMs + 18 * 60000;
  h.advance(at);
  const reopened = openExDivStore(h.dir, () => at);
  try {
    const desk = createCrossDesk(reopened, () => h.cx, () => at, () => {}, async () => { throw Error('离线'); });
    await desk.refresh(new AbortController().signal); await h.cx.tick();
    assert.equal(h.cx.readonlyState().job?.id, manual.jobId);
    assert.equal(h.sent.length, 8);
  } finally { reopened.close(); }
});

for (const shift of ['mark', 'step']) {
  test('除息 A 首腿成交后不能按标记重写指数股数或按新步长缩量 ' + shift, async t => {
    const h = await fixture(t);
    h.store.upsertEvent(korea);
    await h.refresh();
    const route = matchRoutes(korea, all).find(x => x.pair.legB.venue === (shift === 'mark' ? 'GATE' : 'BYBIT'))!;
    Object.assign(h.hooks, { pair: route.pair, shift });
    Object.assign(h.body, { route: route.key, eventId: korea.id, terms: autoEntryTerms(korea), balance: false });
    await h.submit();
    await h.cx.tick();
    const job = h.cx.readonlyState().job!;
    assert.equal(h.sent.length, 1, job.message);
    assert.equal(job.status, 'review');
    assert.match(job.message, shift === 'mark' ? /指数配比/ : /对冲数量/);
  });
}

for (const equal of [true, false]) {
  test('自动退出按实际整数股分配并核清末批 ' + (equal ? '3:3' : '3:2'), async t => {
    const h = await fixture(t, now, 36.5);
    if (equal) {
      const collect = routes.find(r => r.kind === 'collect')!;
      h.hooks.pair = collect.pair;
      Object.assign(h.body, { route: collect.key, balance: false });
    }
    h.rule.maxTotalNotionalUsd = h.rule.sliceNotionalUsd = equal ? 120.46 : 120.04;
    h.authorize();
    await h.refresh(); await h.cx.tick();
    assert.deepEqual(h.sent.map(o => o.qty), ['3', equal ? '3' : '2'], h.store.getAutoRuleByEvent(e.id)?.lastError ?? '');
    Object.assign(h.hooks, { exitStep: '1', max: equal ? '1' : '2', maxB: '1' });
    for (let i = 0; i < (equal ? 3 : 2); i++) {
      h.advance(e.cutoffUtcMs + (16 + i) * 60000);
      await h.refresh(); await h.cx.tick();
    }
    assert.deepEqual(h.sent.slice(2).map(o => o.qty), equal ? ['1', '1', '1', '1', '1', '1'] : ['2', '1', '1', '1'],
      h.store.getAutoRuleByEvent(e.id)?.lastError ?? h.cx.readonlyState().job?.message);
    assert(h.sent.slice(2).every(o => o.reduceOnly));
    assert.equal(h.cx.readonlyState().dividendPosition, undefined);
  });
}

test('飞书入队后写冷却失败，后台清理不重放，下一次达标仍用同号', async t => {
  const h = await fixture(t);
  let clock = now;
  const calls: string[] = [];
  const hlClient = createHlXyzClient({ fetchImpl: async () => { throw Error('禁止原生请求'); } });
  const engine = createExDivEngine({ store: h.store, crossEx: () => h.cx, now: () => clock, hlClient,
    accounts: createExDivAccounts({ dataDir: h.dir, hlClient }), feed: createExDivMarketFeed(),
    notifyOnce: key => { calls.push(key); }, fetchImpl: async url => new Response(
      'Date,ProShares Name,Ticker,NAV,Prior NAV\n12/22/2026,Test,' + (url.includes('SQQQ') ? 'SQQQ,40' : 'TQQQ,54') + ',40') });
  const acknowledge = h.store.acknowledgeAlertHandoff;
  h.store.acknowledgeAlertHandoff = () => { throw Error('写冷却失败'); };
  const refresh = () => engine.cross!.refresh(new AbortController().signal);
  await refresh();
  assert.equal(calls.length, 1);
  h.store.acknowledgeAlertHandoff = acknowledge;
  h.store.saveSettings({ ...settings, alertMinNetYieldBp: 10000 });
  engine.evaluateOpportunityAlerts();
  await refresh();
  clock += 7000; h.advance(clock);
  engine.evaluateOpportunityAlerts();
  assert.equal(calls.length, 1);
  assert.equal(h.store.listPendingAlertHandoffs()[0]?.deliveryKey, calls[0]);
  h.store.saveSettings(settings);
  await refresh(); await refresh();
  assert.deepEqual(calls, [calls[0], calls[0]]);
  assert.equal(h.store.listPendingAlertHandoffs().length, 0);
});

test('首腿后第二腿跌出已确认保护价不追价、不重新派发', async t => {
  const h = await fixture(t);
  h.hooks.shift = 'bid';
  await h.submit(); await h.cx.tick(); await h.refresh(); await h.cx.tick();
  assert.equal(h.sent.length, 1, h.cx.readonlyState().job?.message);
  assert.equal(h.cx.readonlyState().job?.status, 'review');
});

test('仅绑定本专户的自动规则可凭自身豁免确认触发提醒，手动单仍须单独核实', async t => {
  const h = await fixture(t);
  h.store.saveSettings({ ...settings, exemptSymbols: [] });
  h.alerts.length = 0;
  h.rule.confirmUnverifiedExemption = true;
  h.authorize();
  await assert.rejects(h.preview(), /豁免/);
  await h.refresh();
  assert.equal(h.alerts.length, 1);
  assert.equal(h.cx.readonlyState().job?.status, 'running', h.store.getAutoRuleByEvent(e.id)?.lastError ?? '');
});

test('退出写锁后 CrossEx 回执未知，后续刷新不得再申请或下单', async t => {
  const h = await fixture(t);
  h.authorize(); await h.refresh(); await h.cx.tick();
  const auth = h.store.getAutoRuleByEvent(e.id)!.crossAuthorization!;
  let attempts = 0;
  h.cx.command = async () => { attempts++; throw Error('回执未知'); };
  h.advance(e.cutoffUtcMs + 16 * 60000);
  await h.refresh(); await h.refresh(); await h.cx.tick();
  assert.match(h.store.getMeta('cross-owner/' + auth.token)!, /-exit$/);
  assert.equal(attempts, 1);
  assert.equal(h.sent.length, 2);
});

test('两个已授权的同类 4320 分钟窗口分别取价，远期慢源不拖延近期入场', async t => {
  const h = await fixture(t);
  h.store.upsertEvent({ ...e, enabled: false });
  const far = { ...korea, id: 'far', cutoffUtcMs: korea.cutoffUtcMs + 86400000,
    leg2: { ...korea.leg2, symbol: 'SLOWUSDT' } };
  h.store.upsertEvent(far); h.store.upsertEvent(korea);
  await h.refresh();
  for (const event of [far, korea]) {
    const route = matchRoutes(event, all)[0]!;
    h.hooks.pair = route.pair;
    h.store.upsertAutoRule({ ...h.rule, id: event.id, eventId: event.id, entryTerms: autoEntryTerms(event),
      crossAuthorization: h.desk.authorize(event, { ...h.body, token: '', route: route.key, balance: false }) });
  }
  h.alerts.length = 0;
  let observed = false;
  h.hooks.slow = true;
  h.hooks.observe = () => {
    observed = h.alerts.some(a => a.includes('EWY')) &&
      h.cx.readonlyState().job?.plan.dividendMandate?.eventId === korea.id;
  };
  await h.refresh();
  assert(observed, h.store.getAutoRuleByEvent(korea.id)?.lastError ?? '');
  assert.equal(h.alerts.length, 1);
  assert(h.desk.view().rows.filter(r => r.eventId === far.id).every(r => r.reason));
});

test('报价中途取消不得提醒或提交自动任务', async t => {
  const h = await fixture(t);
  h.authorize(); h.alerts.length = 0;
  const abort = new AbortController();
  const quoteByLeg = h.cx.dividendQuote;
  h.cx.dividendQuote = leg => { abort.abort(); return quoteByLeg(leg); };
  await h.desk.refresh(abort.signal);
  assert.equal(h.cx.readonlyState().job, null);
  assert.equal(h.alerts.length, 0);
});

test('预览后第二腿步长调粗导致股数减少，首腿也不得发出', async t => {
  const h = await fixture(t);
  await h.submit();
  const state = h.cx.readonlyState();
  assert.equal(state.job?.plan.dividendMandate?.confirmed?.qtyB, '18.34');
  h.hooks.shift = 'early';
  await h.cx.tick();
  assert.equal(h.sent.length, 0);
  assert.equal(h.cx.readonlyState().job?.status, 'paused');
});

test('即便旧配置选择减锚腿，净值配平在零容量和不足起订量时也不动 A', async t => {
  const h = await fixture(t);
  await h.submit(); await h.cx.tick();
  const state = h.cx.readonlyState();
  for (const capacity of ['0', '11']) {
    const d = data();
    d.market.short.capacity = capacity;
    d.market.short.rule!.min = '1';
    const metrics = computeRebalanceMetrics({ pair: { ...dual.pair, navQtyRatio: '0.95' }, owned: state.owned,
      ownedBySymbol: state.ownedBySymbol, account: h.account(), market: d.market, now,
      config: { ...state.rebalance!.config, tierGuard: 'trim_anchor' } });
    assert(metrics.cappedByRisk, metrics.blockedReason ?? '');
    assert.equal(metrics.action, 'none');
    assert.notEqual(metrics.targetLeg, 'legA');
  }
});

test('串行 C 事件逐笔校验专户汇率，跨过 6 秒后续取，旧汇率不能触发', async t => {
  const h = await fixture(t);
  h.store.upsertEvent({ ...e, enabled: false });
  const items: CatalogItem[] = [];
  for (const base of ['EWY', 'EWT']) {
    const event = parseEventInput({ path: 'C', name: base, exDate: e.exDate,
      leg1Symbol: 'xyz:' + base, leg2Symbol: base + 'USDT', hedgeRatio: 1, leg1DividendUsd: 2, binanceDividendUsd: 2 }, now);
    h.store.upsertEvent(event);
    items.push(item('HYPERLIQUID', base, 'xyz'), item('BINANCE', base));
  }
  let at = now, stale = false;
  h.cx.catalog = async () => ({ items, updatedAt: at, stale: false, error: null, totalMatches: 4, totalCrossPerps: 4 });
  const seen = new Set<string>();
  h.cx.dividendQuote = async leg => {
    const base = leg.symbol.split('_')[2]!;
    if (!seen.has(base)) { at += 3100; h.advance(at); seen.add(base); }
    const q = quote(leg, at);
    if (leg.venue === 'HYPERLIQUID') {
      q.quoteCoin = 'USDC';
      q.bookSpec = { at, value: '1', native: 'xyz:' + base };
    }
    return q;
  };
  h.cx.dividendFx = async () => ({ at: stale ? at - 6000 : at, binding: h.body.binding, assetPrices: { USDC: '1' } });
  h.alerts.length = 0;
  await h.refresh();
  assert.equal(h.alerts.length, 2, JSON.stringify(h.desk.view().rows.map(r => r.reason)));
  assert(h.alerts.some(x => x.includes('EWY')) && h.alerts.some(x => x.includes('EWT')));
  stale = true;
  seen.clear();
  await h.refresh();
  assert.equal(h.alerts.length, 2);
  assert(h.desk.view().rows.every(r => r.reason?.includes('汇率')));
});

test('收盘净值的两个在途请求都响应服务停止，取消后不入队和下单', async t => {
  const h = await fixture(t);
  h.authorize();
  const stop = new AbortController();
  const signals: AbortSignal[] = [];
  const desk = createCrossDesk(h.store, () => h.cx, () => now, () => assert.fail('不应交接提醒'),
    async (_, init) => {
      const signal = init?.signal;
      if (!signal) throw Error('未传中止信号');
      signals.push(signal);
      return new Promise<Response>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
  const refreshing = desk.refresh(stop.signal);
  assert.equal(signals.length, 2);
  assert(signals.every(s => !s.aborted));
  stop.abort();
  assert(signals.every(s => s.aborted && s.reason === stop.signal.reason));
  await refreshing;
  assert.equal(h.cx.readonlyState().job, null);
  assert.equal(desk.view().nav, null);
});
