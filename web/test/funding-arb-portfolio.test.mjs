import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarizeCycle } from '../../src/asset/positions-cycle.ts';
import { compareHolding, ledgerHoldings } from '../../src/funding-arb/portfolio.ts';
import { allocateFunding } from '../../src/funding-arb/portfolio-allocation.ts';
import { fundingDraftFor, nativeFundingView, stageFundingDraft } from '../src/funding-arb/funding-arb-portfolio.ts';
import { peekFundingDraft, releaseFundingDraft } from '../src/funding-arb/funding-arb-portfolio-draft.ts';
import { checkNativePreview, makeNativeTicket, nativeFundingSummary } from '../src/native-spread/native-spread-form.ts';

const now = 1_800_000_000_000;
const stamp = t => new Date(t).toISOString();
const closeTo = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, `${a} should equal ${b}`);
function ledger(venue, offset = 0) {
  const okx = venue === 'okx', quantity = okx ? '100' : '1', since = now - 86_400_000 + offset;
  const symbol = okx ? 'BTC-USDT-SWAP' : 'BTCUSDT';
  const cycle = summarizeCycle({
    current: (okx ? '-' : '') + quantity, currency: 'USDT', complete: true, fundingAttributable: true, since,
    updatedAt: stamp(now - 2000), notes: [], openingFraction: null,
    fills: [{ id: 'fill1', quantity, time: since, side: okx ? 'sell' : 'buy', fee: '-0.05', feeCurrency: 'USDT',
      price: okx ? '101' : '100', realizedPnl: '0' }],
    cash: [{ id: 'receipt1', time: now - 3_600_000, kind: 'funding', amount: okx ? '1' : '-0.2', currency: 'USDT' }],
  });
  const position = { instrumentId: symbol, symbol, side: okx ? 'short' : 'long', quantity, quantityUnit: okx ? '张（BTC/张）' : 'BTC',
    contractSize: okx ? '0.01' : '1', sourceUpdatedAt: stamp(since), entryPrice: okx ? '101' : '100', markPrice: '100',
    liquidationPrice: okx ? '110' : '70', unrealizedPnl: okx ? '1' : '0', priceCurrency: 'USDT', pnlCurrency: 'USDT', cycle };
  return { generatedAt: stamp(now), exchanges: [{ id: venue, name: venue, accounts: [{ id: venue + '-1', name: 'account', configured: true,
    scopes: [{ id: okx ? 'SWAP' : 'um', fetchedAt: stamp(now), status: 'live', positions: [position] }] }] }] };
}
const asset = view => view.exchanges[0].accounts[0].scopes[0].positions[0];
const unconfigured = { generatedAt: stamp(now), exchanges: [{ id: 'bybit', accounts: [] }] };
const three = (a, b, when = now) => ledgerHoldings([a, unconfigured, b], when);

test('三所都已响应且所有已配置账户状态完整才能证明双腿唯一', () => {
  const a = ledger('binance'), b = ledger('okx');
  assert.equal(ledgerHoldings([a, b], now).holdings.length, 0);
  assert.equal(ledgerHoldings([a, null, b], now).holdings.length, 0);
  assert.equal(ledgerHoldings([a, { ...unconfigured, exchanges: [] }, b], now).holdings.length, 0);
  const peer = { ...unconfigured, exchanges: [{ id: 'bybit', accounts: [{ configured: true, scopes: [] }] }] };
  const account = peer.exchanges[0].accounts[0];
  assert.equal(ledgerHoldings([a, peer, b], now).holdings.length, 0);
  account.configured = false;
  assert.equal(ledgerHoldings([a, peer, b], now).holdings.length, 1);
  account.configured = true;
  const ok = { id: 'linear-usdt', status: 'live', fetchedAt: stamp(now), positions: [] };
  account.scopes = [ok];
  assert.equal(ledgerHoldings([a, peer, b], now).holdings.length, 1);
  for (const patch of [{ status: 'stale' }, { status: 'error' }, { status: 'loading' }, { fetchedAt: stamp(now - 91_000) }, { id: 'option' }]) {
    account.scopes = [{ ...ok, ...patch }];
    assert.equal(ledgerHoldings([a, peer, b], now).holdings.length, 0);
  }
  account.scopes = [{ ...ok, positions: [{ ...asset(a), contractSize: null }] }];
  assert.equal(ledgerHoldings([a, peer, b], now).holdings.length, 0);
  a.exchanges[0].accounts.push({ configured: true, scopes: [{ ...ok, id: 'um', status: 'error' }] });
  assert.equal(three(a, b).holdings.length, 0);
});

