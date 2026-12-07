// 返佣对账凭证面板不依赖 DOM 的部分（web/src/varlighter/varlighter-rebate-form.ts）：时间输入、请求体、查询串、写入应答的应用与导出。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  emptyReceiptForm, localInputToMs, msToLocalInput, rebateCorrectBody, rebateExport, rebateExportName, rebateLedgerQuery, rebatePeriodBody,
  rebateReceiptBody, rebateSelectionPath, rebateVoidBody, rebateWriteOutcome, receiptFormOf,
} from '../src/varlighter/varlighter-rebate-form.ts';

const HASH = '0123456789abcdef';

test('datetime-local 文本与毫秒互转，格式不对或日期不存在返回 null 而不纠正', () => {
  const ms = localInputToMs('2026-11-20T08:30');
  assert.equal(ms, new Date(2026, 10, 20, 8, 30).getTime());
  assert.equal(msToLocalInput(ms), '2026-11-20T08:30');
  assert.equal(localInputToMs('2026-02-30T00:00'), null);
  assert.equal(localInputToMs('2026-11-20'), null);
  assert.equal(localInputToMs(''), null);
  assert.equal(localInputToMs('2026-11-20T25:00'), null);
});

test('结算期请求体：缺账户代次、缺时间或结束不晚于开始时给出原因', () => {
  assert.deepEqual(rebatePeriodBody('entropy', null, { from: '2026-11-01T00:00', to: '2026-11-15T00:00' }), { ok: false, error: '这个账户还没有配置，无法保存结算期' });
  assert.equal(rebatePeriodBody('entropy', HASH, { from: '', to: '2026-11-15T00:00' }).ok, false);
  assert.equal(rebatePeriodBody('entropy', HASH, { from: '2026-11-15T00:00', to: '2026-11-15T00:00' }).ok, false);
  const ok = rebatePeriodBody('entropy_scalp', HASH, { from: '2026-11-01T00:00', to: '2026-11-15T00:00' });
  assert.ok(ok.ok);
  assert.deepEqual(ok.body, { account: 'entropy_scalp', accountHash: HASH, from: new Date(2026, 10, 1).getTime(), to: new Date(2026, 10, 15).getTime() });
});

const period = { account: 'entropy', accountHash: HASH, from: 1, to: 2 };
const filled = { ...emptyReceiptForm('referrer'), amount: ' 0.0037 ', receivedAt: '2026-11-16T10:00', reference: ' 0xabc123 ' };

test('收款请求体：金额按原文提交，价格与价格时刻成对，凭证引用必填', () => {
  const built = rebateReceiptBody(period, filled);
  assert.ok(built.ok);
  assert.deepEqual(built.body, { account: 'entropy', accountHash: HASH, from: 1, to: 2, source: 'referrer', amount: '0.0037', asset: 'HYPE', receivedAt: new Date(2026, 10, 16, 10).getTime(), reference: '0xabc123' });
  assert.equal(rebateReceiptBody(period, { ...filled, reference: '' }).ok, false);
  assert.equal(rebateReceiptBody(period, { ...filled, amount: '' }).ok, false);
  assert.equal(rebateReceiptBody(period, { ...filled, priceUsd: '66.1' }).ok, false, '有价格没价格时刻');
  assert.equal(rebateReceiptBody(period, { ...filled, priceAt: '2026-11-16T10:00' }).ok, false, '有价格时刻没价格');
  const priced = rebateReceiptBody(period, { ...filled, priceUsd: '66.1', priceAt: '2026-11-16T10:00', priceSource: ' HL ', note: ' 第一期 ' });
  assert.ok(priced.ok);
  assert.deepEqual([priced.body.priceUsd, priced.body.priceAt, priced.body.priceSource, priced.body.note], ['66.1', new Date(2026, 10, 16, 10).getTime(), 'HL', '第一期']);
});

const entry = {
  entryId: '00000000-0000-4000-8000-000000000001', source: 'self', voided: false,
  current: { revision: 3, action: 'correct', amount: '0.01', asset: 'HYPE', receivedAt: new Date(2026, 10, 16, 10).getTime(), reference: '0xabcdef…1234', referenceKind: 'tx', priceUsd: '50', priceAt: new Date(2026, 10, 16, 10).getTime(), priceSource: null, amountUsd: 0.5, note: null, reason: 'x', createdAt: 0, basis: {} },
  history: [],
};

test('更正与作废：以当前修订为底稿，凭证引用留空沿用原引用，原因必填', () => {
  const form = receiptFormOf(entry);
  assert.deepEqual([form.source, form.amount, form.reference, form.priceUsd, form.priceAt, form.reason], ['self', '0.01', '', '50', '2026-11-16T10:00', '']);
  assert.deepEqual(rebateCorrectBody(entry, form), { ok: false, error: '请填更正原因' });
  const built = rebateCorrectBody(entry, { ...form, amount: '0.012', reason: ' 链上核对 ' });
  assert.ok(built.ok);
  assert.equal(built.body.revision, 3);
  assert.equal(built.body.reason, '链上核对');
  assert.equal('reference' in built.body, false);
  assert.equal(rebateVoidBody(entry, ' ').ok, false);
  assert.deepEqual(rebateVoidBody(entry, '录错'), { ok: true, body: { entryId: entry.entryId, revision: 3, reason: '录错' } });
});

