import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { batchPositions } from '../src/crossex/batch-positions.ts';
import { createClient } from '../src/crossex/client.ts';
import { saveCredentials } from '../src/crossex/credentials.ts';
import { digest, flat, ledgerStore, openLedger } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { pairKey, setOwnedSymbol } from '../src/crossex/pair.ts';
import { openCrossEx } from '../src/crossex/service.ts';
import { fingerprint } from '../src/crossex/service-access.ts';
import type { LegSpec, PairConfig } from '../src/crossex/types.ts';
import { withPositionEvidence } from './crossex-positions-fixture.ts';

const a = 'BYBIT_FUTURE_MAGMA_USDT', b = 'BINANCE_FUTURE_MAGMA_USDT';
const pair: PairConfig = {
  id: 'spread', ratioMode: 'qty', ratio: '1',
  legA: { venue: 'BYBIT', symbol: a, side: 'LONG' }, legB: { venue: 'BINANCE', symbol: b, side: 'SHORT' },
};
const sibling: PairConfig = { ...pair, legB: { venue: 'OKX', symbol: 'OKX_FUTURE_MAGMA_USDT', side: 'SHORT' } };
const old = '实仓与账本一致（存在残腿）';
const now = () => 1_800_000_100_000;
const batch = '00000000-0000-0000-0000-000000000007';

function quote(leg: LegSpec): Quote {
  return { venue: leg.venue, symbol: leg.symbol, at: now(), asks: [], bids: [], ask: null, bid: null,
    mark: null, markAt: 0, rule: null, ruleAt: 0, funding: null, nextFunding: null,
    capacity: null, capacityAt: 0, capacityError: null, error: null };
}

async function fixture(t: TestContext, ownedB = '-137', notice = old, shared = false) {
  const dir = mkdtempSync(join(tmpdir(), 'cx-notice-'));
  let service: ReturnType<typeof openCrossEx> | undefined;
  t.after(() => {
    service?.close();
    rmSync(dir, { force: true, recursive: true });
  });
  const uid = '456789', credentials = { key: 'k-0123456789', secret: 's-0123456789' };
  saveCredentials(dir, credentials);
  const source = { id: '100', at: now(), qtyB: ownedB };
  const account = () => withPositionEvidence({
    uid, at: source.at, positions: flat(), positionsBySymbol: { [a]: shared ? '148' : '137', [b]: source.qtyB,
      ...(shared && { [sibling.legB.symbol]: '-11' }) },
    equity: '5000', available: '4000', initialMargin: '1000', leverage: flat(), risks: {},
    openOrders: [], openBlocked: null,
  }, { [a]: [source.id, '1600000000000'] });
  const before = await account();
  const store = ledgerStore();
  const book = openLedger(dir, () => {}, undefined, now, undefined, store);
  try {
    book.update(s => {
      s.binding = { uid, fingerprint: fingerprint(credentials) };
      s.activePair = pair;
      setOwnedSymbol(s, a, '137');
      setOwnedSymbol(s, b, ownedB);
      s.notice = notice;
      s.inBatch = true;
      s.job = {
        id: 'notice', status: 'review', message: '重启后未能结清', done: '35', batches: 7, nextAt: null,
        createdAt: now() - 60_000, validUntil: now() + 60_000, updatedAt: now(), pending: null, lastOrders: [],
        plan: { pair, mode: 'maker', action: 'close', short: 'BINANCE', hedgeOrderType: 'market', qty: '172',
          slice: '5', intervalSec: 1, spreadBps: '0', slippageBps: '30', capital: '5000', gateLeverage: '5',
          shortLeverage: '5', legALeverage: '5', legBLeverage: '5', feeBps: '5', dividend: '0' },
      };
      s.job.genericRepair = { batch, binding: s.bindingVersion, pair: pairKey(pair), until: s.job.validUntil,
        beforeA: '142', beforeB: '-142', beforeDone: '30', maxA: '5', maxB: '5', target: '5',
        hedged: ownedB === '-137' ? '5' : '4', reduced: '0', reductions: 0, priorReductions: 0,
        positions: batchPositions(before, s.job, batch, s.bindingVersion) };
    });
    book.update(s => { s.hedgeVeto = { batch, confirmedConflict: true }; });
    if (shared) {
      const other = openLedger(dir, () => {}, undefined, now, undefined, store, digest(pairKey(sibling)), sibling);
      try {
        other.update(s => {
          setOwnedSymbol(s, a, '11');
          setOwnedSymbol(s, sibling.legB.symbol, '-11');
          s.notice = old;
        });
      } finally { other.close(); }
    }
  } finally { book.close(); }
  const read = async () => ({ gate: quote(pair.legA), short: quote(pair.legB) });
  service = openCrossEx({
    dir, assertWriter() {}, now, market: { read, readPair: read }, holdLocks: async () => ({ release() {} }),
    clientFactory: () => ({ ...createClient(credentials, async () => { throw new Error('unexpected request'); }),
      account, history: async () => ({ orders: [], trades: [] }) }),
  });
  return { source, view: () => service!.state('BINANCE', '', { pair }), local: () => service!.readonlyStateForPair(pairKey(pair))! };
}

