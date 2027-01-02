import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { batchPositions } from '../src/crossex/batch-positions.ts';
import { disputedClose } from '../src/crossex/batch-rules.ts';
import { createClient, ReadFailure } from '../src/crossex/client.ts';
import { saveCredentials } from '../src/crossex/credentials.ts';
import { digest, flat, ledgerStore, openLedger, type Ledger } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { pairKey, setOwnedSymbol } from '../src/crossex/pair.ts';
import { openCrossEx } from '../src/crossex/service.ts';
import { fingerprint } from '../src/crossex/service-access.ts';
import type { Account, Job, LegSpec, PairConfig, State } from '../src/crossex/types.ts';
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

const pepe: PairConfig = { id: 'custom', ratioMode: 'qty', ratio: '1000',
  legA: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_1000PEPE_USDT', side: 'LONG' },
  legB: { venue: 'OKX', symbol: 'OKX_FUTURE_PEPE_USDT', side: 'SHORT' } };

async function peerFixture(t: TestContext, conflict = true, closing = false, change?: (s: Ledger) => void, vacant = false) {
  const dir = mkdtempSync(join(tmpdir(), 'cx-peer-notice-'));
  let service: ReturnType<typeof openCrossEx> | undefined;
  t.after(() => { service?.close(); rmSync(dir, { force: true, recursive: true }); });
  const uid = '456789', credentials = { key: 'fixture-key', secret: 'fixture-secret' };
  saveCredentials(dir, credentials);
  const job: Job = {
    id: 'pepe', status: 'paused', message: '同一进度自动恢复 40 次仍未通过，已停止自动恢复，请人工核对后继续',
    done: '793000', startOwned: '8667000', batches: 17, nextAt: null, createdAt: now() - 60000,
    validUntil: now() + 60000, updatedAt: now(), pending: null, lastOrders: [],
    plan: { pair: pepe, mode: 'maker', makerLeg: 'B', action: 'open', short: 'OKX', hedgeOrderType: 'market',
      qty: '12000000', slice: '50000', intervalSec: 2, spreadBps: '1', slippageBps: '10', capital: '50000',
      gateLeverage: '5', shortLeverage: '5', feeBps: '5', dividend: '0' },
  };
  const store = ledgerStore(), book = openLedger(dir, () => {}, undefined, now, undefined, store);
  try {
    book.update(s => {
      s.binding = { uid, fingerprint: fingerprint(credentials) };
      if (vacant) return;
      s.activePair = pepe;
      setOwnedSymbol(s, pepe.legA.symbol, '9460000');
      setOwnedSymbol(s, pepe.legB.symbol, '-9460000000');
      s.notice = '实仓与账本一致';
      s.job = job;
    });
    const other = openLedger(dir, () => {}, undefined, now, undefined, store, digest(pairKey(pair)), pair);
    try {
      other.update(s => {
        setOwnedSymbol(s, a, '137');
        setOwnedSymbol(s, b, '-138');
        s.inBatch = true;
        s.job = { ...job, id: 'magma', status: 'review', message: '原号待核',
          plan: { ...job.plan, pair, short: 'BINANCE', action: 'close', makerLeg: 'A' },
          pending: { venue: 'BYBIT', symbol: a, side: 'SELL', price: '3.8', qty: '5',
            text: 'cx-m-' + batch, tif: 'POC', reduceOnly: true } };
        s.pendingId = '712345';
        s.pendingConflict = conflict;
        s.pendingAt = now() - 1000;
        if (closing) {
          setOwnedSymbol(s, a, '33');
          setOwnedSymbol(s, b, '-38');
          const first = { ...s.job.pending!, id: '712344', filled: '5', average: '3.8', executedAmount: '19',
            at: now() - 1200, status: 'FILLED', terminal: true } as const;
          s.job.plan = { ...s.job.plan, qty: '137', slice: '5' };
          s.job.done = '104';
          s.job.startOwned = '137';
          s.job.pending = { venue: 'BINANCE', symbol: b, side: 'BUY', reduceOnly: true, qty: '5', price: '',
            text: 'cx-i-' + batch + '-0123456789abcdef', orderType: 'MARKET', tif: 'IOC' };
          s.job.lastOrders = [first];
          s.job.genericRepair = { batch, first, pair: pairKey(pair), binding: s.bindingVersion, until: s.job.validUntil,
            beforeA: '38', beforeB: '-38', beforeDone: '99', maxA: '5', maxB: '5', target: '5', hedged: '0',
            reduced: '0', reductions: 0, priorReductions: 0 };
          s.pendingPositive = s.orderEvidence = true;
          s.pendingFill = '5';
          change?.(s);
        }
      });
    } finally { other.close(); }
  } finally { book.close(); }
  const raw: Account = { uid, at: now(), positions: flat(), positionsBySymbol: {
    [pepe.legA.symbol]: '9459000', [pepe.legB.symbol]: '-9460000000', [a]: '137', [b]: '-138',
  }, equity: '5100.34', available: '1234', initialMargin: '100', leverage: flat(), openOrders: [], risks: {}, openBlocked: null };
  if (closing) {
    Object.assign(raw.positionsBySymbol!, { [pepe.legA.symbol]: '9460000', [a]: '33', [b]: '-33' });
    raw.leverageBySymbol = { [pepe.legA.symbol]: '5', [pepe.legB.symbol]: '5' };
    raw.assetPrices = { USDT: '1' };
    if (vacant) Object.assign(raw.positionsBySymbol!, { [pepe.legA.symbol]: '0', [pepe.legB.symbol]: '0' });
  }
  const source = { account: await withPositionEvidence(raw), reads: 0, writes: 0, auth: false };
  const read = async () => ({ gate: quote(pepe.legA), short: quote(pepe.legB) });
  service = openCrossEx({ dir, assertWriter() {}, now, market: { read, readPair: read },
    holdLocks: async () => ({ release() {} }),
    clientFactory: () => ({ ...createClient(credentials, async () => { throw new Error('unexpected request'); }),
      account: async () => { source.reads++; return source.account; },
      history: async () => {
        if (source.auth) throw new ReadFailure('CrossEx 鉴权失败', true);
        return { orders: [], trades: [] };
      },
      place: async () => { source.writes++; throw new Error('unexpected order'); },
    }),
  });
  const resume = (s: State) => service!.command('control', { requestId: 'resume-isolated-pepe', confirm: true,
    action: 'resume', jobId: 'pepe', portfolioKey: pairKey(pepe), uid, remaining: '11207000',
    revision: s.revision, mode: 'maker', makerLeg: 'B', hedgeOrderType: 'market' }, 'session');
  return { source, raw, resume, view: (subject = 'session', history = false, selection = pepe) =>
    service!.state('OKX', subject, { pair: selection, history }), local: () => service!.readonlyStateForPair(pairKey(pepe))! };
}