test('实收按成交周期对齐 OKX 张数和 Binance 基础币，排除时间、数量、账户和计价歧义', () => {
  const a = ledger('binance'), b = ledger('okx', 1000);
  const report = three(a, b);
  assert.equal(report.holdings.length, 1);
  const h = report.holdings[0];
  assert.equal(h.quantity, '1');
  assert.equal(h.cash.funding, 0.8);
  assert.equal(h.cash.fees, -0.1);
  closeTo(h.liquidationDistance, 10);
  asset(a).liquidationPrice = null;
  assert.equal(three(a, b).holdings[0].liquidationDistance, 10);
  assert.equal(three(a, ledger('okx', 61_000)).holdings[0].cash, null);
  const multiple = ledger('okx');
  multiple.exchanges[0].accounts.push({ ...b.exchanges[0].accounts[0], id: 'okx-account-2' });
  assert.equal(three(a, multiple).holdings.length, 0);
  for (const patch of [{ quantity: '100.00000000000000001' }, { quantityUnit: '张（USD/张）' },
    { contractSize: null }, { pnlCurrency: 'USDC' }, { instrumentId: 'BTC-USDT-240301' }]) {
    const changed = ledger('okx');
    Object.assign(asset(changed), patch);
    assert.equal(three(a, changed).holdings.length, 0);
  }
  assert.equal(three(a, b, now + 90_001).holdings.length, 0);
});

test('本轮摘要缺项、过期、缓存为旧仓或证据被截断时保留浮盈亏，不伪造净额', () => {
  for (const change of [p => { p.cycle.fees = null; }, p => { p.cycle.funding = null; },
    p => { p.cycle.status = 'partial'; }, p => { p.cycle.evidence.truncated = true; },
    p => { p.cycle.evidence.rows[0].quantity = '99'; }, p => { p.cycle.currency = 'USDC'; },
    p => { p.cycle.updatedAt = stamp(now - 320_000); }, p => { p.sourceUpdatedAt = stamp(now); },
    p => { p.cycle.evidence.rows[1].time = p.cycle.since; }]) {
    const b = ledger('okx');
    change(asset(b));
    const h = three(ledger('binance'), b).holdings[0];
    assert.equal(h.cash, null);
    assert.equal(h.floating, 1);
    assert.equal(compareHolding(h, market(), now, 0).exitNet, null);
  }
});

function market() {
  const quote = { quoteCurrency: 'USDT', marketStatus: 'open', bidAskAt: now, fundingAt: now, intervalHours: 8,
    nextFundingAt: now + 3600_000, takerFeeBps: 5, bid: 99.9, ask: 100.1 };
  return { assetKey: 'crypto:BTC', capturedAt: now, legs: [
    { ...quote, venue: 'binance', contractSymbol: 'BTCUSDT', rate: 0.001 },
    { ...quote, venue: 'okx', contractSymbol: 'BTC-USDT-SWAP', rate: 0.002, intervalHours: 4 },
    { ...quote, venue: 'bybit', contractSymbol: 'BTCUSDT', rate: -0.003 },
  ] };
}
test('平仓按实际多卖空买与手续费计价，续持按真实结算次数，换腿仅扣新增往返交易', () => {
  const h = three(ledger('binance'), ledger('okx')).holdings[0];
  const view = market(), result = compareHolding(h, view, now, 0);
  closeTo(result.exitCost, 0.3);
  closeTo(result.exitNet, 1.4);
  closeTo(result.holdExtra, 2.7);
  assert.equal(result.replacement.side, 'long');
  closeTo(result.replacement.cost, 0.3);
  closeTo(result.replacement.extra, 3.3);
  view.legs[2].quoteCurrency = 'USDC';
  assert.equal(compareHolding(h, view, now, 0).replacement, null);
  view.legs[0].nextFundingAt = now;
  assert.equal(compareHolding(h, view, now, 0).holdExtra, null);
  assert.equal(compareHolding(h, view, now, 0).exitNet, null);
  view.legs[1].bidAskAt = now - 5001;
  assert.equal(compareHolding(h, view, now, 0).exitNet, null);
});

