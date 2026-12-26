import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { markRestart } from '../src/crossex/execution.ts';
import { digest, emptyEvidence, ledgerStore, openLedger, type Book, type Ledger } from '../src/crossex/ledger.ts';
import { legacyKoruPair, pairKey, setOwnedSymbol } from '../src/crossex/pair.ts';
import { emptyRebalanceState } from '../src/crossex/portfolio-ledger.ts';
import type { PairConfig } from '../src/crossex/types.ts';

const a = legacyKoruPair('BINANCE'), b = legacyKoruPair('OKX');
const shared = a.legA.symbol, secondary = digest(pairKey(b));
const date = '2026-12-24', first = { date, added: '15.9', attempts: 2 }, second = { date, added: '101.24', attempts: 48 };

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'cx-port-ledger-'));
  let at = Date.parse('2026-12-25T04:59:59Z'), fail = false, store = ledgerStore();
  const now = () => at;
  const books: Book[] = [];
  function open(pair?: PairConfig) {
    const book = openLedger(dir, () => {
      if (fail) { fail = false; throw new Error('writer lost'); }
    }, undefined, now, undefined, store, pair && digest(pairKey(pair)), pair);
    books.push(book);
    return book;
  }
  function close() { for (const book of books.splice(0).reverse()) book.close(); }
  t.after(() => { close(); rmSync(dir, { recursive: true, force: true }); });
  const root = open();
  root.update(s => {
    s.binding = { uid: '123', fingerprint: 'fake' };
    s.activePair = a;
  });
  return {
    root, open, now,
    restart() { close(); store = ledgerStore(); return open(); },
    failWrite() { fail = true; },
    midnight() { at += 1000; },
    markers() { return readdirSync(dir).filter(name => name.endsWith('.hold')); },
  };
}

test('删除次组后重启重建、主次互换和解绑换 UID，按组合保留同一纽约日的调仓额度与 48 次限制', t => {
  const f = fixture(t);
  let root = f.root;
  root.update(s => { s.rebalance = { ...emptyRebalanceState(), daily: first }; });
  f.open(b).update(s => { s.rebalance = { ...emptyRebalanceState(), daily: second }; });
  root.updateAll(groups => { delete groups[secondary]; });
  root = f.restart();
  const restored = f.open(b);
  assert.deepEqual(restored.state.rebalance?.daily, second);
  restored.close();
  assert.deepEqual(root.state.rebalance?.daily, first);
  root.update(s => { delete s.activePair; });
  root.update(s => { s.activePair = b; });
  assert.deepEqual(root.state.rebalance?.daily, second);
  f.open(a).update(() => {});
  assert.deepEqual(root.rebalanceDaily(a), first);
  root.update(s => {
    s.bindingVersion = 'detached';
    s.binding = null;
    s.rebalance = { ...emptyRebalanceState(), dailyByUid: { '123': second } };
  });
  root = f.restart();
  root.update(s => { s.bindingVersion = 'other'; s.binding = { uid: '456', fingerprint: 'fake' }; s.activePair = a; });
  assert.equal(root.rebalanceDaily(a), undefined);
  assert.equal(f.open(b).state.rebalance?.daily, undefined);
  root.update(s => { s.bindingVersion = 'detached-2'; s.binding = null; });
  root = f.restart();
  root.update(s => { s.bindingVersion = 'original'; s.binding = { uid: '123', fingerprint: 'changed' }; });
  assert.deepEqual(root.rebalanceDaily(b), second);
  root.update(s => { s.activePair = a; });
  assert.deepEqual(root.state.rebalance?.daily, first);
  const peer = f.open(b);
  assert.deepEqual(peer.state.rebalance?.daily, second);
  f.failWrite();
  assert.throws(() => peer.update(s => { s.rebalance!.daily!.added = '555'; }), /writer lost/);
  assert.deepEqual(root.rebalanceDaily(b), second);
  f.midnight();
  assert.equal(root.rebalanceDaily(a), undefined);
  peer.close();
  assert.equal(f.open({ ...b, id: 'same' }).state.rebalance?.daily, undefined);
});

function running(s: Ledger, at: number) {
  const pair = s.activePair!;
  s.job = {
    id: pair.id, status: 'running', message: '', done: '0', batches: 0, nextAt: at, createdAt: at,
    updatedAt: at, validUntil: at + 86_400_000, pending: null, lastOrders: [],
    autoResume: { attempts: 0, until: at + 86_400_000 },
    plan: { pair, mode: 'maker', action: 'open', short: 'BINANCE', qty: '20', slice: '10',
      intervalSec: 1, spreadBps: '-20', slippageBps: '20', capital: '150000',
      gateLeverage: '5', shortLeverage: '5', feeBps: '5', dividend: '0' },
  };
  s.rebalance = { ...emptyRebalanceState(), authorization: pairKey(pair) };
  s.rebalance.config.enabled = true;
  s.adl = { seen: [], arm: { since: at, job: pair.id, pair: pairKey(pair), index: false, positions: {} } };
}

