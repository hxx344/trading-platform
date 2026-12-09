// Same-account L205 claims of an aster-wick engine on the oil Binance account (docs/aster-wick.md 22): the main
// thread's arbiter, the worker's claim client and the message checks. The interleavings of 22.4 are built one by one
// against the same synchronous checks the executor runs for native spreads and Apyx. Local stand-ins only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { WorkerClaimsClient, type WorkerClaimMessage } from '../src/aster-wick/claims.ts';
import { readLocalBinanceL205 } from '../src/aster-wick/scanner.ts';
import { isWickWorkerMessage, isWickWorkerRequest } from '../src/aster-wick/worker-protocol.ts';
import { accountKey, ContractError, type AccountBinding } from '../src/contracts.ts';
import { WickClaimArbiter } from '../src/service/aster-wick-claims.ts';

const OIL: AccountBinding = { venue: 'binance', environment: 'mainnet', accountId: '10008899', accountMode: 'portfolio-margin', credentialVersion: 1 };
const LOCK_PREFIX = `${accountKey(OIL)}:`;

function executorDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE locks (resource TEXT PRIMARY KEY, job_id TEXT NOT NULL);
    CREATE TABLE native_spread_rules (id TEXT PRIMARY KEY, json TEXT NOT NULL, ended INTEGER NOT NULL DEFAULT 0);`);
  return db;
}

function setup(peer: () => ReadonlySet<string> = () => new Set()) {
  const db = executorDb();
  const alerts: string[] = [];
  let failRead: Error | null = null;
  const arbiter = new WickClaimArbiter({
    readLocal: () => {
      if (failRead) throw failRead;
      const blocked = readLocalBinanceL205(db, accountKey(OIL));
      for (const symbol of peer()) if (!blocked.has(symbol)) blocked.set(symbol, 'Apyx 占用');
      return blocked;
    },
    log: () => undefined,
    alert: text => alerts.push(text),
  });
  return { db, arbiter, alerts, failReads: (error: Error | null) => { failRead = error; } };
}

/** The executor's native-spread check for a Binance leg (src/service/main.ts checkExternalNativeConflict), wick part. */
function nativeCheck(busySymbols: () => Set<string>, starting: () => boolean, symbol: string): void {
  const sym = symbol.trim().toUpperCase();
  const normalized = sym.endsWith('USDT') ? sym : `${sym}USDT`;
  if (starting()) throw new ContractError(409, 'aster_wick_starting', 'starting');
  const busy = busySymbols();
  if (busy.has(sym) || busy.has(normalized)) throw new ContractError(409, 'aster_wick_busy', `${normalized} busy`);
}

/** Native confirm: check, then lock in the same synchronous step (src/legs/acceptance.ts confirmInTransaction). */
function nativeConfirm(db: DatabaseSync, arbiter: WickClaimArbiter, symbol: string): void {
  nativeCheck(() => arbiter.heldSymbols(), () => false, symbol);
  db.prepare('INSERT INTO locks (resource, job_id) VALUES (?, ?)').run(`${LOCK_PREFIX}${symbol}`, `job-${symbol}`);
}

/** Native rule start: check, then the active rule row in the same synchronous step (src/native-spread/rules.ts start). */
function nativeRuleStart(db: DatabaseSync, arbiter: WickClaimArbiter, symbol: string): void {
  nativeCheck(() => arbiter.heldSymbols(), () => false, symbol);
  db.prepare('INSERT INTO native_spread_rules (id, json, ended) VALUES (?, ?, 0)')
    .run(`rule-${symbol}`, JSON.stringify({ ticket: { symbol, longVenue: 'binance', shortVenue: 'aster' } }));
}

const busyError = (code: string) => (error: unknown) => error instanceof ContractError && error.status === 409 && error.code === code;

test('L205 裁决 R1：原生确认先于申请则申请被拒；申请先于原生确认则原生返回 409', () => {
  const { db, arbiter } = setup();
  nativeConfirm(db, arbiter, 'AAAUSDT');
  const first = arbiter.decide(['AAAUSDT', 'BBBUSDT']);
  assert.deepEqual(first.granted, ['BBBUSDT']);
  assert.deepEqual(first.denied, [{ symbol: 'AAAUSDT', reason: '执行器合约锁占用（含在途或待人工处理任务）' }]);
  assert.equal(arbiter.has('AAAUSDT'), false);
  assert.throws(() => nativeConfirm(db, arbiter, 'BBBUSDT'), busyError('aster_wick_busy'));
  assert.throws(() => nativeCheck(() => arbiter.heldSymbols(), () => false, 'bbb'), busyError('aster_wick_busy'), '裸币名按 USDT 合约归一');
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM locks').get() as { n: number }).n, 1, '被拒的原生确认没有写锁');
});

test('L205 裁决 R2：规则启动与申请两种顺序', () => {
  const { db, arbiter } = setup();
  nativeRuleStart(db, arbiter, 'CCCUSDT');
  assert.deepEqual(arbiter.decide(['CCCUSDT']).denied.map(d => d.reason), ['原生跨所套利规则占用（同 Binance 账户 L205 隔离）']);
  assert.deepEqual(arbiter.decide(['DDDUSDT']).granted, ['DDDUSDT']);
  assert.throws(() => nativeRuleStart(db, arbiter, 'DDDUSDT'), busyError('aster_wick_busy'));
});

test('L205 裁决 R4：Apyx 与申请两种顺序', () => {
  const apyxBusy = new Set<string>();
  const { arbiter } = setup(() => apyxBusy);
  apyxBusy.add('STRCUSDT');
  assert.deepEqual(arbiter.decide(['STRCUSDT']).denied, [{ symbol: 'STRCUSDT', reason: 'Apyx 占用' }]);
  apyxBusy.clear();
  assert.deepEqual(arbiter.decide(['STRCUSDT']).granted, ['STRCUSDT']);
  // Apyx's own check reads the wick's busy symbols (src/service/main.ts peerBusySymbols).
  assert.equal(arbiter.heldSymbols().has('STRCUSDT'), true);
});

test('L205 裁决 R6/R7：释放处理前原生被拒、处理后放行；释放后被原生抢先则重新申请被拒', () => {
  const { db, arbiter } = setup();
  arbiter.decide(['EEEUSDT']);
  assert.throws(() => nativeConfirm(db, arbiter, 'EEEUSDT'), busyError('aster_wick_busy'), '释放在途时仍挡住原生');
  arbiter.release(['EEEUSDT']);
  nativeConfirm(db, arbiter, 'EEEUSDT');
  assert.deepEqual(arbiter.decide(['EEEUSDT']).granted, [], '原生已占用，重新申请被拒');
  arbiter.release(['EEEUSDT', 'NOTHELD']);
});

test('L205 裁决：读库失败整批拒绝（fail-closed）；本地读数推送带错误', () => {
  const { arbiter, failReads } = setup();
  failReads(new Error('database is locked'));
  const result = arbiter.decide(['FFFUSDT', 'GGGUSDT']);
  assert.deepEqual(result.granted, []);
  assert.equal(result.denied.length, 2);
  assert.match(result.denied[0]!.reason, /读取同账户 L205 占用失败.*database is locked/);
  assert.deepEqual(arbiter.localSnapshot(), { blocked: [], error: 'database is locked' });
  assert.throws(() => arbiter.localBlocked(), /database is locked/);
});

test('L205 裁决 R12：ready 用冷启动期间获准的标的加强制占用整体替换旧占用，强制占用与原生冲突只告警', () => {
  const { db, arbiter, alerts } = setup();
  arbiter.decide(['OLD1USDT', 'OLD2USDT']);
  arbiter.beginGeneration();
  assert.equal(arbiter.has('OLD1USDT'), true, '新一代就绪前旧占用保持');
  arbiter.decide(['NEWUSDT']);
  nativeConfirm(db, arbiter, 'POSUSDT'); // a bypass of the arbiter (e.g. rebalance) while the wick holds a position there
  arbiter.ready(['POSUSDT', 'OLD2USDT']);
  assert.deepEqual([...arbiter.heldSymbols()].sort(), ['NEWUSDT', 'OLD2USDT', 'POSUSDT']);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0]!, /POSUSDT 同时被 Aster 接针占用/);
  arbiter.localSnapshot();
  assert.equal(alerts.length, 1, '同一冲突只告警一次');
  db.exec('DELETE FROM locks');
  arbiter.localSnapshot();
  db.prepare('INSERT INTO locks (resource, job_id) VALUES (?, ?)').run(`${LOCK_PREFIX}POSUSDT`, 'job-2');
  arbiter.localSnapshot();
  assert.equal(alerts.length, 2, '冲突消失后再次出现会重新告警');
});

test('L205 裁决：崩溃后收缩为账本未结清标的，清空', () => {
  const { arbiter } = setup();
  arbiter.decide(['AAAUSDT', 'BBBUSDT', 'CCCUSDT']);
  arbiter.shrinkTo(['bbbusdt', 'ZZZUSDT']);
  assert.deepEqual([...arbiter.heldSymbols()].sort(), ['BBBUSDT', 'ZZZUSDT']);
  arbiter.clear();
  assert.deepEqual([...arbiter.heldSymbols()], []);
});

// ---- the worker's claim client --------------------------------------------------------------------------------------

function client(options: { replyTimeoutMs?: number; staleMs?: number; now?: () => number } = {}) {
  const sent: WorkerClaimMessage[] = [];
  const claims = new WorkerClaimsClient(message => sent.push(structuredClone(message)), options);
  return { claims, sent };
}

test('工作线程申请：一次只在途一笔，答复按编号匹配，未问到的标的不算获准', async () => {
  const { claims, sent } = client();
  const signal = new AbortController().signal;
  const pending = claims.claim(['aaausdt', 'BBBUSDT', 'AAAUSDT'], 'scan', signal);
  assert.deepEqual(sent, [{ type: 'claim', id: 1, symbols: ['AAAUSDT', 'BBBUSDT'], reason: 'scan' }]);
  const second = await claims.claim(['CCCUSDT'], 'start', signal);
  assert.deepEqual(second.granted, []);
  assert.match(second.denied[0]!.reason, /仍在等待主线程裁决/);
  claims.onReply(99, { granted: ['AAAUSDT'], denied: [] });
  claims.onReply(1, { granted: ['AAAUSDT', 'XXXUSDT'], denied: [{ symbol: 'BBBUSDT', reason: '原生跨所套利规则占用' }] });
  assert.deepEqual(await pending, { granted: ['AAAUSDT'], denied: [{ symbol: 'BBBUSDT', reason: '原生跨所套利规则占用' }] });
  assert.deepEqual(await claims.claim([], 'scan', signal), { granted: [], denied: [] });
});

test('L205 裁决：申请超时按全部被拒并立即补发释放，迟到答复丢弃；主线程按序处理后不残留占用', async () => {
  const { claims, sent } = client({ replyTimeoutMs: 20 });
  const { arbiter } = setup();
  const result = await claims.claim(['HHHUSDT'], 'scan', new AbortController().signal);
  assert.deepEqual(result.granted, []);
  assert.match(result.denied[0]!.reason, /未裁决/);
  assert.deepEqual(sent, [
    { type: 'claim', id: 1, symbols: ['HHHUSDT'], reason: 'scan' },
    { type: 'release', symbols: ['HHHUSDT'] },
  ]);
  // The main thread was stalled: it now handles both messages in port order and grants late.
  for (const message of sent) {
    if (message.type === 'claim') claims.onReply(message.id, arbiter.decide(message.symbols));
    else arbiter.release(message.symbols);
  }
  assert.deepEqual([...arbiter.heldSymbols()], [], '迟到的批准被紧随其后的释放撤销');
});

test('工作线程申请：停止时在途申请按被拒并释放，之后的申请直接拒绝', async () => {
  const { claims, sent } = client();
  const abort = new AbortController();
  const pending = claims.claim(['III'], 'autoResume', abort.signal);
  abort.abort();
  assert.match((await pending).denied[0]!.reason, /停止/);
  assert.deepEqual(sent.at(-1), { type: 'release', symbols: ['III'] });
  claims.close();
  assert.match((await claims.claim(['JJJ'], 'scan', new AbortController().signal)).denied[0]!.reason, /停止/);
});

test('工作线程本地 L205：未收到、超过 3 秒、带错误都抛出；旧推送被忽略', () => {
  let at = 1_000;
  const { claims } = client({ now: () => at });
  assert.throws(() => claims.localBlocked(), /尚未收到/);
  claims.onLocal(2, [['AAAUSDT', '执行器合约锁占用']], null);
  assert.deepEqual([...claims.localBlocked()], [['AAAUSDT', '执行器合约锁占用']]);
  claims.onLocal(1, [], null);
  assert.equal(claims.localBlocked().size, 1, '乱序的旧推送不覆盖');
  at += 3_001;
  assert.throws(() => claims.localBlocked(), /推送已中断 3 秒/);
  claims.onLocal(3, [], 'disk I/O error');
  assert.throws(() => claims.localBlocked(), /读取同账户 L205 占用失败：disk I\/O error/);
  claims.onLocal(4, [], null);
  assert.equal(claims.localBlocked().size, 0);
});

test('线程协议：申请、释放、答复、本地推送与就绪强制占用的格式校验', () => {
  assert.equal(isWickWorkerMessage({ type: 'claim', id: 1, symbols: ['A'], reason: 'scan' }), true);
  assert.equal(isWickWorkerMessage({ type: 'claim', id: 1, symbols: ['A'], reason: 'other' }), false);
  assert.equal(isWickWorkerMessage({ type: 'claim', id: 1.5, symbols: ['A'], reason: 'scan' }), false);
  assert.equal(isWickWorkerMessage({ type: 'release', symbols: ['A', 2] }), false);
  assert.equal(isWickWorkerMessage({ type: 'release', symbols: [] }), true);
  assert.equal(isWickWorkerMessage({ type: 'ready', mirror: {} }), false, '就绪必须带强制占用');
  assert.equal(isWickWorkerMessage({ type: 'ready', mirror: {}, forcedClaims: ['A'] }), true);
  assert.equal(isWickWorkerRequest({ type: 'claimReply', id: 1, granted: ['A'], denied: [{ symbol: 'B', reason: 'r' }] }), true);
  assert.equal(isWickWorkerRequest({ type: 'claimReply', id: 1, granted: ['A'], denied: [{ symbol: 'B' }] }), false);
  assert.equal(isWickWorkerRequest({ type: 'l205Local', seq: 1, at: 1, blocked: [['A', 'r']], error: null }), true);
  assert.equal(isWickWorkerRequest({ type: 'l205Local', seq: 1, at: 1, blocked: [['A']], error: null }), false);
  assert.equal(isWickWorkerRequest({ type: 'l205Local', seq: 1, at: 1, blocked: [], error: 3 }), false);
});