test('07:59 的实收可展示历史，08:01 时缺 08:00 结算不能算立即平仓净额', () => {
  const h = three(ledger('binance'), ledger('okx')).holdings[0];
  const last = Date.UTC(2026, 11, 17, 8), when = last + 60_000;
  h.cash.at = last - 60_000;
  const detail = market();
  detail.capturedAt = when;
  for (const leg of detail.legs) Object.assign(leg, {
    bidAskAt: when, fundingAt: when, nextFundingAt: last + leg.intervalHours * 3_600_000,
  });
  const before = compareHolding(h, detail, when, 0);
  assert.equal(before.exitNet, null);
  assert.match(before.warning, /实收尚未覆盖最近结算/);
  closeTo(before.holdExtra, 2.7);
  assert.equal(h.cash.funding, 0.8);
  h.cash.at = last;
  closeTo(compareHolding(h, detail, when, 0).exitNet, 1.4);
  detail.legs[1].fundingAt = last - 1;
  assert.equal(compareHolding(h, detail, when, 0).exitNet, null);
  assert.equal(compareHolding(h, detail, when, 0).holdExtra, null);
});

const params = { notional: 1000, holdingHours: 72, bufferPct: 20, leverage: 2, slippageBps: 2 };
const row = (symbol, longVenue, shortVenue, netUsd) => ({
  assetKey: 'crypto:' + symbol, symbol, category: 'crypto', longVenue, shortVenue,
  longSymbol: symbol + 'USDT', shortSymbol: symbol + 'USDT', longQuoteCurrency: 'USDT', shortQuoteCurrency: 'USDT',
  longBidAskAt: now, shortBidAskAt: now, longBid: 99.99, longAsk: 100, shortBid: 100.1, shortAsk: 100.11,
  longFundingAt: now, shortFundingAt: now, longIntervalHours: 8, shortIntervalHours: 4,
  longMarketStatus: 'open', shortMarketStatus: 'open', longNextFundingAt: now + 3600_000, shortNextFundingAt: now + 3600_000,
  book: { openSpreadBps: 10 }, cost: { execMode: 'taker' }, netAnn: 0.5,
  economics: { ...params, status: 'verified', depthStatus: 'verified', feasible: true, depthAt: now, netUsd },
});
const budgets = ['binance', 'bybit', 'okx', 'gate'].map(venue => ({
  venue, id: venue, label: venue, budget: '600', notionalLimit: '1000', native: true, blocked: [],
}));
test('有限预算选择两组更高净收益，约束同一标的、名义上限、真实账户占用和跨币种', () => {
  const rows = [row('BTC', 'binance', 'bybit', 5), row('ETH', 'binance', 'okx', 4), row('SOL', 'bybit', 'gate', 3)];
  const plan = allocateFunding(rows, budgets, params, 4, false, now);
  assert.equal(plan.income, 7);
  assert.deepEqual(plan.used, [1, 1, 1, 1]);
  assert.equal(allocateFunding(rows, budgets, params, 1, false, now).income, 5);
  const blocked = budgets.map(a => a.venue === 'binance' ? { ...a, blocked: ['ETH'] } : a);
  assert.equal(allocateFunding(rows, blocked, params, 4, false, now).income, 5);
  for (const patch of [{ budget: '599.99999999999999999' }, { notionalLimit: '999.99' }]) {
    assert.equal(allocateFunding(rows, [{ ...budgets[0], ...patch }, ...budgets.slice(1)], params, 4, false, now).income, 3);
  }
  assert.equal(allocateFunding([rows[1], row('ETH', 'bybit', 'gate', 3)], budgets, params, 4, false, now).income, 4);
  assert.equal(allocateFunding([{ ...rows[0], shortQuoteCurrency: 'USDC' }], budgets, params, 4, false, now).income, 0);
  assert.equal(allocateFunding(rows, budgets, params, 4, false, now + 11_000).income, 0);
  const multi = allocateFunding(rows, [...budgets, { ...budgets[0], native: false, id: 'binance2' }], params, 4, false, now);
  assert.equal(multi.income, 9);
  assert.ok(multi.allocations.every(a => !a.canDraft));
});

