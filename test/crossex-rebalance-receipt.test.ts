import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { OrderRejected } from '../src/crossex/client.ts';
import { saveCredentials } from '../src/crossex/credentials.ts';
import { D } from '../src/crossex/guards.ts';
import { digest, openLedger } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { PAIR_PRESETS, pairKey, setOwnedSymbol } from '../src/crossex/pair.ts';
import { openCrossEx } from '../src/crossex/service.ts';
import type { Order, PairConfig } from '../src/crossex/types.ts';
import { withPositionEvidence } from './crossex-positions-fixture.ts';

const eth: PairConfig = {
  id: 'spread', ratioMode: 'qty', ratio: '1',
  legA: { venue: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', side: 'LONG' },
  legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'SHORT' },
};
const korea = PAIR_PRESETS.find(p => p.id === 'bn-koru-gate-ewy-3x')!;

async function replay(mode: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cx-rebalance-receipt-'));
  const creds = { key: 'fixture-key', secret: 'fixture-secret' };
  saveCredentials(dir, creds);
  let now = Date.parse('2026-12-24T17:50:00Z');
  const pair = mode.startsWith('korea') ? korea : eth;
  const { legA, legB } = pair;
  const positions = { [legA.symbol]: pair === korea ? '-30' : '10', [legB.symbol]: pair === korea ? '120' : '-6' };
  if (mode.startsWith('korea-open')) positions[legB.symbol] = '0';
  if (mode === 'korea-close') positions[legA.symbol] = '0';
  const seed = openLedger(dir, () => {}, undefined, () => now);
  seed.update(s => {
    s.binding = { uid: '1001', fingerprint: digest(JSON.stringify([creds.key, creds.secret])) };
    s.activePair = pair;
    for (const [sym, qty] of Object.entries(positions)) setOwnedSymbol(s, sym, qty);
  });
  seed.close();
  const sent: string[] = [], orders: Order[] = [];
  let maxLimit = mode === 'capped' ? '2' : '1000';
  const quote = (leg: PairConfig['legA'], price: string): Quote => ({
    venue: leg.venue, symbol: leg.symbol, quoteCoin: 'USDT', at: now, bids: [[price, '1000']], asks: [[price, '1000']],
    bid: price, ask: price, mark: price, markAt: now, funding: '0.0001', nextFunding: now + 3600000,
    ruleAt: now, capacity: '1000000', capacityAt: now, capacityError: null, error: null,
    rule: { min: '0.1', step: '0.1', minNotional: '5', tick: '0.01', maxLimit, maxMarket: '1000', defaultLeverage: '10',
      tiers: [{ min: '0', max: '1000000', maintenance: '0.01', deduction: '0', leverage: '25' }] },
  });
  const read = async () => ({
    gate: quote(legA, mode === 'korea-drift' && orders.length ? '120' : '100'),
    short: quote(legB, pair === korea ? '50' : '100'),
  });
  const open = () => openCrossEx({
    dir, now: () => now, assertWriter() {}, holdLocks: async () => ({ release() {} }), pause: async ms => { now += ms; },
    market: { read, readPair: read },
    clientFactory: (_c, _f, guard) => ({
      async account() {
        if (mode === 'unverified' && orders.length) throw new Error('account offline');
        const ids: Record<string, [string, string]> = {
          [legA.symbol]: ['111', '1600000000000'], [legB.symbol]: ['222', '1600000000000'],
        };
        if (mode === 'no-created') ids[legA.symbol] = ['111', ''];
        if (orders.length) {
          if (mode === 'swap-a' || mode === 'korea-open-swap-a' || (mode === 'split-swap-a' && orders.length === 2)) {
            ids[legA.symbol] = ['123', '1600000000000'];
          }
          if (mode === 'missing-a') ids[legA.symbol] = ['', '1600000000000'];
          if (mode === 'recreated-a') ids[legA.symbol] = ['111', '1600000000001'];
          if (mode === 'missing-b') ids[legB.symbol] = ['', ''];
          if (mode === 'swap-b') ids[legB.symbol] = ['456', '1600000000000'];
          if (mode === 'korea-open-missing') ids[legB.symbol] = ['', ''];
          if (mode === 'korea-open' || mode === 'korea-open-replaced') {
            ids[legB.symbol] = ['456', String(orders[0]!.at + Number(mode === 'korea-open-replaced'))];
          }
        }
        return withPositionEvidence({
          uid: '1001', at: now, equity: '50000', initialMargin: '500', available: '40000',
          positions: { GATE: '0', BINANCE: pair === korea ? positions[legA.symbol]! : '0', OKX: '0' },
          positionsBySymbol: { ...positions }, leverage: { GATE: '10', BINANCE: '10', OKX: '10' },
          leverageBySymbol: { [legA.symbol]: '10', [legB.symbol]: '10' }, openOrders: [], risks: {}, openBlocked: null,
        }, ids);
      },
      async place(intent) {
        guard!();
        sent.push(intent.text);
        if (mode === 'split-rejected' && sent.length === 2) throw new OrderRejected('后续切片拒绝');
        const filled = mode === 'zero' ? '0' : mode === 'partial' ? '1' : mode === 'korea-partial' ? '59.9' : intent.qty;
        const id = String(9000 + sent.length);
        orders.push({ ...intent, id, filled, average: filled === '0' ? null : intent.price, at: now, terminal: true,
          status: filled === intent.qty ? 'FILLED' : 'CANCELLED' });
        const qty = new D(positions[legB.symbol]!);
        positions[legB.symbol] = (intent.side === 'BUY' ? qty.plus(filled) : qty.minus(filled)).toFixed();
        return mode === 'mismatch' ? '9999' : id;
      },
      async lookup(intent) { return mode === 'unknown' ? null : orders.find(row => row.text === intent.text) ?? null; },
      async history() { return { orders: [], trades: [] }; },
      async adlOrders() { return []; }, async adlRank() { return null; }, async proveMissing() {}, async setLeverage() {},
    }),
  });
  let service = open();
  try {
    const repair = mode.startsWith('korea-open') ? 'hedge' : mode === 'korea-close' ? 'reduce' : undefined;
    const preview = await service.rebalancePreview({ pair, repair }, 'fixture');
    assert.equal(preview.metrics.orderQty, repair === 'hedge' ? '180' : repair ? '120' : pair === korea ? '60' : mode === 'capped' ? '2' : '4');
    if (mode.startsWith('split')) maxLimit = '2';
    const requestId = 'rebalance-receipt-' + mode;
    const submit = () => service.command('rebalance', { confirm: true, previewId: preview.previewId, requestId }, 'fixture');
    const receipt = await submit();
    const snapshot = service.readonlyState();
    service.close();
    service = open();
    assert.deepEqual(await submit(), receipt, mode + ' 原号重放应返回同一回执');
    assert.equal(sent.length, mode.startsWith('split') ? 2 : 1, mode);
    assert.equal(new Set(sent).size, sent.length);
    const pending = mode === 'unknown' || mode === 'mismatch';
    assert.equal(snapshot.rebalance?.pending?.clientOrderId, pending ? sent[0] : undefined, mode);
    if (mode === 'korea-close') assert.equal(snapshot.ownedBySymbol?.[legB.symbol] ?? '0', '0');
    else assert.equal(snapshot.ownedBySymbol?.[legB.symbol], pending ? '-6' : positions[legB.symbol], mode);
    assert.deepEqual(service.readonlyState().ownedBySymbol, snapshot.ownedBySymbol, mode);
    return { receipt, requestId, pair, orders, last: snapshot.rebalance?.lastResult };
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('CX-RECEIPT-BOTH 手动调仓核仓须核对两腿原仓身份，零仓新开和正常分片可确认', async () => {
  for (const mode of ['korea-open', 'korea-close', 'split']) {
    const { receipt, pair, requestId, orders } = await replay(mode);
    assert.deepEqual(receipt.verifiedRebalance, { requestId, pairKey: pairKey(pair), orderIds: orders.map(o => o.id) }, mode);
  }
  for (const mode of ['swap-a', 'missing-a', 'recreated-a', 'no-created', 'swap-b', 'missing-b',
    'split-swap-a', 'korea-open-swap-a', 'korea-open-missing', 'korea-open-replaced']) {
    const { receipt, last } = await replay(mode);
    assert.equal(last?.status, 'aligned', mode);
    assert.equal(receipt.verifiedRebalance, undefined, mode);
  }
});

test('CX-REBALANCE-RECEIPT 本次各切片按原号全成且核仓对齐才签发成功回执，重启不重发', async () => {
  for (const mode of ['full', 'split', 'korea']) {
    const { receipt, pair, requestId, orders, last } = await replay(mode);
    assert.equal(last?.status, 'aligned');
    assert.match(last.message, pair === korea ? /60\/60 股/ : / ETH$/);
    assert.deepEqual(receipt.verifiedRebalance, { requestId, pairKey: pairKey(pair), orderIds: orders.map(o => o.id) }, mode);
  }
});

test('CX-REBALANCE-RECEIPT 零成、部分、原号不符、待核仓、偏离与续片拒绝均不签发成功回执', async () => {
  for (const mode of ['zero', 'partial', 'mismatch', 'unknown', 'unverified', 'capped', 'korea-drift', 'korea-partial', 'split-rejected']) {
    const { receipt, last } = await replay(mode);
    if (['zero', 'partial', 'korea-drift'].includes(mode)) assert.match(receipt.message, /^已核清调仓委托/);
    if (mode === 'korea-drift') assert.equal(last?.status, 'partial');
    if (mode === 'korea-partial' || mode === 'capped') assert.equal(last?.status, 'aligned', '单看最近一次的对齐状态不足以消警');
    if (mode === 'split-rejected') assert.match(receipt.message, /后续切片被拒绝/);
    assert.equal(receipt.verifiedRebalance, undefined, mode);
  }
});
