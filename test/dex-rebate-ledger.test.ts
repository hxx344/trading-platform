// 返佣对账凭证测试（docs/varlighter.md 第 14 节，#142）：两来源独立状态、预期不自动记为实收、部分到账、更正可追溯、凭证去重、
// 账户代次与结算期隔离、缺价格与覆盖不完整不可核对、非法输入与疑似密钥拒绝、只追加表、只读令牌与未登录写入被拒、无交易调用。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ENTROPY_COST_SYNC_KEY, accountHashOf, createEntropyCostCollector } from '../src/varlighter/entropy-cost.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { createRebateLedger, parseRebateReference, rebateSecretProblem, type RebateLedgerView, type RebateWriteResult } from '../src/varlighter/rebate-ledger.ts';
import { VarLighterError } from '../src/varlighter/errors.ts';
import { localDexForward, openVarLighter, varLighterViews } from '../src/dex/host.ts';
import type { MarketSpec } from '../src/varlighter/model.ts';
import type { LiveView } from '../src/varlighter/views.ts';
import { moduleReader } from './module-read-fixture.ts';

const HOUR = 3_600_000, DAY = 86_400_000;
const T0 = Date.parse('2026-11-27T12:00:00Z');
const ADDR_A = '0x2222222222222222222222222222222222222222';
const ADDR_B = '0x1111111111111111111111111111111111111111';
const HASH_A = accountHashOf(ADDR_A), HASH_B = accountHashOf(ADDR_B);
const FILL_TIME = T0 - 5 * DAY;
const FROM = T0 - 6 * DAY, TO = T0 - 2 * DAY;
const MARKET: MarketSpec = {
  venue: 'entropy', symbol: 'SNDK', name: '', id: 2, coin: 'io:SNDK', mark: 100, index: 100, fundingHourly: 0,
  sizeDecimals: 2, priceDecimals: 4, minBase: 0, minQuote: 10, takerFeeBps: 0.9, deployerFeeScale: 1, growthMode: 'enabled',
};
const fill = (tid: number, fee: string, extra: Record<string, unknown> = {}) => ({
  coin: 'io:SNDK', px: '100', sz: '10', side: 'B', time: FILL_TIME, oid: tid + 1000, tid,
  crossed: true, fee, feeToken: 'USDC', dir: 'Open Long', closedPnl: '0', builderFee: '0', ...extra,
});
const close = (a: number | null, b: number, eps = 1e-9) => { assert.ok(a !== null && Math.abs(a - b) < eps, `${a} ≉ ${b}`); };
const rejects = (work: () => unknown, status: number, pattern?: RegExp, code?: string) => assert.throws(work, (error: unknown) => {
  assert.ok(error instanceof VarLighterError, String(error));
  assert.equal(error.status, status, error.message);
  if (pattern) assert.match(error.message, pattern);
  if (code) assert.equal(error.code, code);
  return true;
});