test('Bitget UTA 预算只采用新鲜 USDT 可用余额，不以折算权益补缺', () => {
  const slot = data => ({ data, receivedAt: now, error: null });
  const data = { currency: 'USDT', equity: '300', available: null, usdt: { equity: '94', available: '80' } };
  const account = { venue: 'bitget', accountId: '***1234', balance: slot(data), positions: slot([]) };
  const desk = { venues: ['bitget'], rules: [], jobs: [], portfolio: { accounts: [account], pairs: [], unmatched: [], readEveryMs: 15_000, timeoutMs: 10_000 } };
  assert.equal(nativeFundingView(desk, now).budgets[0].budget, '80');
  account.balance.receivedAt -= 41_000;
  assert.equal(nativeFundingView(desk, now).budgets.length, 0);
  account.balance.receivedAt = now;
  data.usdt.available = null;
  assert.equal(nativeFundingView(desk, now).budgets.length, 0);
  data.available = '70';
  assert.equal(nativeFundingView(desk, now).budgets[0].budget, '70');
});

test('原生账户按币种与时效限制预算，不把 USD 联合估值当成可用 USDT', () => {
  const slot = data => ({ data, receivedAt: now, error: null });
  const account = { venue: 'binance', accountId: '***1234', balance: slot({ currency: 'USD', available: '999' }),
    positions: slot([{ symbol: 'ETHUSDT' }]) };
  const desk = { venues: ['binance'], rules: [{ phase: 'waiting', ticket: { symbol: 'BTCUSDT', longVenue: 'binance' } }], jobs: [],
    portfolio: { accounts: [account], pairs: [], unmatched: [], readEveryMs: 15_000, timeoutMs: 10_000 } };
  assert.equal(nativeFundingView(desk, now).budgets.length, 0);
  account.balance.data.usdt = { available: '600' };
  const [budget] = nativeFundingView(desk, now).budgets;
  assert.equal(budget.budget, '600');
  assert.deepEqual(budget.blocked, ['ETH', 'BTC']);
  assert.equal(nativeFundingView(desk, now + 41_000).budgets.length, 0);
});

test('自动草稿限精确双腿、固定数量和一轮，缺失资金费参数或服务端回显不一致必须阻止', () => {
  const r = row('BTC', 'binance', 'bybit', 5);
  const draft = fundingDraftFor(r, 1000, now);
  assert.equal(draft.href, '#/native-spread/BTCUSDT/binance/bybit');
  const ticket = makeNativeTicket(draft.form);
  assert.equal(ticket.automation.rounds, 1);
  assert.equal(ticket.automation.funding.openAnnPct, 50);
  assert.equal(ticket.automation.funding.closeAnnPct, 0);
  assert.ok(Number(ticket.quantity) * 100.11 <= 1000);
  assert.match(nativeFundingSummary(ticket.automation), /开仓须价差 ≥ 0.1% 且实时净年化费差 ≥ 50%.*或实时净年化费差 ≤ 0% 且价差 ≤/);
  assert.throws(() => makeNativeTicket({ ...draft.form, funding: { ...draft.form.funding, closeAnnPct: ' ' } }));
  assert.throws(() => makeNativeTicket({ ...draft.form, mode: 'open' }));
  assert.throws(() => makeNativeTicket({ ...draft.form, sizingMode: 'ladder' }));
  const altered = structuredClone(ticket);
  delete altered.automation.funding;
  assert.throws(() => checkNativePreview(ticket, altered));
  for (const patch of [{ longScaled: true }, { shortVenue: 'kraken' }, { shortMarketStatus: 'closed' },
    { economics: { ...r.economics, depthAt: now - 10_001 } },
    { longFundingAt: now - 120_001 }, { shortFundingAt: now + 1001 }, { longIntervalHours: null },
    { shortFundingAt: now - 60_001, shortNextFundingAt: now + 4 * 3_600_000 - 60_000 },
    { longFundingAt: now - 1, longNextFundingAt: now + 8 * 3_600_000 },
    { longBidAskAt: now - 31_000 }, { longSymbol: 'ETHUSDT' }, { longQuoteCurrency: 'USDC' }]) {
    assert.equal(fundingDraftFor({ ...r, ...patch }, 1000, now), null);
  }
  assert.ok(fundingDraftFor({ ...r, shortFundingAt: now - 120_000, longNextFundingAt: now + 8 * 3_600_000 }, 1000, now));
  stageFundingDraft(draft);
  assert.equal(peekFundingDraft({ ...draft.form, symbol: 'ETHUSDT' }), null);
  assert.equal(peekFundingDraft(draft.form), draft);
  releaseFundingDraft();
  assert.equal(peekFundingDraft(draft.form), null);
});