function unsavedEvidence(f: ReturnType<typeof fixture>) {
  const root = f.root;
  root.update(s => {
    running(s, f.now());
    setOwnedSymbol(s, shared, '1');
    s.inBatch = true;
    s.job!.pending = { text: 'original', venue: 'GATE', qty: '2', price: '7', reduceOnly: false, side: 'BUY' };
  });
  f.failWrite();
  assert.throws(() => root.saveEvidence({ ...emptyEvidence(), pendingFill: '1', pendingPositive: true }), /writer lost/);
}

test('未落盘证据阻止全户写入时，重启先处理各组急停标记再恢复委托，原号和核查要求保留', t => {
  const f = fixture(t), peer = f.open(b);
  peer.update(s => running(s, f.now()));
  unsavedEvidence(f);
  assert.throws(() => f.root.updateAll(() => {}, undefined, true), /尚未落盘/);
  f.root.holdPortfolioStop();
  peer.holdPortfolioStop();
  assert.equal(f.markers().length, 3);
  const root = f.restart(), other = f.open(b);
  for (const book of [root, other]) {
    assert.equal(book.state.job?.stopRequested, true);
    assert.equal(book.state.job?.autoResume, undefined);
    assert.equal(book.state.adl?.arm, undefined);
    assert.equal(book.state.rebalance?.config.enabled, false);
    assert.equal(book.state.rebalance?.authorization, undefined);
    markRestart(book, f.now(), true);
    assert.equal(book.state.job?.autoResume, undefined);
  }
  assert.equal(root.state.job?.status, 'review');
  assert.equal(root.state.job?.pending?.text, 'original');
  assert.equal(root.state.pendingConflict, true);
  assert.equal(other.state.job?.status, 'stopped');
  assert.ok(root.state.portfolioStopEpoch);
  assert.deepEqual(f.markers(), []);
  root.holdPortfolioStop();
  root.recover(() => {});
  root.clearPortfolioStop();
  assert.equal(f.restart().revision, root.revision);
});

test('共享历史与子组成交一起落盘，失败不改旧账，阻塞组未落盘的证据和执行版本保持独立', t => {
  const f = fixture(t), root = f.root, peer = f.open(b);
  unsavedEvidence(f);
  const before = root.state, revision = root.revision;
  f.failWrite();
  assert.throws(() => peer.update(s => setOwnedSymbol(s, shared, '2')), /writer lost/);
  assert.equal(root.state.sharedSymbols, undefined);
  peer.update(s => setOwnedSymbol(s, shared, '2'));
  assert.equal(before.sharedSymbols, undefined);
  assert.deepEqual(root.state.sharedSymbols, [shared]);
  assert.deepEqual(peer.state.sharedSymbols, [shared]);
  assert.equal(root.revision, revision);
  assert.equal(root.state.pendingFill, '0');
  assert.equal(root.evidence.pendingFill, '1');
  assert.equal(root.blocked, true);
  peer.update(s => setOwnedSymbol(s, shared, '0'));
  assert.equal(peer.state.sharedSymbols, undefined);
  const reopened = f.restart();
  assert.deepEqual(reopened.state.sharedSymbols, [shared]);
  assert.equal(reopened.state.pendingFill, '0');
  reopened.update(s => setOwnedSymbol(s, shared, '0'));
  assert.equal(reopened.state.sharedSymbols, undefined);
});

test('普通全户更新保留其他组版本，急停强制失效后重建沿用停用代次，持久组不超过 32 个', t => {
  const f = fixture(t), root = f.root, peer = f.open(b);
  peer.update(() => {});
  const original = peer.revision;
  root.updateAll(() => {});
  assert.equal(peer.revision, original);
  root.updateAll(groups => { groups.primary.portfolioStopEpoch = 100; }, undefined, true);
  assert.equal(peer.revision, original + 1);
  root.updateAll(groups => { delete groups[secondary]; });
  peer.close();
  const fresh = f.open(b);
  assert.equal(fresh.revision, 100);
  fresh.update(() => {});
  for (let i = 2; i <= 31; i++) f.open({ ...b, ratio: String(i) }).update(() => {});
  const overflow = f.open({ ...b, ratio: '32' });
  assert.throws(() => overflow.update(() => {}), /在线组合数量已达上限/);
  assert.equal(f.restart().state.portfolioStopEpoch, 100);
  assert.equal(f.open(b).revision, 101);
});