test('CX-CLOSE-ISOLATE 不共享合约的 PEPE 可独立核仓，MAGMA 只减原号仍待核且不记账', async t => {
  const h = await peerFixture(t, true, true);
  const before = h.local();
  const s = await h.view('session', true);
  assert.equal(s.accountError, null);
  assert.ok(s.account);
  assert.equal(s.account.positionsBySymbol?.[b], '0');
  assert.equal(s.account.peerPositionsBySymbol?.[b], '-33');
  assert.equal(s.account.positionsBySymbol?.[pepe.legA.symbol], '9460000');
  assert.equal(s.account.available, '1234');
  assert.equal(s.portfolioConflict, undefined);
  assert.equal(s.job?.status, 'paused');
  assert.equal(s.autoRecovering, false);
  assert.equal(h.local().revision, before.revision);
  const peer = await h.view('session', true, pair);
  assert.equal(peer.pendingConflict, true);
  assert.equal(peer.ownedBySymbol?.[b], '-38');
  assert.equal(peer.job?.genericRepair?.hedged, '0');
  assert.equal(peer.account?.positionsBySymbol?.[b], '-33');
  for (const actual of ['-32', '-39', '0', '5']) {
    h.source.account = await withPositionEvidence({ ...h.raw, positionsBySymbol: { ...h.raw.positionsBySymbol, [b]: actual } });
    assert.equal((await h.view()).account, null, actual);
  }
  h.source.account = h.raw;
  assert.equal((await h.view()).account, null);
  h.source.account = await withPositionEvidence(h.raw);
  assert.equal(h.local().job?.status, 'paused');
  await h.resume(await h.view());
  assert.equal(h.local().job?.status, 'running');
  assert.equal((await h.view('session', false, pair)).pendingConflict, true);
  assert.equal(h.source.writes, 0);
});

test('CX-CLOSE-VIEW 主组空闲时并行首次查看按本次请求的合约判断，不能借用另一组的选择', async t => {
  const h = await peerFixture(t, true, true, undefined, true);
  for (const history of [false, true]) {
    const [shared, independent] = await Promise.all([h.view('shared', history, sibling), h.view('free', history)]);
    assert.equal(shared.account, null);
    assert.equal(shared.portfolioConflict?.reason, 'evidence');
    assert.equal(independent.accountError, null);
    assert.equal(independent.account?.peerPositionsBySymbol?.[b], '-33');
    assert.equal(independent.job, null);
    assert.equal(independent.ownedPair, undefined);
  }
  assert.equal(h.source.writes, 0);
});