test('CX-NOTICE 旧 MAGMA 账本 137 对 137 仍有原单争议，配比不推断实仓已核或残腿', async t => {
  const h = await fixture(t);
  const state = await h.view();
  const local = h.local();
  const row = local.portfolio!.pairs.find(row => row.key === pairKey(pair))!;
  assert.equal(row.residual, false);
  assert.equal(row.pending, true);
  assert.equal(local.residualOwned, false);
  assert.equal(local.inBatch, true);
  for (const notice of [state.notice, local.notice, row.notice]) {
    assert.match(notice!, /本组账本两腿配比一致，实仓归属待核。原单成交有争议/);
    assert.doesNotMatch(notice!, /存在残腿|实仓与账本一致/);
  }
  h.source.id = '101';
  const changed = await h.view();
  assert.match(changed.notice!, /持仓身份已变化/);
  assert.equal(changed.portfolio!.pairs[0]!.notice, changed.notice);
  h.source.at -= 6000;
  const expired = await h.view();
  assert.equal(expired.account, null);
  assert.match(expired.notice!, /实仓读数不可用/);
  assert.equal(h.local().revision, local.revision);
});

test('CX-NOTICE 旧成功回执不遮盖部分成交后的真实残腿，其他告警原样保留', async t => {
  const h = await fixture(t, '-138', '实仓与账本一致');
  const local = h.local();
  assert.equal(local.residualOwned, true);
  assert.equal(local.portfolio!.pairs[0]!.residual, true);
  for (const text of [local.notice, local.portfolio!.pairs[0]!.notice, (await h.view()).notice]) {
    assert.match(text!, /账本存在残腿/);
    assert.match(text!, /原单成交有争议/);
  }
  const otherWarning = old + '，请人工处理';
  const other = await fixture(t, '-137', otherWarning);
  assert.equal(other.local().notice, otherWarning);
  assert.equal((await other.view()).notice, otherWarning);
});

test('CX-NOTICE 同户共享持仓按组核对。另一组已配平的历史回执不继承本组争议', async t => {
  const h = await fixture(t, '-137', old, true);
  const state = await h.view();
  assert.equal(state.account?.positionsBySymbol?.[a], '137');
  assert.equal(state.account?.peerPositionsBySymbol?.[a], '11');
  assert.match(state.notice!, /实仓归属待核。原单成交有争议/);
  const other = state.portfolio!.pairs.find(row => row.key === pairKey(sibling))!;
  assert.equal(other.pending, false);
  assert.equal(other.residual, false);
  assert.equal(other.notice, '上次核对时实仓与账本一致');
  h.source.qtyB = '-136';
  assert.match((await h.view()).notice!, /实仓数量与账本不符/);
});