function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'tp-rebate-ledger-'));
  const file = path.join(dir, 'varlighter.sqlite');
  const store = openVarLighterStore(file);
  let clock = T0;
  let address: string | null = ADDR_A;
  let scalpAddress: string | null = null;
  let fills = [fill(1, '1.0'), fill(2, '0.5')];
  let failFills = false;
  const requests: string[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { type: string };
    requests.push(body.type);
    if (body.type === 'userFees') return Response.json({ userCrossRate: '0.00045', userAddRate: '0.00015', activeReferralDiscount: '0', activeStakingDiscount: { discount: '0' } });
    if (body.type === 'allMids') return Response.json({ HYPE: '60' });
    if (body.type === 'candleSnapshot') return Response.json([{ t: Math.floor(FILL_TIME / HOUR) * HOUR, c: '50' }]);
    if (body.type === 'userFillsByTime') return failFills ? new Response('busy', { status: 503 }) : Response.json(fills);
    throw new Error('unexpected ' + body.type);
  }) as typeof fetch;
  const collector = createEntropyCostCollector({
    store, fetchImpl, now: () => clock, signalFor: () => AbortSignal.timeout(1000),
    entropyAccounts: () => ({ ...(address ? { entropy: address } : {}), ...(scalpAddress ? { entropy_scalp: scalpAddress } : {}) }), assumedFeeBps: () => 0.2, markets: () => [MARKET],
  });
  const ledger = createRebateLedger({
    tables: () => store.rebateLedgerTables(), tablesError: () => store.rebateLedgerTablesError(), now: () => clock,
    basis: collector.rebateBasis, accounts: collector.rebateAccounts, knownAccount: collector.rebateAccountKnown,
  });
  return {
    dir, file, store, collector, ledger, requests,
    setClock: (value: number) => { clock = value; },
    setAddress: (value: string | null) => { address = value; },
    setScalpAddress: (value: string | null) => { scalpAddress = value; },
    setFailFills: (value: boolean) => { failFills = value; },
    setFills: (value: typeof fills) => { fills = value; },
    dispose: () => { store.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

const receipt = (source: 'self' | 'referrer', amount: string, reference: string, extra: Record<string, unknown> = {}) => ({
  account: 'entropy', accountHash: HASH_A, from: FROM, to: TO, source, amount, asset: 'HYPE', receivedAt: T0 - DAY, reference,
  priceUsd: '50', priceAt: T0 - DAY, priceSource: 'HL 1h close', ...extra,
});
const TX1 = '0x' + 'ab'.repeat(32), TX2 = '0x' + 'cd'.repeat(32), TX3 = '0x' + 'ef'.repeat(32);

test('两来源独立对账：预期不记为实收、部分到账、更正追加修订、凭证去重与实际净成本', async () => {
  const f = fixture();
  try {
    await f.collector.sync(false);
    f.setClock(T0 + HOUR);
    const fetchesBefore = f.requests.length;

    const created = f.ledger.createPeriod({ account: 'entropy', accountHash: HASH_A, from: FROM, to: TO });
    assert.equal(created.created, true);
    let detail = created.view.detail!;
    assert.equal(detail.basis.coverage.state, 'complete');
    assert.equal(detail.basis.fills, 2);
    close(detail.basis.usdcFeeUsd, 1.5);
    close(detail.sources.self.expectedUsd, 1.2);
    close(detail.sources.referrer.expectedUsd, 0.75);
    // 交易时口径：按成交时刻 HYPE 50 折合，与领币价分开
    close(detail.sources.self.expectedHypeAtTrade, 0.024);
    assert.equal(detail.sources.self.tradeHypePriceUsd, 50);
    // 预期不会自动成为实收
    assert.deepEqual([detail.sources.self.status, detail.sources.referrer.status, detail.status], ['pending', 'pending', 'pending']);
    assert.equal(detail.sources.self.receivedUsd, 0);
    assert.equal(detail.sources.self.entries.length, 0);

    detail = f.ledger.addReceipt(receipt('self', '0.024', TX1)).view.detail!;
    assert.equal(detail.sources.self.status, 'reconciled');
    assert.equal(detail.sources.referrer.status, 'pending');
    assert.equal(detail.status, 'partial');

    const ref = f.ledger.addReceipt(receipt('referrer', '0.01', TX2));
    detail = ref.view.detail!;
    assert.equal(detail.sources.referrer.status, 'partial');
    close(detail.sources.referrer.diffUsd, -0.25);
    close(detail.sources.referrer.toleranceUsd, 0.015);
    assert.equal(detail.sources.self.status, 'reconciled', '推荐返还的状态不影响自返');

    // 同一凭证、同一内容：幂等去重；同一凭证不同内容：拒绝
    const again = f.ledger.addReceipt(receipt('referrer', '0.01', TX2));
    assert.equal(again.duplicate, true);
    assert.equal(again.entryId, ref.entryId);
    assert.equal(again.view.detail!.sources.referrer.entries.length, 1);
    // 同一凭证、同一期同一来源但内容不同（金额、价格、价格时刻或备注）：不静默当重复，提示去更正
    rejects(() => f.ledger.addReceipt(receipt('referrer', '0.02', TX2)), 409, /更正/, 'duplicate_reference_differs');
    rejects(() => f.ledger.addReceipt(receipt('referrer', '0.01', TX2, { priceUsd: '51' })), 409, undefined, 'duplicate_reference_differs');
    rejects(() => f.ledger.addReceipt(receipt('referrer', '0.01', TX2, { priceAt: T0 - DAY + 1 })), 409, undefined, 'duplicate_reference_differs');
    rejects(() => f.ledger.addReceipt(receipt('referrer', '0.01', TX2, { note: '另一条备注' })), 409, undefined, 'duplicate_reference_differs');
    rejects(() => f.ledger.addReceipt(receipt('self', '0.01', TX2.toUpperCase().replace('0X', '0x'))), 409, /已录入/, 'duplicate_reference');

    // 更正：追加新修订，旧值保留；修订号过期拒绝
    const entry = detail.sources.referrer.entries[0]!;
    const corrected = f.ledger.correctReceipt({ entryId: entry.entryId, revision: 1, amount: '0.015', asset: 'HYPE', receivedAt: T0 - DAY, priceUsd: '50', priceAt: T0 - DAY, reason: '核对链上记录后修正' });
    detail = corrected.view.detail!;
    const fixed = detail.sources.referrer.entries[0]!;
    assert.equal(fixed.current.revision, 2);
    assert.equal(fixed.current.reference, entry.current.reference, '不填凭证引用时沿用原引用');
    assert.deepEqual(fixed.history.map(item => [item.revision, item.action, item.amount, item.reason]), [[1, 'create', '0.01', null], [2, 'correct', '0.015', '核对链上记录后修正']]);
    assert.equal(detail.sources.referrer.status, 'reconciled');
    assert.equal(detail.status, 'reconciled');
    rejects(() => f.ledger.correctReceipt({ entryId: entry.entryId, revision: 1, amount: '0.016', asset: 'HYPE', receivedAt: T0 - DAY, reason: 'x1' }), 409, /已被更正/);
    // 应答丢失后原样重发同一更正：按已成功返回，不追加修订
    const resent = f.ledger.correctReceipt({ entryId: entry.entryId, revision: 1, amount: '0.015', asset: 'HYPE', receivedAt: T0 - DAY, priceUsd: '50', priceAt: T0 - DAY, reason: '核对链上记录后修正' });
    assert.equal(resent.duplicate, true);
    assert.equal(resent.view.detail!.sources.referrer.entries[0]!.history.length, 2);
    rejects(() => f.ledger.correctReceipt({ entryId: entry.entryId, revision: 2, amount: '0.015', asset: 'HYPE', receivedAt: T0 - DAY, priceUsd: '50', priceAt: T0 - DAY, reason: '没改' }), 400, /无需更正/);

    // 完整期：实际净成本 = 实扣 − 实收（领币时口径）
    close(detail.receivedTotalUsd, 1.95);
    close(detail.actualNetCostUsd, 1.5 - 1.95);
    assert.deepEqual(detail.netCostReasons, []);

    // 缺领币价：该来源不可核对，另一来源不受影响；作废后恢复
    const noPrice = f.ledger.addReceipt(receipt('self', '0.001', TX3, { priceUsd: undefined, priceAt: undefined, priceSource: undefined }));
    detail = noPrice.view.detail!;
    assert.equal(detail.sources.self.status, 'unverifiable');
    assert.match(detail.sources.self.reasons.join(), /缺领币时价格/);
    assert.equal(detail.sources.referrer.status, 'reconciled');
    assert.equal(detail.status, 'unverifiable');
    assert.equal(detail.actualNetCostUsd, null);
    const voidEntry = detail.sources.self.entries.find(item => item.entryId === noPrice.entryId)!;
    detail = f.ledger.voidReceipt({ entryId: voidEntry.entryId, revision: 1, reason: '录错了' }).view.detail!;
    assert.equal(detail.sources.self.status, 'reconciled');
    assert.equal(detail.sources.self.entries.find(item => item.entryId === noPrice.entryId)!.voided, true);
    rejects(() => f.ledger.voidReceipt({ entryId: voidEntry.entryId, revision: 2, reason: '再作废' }), 409, /已作废/);
    assert.equal(f.ledger.voidReceipt({ entryId: voidEntry.entryId, revision: 1, reason: '录错了' }).duplicate, true, '重发同一作废按已成功返回');
    // 作废记录的凭证不再占用去重
    assert.equal(f.ledger.addReceipt(receipt('self', '0.001', TX3)).created, true);

    // 领币价时刻与收款时间相差过大：不可核对
    const far = f.ledger.addReceipt(receipt('self', '0.002', 'payout-2026-11-26', { priceAt: T0 - 3 * DAY }));
    assert.equal(far.view.detail!.sources.self.status, 'unverifiable');
    assert.match(far.view.detail!.sources.self.reasons.join(), /24 小时/);

    // 重开页面（新视图）可复查；保存与读取不发任何网络请求
    const reopened = f.ledger.view({ account: 'entropy', from: String(FROM), to: String(TO) });
    assert.equal(reopened.summaries.length, 1);
    assert.equal(reopened.detail!.sources.referrer.entries[0]!.history.length, 2);
    assert.equal(f.requests.length, fetchesBefore, '对账读写不发网络请求');
  } finally { f.dispose(); }
});

test('成交覆盖：期末未到、未同步到期末、期初覆盖未知或成交集合变化都不可核对，且显示原因', async () => {
  const f = fixture();
  try {
    // 没有同步记录
    rejects(() => f.ledger.createPeriod({ account: 'entropy', accountHash: HASH_B, from: FROM, to: TO }), 400, /未知的账户代次/);
    const noSync = f.ledger.createPeriod({ account: 'entropy', accountHash: HASH_A, from: FROM, to: TO }).view.detail!;
    assert.equal(noSync.basis.coverage.state, 'no_sync');
    assert.equal(noSync.sources.self.expectedUsd, null);
    assert.equal(noSync.actualNetCostUsd, null);

    await f.collector.sync(false);
    f.setClock(T0 + HOUR);
    let detail = f.ledger.view({ account: 'entropy', from: FROM, to: TO }).detail!;
    assert.equal(detail.basis.coverage.state, 'complete');
    assert.equal(detail.basisChanged, true, '保存时没有成交、现在有：提示成交集合变化');

    // 期末未到
    const open = f.ledger.createPeriod({ account: 'entropy', accountHash: HASH_A, from: T0 - HOUR, to: T0 + 2 * DAY }).view.detail!;
    assert.equal(open.basis.coverage.state, 'open');
    const openReceipt = f.ledger.addReceipt({ ...receipt('self', '0.001', TX1), from: T0 - HOUR, to: T0 + 2 * DAY, receivedAt: T0, priceAt: T0 });
    assert.equal(openReceipt.view.detail!.sources.self.status, 'unverifiable');
    assert.match(openReceipt.view.detail!.sources.self.reasons.join(), /尚未结束/);

    // 期末过了但游标没跟上
    f.setClock(T0 + 3 * DAY);
    assert.equal(f.ledger.view({ account: 'entropy', from: T0 - HOUR, to: T0 + 2 * DAY }).detail!.basis.coverage.state, 'syncing');

    // 旧版本写的同步状态没有 coveredFromMs：期初覆盖未知
    const raw = f.store.state<Record<string, Record<string, unknown>>>(ENTROPY_COST_SYNC_KEY)!;
    delete raw[HASH_A]!.coveredFromMs;
    f.store.setState(ENTROPY_COST_SYNC_KEY, raw, T0 + 3 * DAY);
    detail = f.ledger.view({ account: 'entropy', from: FROM, to: TO }).detail!;
    assert.equal(detail.basis.coverage.state, 'unknown_start');
    assert.equal(detail.sources.referrer.expectedUsd, null);
    close(detail.sources.referrer.expectedObservedUsd, 0.75);
    assert.match(detail.netCostReasons.join(), /期初以来/);

    // 重叠结算期拒绝，同一结算期重复保存是幂等
    rejects(() => f.ledger.createPeriod({ account: 'entropy', accountHash: HASH_A, from: FROM + DAY, to: TO + DAY }), 409, /重叠/);
    assert.equal(f.ledger.createPeriod({ account: 'entropy', accountHash: HASH_A, from: FROM, to: TO }).created, false);
    // 非 USDC 计费：预期为 null
    f.setFills([fill(1, '1.0'), fill(9, '0.001', { feeToken: 'HYPE' })]);
    await f.collector.sync(true);
    detail = f.ledger.view({ account: 'entropy', from: FROM, to: TO }).detail!;
    assert.equal(detail.basis.nonUsdcFeeCount, 1);
    assert.equal(detail.sources.self.expectedUsd, null);
    assert.match(detail.netCostReasons.join(), /非 USDC/);
  } finally { f.dispose(); }
});

test('账户与账户代次隔离：切换账户或换地址后不串期次，旧代次仍可复查', async () => {
  const f = fixture();
  try {
    await f.collector.sync(false);
    f.setClock(T0 + HOUR);
    f.ledger.createPeriod({ account: 'entropy', accountHash: HASH_A, from: FROM, to: TO });
    f.ledger.addReceipt(receipt('self', '0.024', TX1));
    const scalp = f.ledger.view({ account: 'entropy_scalp' });
    assert.equal(scalp.accountHash, null);
    assert.deepEqual(scalp.summaries, []);
    rejects(() => f.ledger.addReceipt({ ...receipt('self', '0.024', TX2), account: 'entropy_scalp' }), 404);

    f.setAddress(ADDR_B);
    const current = f.ledger.view({ account: 'entropy' });
    assert.equal(current.currentHash, HASH_B);
    assert.equal(current.accountHash, HASH_B);
    assert.deepEqual(current.summaries, []);
    assert.deepEqual(current.generations.map(item => [item.hash, item.current, item.periods]), [[HASH_B, true, 0], [HASH_A, false, 1]]);
    const old = f.ledger.view({ account: 'entropy', hash: HASH_A, from: FROM, to: TO });
    assert.equal(old.detail!.sources.self.status, 'reconciled');
    assert.doesNotMatch(JSON.stringify(old), new RegExp(ADDR_A.slice(2), 'i'));
    rejects(() => f.ledger.view({ account: 'entropy', hash: HASH_A, from: FROM, to: TO + HOUR }), 404);
  } finally { f.dispose(); }
});

test('输入严格校验：非法金额、币种、时间与疑似密钥一律拒绝，凭证引用只存脱敏片段', async () => {
  const f = fixture();
  try {
    await f.collector.sync(false);
    f.setClock(T0 + HOUR);
    f.ledger.createPeriod({ account: 'entropy', accountHash: HASH_A, from: FROM, to: TO });
    for (const amount of ['0', '-1', '1e-3', 'abc', '0.1.2', '', ' ', '1,000', 'Infinity', '00.1', '0x10'] as unknown[]) {
      rejects(() => f.ledger.addReceipt(receipt('self', amount as string, TX1)), 400);
    }
    rejects(() => f.ledger.addReceipt(receipt('self', '1', TX1, { asset: 'hype' })), 400, /币种/);
    rejects(() => f.ledger.addReceipt(receipt('self', '1', TX1, { receivedAt: T0 + DAY })), 400, /晚于当前/);
    rejects(() => f.ledger.addReceipt(receipt('self', '1', TX1, { receivedAt: FROM - 1 })), 400, /早于结算期/);
    rejects(() => f.ledger.addReceipt(receipt('self', '1', TX1, { receivedAt: 1.5 })), 400);
    rejects(() => f.ledger.addReceipt(receipt('self', '1', TX1, { priceAt: undefined })), 400, /价格时刻/);
    rejects(() => f.ledger.addReceipt(receipt('self', '1', TX1, { priceUsd: '0' })), 400);
    rejects(() => f.ledger.addReceipt({ ...receipt('self', '1', TX1), extra: 1 }), 400, /不认识的字段/);
    rejects(() => f.ledger.createPeriod({ account: 'entropy', accountHash: HASH_A, from: TO, to: FROM }), 400);
    rejects(() => f.ledger.createPeriod({ account: 'entropy', accountHash: HASH_A, from: FROM - 90 * DAY, to: FROM - 10 * DAY }), 400, /62 天/);
    rejects(() => f.ledger.createPeriod({ account: 'entropy', accountHash: 'ZZ', from: FROM, to: TO }), 400);

    const secrets = [
      'a'.repeat(64), '0x' + 'a'.repeat(63), 'privatekey:abcd', 'sk-Abc123Def456Ghi789Jkl012', 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0NTY3ODkw',
    ];
    for (const reference of secrets) rejects(() => f.ledger.addReceipt(receipt('self', '1', reference)), 400, /凭证引用/);
    rejects(() => f.ledger.addReceipt(receipt('self', '1', 'has space')), 400);
    const mnemonic = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
    rejects(() => f.ledger.addReceipt(receipt('self', '1', TX1, { note: mnemonic })), 400, /助记词/);
    rejects(() => f.ledger.addReceipt(receipt('self', '1', TX1, { note: 'api_key: xyz' })), 400, /密钥/);
    assert.equal(rebateSecretProblem('第 3 期返佣，链上已确认'), null);

    const tx = parseRebateReference(TX1);
    assert.equal(tx.kind, 'tx');
    assert.equal(tx.masked, `${TX1.slice(0, 8)}…${TX1.slice(-4)}`);
    const saved = f.ledger.addReceipt(receipt('self', '0.024', TX1));
    const stored = JSON.stringify(saved.view);
    assert.ok(!stored.includes(TX1), '交易哈希原文不出现在视图里');
    const db = new DatabaseSync(f.file);
    try {
      const rows = db.prepare('SELECT * FROM rebate_receipts').all();
      assert.ok(!JSON.stringify(rows).includes(TX1.slice(10, 40)), '交易哈希原文不落库');
    } finally { db.close(); }
  } finally { f.dispose(); }
});

test('只追加：台账代码只有 INSERT 与 SELECT，库里只有表与索引（库复制要求）；建表失败只让本功能不可用', async () => {
  const source = readFileSync(new URL('../src/varlighter/rebate-ledger.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\b(UPDATE|DELETE|REPLACE|DROP|ALTER)\s/);
  const f = fixture();
  try {
    await f.collector.sync(false);
    f.setClock(T0 + HOUR);
    f.ledger.createPeriod({ account: 'entropy', accountHash: HASH_A, from: FROM, to: TO });
    f.ledger.addReceipt(receipt('self', '0.024', TX1));
    const db = new DatabaseSync(f.file);
    try {
      const other = db.prepare("SELECT type, name FROM sqlite_master WHERE type NOT IN ('table', 'index')").all();
      assert.deepEqual(other, []);
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'rebate_%' ORDER BY name").all() as { name: string }[]).map(row => row.name);
      assert.deepEqual(tables, ['rebate_periods', 'rebate_receipts']);
    } finally { db.close(); }
  } finally { f.dispose(); }

  const missing = createRebateLedger({ tables: () => null, tablesError: () => 'disk I/O error', now: () => T0, basis: () => { throw new Error('不应读取'); }, accounts: () => [{ key: 'entropy', hash: HASH_A }], knownAccount: () => true });
  const view = missing.view({ account: 'entropy' });
  assert.equal(view.available, false);
  assert.equal(view.error, 'disk I/O error');
  rejects(() => missing.createPeriod({ account: 'entropy', accountHash: HASH_A, from: FROM, to: TO }), 503);
});

test('同一库重开（重启或回退后再升级）：结算期与凭证仍在，旧表与列不受影响', async () => {
  const f = fixture();
  try {
    await f.collector.sync(false);
    f.setClock(T0 + HOUR);
    f.ledger.createPeriod({ account: 'entropy', accountHash: HASH_A, from: FROM, to: TO });
    f.ledger.addReceipt(receipt('self', '0.024', TX1));
    f.store.close();
    const reopened = openVarLighterStore(f.file);
    try {
      const tables = reopened.rebateLedgerTables()!;
      assert.equal(tables.periods('entropy', HASH_A).length, 1);
      assert.equal(tables.receipts('entropy', HASH_A, FROM, TO).length, 1);
      assert.equal(reopened.entropyFillsAll(HASH_A, 0, T0 + DAY).length, 2);
    } finally { reopened.close(); }
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('路由与鉴权：只读令牌与未登录都不能读写，会话可以；全程不调用交易或划转，实盘口径不变', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tp-rebate-http-'));
  const calls: string[] = [];
  const holder = openVarLighter(dir, {
    fetchImpl: (async (url: unknown, init?: RequestInit) => {
      calls.push(`${String(url)} ${String(init?.body ?? '')}`);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { type?: string } : {};
      if (body.type === 'userFees') return Response.json({ userCrossRate: '0.00045', userAddRate: '0.00015', activeReferralDiscount: '0', activeStakingDiscount: { discount: '0' } });
      if (body.type === 'allMids') return Response.json({ HYPE: '60' });
      if (body.type === 'candleSnapshot') return Response.json([{ t: Math.floor(FILL_TIME / HOUR) * HOUR, c: '50' }]);
      if (body.type === 'userFillsByTime') return Response.json([fill(1, '1.0'), fill(2, '0.5')]);
      return Response.json({});
    }) as typeof fetch,
    connect: () => { calls.push('WS'); throw new Error('unexpected socket'); },
    accounts: () => ({ accounts: { entropy: { address: ADDR_A } }, problem: null }),
    now: () => T0 + HOUR,
  }, () => {});
  const engine = holder.engine;
  assert.ok(engine, holder.error ?? '引擎启动失败');
  t.after(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });
  const forward = localDexForward(varLighterViews(holder), () => {});
  assert.equal((await forward.page({ method: 'POST', path: 'entropy-cost/sync', query: [], body: {} })).status, 200);
  const liveBefore = (await forward.page({ method: 'GET', path: 'live', query: [] })).body as LiveView;

  const r = await moduleReader(t, { varlighter: forward }, ['public', 'system', 'portfolio']);
  const login = await fetch(r.base + '/login?token=fixture-page-access', { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const post = (route: string, body: unknown, headers: Record<string, string>) => fetch(r.base + '/api/varlighter/' + route, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const session = { cookie, 'x-pa-executor': '1' };
  const periodBody = { account: 'entropy', accountHash: HASH_A, from: FROM, to: TO };

  // 只读令牌：GET 与 POST 都被拒；未登录写入被拒
  assert.equal((await r.read('/api/varlighter/rebate-ledger?account=entropy')).status, 403);
  assert.equal((await post('rebate-ledger/period', periodBody, { authorization: `Bearer ${r.token}` })).status, 403);
  const anonymous = await post('rebate-ledger/period', periodBody, { 'x-pa-executor': '1' });
  assert.ok(anonymous.status === 401 || anonymous.status === 403, `未登录 ${anonymous.status}`);
  // 进程内转发带 noFetch（只读令牌与 MCP 的路径）也被拒
  assert.equal((await forward.page({ method: 'GET', path: 'rebate-ledger', query: [['account', 'entropy']], noFetch: true })).status, 403);
  assert.equal((await forward.page({ method: 'POST', path: 'rebate-ledger/period', query: [], body: periodBody, noFetch: true })).status, 403);

  const saved = await post('rebate-ledger/period', periodBody, session);
  assert.equal(saved.status, 200, await saved.clone().text());
  const receiptAns = await post('rebate-ledger/receipt', receipt('self', '0.024', TX1), session);
  assert.equal(receiptAns.status, 200, await receiptAns.clone().text());
  assert.equal(((await receiptAns.json()) as RebateWriteResult).view.detail!.sources.self.status, 'reconciled');
  const bad = await post('rebate-ledger/receipt', receipt('self', '1e3', TX2), session);
  assert.equal(bad.status, 400);
  assert.equal(((await bad.json()) as { code: string }).code, 'invalid_params');
  const read = await r.page(`/api/varlighter/rebate-ledger?account=entropy&from=${FROM}&to=${TO}`);
  assert.equal(read.status, 200);
  const view = await read.json() as RebateLedgerView;
  assert.equal(view.detail!.sources.self.entries.length, 1);
  assert.equal((await r.page('/api/varlighter/rebate-ledger?account=other')).status, 400);

  // 没有任何交易所写请求（下单、撤单、划转都走 /exchange），也没有开连接；实盘当日盈亏与限额不变
  assert.ok(calls.every(call => !/\/exchange\b/.test(call) && call !== 'WS'), calls.join('\n'));
  const liveAfter = (await forward.page({ method: 'GET', path: 'live', query: [] })).body as LiveView;
  assert.deepEqual([liveAfter.todayNetUsd, liveAfter.totals, liveAfter.settings.limits], [liveBefore.todayNetUsd, liveBefore.totals, liveBefore.settings.limits]);
});

const dropCoveredFrom = (f: ReturnType<typeof fixture>, hash: string, at: number) => {
  const raw = f.store.state<Record<string, Record<string, unknown>>>(ENTROPY_COST_SYNC_KEY)!;
  delete raw[hash]!.coveredFromMs;
  f.store.setState(ENTROPY_COST_SYNC_KEY, raw, at);
};
const coveredFrom = (f: ReturnType<typeof fixture>, hash: string) =>
  (f.store.state<Record<string, Record<string, unknown>>>(ENTROPY_COST_SYNC_KEY)![hash]!.coveredFromMs ?? null) as number | null;

test('覆盖起点：从旧版本升级（游标 > 0、无覆盖起点）后由真实同步补上，失败或游标未推进的一轮不补；回退再升级从再升级后重新计起', async () => {
  const f = fixture();
  try {
    await f.collector.sync(false);
    assert.equal(coveredFrom(f, HASH_A), T0 - 30 * DAY, '首轮从 30 天前起采：覆盖起点就是首轮起点');
    f.ledger.createPeriod({ account: 'entropy', accountHash: HASH_A, from: FROM, to: TO });
    // 模拟 v0.202.0 写下的状态：游标 > 0，没有 coveredFromMs
    dropCoveredFrom(f, HASH_A, T0);
    f.setClock(T0 + HOUR);
    assert.equal(f.ledger.view({ account: 'entropy', from: FROM, to: TO }).detail!.basis.coverage.state, 'unknown_start');

    // 升级后第一轮成交读取失败：游标不动，不写覆盖起点
    f.setFailFills(true);
    await f.collector.sync(true);
    assert.equal(coveredFrom(f, HASH_A), null);
    f.setFailFills(false);

    // 下一轮连续成功、与已覆盖段相接：覆盖起点 = 本轮起点（上次游标 − 1 分钟重叠）
    f.setClock(T0 + 2 * HOUR);
    await f.collector.sync(true);
    assert.equal(coveredFrom(f, HASH_A), T0 - 60_000);
    // 升级前开始的期仍不能证明期初已采全
    assert.equal(f.ledger.view({ account: 'entropy', from: FROM, to: TO }).detail!.basis.coverage.state, 'unknown_start');
    // 升级后开始的期：期末过去且游标越过期末后是 complete
    const after = { account: 'entropy', accountHash: HASH_A, from: T0 + 2 * HOUR + 1, to: T0 + 4 * HOUR };
    f.ledger.createPeriod(after);
    f.setClock(T0 + 5 * HOUR);
    await f.collector.sync(true);
    assert.equal(coveredFrom(f, HASH_A), T0 - 60_000, '已有覆盖起点后不再改动');
    assert.equal(f.ledger.view({ account: 'entropy', from: after.from, to: after.to }).detail!.basis.coverage.state, 'complete');

    // 回退到旧版本又升级：旧版本重写状态时丢掉覆盖起点，再升级后从再升级后的第一轮重新计起
    dropCoveredFrom(f, HASH_A, T0 + 5 * HOUR);
    f.setClock(T0 + 6 * HOUR);
    await f.collector.sync(true);
    const restarted = coveredFrom(f, HASH_A)!;
    assert.ok(restarted > T0 + 4 * HOUR && restarted < T0 + 6 * HOUR, String(restarted));
    assert.equal(f.ledger.view({ account: 'entropy', from: after.from, to: after.to }).detail!.basis.coverage.state, 'unknown_start', '再升级前开始的期回到不可证明');
    // 凭证与期次本身不受影响
    assert.equal(f.ledger.view({ account: 'entropy' }).summaries.length, 2);
  } finally { f.dispose(); }
});

test('账户类型绑定：不能把一个账户的代次摘要记到另一个账户下；换地址后旧代次仍可保存与复查', async () => {
  const f = fixture();
  try {
    f.setScalpAddress(ADDR_B);
    await f.collector.sync(false);
    f.setClock(T0 + HOUR);
    // 主账户的代次只在主账户下可用
    rejects(() => f.ledger.createPeriod({ account: 'entropy_scalp', accountHash: HASH_A, from: FROM, to: TO }), 400, /未知的账户代次/);
    rejects(() => f.ledger.createPeriod({ account: 'entropy', accountHash: HASH_B, from: FROM, to: TO }), 400, /未知的账户代次/);
    assert.equal(f.ledger.createPeriod({ account: 'entropy_scalp', accountHash: HASH_B, from: FROM, to: TO }).created, true);
    assert.equal(f.ledger.createPeriod({ account: 'entropy', accountHash: HASH_A, from: FROM, to: TO }).created, true);

    // 主账户换到新地址：旧代次（同步时见过）仍可新建期次，已有期次可复查；新代次不能跑到剥头皮下
    const ADDR_C = '0x3333333333333333333333333333333333333333', HASH_C = accountHashOf(ADDR_C);
    f.setAddress(ADDR_C);
    await f.collector.sync(true);
    assert.equal(f.ledger.createPeriod({ account: 'entropy', accountHash: HASH_A, from: TO, to: TO + DAY }).created, true);
    assert.equal(f.ledger.view({ account: 'entropy', hash: HASH_A, from: FROM, to: TO }).detail!.accountHash, HASH_A);
    rejects(() => f.ledger.createPeriod({ account: 'entropy_scalp', accountHash: HASH_C, from: FROM, to: TO }), 400, /未知的账户代次/);
  } finally { f.dispose(); }
});

test('上限：每代次 400 个结算期（列表 60 期分页）、每期 100 条有效记录（作废不计）、每条 50 次修订（作废不受限）', async () => {
  const f = fixture();
  try {
    await f.collector.sync(false);
    f.setClock(T0 + HOUR);
    const tables = f.store.rebateLedgerTables()!;
    const base = T0 - 60 * DAY;
    const bound = { at: T0, fingerprint: '', digest: '0:0:0:0:0', fills: 0, coverage: 'complete' as const, usdcFeeUsd: 0, expectedSelfRebateUsd: 0, expectedReferrerRebateUsd: 0 };
    for (let i = 0; i < 400; i++) tables.addPeriod({ accountKey: 'entropy', accountHash: HASH_A, from: base + i * HOUR, to: base + (i + 1) * HOUR, createdAt: T0, basis: bound });
    rejects(() => f.ledger.createPeriod({ account: 'entropy', accountHash: HASH_A, from: FROM, to: TO }), 409, undefined, 'period_limit');
    const first = f.ledger.view({ account: 'entropy' });
    assert.equal(first.summaries.length, 60);
    assert.equal(first.hasMore, true);
    const second = f.ledger.view({ account: 'entropy', before: first.summaries.at(-1)!.from });
    assert.equal(second.summaries[0]!.from, first.summaries.at(-1)!.from - HOUR);
    let pages = 2, last = second;
    while (last.hasMore) { last = f.ledger.view({ account: 'entropy', before: last.summaries.at(-1)!.from }); pages++; }
    assert.equal(pages, 7);
    assert.equal(last.summaries.at(-1)!.from, base);

    // 每期 100 条有效记录
    const period = { from: base, to: base + HOUR };
    const add = (i: number) => f.ledger.addReceipt({ ...receipt('self', '0.001', `pay-${i}`), ...period, receivedAt: base + 10, priceAt: base + 10 });
    let lastAdded: RebateWriteResult | null = null;
    for (let i = 0; i < 100; i++) lastAdded = add(i);
    rejects(() => add(100), 409, /有效收款记录/, 'entry_limit');
    const victim = lastAdded!.view.detail!.sources.self.entries[0]!;
    f.ledger.voidReceipt({ entryId: victim.entryId, revision: 1, reason: '测试作废' });
    assert.equal(add(100).created, true, '作废的不计入每期上限');

    // 每条 50 次修订；到上限后仍可作废
    const target = f.ledger.view({ account: 'entropy', from: period.from, to: period.to }).detail!.sources.self.entries.find(item => !item.voided)!;
    let revision = target.current.revision;
    for (let i = 1; revision < 50; i++) {
      f.ledger.correctReceipt({ entryId: target.entryId, revision, amount: `0.00${i + 1}`.slice(0, 8), asset: 'HYPE', receivedAt: base + 10 + i, priceUsd: '50', priceAt: base + 10, reason: `更正 ${i}` });
      revision++;
    }
    rejects(() => f.ledger.correctReceipt({ entryId: target.entryId, revision, amount: '0.9', asset: 'HYPE', receivedAt: base + 10, reason: '超限' }), 409, /仍可作废/, 'revision_limit');
    const voided = f.ledger.voidReceipt({ entryId: target.entryId, revision, reason: '到上限后作废' });
    assert.equal(voided.view.detail!.sources.self.entries.find(item => item.entryId === target.entryId)!.current.revision, 51);
  } finally { f.dispose(); }
});

test('疑似密钥：分段抄写的 64 位十六进制与带编号的助记词也拒绝，普通备注不误伤', () => {
  const hex = 'ab12cd34ef56'.repeat(6).slice(0, 64);
  assert.ok(rebateSecretProblem(hex.match(/.{1,8}/g)!.join(' ')));
  assert.ok(rebateSecretProblem(hex.match(/.{1,16}/g)!.join('-')));
  const words = ['abandon', 'ability', 'able', 'about', 'above', 'absent', 'absorb', 'abstract', 'absurd', 'abuse', 'access', 'accident'];
  assert.match(rebateSecretProblem(words.map((word, i) => `${i + 1}. ${word}`).join(' '))!, /助记词/);
  assert.match(rebateSecretProblem(words.map((word, i) => `${i + 1}-${word}`).join(', '))!, /助记词/);
  assert.match(rebateSecretProblem(words.map((word, i) => `(${i + 1})${word}`).join('\n'))!, /助记词/);
  assert.equal(rebateSecretProblem('2026-11-01 12:00:00 到 2026-11-02 12:00:00、2026-11-03 08:00:00 与 2026-11-04 09:30:00 分四次领取 1.234 HYPE'), null);
  assert.equal(rebateSecretProblem('第 3 期返佣，链上已确认'), null);
});

test('性能：5 万笔成交的结算期，列表只用 SQL 聚合，逐笔指纹只给详情与保存算并按成交修订号缓存', async t => {
  const f = fixture();
  try {
    await f.collector.sync(false);
    f.setClock(T0 + HOUR);
    const start = T0 - 20 * DAY;
    const rows = Array.from({ length: 50_000 }, (_, i) => ({
      accountHash: HASH_A, tid: 1_000_000 + i, oid: 2_000_000 + i, cloid: null, time: start + i * 20_000, coin: 'io:SNDK', side: 'B' as const, dir: 'Open Long',
      crossed: true, px: 100, sz: 1, notionalUsd: 100, feeUsd: 0.009, feeToken: 'USDC', builderFeeUsd: 0, closedPnl: 0,
      livePositionId: null, livePurpose: null, assumedFeeBps: 0.2, catalogFeeBps: 0.9, deployerFeeScale: 1, growthMode: 'enabled',
      hlCrossRate: 0.00045, hlReferralDiscount: 0, hlStakingDiscount: 0, hypePriceUsd: 50, recordedAt: T0,
    }));
    f.store.upsertEntropyFills(rows);
    const to = start + 15 * DAY;
    const timeIt = <T>(work: () => T): [T, number] => { const t0 = performance.now(); const out = work(); return [out, performance.now() - t0]; };
    const [light, lightMs] = timeIt(() => f.collector.rebateBasis(HASH_A, start, to));
    assert.equal(light.fills, 50_000);
    assert.equal(light.fingerprint, null);
    const [full, fullMs] = timeIt(() => f.collector.rebateBasis(HASH_A, start, to, true));
    assert.equal(full.fingerprint?.length, 32);
    assert.equal(full.digest, light.digest);
    const [, cachedMs] = timeIt(() => f.collector.rebateBasis(HASH_A, start, to, true));
    const [, saveMs] = timeIt(() => f.ledger.createPeriod({ account: 'entropy', accountHash: HASH_A, from: start, to }));
    const [list, listMs] = timeIt(() => f.ledger.view({ account: 'entropy' }));
    assert.equal(list.summaries[0]!.basisChanged, false);
    const [detail, detailMs] = timeIt(() => f.ledger.view({ account: 'entropy', from: start, to }));
    assert.equal(detail.detail!.basis.fills, 50_000);
    t.diagnostic(`聚合 ${lightMs.toFixed(1)}ms；逐笔指纹 ${fullMs.toFixed(1)}ms；缓存命中 ${cachedMs.toFixed(2)}ms；保存结算期 ${saveMs.toFixed(1)}ms；列表 ${listMs.toFixed(1)}ms；详情（缓存命中）${detailMs.toFixed(1)}ms`);
    assert.ok(cachedMs < 5, `缓存命中 ${cachedMs}ms`);
    assert.ok(lightMs < 1000 && fullMs < 3000, `聚合 ${lightMs}ms，指纹 ${fullMs}ms`);
    // 新成交到达后缓存失效，列表用聚合摘要发现变化
    f.store.upsertEntropyFills([{ ...rows[0]!, tid: 9_000_000, time: start + 5 }]);
    assert.equal(f.ledger.view({ account: 'entropy' }).summaries[0]!.basisChanged, true);
  } finally { f.dispose(); }
});
