// Multi-venue same-account L205 claims tests for cex-wick:
// 1. Gate + Bitget ref-counted Binance (`oil`) sharing within cex-wick + external exclusion (locks, native_spread_rules, Apyx).
// 2. Bitget `platform` reuse isolation against native-spread without blocking Gate on the same symbol.
// 3. Restart adoption, overlap alerting, shrinkTo with dirtyVenues preservation, fail-closed reads, and WorkerClaimsClient stale/timeout guards.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { CLAIM_REPLY_TIMEOUT_MS, L205_LOCAL_STALE_MS, WorkerClaimsClient, type WorkerClaimMessage } from '../src/cex-wick/claims.ts';
import { readLocalVenueL205 } from '../src/cex-wick/scanner.ts';
import { isWickWorkerMessage, isWickWorkerRequest } from '../src/cex-wick/worker-protocol.ts';
import { accountKey, ContractError, type AccountBinding } from '../src/contracts.ts';
import { WickClaimArbiter } from '../src/service/cex-wick-claims.ts';

const OIL_BINANCE: AccountBinding = {
  venue: 'binance',
  environment: 'mainnet',
  accountId: '10008899',
  accountMode: 'portfolio-margin',
  credentialVersion: 1,
};
const PLAT_BITGET: AccountBinding = {
  venue: 'bitget',
  environment: 'mainnet',
  accountId: '20007766',
  accountMode: 'one-way',
  credentialVersion: 1,
};
const BIN_PREFIX = `${accountKey(OIL_BINANCE)}:`;
const BG_PREFIX = `${accountKey(PLAT_BITGET)}:`;

function executorDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE locks (resource TEXT PRIMARY KEY, job_id TEXT NOT NULL);
    CREATE TABLE native_spread_rules (id TEXT PRIMARY KEY, json TEXT NOT NULL, ended INTEGER NOT NULL DEFAULT 0);
  `);
  return db;
}

function setup(opts: {
  peer?: () => ReadonlySet<string>;
  oilBinance?: boolean;
  platformBitget?: boolean;
} = {}) {
  const db = executorDb();
  const alerts: string[] = [];
  let failRead: Error | null = null;
  let oilBinance = opts.oilBinance ?? true;
  let platformBitget = opts.platformBitget ?? true;
  const arbiter = new WickClaimArbiter({
    readLocal: () => {
      if (failRead) throw failRead;
      const binance = oilBinance ? readLocalVenueL205(db, accountKey(OIL_BINANCE), 'binance') : new Map<string, string>();
      for (const sym of opts.peer?.() ?? []) {
        if (!binance.has(sym)) binance.set(sym, 'Apyx 占用');
      }
      const bitget = platformBitget ? readLocalVenueL205(db, accountKey(PLAT_BITGET), 'bitget') : new Map<string, string>();
      return { binance, gate: new Map(), bitget };
    },
    scope: () => ({ oilBinance, platformGate: false, platformBitget }),
    log: () => undefined,
    alert: text => alerts.push(text),
  });
  return {
    db,
    arbiter,
    alerts,
    failReads: (err: Error | null) => { failRead = err; },
    setScope: (next: { oilBinance?: boolean; platformBitget?: boolean }) => {
      if (next.oilBinance !== undefined) oilBinance = next.oilBinance;
      if (next.platformBitget !== undefined) platformBitget = next.platformBitget;
    },
  };
}

function nativeCheck(arbiter: WickClaimArbiter, venues: readonly ('binance' | 'bitget')[], symbol: string, starting = false): void {
  const sym = symbol.trim().toUpperCase();
  const normalized = sym.endsWith('USDT') ? sym : `${sym}USDT`;
  if (starting) throw new ContractError(409, 'cex_wick_starting', 'starting');
  const held = arbiter.heldSymbols();
  if (venues.includes('binance') && (held.binance.has(sym) || held.binance.has(normalized))) {
    throw new ContractError(409, 'cex_wick_busy', `${normalized} binance busy`);
  }
  if (venues.includes('bitget') && (held.bitget.has(sym) || held.bitget.has(normalized))) {
    throw new ContractError(409, 'cex_wick_busy', `${normalized} bitget busy`);
  }
}

const busyError = (code: string) => (error: unknown) =>
  error instanceof ContractError && error.status === 409 && error.code === code;

test('L205 多所 Binance 共享引用计数：Gate 与 Bitget 可同时申请同标的，仅双所均释放后归还 Binance', () => {
  const { db, arbiter } = setup({ oilBinance: true, platformBitget: false });

  // Native confirmation holds AAAUSDT -> both Gate and Bitget blocked
  nativeCheck(arbiter, ['binance'], 'AAAUSDT');
  db.prepare('INSERT INTO locks (resource, job_id) VALUES (?, ?)').run(`${BIN_PREFIX}AAAUSDT`, 'job-1');

  const first = arbiter.decide(['gate:AAAUSDT', 'bitget:AAAUSDT', 'gate:BBBUSDT', 'bitget:BBBUSDT'], 'scan');
  assert.deepEqual(first.granted.sort(), ['bitget:BBBUSDT', 'gate:BBBUSDT']);
  assert.equal(first.denied.length, 2);
  assert.equal(arbiter.heldSymbols().binance.has('BBBUSDT'), true);

  // Release Gate only -> Bitget still holds BBBUSDT on oil Binance
  arbiter.release(['gate:BBBUSDT']);
  assert.equal(arbiter.heldSymbols().binance.has('BBBUSDT'), true);
  assert.throws(() => nativeCheck(arbiter, ['binance'], 'bbb'), busyError('cex_wick_busy'));

  // Release Bitget too -> oil Binance BBBUSDT finally released
  arbiter.release(['bitget:BBBUSDT']);
  assert.equal(arbiter.heldSymbols().binance.has('BBBUSDT'), false);
  nativeCheck(arbiter, ['binance'], 'BBBUSDT');
});

test('L205 Bitget 平台复用隔离：native-spread Bitget 占用仅拦截 bitget:SYM，不影响 gate:SYM', () => {
  const { db, arbiter } = setup({ oilBinance: true, platformBitget: true });

  // native-spread rule on Bitget + Hyperliquid (does not use Binance)
  db.prepare('INSERT INTO native_spread_rules (id, json, ended) VALUES (?, ?, 0)')
    .run('rule-wif', JSON.stringify({ ticket: { symbol: 'WIFUSDT', longVenue: 'bitget', shortVenue: 'hyperliquid' } }));

  const decision = arbiter.decide(['gate:WIFUSDT', 'bitget:WIFUSDT'], 'start');
  assert.deepEqual(decision.granted, ['gate:WIFUSDT']);
  assert.equal(decision.denied.length, 1);
  assert.equal(decision.denied[0]!.key, 'bitget:WIFUSDT');
  assert.match(decision.denied[0]!.reason, /Bitget/);

  // native-spread tries to open Bitget rule on ETHUSDT while bitget:ETHUSDT held by cex-wick -> 409
  assert.deepEqual(arbiter.decide(['bitget:ETHUSDT'], 'start').granted, ['bitget:ETHUSDT']);
  assert.throws(() => nativeCheck(arbiter, ['bitget'], 'ETHUSDT'), busyError('cex_wick_busy'));

  // Holding gate:SOLUSDT alone should NOT block native-spread on Bitget (unless Binance is also involved)
  assert.deepEqual(arbiter.decide(['gate:SOLUSDT'], 'start').granted, ['gate:SOLUSDT']);
  nativeCheck(arbiter, ['bitget'], 'SOLUSDT');
  assert.throws(() => nativeCheck(arbiter, ['binance'], 'SOLUSDT'), busyError('cex_wick_busy'));
});

test('L205 降级、异常读库 fail-closed、重启接管与 shrinkTo preserveVenues', () => {
  const apyxBusy = new Set<string>(['STRCUSDT']);
  const { db, arbiter, alerts, failReads } = setup({ peer: () => apyxBusy });

  // Apyx peer busy rejects both venues
  assert.equal(arbiter.decide(['gate:STRCUSDT', 'bitget:STRCUSDT'], 'start').denied.length, 2);

  // DB failure fail-closed denies all requests without granting
  failReads(new Error('sqlite corrupted'));
  const failRes = arbiter.decide(['gate:NEWUSDT'], 'scan');
  assert.deepEqual(failRes.granted, []);
  assert.match(failRes.denied[0]!.reason, /fail-closed/);
  failReads(null);

  // Restart adoption with overlapping native rule emits alert without losing held state
  arbiter.beginGeneration();
  db.prepare('INSERT INTO locks (resource, job_id) VALUES (?, ?)').run(`${BG_PREFIX}ORDIUSDT`, 'job-bg');
  arbiter.ready(['bitget:ORDIUSDT', 'gate:XRPUSDT']);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0]!, /bitget:ORDIUSDT/);

  // shrinkTo preserves dirty venue claims while releasing clean venue claims not in unsettled ledger
  arbiter.shrinkTo([], new Set(['bitget']));
  assert.equal(arbiter.has('bitget:ORDIUSDT'), true, 'dirty Bitget venue preserved');
  assert.equal(arbiter.has('gate:XRPUSDT'), false, 'clean Gate venue shrunk');
});

test('WorkerClaimsClient 协议校验、250ms 占用过期/超时拒绝与 L205 快照查询', async () => {
  let now = 1_000_000;
  const posted: WorkerClaimMessage[] = [];
  const client = new WorkerClaimsClient(msg => posted.push(msg), {
    now: () => now,
    replyTimeoutMs: 80,
    staleMs: 500,
  });

  // Before any snapshot: localBlocked fails closed
  assert.throws(() => client.localBlocked(), /尚未收到/);

  client.onLocal(1, {
    binance: [['STRCUSDT', 'Apyx 占用']],
    gate: [],
    bitget: [['WIFUSDT', '原生 Bitget 占用']],
  }, null);

  const local = client.localBlocked();
  assert.equal(local.reasonFor('gate', 'STRCUSDT'), 'Apyx 占用');
  assert.equal(local.reasonFor('gate', 'WIFUSDT'), null);
  assert.equal(local.reasonFor('bitget', 'WIFUSDT'), '原生 Bitget 占用');

  // Stale threshold check
  now += L205_LOCAL_STALE_MS + 1;
  assert.throws(() => client.localBlocked(), /已中断/);

  // Reset clock and test claim roundtrip
  now = 1_000_200;
  client.onLocal(2, { binance: [], gate: [], bitget: [] }, null);
  const controller = new AbortController();
  const promise = client.claim(['gate:DOGEUSDT', 'bitget:DOGEUSDT'], 'scan', controller.signal);
  assert.equal(posted.length, 1);
  const req = posted[0]!;
  assert.equal(req.type, 'claim');
  if (req.type === 'claim') {
    assert.equal(isWickWorkerMessage({ type: 'claim', id: req.id, keys: req.keys, reason: req.reason }), true);
    client.onReply(req.id, {
      granted: ['gate:DOGEUSDT'],
      denied: [{ key: 'bitget:DOGEUSDT', reason: 'Bitget 占用' }],
    });
  }
  const reply = await promise;
  assert.deepEqual(reply.granted, ['gate:DOGEUSDT']);
  assert.deepEqual(reply.denied, [{ key: 'bitget:DOGEUSDT', reason: 'Bitget 占用' }]);

  // Unanswered claim times out and emits release
  const timeoutPromise = client.claim(['gate:ADAUSDT'], 'start', controller.signal);
  const timedOut = await timeoutPromise;
  assert.deepEqual(timedOut.granted, []);
  assert.ok(CLAIM_REPLY_TIMEOUT_MS > 0);
  assert.equal(posted.at(-1)?.type, 'release');

  assert.equal(isWickWorkerRequest({ type: 'l205Local', seq: 1, blocked: { binance: [], gate: [], bitget: [] }, error: null }), true);
  client.close();
});