test('CX-CLOSE-ISOLATE 共享任一合约、身份不明、重号、越量、非只减或仍在运行均不隔离', async t => {
  const h = await peerFixture(t, true, true, s => {
    // 服务重启会把运行中的未决转为待核，在重启前检查运行态本身。
    assert.equal(disputedClose({ ...s, job: { ...s.job!, status: 'running' } }), undefined);
  });
  assert.equal((await h.view('session', false, sibling)).account, null);
  const peer = await h.view('session', false, pair);
  h.source.account = await withPositionEvidence({ ...h.raw, openOrders: [{ ...peer.job!.pending!, id: '712345',
    at: now(), terminal: false, status: 'OPEN', filled: '0', average: null }] });
  assert.equal((await h.view()).account, null);
  const cases: Record<string, (s: Ledger) => void> = {
    身份: s => { s.pendingIdentityConflict = true; },
    无号: s => { s.pendingId = null; },
    重号: s => { s.job!.lastOrders[0].id = s.pendingId!; },
    超额: s => { s.job!.pending!.qty = '6'; },
    开仓: s => { s.job!.pending!.reduceOnly = false; },
    批次: s => { s.job!.genericRepair!.batch = '00000000-0000-0000-0000-000000000008'; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const testCase = await peerFixture(t, true, true, change);
    assert.equal((await testCase.view()).account, null, name);
    assert.equal(testCase.source.writes, 0);
  }
});

test('CX-PEER-VIEW MAGMA 原单冲突时 PEPE 可核对同次全户数量，不放行分仓和暂停任务', async t => {
  const h = await peerFixture(t);
  const before = h.local();
  for (const history of [false, true]) {
    const s = await h.view('session', history);
    assert.equal(s.account, null);
    assert.match(s.accountError!, /委托身份或成交证据冲突/);
    assert.equal(s.leverageBlocked, s.accountError);
    assert.deepEqual(s.portfolioConflict, { reason: 'evidence', peerKey: pairKey(pair), pairKey: pairKey(pepe),
      at: now(), equity: '5100.34', qtyA: '9459000', qtyB: '-9460000000' });
    assert.match(s.notice!, /本组账本两腿配比一致，实仓归属待核/);
    assert.doesNotMatch(s.notice!, /请刷新|原单成交有争议/);
    assert.equal(s.portfolio!.pairs.find(p => p.key === pairKey(pepe))!.notice, s.notice);
    assert.equal(s.ownedBySymbol![pepe.legA.symbol], '9460000');
    assert.equal(s.autoRecovering, false);
    assert.equal(s.job?.status, 'paused');
    assert.match(s.job!.message, /40 次/);
    assert.equal(s.job?.autoResume, undefined);
  }
  assert.equal(h.source.reads, 2);
  assert.equal(h.source.writes, 0);
  assert.equal(h.local().revision, before.revision);
  assert.ok(!('portfolioConflict' in h.local()));
  const mismatch = await h.view('session', true, pair);
  assert.equal(mismatch.account, null);
  assert.match(mismatch.accountError!, /共享仓位与组合归属不符/);
  assert.equal(mismatch.portfolioConflict, undefined);
  h.source.account = await withPositionEvidence({ ...h.raw, positionsBySymbol: {
    ...h.raw.positionsBySymbol, [pepe.legA.symbol]: '9460000',
  } });
  const other = await h.view('session', true, pair);
  assert.ok(other.account);
  assert.equal(other.portfolioConflict, undefined);
  assert.equal(other.pendingConflict, true);
});

test('CX-PEER-VIEW 过期、缺列表证据、非登录或鉴权失败时不回退其他组或缓存的读数', async t => {
  const h = await peerFixture(t);
  assert.ok((await h.view()).portfolioConflict);
  assert.equal((await h.view('')).portfolioConflict, undefined);
  h.source.auth = true;
  assert.equal((await h.view('session', true)).portfolioConflict, undefined);
  h.source.auth = false;
  for (const account of [h.raw, await withPositionEvidence({ ...h.raw, at: now() - 6000 }),
    await withPositionEvidence({ ...h.raw, at: now() + 1 }), await withPositionEvidence({ ...h.raw, uid: '123' })]) {
    h.source.account = account;
    const s = await h.view();
    assert.equal(s.account, null);
    assert.equal(s.portfolioConflict, undefined);
    assert.match(s.notice!, /实仓读数不可用/);
  }
});

test('CX-PEER-VIEW 其他组有残腿和未决原号但无证据冲突，保留本组真实账实差异', async t => {
  const h = await peerFixture(t, false);
  const s = await h.view();
  assert.equal(s.portfolioConflict, undefined);
  assert.equal(s.accountError, null);
  assert.equal(s.account?.positionsBySymbol?.[pepe.legA.symbol], '9459000');
  assert.equal(s.account?.positionsBySymbol?.[a], '0');
  assert.match(s.notice!, /实仓数量与账本不符/);
  assert.equal(s.job?.status, 'paused');
  assert.equal(h.source.writes, 0);
});