test('查询串与导出：按账户、代次、期次区分；导出保留原文金额、原始币种与两种换算口径', () => {
  assert.equal(rebateLedgerQuery('entropy', null, null), '/api/varlighter/rebate-ledger?account=entropy');
  assert.equal(rebateLedgerQuery('entropy_scalp', HASH, { from: 5, to: 9 }), `/api/varlighter/rebate-ledger?account=entropy_scalp&hash=${HASH}&from=5&to=9`);
  const source = (name) => ({ source: name, rate: name === 'self' ? 0.8 : 0.5, status: 'pending', reasons: [], warnings: [], expectedUsd: 1, expectedObservedUsd: 1, tradeHypePriceUsd: 50, expectedHypeAtTrade: 0.02, receivedUsd: 0.5, byAsset: [{ asset: 'HYPE', amount: 0.01 }], diffUsd: -0.5, diffHypeAtTrade: -0.01, toleranceUsd: 0.02, entries: name === 'self' ? [{ ...entry, history: [entry.current] }] : [] });
  const detail = { account: 'entropy', accountHash: HASH, from: Date.UTC(2026, 10, 1), to: Date.UTC(2026, 10, 15), createdAt: 0, status: 'partial', basis: { fills: 1 }, boundBasis: { fingerprint: 'f' }, basisChanged: false, expectedTotalUsd: 1.5, receivedTotalUsd: 0.5, actualNetCostUsd: 1, actualNetCostBps: 0.1, netCostReasons: [], sources: { self: source('self'), referrer: source('referrer') } };
  const view = { now: Date.UTC(2026, 10, 20), rates: { self: 0.8, referrer: 0.5 }, tolerance: { ratio: 0.02, minUsd: 0.01 } };
  const out = rebateExport(view, detail);
  assert.equal(out.kind, 'rebate-ledger-period');
  assert.equal(out.period.toExclusive, true);
  assert.equal(out.sources[0].entries[0].history[0].amount, '0.01');
  assert.equal(out.sources[0].entries[0].history[0].asset, 'HYPE');
  assert.equal(out.sources[0].entries[0].history[0].priceUsd, '50');
  assert.deepEqual([out.sources[0].expectedUsdAtTrade, out.sources[0].tradeHypePriceUsd, out.sources[0].receivedUsdAtPayout], [1, 50, 0.5]);
  assert.equal(rebateExportName(detail), `rebate-ledger-entropy-01234567-2026-11-01-2026-11-15.json`);
});

test('写入期间切换账户或代次：应答只用于发起时的账户代次，页面已切走就只提示不切换；否则直接用应答视图', () => {
  const OTHER = 'fedcba9876543210';
  const view = (account, accountHash, currentHash, detail) => ({ account, accountHash, currentHash, detail });
  const saved = view('entropy', HASH, HASH, { from: 5, to: 9 });
  const locked = { account: 'entropy', hash: HASH };
  // 一直停在主账户当前代次：切到新保存的期次，代次仍写成「当前」以免多一次读取
  const stay = rebateWriteOutcome(locked, { account: 'entropy', hash: null, period: null, before: 300 }, saved);
  assert.equal(stay.apply, true);
  assert.deepEqual(stay.selection, { account: 'entropy', hash: null, period: { from: 5, to: 9 }, before: null });
  assert.equal(stay.path, '/api/varlighter/rebate-ledger?account=entropy&from=5&to=9');
  // 请求发出后切到剥头皮：不应用
  const moved = rebateWriteOutcome(locked, { account: 'entropy_scalp', hash: null, period: null, before: null }, saved);
  assert.equal(moved.apply, false);
  assert.match(moved.notice, /Entropy 主账户.*01234567.*未切换/);
  // 同账户但切到另一个代次：不应用
  assert.equal(rebateWriteOutcome(locked, { account: 'entropy', hash: OTHER, period: null, before: null }, saved).apply, false);
  // 在旧代次写入后通过账户按钮返回当前代次：迟到的旧代次应答不得把页面切回去
  assert.equal(rebateWriteOutcome({ account: 'entropy', hash: OTHER }, { account: 'entropy', hash: null, period: null, before: null }, view('entropy', OTHER, HASH, { from: 5, to: 9 })).apply, false);
  // 在旧代次上写：保留显式代次
  const old = rebateWriteOutcome({ account: 'entropy', hash: OTHER }, { account: 'entropy', hash: OTHER, period: { from: 5, to: 9 }, before: null }, view('entropy', OTHER, HASH, { from: 5, to: 9 }));
  assert.equal(old.apply, true);
  assert.equal(old.path, `/api/varlighter/rebate-ledger?account=entropy&hash=${OTHER}&from=5&to=9`);
  assert.equal(old.path, rebateSelectionPath(old.selection));
  // 应答本身不是锁定的账户代次（不应出现）：也不应用
  assert.equal(rebateWriteOutcome(locked, { account: 'entropy', hash: null, period: null, before: null }, view('entropy_scalp', HASH, HASH, null)).apply, false);
});

test('列表翻页：before 进入查询串', () => {
  assert.equal(rebateLedgerQuery('entropy', HASH, null, 1700000000000), `/api/varlighter/rebate-ledger?account=entropy&hash=${HASH}&before=1700000000000`);
  assert.equal(rebateSelectionPath({ account: 'entropy', hash: null, period: { from: 1, to: 2 }, before: 7 }), '/api/varlighter/rebate-ledger?account=entropy&from=1&to=2&before=7');
});
