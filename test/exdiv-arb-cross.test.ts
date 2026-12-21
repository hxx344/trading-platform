import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSeedEvents, autoEntryTerms } from '../src/exdiv-arb/calendar.ts';
import { openExDivStore, defaultExDivSettings } from '../src/exdiv-arb/store.ts';
import { matchRoutes, navTarget, priceRoute, requiredNavDay } from '../src/exdiv-arb/cross-pricing.ts';
import { createCrossDesk, parseNav } from '../src/exdiv-arb/cross-desk.ts';
import type { ExDivAutoRule } from '../src/exdiv-arb/types.ts';
import type { CatalogItem, LegSpec, Order, Venue, Account, Intent } from '../src/crossex/types.ts';
import type { Quote } from '../src/crossex/market.ts';
import { openCrossEx } from '../src/crossex/service.ts';
import { parsePairConfig, pairKey, DEFAULT_REBALANCE_CONFIG } from '../src/crossex/pair.ts';
import { closeWindow } from '../src/crossex/rebalance.ts';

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

async function fixture(t: TestContext, start = now) {
  const dir = mkdtempSync(join(tmpdir(), 'div-cx-'));
  let clock = start;
  const store = openExDivStore(dir, () => clock);
  for (const seed of store.listEvents()) if (seed.id !== e.id) store.upsertEvent({ ...seed, enabled: false });
  store.upsertEvent(e);
  store.saveSettings(settings);
  const alerts: string[] = [], sent: Intent[] = [], orders: Order[] = [], positions: Record<string, string> = {};
  const ctrl = new AbortController();
  const hooks = { stale: false, before: () => {}, navS: 40 };
  const account = (): Account => ({ uid: '1001', at: clock, equity: '500000', initialMargin: '0', maintenanceMargin: '0',
    available: '400000', leverage: { GATE: '5', BINANCE: '5', OKX: '5' }, positions: { GATE: '0', BINANCE: '0', OKX: '0' },
    positionsBySymbol: { ...positions }, leverageBySymbol: Object.fromEntries(catalog.map(c => [c.symbol, '5'])),
    assetPrices: { USDT: '1' }, assetCoins: ['USDT'], openOrders: [], risks: {}, openBlocked: null, positionVersion: 'pv' });
  const read = async () => ({ gate: quote(dual.pair.legA, clock), short: quote(dual.pair.legB, clock) });
  let desk!: ReturnType<typeof createCrossDesk>;
  const cx = openCrossEx({ dir, assertWriter() {}, now: () => clock, dividendDesk: () => desk,
    pause: async ms => { clock += ms; }, holdLocks: async () => ({ release() {} }),
    market: { read, readPair: read, async readQuoteBySymbol(symbol, side) {
      return quote({ venue: catalog.find(c => c.symbol === symbol)!.venue, symbol, side }, clock);
    } },
    clientFactory: (_c, _f, guard) => ({
      async account() { return account(); }, async history() { return { orders: [], trades: [] }; },
      async place(intent) {
        hooks.before();
        guard?.();
        sent.push(intent);
        const id = String(sent.length);
        const symbol = intent.symbol!;
        positions[symbol] = (Number(positions[symbol] ?? 0) + (intent.side === 'BUY' ? 1 : -1) * Number(intent.qty)).toFixed(2);
        orders.push({ ...intent, id, status: 'FILLED', filled: intent.qty, average: symbol.includes('SQQQ') ? '40' : '54', terminal: true, at: clock });
        return id;
      },
      async lookup(i) { return orders.find(o => o.text === i.text) ?? null; },
      async cancel() {}, async proveMissing() {}, async setLeverage() {},
    }) });
  t.after(() => { ctrl.abort(); cx.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  cx.catalog = async () => ({ items: catalog, updatedAt: clock, stale: hooks.stale, error: null, totalMatches: 9, totalCrossPerps: 9 });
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
  return { cx, store, hooks, alerts, desk, preview, submit, body, sent, refresh, rule, authorize, advance(t: number) { clock = t; } };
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
