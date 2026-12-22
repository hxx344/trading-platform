// OKX 原生 1:3 多账户 40× 甜点档凭据池与全局单令牌轮转调度故障注入测试（T1–T8，全离线，零实盘请求）：
// - T1：一期 v1 SQLite（user_version=1、活跃持仓、未决单与 L234 barrier）+ v1 专户文件无损迁至 v2，及 user_version=99 fail-closed；
// - T2：凭据池安全边界（跨来源 UID 去重、标签去重、只读 Key、逐仓、满 16 户、轮换换 UID、全链路零明文泄露、L207 删改瞬时吊销且 L205 声明不丢）；
// - T3：多 UID 字典序加锁与第 2 号失败回滚释放第 1 号锁（409 uid_lock_busy 零发单）、持仓/attention/未决/barrier 移除拦截、停用号跳过开仓仍允许单号只减（L084）；
// - T4：单号 40× 甜点档硬帽（935/950 & 50,000）与单号覆写/KORU 硬帽精确十进制裁剪、达帽自动移出轮转、全池满帽 409 pool_all_capped；
// - T5：全局单令牌 Round-Robin 均衡轮转与混模（one-way/hedge）零串账、同主号探针 0 并发/0 SMP、批间冷却与基差/资金费门控、unhedgedEwyQty 按 UID 隔离；
// - T6：故障单号隔离（pause_all vs isolate_faulty：IOC 耗尽 / uncertain / L234 滞留 / 保证金率告警）与 memoryLedgerBlocked 任意策略锁停全池；
// - T7：进程重启按 UID 隔离恢复（仅持令牌/未决号转 attention，已齐平健康号保持 open，零自动发撤单）、多号歧义 400 account_id_required 与单号独立修复/L233 交接；
// - T8：串行收盘调仓（同 mainUid 先减后加防 SMP + L234 归零、950 股红线自动/手动三路径及 preview_stale 防绕过）与串行只减平仓 + /stop 优雅排空 + 一键全平。
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { add, cmp, isZero, sub } from '../src/decimal.ts';
import { createOkxKoruEngine } from '../src/exdiv-arb/okx-koru/engine.ts';
import { createOkxKoruAccounts } from '../src/exdiv-arb/okx-koru/okx-accounts.ts';
import { createOkxKoruClient } from '../src/exdiv-arb/okx-koru/okx-client.ts';
import { computeAccountOpenHeadroomEwy } from '../src/exdiv-arb/okx-koru/pool-scheduler.ts';
import { openOkxKoruStore } from '../src/exdiv-arb/okx-koru/store.ts';
import {
  defaultOkxKoruConfig,
  EXDIV_OKX_ACCOUNT_FILE,
  formatOkxKoruClOrdId,
  MAX_POOL_DEDICATED_ACCOUNTS,
  OKX_EWY_DEFAULT_MAX_SHARES,
  OKX_EWY_INST_ID,
  OKX_EWY_SYMBOL,
  OKX_EWY_TIER2_CROSSOVER_SHARES,
  OKX_EWY_ULY,
  OKX_KORU_DB_FILE,
  OKX_KORU_DEFAULT_MAX_SHARES,
  OKX_KORU_INST_ID,
  OKX_KORU_SCHEMA_VERSION,
  OKX_KORU_SYMBOL,
  OKX_KORU_ULY,
  type OkxKoruEngine,
  type OkxKoruEngineOptions,
  type OkxKoruJob,
  type OkxKoruOrderRecord,
  type OkxKoruUidLock,
} from '../src/exdiv-arb/okx-koru/types.ts';
import { openExDivArb } from '../src/service/exdiv-arb.ts';
import {
  FakeOkxKoru,
  type FakeOkxAccount,
  type FakeOkxAccountSpec,
} from './helpers/fake-okx-koru.ts';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';

const signal = () => new AbortController().signal;
const PID_TAG = String(process.pid % 10_000).padStart(4, '0');

function makeUid(suite: number, index: number): string {
  return `88${PID_TAG}${String(suite).padStart(2, '0')}${String(index).padStart(2, '0')}`;
}

function makeCreds(tag: string): { apiKey: string; apiSecret: string; passphrase: string } {
  return {
    apiKey: `okx-pool-key-${tag}`,
    apiSecret: `okx-pool-secret-${tag}-XYZ987`,
    passphrase: `Pass-${tag}-8899`,
  };
}

function configureStandardMarket(fake: FakeOkxKoru): void {
  // 基准整价便于核对 3:1（EWY 100.00 / KORU 50.000 => 300 EWY <-> 200 KORU，150 EWY <-> 100 KORU）
  fake.books[OKX_EWY_INST_ID] = { bid: '100.00', ask: '100.02', tickSz: '0.01', depthSize: '5000', tsOffsetMs: -100 };
  fake.books[OKX_KORU_INST_ID] = { bid: '50.000', ask: '50.020', tickSz: '0.001', depthSize: '5000', tsOffsetMs: -100 };
  fake.indexes[OKX_EWY_ULY] = { idxPx: '100.00', tsOffsetMs: -100 };
  fake.indexes[OKX_KORU_ULY] = { idxPx: '50.000', tsOffsetMs: -100 };
  fake.funding[OKX_EWY_INST_ID] = { fundingRate: '0.00005', nextFundingRate: '0.00005', intervalHours: 8, nextFundingOffsetMs: 3_600_000 };
  fake.funding[OKX_KORU_INST_ID] = { fundingRate: '0.00005', nextFundingRate: '0.00005', intervalHours: 8, nextFundingOffsetMs: 3_600_000 };
}

interface PoolHarness {
  dir: string;
  fake: FakeOkxKoru;
  engine: OkxKoruEngine;
  alerts: { category: string; text: string }[];
  sleepCalls: number[];
}

function createPoolHarness(
  t: test.TestContext,
  opts: {
    prefix?: string;
    nowMs?: number;
    extraAccounts?: FakeOkxAccountSpec[];
    engineOverrides?: Partial<OkxKoruEngineOptions & { store?: ReturnType<typeof openOkxKoruStore> }>;
    onSleep?: (ms: number, sig?: AbortSignal) => void | Promise<void>;
  } = {},
): PoolHarness {
  const dir = makeTempDir(opts.prefix ?? 'tp-okx-pool-');
  const fake = new FakeOkxKoru(opts.nowMs ?? Date.UTC(2026, 11, 22, 16, 0, 0), {
    extraAccounts: opts.extraAccounts,
  });
  configureStandardMarket(fake);

  const alerts: { category: string; text: string }[] = [];
  const sleepCalls: number[] = [];
  const engine = createOkxKoruEngine({
    dataDir: dir,
    fetchImpl: (url, init) => fake.fetch(url, init),
    now: () => fake.clock,
    notify: (category, text) => { alerts.push({ category, text }); },
    notifyOnce: (_key, category, text) => { alerts.push({ category, text }); return true; },
    reconcileOrderGraceMs: 160_000,
    reconcileNotFoundMinGapMs: 10_000,
    handoffReadGapMs: 3_000,
    pendingLagRetryDelayMs: 25,
    sleep: async (ms, sig) => {
      sleepCalls.push(ms);
      if (sig?.aborted) return;
      fake.clock += ms;
      if (opts.onSleep) {
        await opts.onSleep(ms, sig);
      }
    },
    ...opts.engineOverrides,
  });
  t.after(() => {
    engine.close();
    removeTempDir(dir);
  });

  return { dir, fake, engine, alerts, sleepCalls };
}

function buildV1Database(
  dir: string,
  params: {
    uid: string;
    nowMs: number;
    ewyQty: string;
    koruQty: string;
    includeUnresolvedOrder: boolean;
    barrierClOrdId: string;
  },
): { jobId: string; settledClOrdId: string; unresolvedClOrdId: string | null } {
  const db = new DatabaseSync(join(dir, OKX_KORU_DB_FILE));
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
    // 严格按一期 v1 建表结构（无 pool_accounts / account_positions 表，orders 表无 uid 列）
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE config (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, json TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE ledger_state (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, json TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE jobs (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        binding_uid TEXT NOT NULL,
        json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE orders (
        cl_ord_id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        batch_index INTEGER NOT NULL,
        role TEXT NOT NULL,
        inst_id TEXT NOT NULL,
        remote_ord_id TEXT,
        status TEXT NOT NULL,
        json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE trade_requests (
        request_id TEXT PRIMARY KEY,
        subject TEXT NOT NULL,
        operation TEXT NOT NULL,
        state TEXT NOT NULL,
        rejection_code TEXT,
        reference_kind TEXT NOT NULL,
        reference_id TEXT NOT NULL,
        payload_hash TEXT,
        response_json TEXT NOT NULL,
        accepted_at INTEGER NOT NULL
      );
      CREATE TABLE alert_dedup (key TEXT PRIMARY KEY, sent_at INTEGER NOT NULL);
    `);

    const cfg = defaultOkxKoruConfig(params.nowMs);
    db.prepare('INSERT INTO config (id, revision, json, updated_at) VALUES (1, ?, ?, ?)').run(
      cfg.revision,
      JSON.stringify(cfg),
      cfg.updatedAt,
    );

    const jobHex14 = '11223344556677';
    const jobId = `okj-${jobHex14}`;
    const settledClOrdId = formatOkxKoruClOrdId(jobHex14, 'mo', 0, 0);
    const unresolvedClOrdId = params.includeUnresolvedOrder
      ? formatOkxKoruClOrdId(jobHex14, 'mo', 1, 0)
      : null;

    const v1Ledger = {
      revision: 5,
      position: {
        status: 'open',
        revision: 4,
        bindingUid: params.uid,
        accountSource: 'dedicated',
        posMode: 'one-way',
        ewyQty: params.ewyQty,
        ewyAvgPx: '100.00',
        koruQty: params.koruQty,
        koruAvgPx: '50.000',
        initialEwyNotionalUsd: Number(params.ewyQty) * 100,
        realizedPnlUsd: 12.34,
        feesUsd: 4.56,
        attentionReason: null,
        openedAt: params.nowMs - 60_000,
        closedAt: null,
        updatedAt: params.nowMs - 10_000,
      },
      rebalanceState: {
        lastAutoNyDate: '2026-12-21',
        lastRunAt: params.nowMs - 30_000,
        lastOutcome: 'completed',
        lastMessage: '一期历史收盘调仓完成',
        lastJobId: jobId,
      },
      settledOrderBarriers: {
        [params.barrierClOrdId]: {
          clOrdId: params.barrierClOrdId,
          remoteOrdId: '900000000000000999',
          instId: OKX_EWY_INST_ID,
          side: 'buy',
          posMode: 'one-way',
          posSide: 'net',
          tdMode: 'cross',
          reduceOnly: false,
          ordType: 'post_only',
          requestedSz: params.ewyQty,
          requestedPx: '100.00',
          filledSz: params.ewyQty,
          status: 'filled',
          settledAt: params.nowMs - 15_000,
          exchangeUpdatedAt: params.nowMs - 15_000,
        },
      },
      pendingAlertHandoffs: [],
      ledgerBlocked: false,
      ledgerBlockReason: null,
      updatedAt: params.nowMs - 10_000,
    };
    db.prepare('INSERT INTO ledger_state (id, revision, json, updated_at) VALUES (1, ?, ?, ?)').run(
      v1Ledger.revision,
      JSON.stringify(v1Ledger),
      v1Ledger.updatedAt,
    );

    const v1Job: OkxKoruJob = {
      id: jobId,
      requestId: 'req-v1-job-1',
      action: 'open',
      status: params.includeUnresolvedOrder ? 'running' : 'completed',
      bindingUid: params.uid,
      totalTargetEwyQty: params.ewyQty,
      completedEwyQty: params.ewyQty,
      completedKoruQty: params.koruQty,
      plannedSlices: params.includeUnresolvedOrder ? 2 : 1,
      completedSlices: 1,
      repostCount: 0,
      hedgeRetryCount: 0,
      stopRequested: false,
      stopReason: null,
      errorMessage: null,
      summary: '一期历史开仓任务',
      orders: [],
      createdAt: params.nowMs - 60_000,
      updatedAt: params.nowMs - 10_000,
      finishedAt: params.includeUnresolvedOrder ? null : params.nowMs - 10_000,
    };
    db.prepare(
      'INSERT INTO jobs (id, request_id, action, status, binding_uid, json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(v1Job.id, v1Job.requestId, v1Job.action, v1Job.status, v1Job.bindingUid, JSON.stringify(v1Job), v1Job.createdAt, v1Job.updatedAt);

    const settledOrder: OkxKoruOrderRecord = {
      clOrdId: settledClOrdId,
      jobId,
      batchIndex: 0,
      role: 'mo',
      instId: OKX_EWY_INST_ID,
      side: 'buy',
      posSide: 'net',
      ordType: 'post_only',
      reduceOnly: false,
      requestedPx: '100.00',
      requestedSz: params.ewyQty,
      remoteOrdId: '900000000000000001',
      status: 'filled',
      filledSz: params.ewyQty,
      bookedFilledSz: params.ewyQty,
      bookedFee: '-2.4',
      hedgedEwySz: '0',
      avgPx: '100.00',
      fee: '-2.4',
      cancelSource: null,
      errorCode: null,
      errorMessage: null,
      fillsByTradeId: {},
      notFoundChecks: 0,
      firstNotFoundAt: null,
      lastNotFoundAt: null,
      sentAt: params.nowMs - 55_000,
      exchangeUpdatedAt: params.nowMs - 50_000,
      createdAt: params.nowMs - 56_000,
      updatedAt: params.nowMs - 50_000,
    };
    db.prepare(
      'INSERT INTO orders (cl_ord_id, job_id, batch_index, role, inst_id, remote_ord_id, status, json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      settledOrder.clOrdId,
      settledOrder.jobId,
      settledOrder.batchIndex,
      settledOrder.role,
      settledOrder.instId,
      settledOrder.remoteOrdId,
      settledOrder.status,
      JSON.stringify(settledOrder),
      settledOrder.createdAt,
      settledOrder.updatedAt,
    );

    if (unresolvedClOrdId) {
      const unresolvedOrder: OkxKoruOrderRecord = {
        ...settledOrder,
        clOrdId: unresolvedClOrdId,
        batchIndex: 1,
        remoteOrdId: null,
        status: 'uncertain',
        filledSz: '0',
        bookedFilledSz: '0',
        bookedFee: '0',
        avgPx: null,
        fee: '0',
        errorMessage: 'v1 遗留未决单',
        createdAt: params.nowMs - 20_000,
        updatedAt: params.nowMs - 15_000,
      };
      db.prepare(
        'INSERT INTO orders (cl_ord_id, job_id, batch_index, role, inst_id, remote_ord_id, status, json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        unresolvedOrder.clOrdId,
        unresolvedOrder.jobId,
        unresolvedOrder.batchIndex,
        unresolvedOrder.role,
        unresolvedOrder.instId,
        unresolvedOrder.remoteOrdId,
        unresolvedOrder.status,
        JSON.stringify(unresolvedOrder),
        unresolvedOrder.createdAt,
        unresolvedOrder.updatedAt,
      );
    }

    db.exec('PRAGMA user_version = 1;');
    return { jobId, settledClOrdId, unresolvedClOrdId };
  } finally {
    db.close();
  }
}

function writeV1DedicatedFile(
  dir: string,
  params: { uid: string; creds: { apiKey: string; apiSecret: string; passphrase: string }; nowMs: number },
): void {
  const payload = {
    userId: params.uid,
    apiKey: params.creds.apiKey,
    apiSecret: params.creds.apiSecret,
    passphrase: params.creds.passphrase,
    accountMode: 'cross',
    posMode: 'one-way',
    credentialVersion: 1,
    savedAt: new Date(params.nowMs - 120_000).toISOString(),
  };
  writeFileSync(join(dir, EXDIV_OKX_ACCOUNT_FILE), `${JSON.stringify(payload)}\n`, { mode: 0o600 });
}

function findPoolRow(engine: OkxKoruEngine, accountId: string) {
  const row = engine.stateView().pool?.accounts.find(a => a.accountId === accountId);
  assert.ok(row, `应存在池账户行 ${accountId}`);
  return row;
}

// ==================== T1：无损迁移与 fail-closed ====================

test('T1：一期 v1 SQLite（含活跃持仓、未决单与 L234 barrier）+ v1 专户文件无损迁至 v2，高版本 user_version=99 fail-closed', async t => {
  const nowMs = Date.UTC(2026, 11, 22, 16, 0, 0);

  // 1. 含未决单与 L234 barrier 的 v1 库 + v1 单户文件迁移
  const dir1 = makeTempDir('tp-okx-pool-t1a-');
  const uid1 = makeUid(1, 1);
  const creds1 = makeCreds('t1a');
  const barrierClOrdId = formatOkxKoruClOrdId('11223344556677', 'mo', 0, 0);
  const seeded1 = buildV1Database(dir1, {
    uid: uid1,
    nowMs,
    ewyQty: '120',
    koruQty: '80',
    includeUnresolvedOrder: true,
    barrierClOrdId,
  });
  writeV1DedicatedFile(dir1, { uid: uid1, creds: creds1, nowMs });

  const fake1 = new FakeOkxKoru(nowMs, {
    defaultAccount: { uid: uid1, ...creds1, posMode: 'net_mode', ewyLong: '120', koruShort: '80' },
  });
  configureStandardMarket(fake1);

  const alerts1: { category: string; text: string }[] = [];
  const engine1 = createOkxKoruEngine({
    dataDir: dir1,
    fetchImpl: (url, init) => fake1.fetch(url, init),
    now: () => fake1.clock,
    notify: (category, text) => { alerts1.push({ category, text }); },
    notifyOnce: (_k, category, text) => { alerts1.push({ category, text }); return true; },
  });
  t.after(() => { engine1.close(); removeTempDir(dir1); });

  // 启动迁移 + 恢复期间零自动发单/撤单
  assert.equal(fake1.count('POST /api/v5/trade/order'), 0, 'v1→v2 迁移与恢复启动严禁自动发单');
  assert.equal(fake1.count('POST /api/v5/trade/cancel-order'), 0, 'v1→v2 迁移与恢复启动严禁自动撤单');

  // 直查 SQLite 核验 user_version=2、pool_accounts、account_positions、orders.uid 与 L234 barrier 完整保留
  const checkDb = new DatabaseSync(join(dir1, OKX_KORU_DB_FILE));
  try {
    const verRow = checkDb.prepare('PRAGMA user_version').get() as { user_version: number };
    assert.equal(verRow.user_version, OKX_KORU_SCHEMA_VERSION, 'SQLite 须自动无损升至 user_version=2');

    const poolRows = checkDb.prepare('SELECT account_id, kind, uid, enabled FROM pool_accounts').all() as {
      account_id: string; kind: string; uid: string; enabled: number;
    }[];
    assert.equal(poolRows.length, 1);
    assert.equal(poolRows[0]!.account_id, 'dedicated');
    assert.equal(poolRows[0]!.kind, 'dedicated');
    assert.equal(poolRows[0]!.uid, uid1);
    assert.equal(poolRows[0]!.enabled, 1);

    const apRows = checkDb.prepare('SELECT uid, account_id, status, json FROM account_positions').all() as {
      uid: string; account_id: string; status: string; json: string;
    }[];
    assert.equal(apRows.length, 1);
    assert.equal(apRows[0]!.uid, uid1);
    assert.equal(apRows[0]!.account_id, 'dedicated');
    assert.equal(apRows[0]!.status, 'attention', '含未决单的 v1 账户重启后须转 attention');
    const apParsed = JSON.parse(apRows[0]!.json) as {
      position: { ewyQty: string; koruQty: string; realizedPnlUsd: number; feesUsd: number };
      rebalanceState: { lastAutoNyDate: string | null; lastOutcome: string | null };
      settledOrderBarriers: Record<string, { clOrdId: string; bindingUid?: string; accountId?: string }>;
    };
    assert.equal(cmp(apParsed.position.ewyQty, '120'), 0);
    assert.equal(cmp(apParsed.position.koruQty, '80'), 0);
    assert.equal(apParsed.position.realizedPnlUsd, 12.34);
    assert.equal(apParsed.position.feesUsd, 4.56);
    assert.equal(apParsed.rebalanceState.lastAutoNyDate, '2026-12-21');
    assert.equal(apParsed.rebalanceState.lastOutcome, 'completed');
    assert.equal(apParsed.settledOrderBarriers[barrierClOrdId]?.bindingUid, uid1, 'L234 barrier 须无损迁入 account_positions 并回填 bindingUid');
    assert.equal(apParsed.settledOrderBarriers[barrierClOrdId]?.accountId, 'dedicated');

    const orderUidRows = checkDb.prepare('SELECT cl_ord_id, uid, status FROM orders ORDER BY batch_index ASC').all() as {
      cl_ord_id: string; uid: string; status: string;
    }[];
    assert.equal(orderUidRows.length, 2);
    assert.equal(orderUidRows[0]!.cl_ord_id, seeded1.settledClOrdId);
    assert.equal(orderUidRows[0]!.uid, uid1, '一期 orders.uid 须按 jobs.binding_uid 回填');
    assert.equal(orderUidRows[1]!.cl_ord_id, seeded1.unresolvedClOrdId);
    assert.equal(orderUidRows[1]!.uid, uid1);
    assert.equal(orderUidRows[1]!.status, 'uncertain');
  } finally {
    checkDb.close();
  }

  const view1 = engine1.stateView();
  assert.equal(view1.pool?.accounts.length, 1);
  assert.equal(view1.pool?.accounts[0]!.accountId, 'dedicated');
  assert.equal(view1.pool?.accounts[0]!.hasUncertainOrder, true);
  assert.equal(view1.pool?.accounts[0]!.status, 'attention');
  assert.equal(JSON.stringify(view1).includes(uid1), false, '迁移后 stateView 不得泄露明文 UID');
  assert.equal(JSON.stringify(view1).includes(creds1.apiSecret), false, '迁移后 stateView 不得泄露 apiSecret');
  assert.ok(alerts1.some(a => a.category === 'exdiv-arb-fault'), '含未决单迁移重启须推送高优故障告警');

  // 2. 纯活跃 open（无未决单）的 v1 库 + v1 文件迁移后须无损保持 open 状态与 barrier
  const dir2 = makeTempDir('tp-okx-pool-t1b-');
  const uid2 = makeUid(1, 2);
  const creds2 = makeCreds('t1b');
  buildV1Database(dir2, {
    uid: uid2,
    nowMs,
    ewyQty: '90',
    koruQty: '60',
    includeUnresolvedOrder: false,
    barrierClOrdId,
  });
  writeV1DedicatedFile(dir2, { uid: uid2, creds: creds2, nowMs });

  const fake2 = new FakeOkxKoru(nowMs, {
    defaultAccount: { uid: uid2, ...creds2, posMode: 'net_mode', ewyLong: '90', koruShort: '60' },
  });
  configureStandardMarket(fake2);
  const engine2 = createOkxKoruEngine({
    dataDir: dir2,
    fetchImpl: (url, init) => fake2.fetch(url, init),
    now: () => fake2.clock,
  });
  t.after(() => { engine2.close(); removeTempDir(dir2); });

  const row2 = findPoolRow(engine2, 'dedicated');
  assert.equal(row2.positionStatus, 'open', '无未决单的 v1 活跃仓位迁至 v2 后须保持 open');
  assert.equal(cmp(row2.ewyQty, '90'), 0);
  assert.equal(cmp(row2.koruQty, '60'), 0);

  // 3. user_version=99 fail-closed 降级
  const dirBad = makeTempDir('tp-okx-pool-t1bad-');
  const badDb = new DatabaseSync(join(dirBad, OKX_KORU_DB_FILE));
  badDb.exec('PRAGMA user_version = 99;');
  badDb.close();
  assert.throws(
    () => openOkxKoruStore(dirBad),
    /版本 99.*fail-closed/,
    'user_version=99 打开状态库必须 fail-closed 抛错',
  );
  const mgr = openExDivArb({ dataDir: dirBad, log() {} });
  t.after(async () => { await mgr.drain(); removeTempDir(dirBad); });
  assert.ok(mgr.engine !== undefined, '主除息套利引擎不得受 OKX 子库高版本降级影响');
  assert.equal(mgr.okxKoru, undefined, 'user_version=99 下 OKX 子引擎须 fail-closed 降级');
  assert.ok(mgr.okxKoruDegradedReason !== null && mgr.okxKoruDegradedReason.includes('99'));
});

// ==================== T2：凭据池安全边界与 L207 瞬时吊销 ====================

test('T2：凭据池安全边界（跨来源去重/标签去重/只读拒接/逐仓拒接/满16户/轮换换UID/零明文泄露）与 L207 瞬时吊销保 L205', async t => {
  const nowMs = Date.UTC(2026, 11, 22, 16, 0, 0);
  const uidA = makeUid(2, 1);
  const mainUidA = makeUid(2, 90);
  const uidB = makeUid(2, 2);
  const uidReadOnly = makeUid(2, 3);
  const uidNative = makeUid(2, 4);
  const uidOil = makeUid(2, 5);

  const credsA1 = makeCreds('t2-a1');
  const credsA2SameUid = makeCreds('t2-a2-same-uid');
  const credsB = makeCreds('t2-b');
  const credsReadOnly = makeCreds('t2-ro');
  const credsNative = makeCreds('t2-nat');
  const credsOil = makeCreds('t2-oil');

  let nativeSnapshot: {
    credentials: { apiKey: string; apiSecret: string; passphrase: string };
    uid: string;
    accountMode: 'cross' | 'isolated' | null;
    savedAt: string | null;
  } | null = {
    credentials: { ...credsA2SameUid },
    uid: uidA,
    accountMode: 'cross',
    savedAt: new Date(nowMs).toISOString(),
  };
  let oilAccountMode: 'cross' | 'isolated' = 'cross';
  let oilUid = uidA;
  let oilCreds = { ...credsA2SameUid };

  const h = createPoolHarness(t, {
    prefix: 'tp-okx-pool-t2-',
    nowMs,
    extraAccounts: [
      { uid: uidA, mainUid: mainUidA, ...credsA1, posMode: 'net_mode' },
      { uid: uidA, mainUid: mainUidA, ...credsA2SameUid, posMode: 'net_mode' },
      { uid: uidB, mainUid: mainUidA, ...credsB, posMode: 'long_short_mode' },
      { uid: uidReadOnly, ...credsReadOnly, perm: 'read_only', posMode: 'net_mode' },
      { uid: uidNative, ...credsNative, posMode: 'net_mode' },
      { uid: uidOil, ...credsOil, posMode: 'net_mode' },
    ],
    engineOverrides: {
      nativeOkxAccount: () => nativeSnapshot,
      oilOkxBinding: {
        venue: 'okx',
        environment: 'mainnet',
        get accountId() { return oilUid; },
        get accountMode() { return oilAccountMode; },
        credentialVersion: 1,
      },
      oilOkxCredentials: {
        get apiKey() { return oilCreds.apiKey; },
        get apiSecret() { return oilCreds.apiSecret; },
        get passphrase() { return oilCreds.passphrase; },
      },
    },
  });

  // 1. 正常添加专户 A
  const addedA = await h.engine.addPoolAccount({
    kind: 'dedicated',
    label: 'Alpha-Main',
    ...credsA1,
  }, signal());
  const idA = addedA.account.accountId;

  // 2. 跨来源真实 UID 去重（dedicated / native / oil 一律 409 duplicate_uid）
  await assert.rejects(
    () => h.engine.addPoolAccount({ kind: 'dedicated', label: 'Duplicate-Ded', ...credsA2SameUid }, signal()),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'duplicate_uid',
    '专户重复同一真实 UID 须抛 409 duplicate_uid',
  );
  await assert.rejects(
    () => h.engine.addPoolAccount({ kind: 'native', label: 'Duplicate-Native' }, signal()),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'duplicate_uid',
    'native 复用账户与已有专户同 UID 须抛 409 duplicate_uid',
  );
  await assert.rejects(
    () => h.engine.addPoolAccount({ kind: 'oil', label: 'Duplicate-Oil' }, signal()),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'duplicate_uid',
    'oil 托管账户与已有专户同 UID 须抛 409 duplicate_uid',
  );

  // 3. 标签去重（忽略大小写）-> 409 account_label_duplicate
  await assert.rejects(
    () => h.engine.addPoolAccount({ kind: 'dedicated', label: 'alpha-main', ...credsB }, signal()),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_label_duplicate',
    '忽略大小写重名标签须抛 409 account_label_duplicate',
  );

  // 4. 只读 Key 拒接 -> 400 read_only_key_rejected
  await assert.rejects(
    () => h.engine.addPoolAccount({ kind: 'dedicated', label: 'ReadOnly-Key', ...credsReadOnly }, signal()),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'read_only_key_rejected',
    '只读权限 OKX Key 须抛 400 read_only_key_rejected',
  );

  // 5. 逐仓账户拒接（native 与 oil）-> 409 okx_not_cross
  nativeSnapshot = { credentials: { ...credsNative }, uid: uidNative, accountMode: 'isolated', savedAt: new Date(nowMs).toISOString() };
  await assert.rejects(
    () => h.engine.addPoolAccount({ kind: 'native', label: 'Iso-Native' }, signal()),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'okx_not_cross',
    '逐仓 native 账户须抛 409 okx_not_cross',
  );
  oilUid = uidOil;
  oilCreds = { ...credsOil };
  oilAccountMode = 'isolated';
  await assert.rejects(
    () => h.engine.addPoolAccount({ kind: 'oil', label: 'Iso-Oil' }, signal()),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'okx_not_cross',
    '逐仓 oil 账户须抛 409 okx_not_cross',
  );

  // 切换全仓后可正常接入 native 与 oil，反向测试 dedicated 重复 native/oil UID 亦被 409 duplicate_uid 拦截
  nativeSnapshot = { credentials: { ...credsNative }, uid: uidNative, accountMode: 'cross', savedAt: new Date(nowMs).toISOString() };
  oilAccountMode = 'cross';
  await h.engine.addPoolAccount({ kind: 'native', label: 'Cross-Native' }, signal());
  await h.engine.addPoolAccount({ kind: 'oil', label: 'Cross-Oil' }, signal());
  await assert.rejects(
    () => h.engine.addPoolAccount({ kind: 'dedicated', label: 'Dup-With-Native', ...credsNative }, signal()),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'duplicate_uid',
  );
  await assert.rejects(
    () => h.engine.addPoolAccount({ kind: 'dedicated', label: 'Dup-With-Oil', ...credsOil }, signal()),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'duplicate_uid',
  );

  // 6. 凭据轮换换了不同 UID 拒接 409 okx_account_changed；换同 UID 新 Key 成功
  await assert.rejects(
    () => h.engine.rotatePoolAccountCredentials({ accountId: idA, ...credsB }, signal()),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'okx_account_changed',
    '凭据轮换指向不同 UID 须抛 409 okx_account_changed',
  );
  const rotatedA = await h.engine.rotatePoolAccountCredentials({ accountId: idA, ...credsA2SameUid }, signal());
  assert.equal(rotatedA.account.accountId, idA);

  // 7. 建仓后全链路零明文 UID 与零明文密钥泄露校验
  await h.engine.refreshMarket(signal());
  const openPrev = await h.engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    accountIds: [idA],
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 0,
  }, signal());
  const opened = await h.engine.executeOpen({ previewId: openPrev.previewId }, 'req-t2-open-1', 'sess-1', signal());
  assert.equal(opened.job.status, 'completed');
  assert.ok(opened.job.orders.length >= 2);
  for (const ord of opened.job.orders) {
    assert.equal('bindingUid' in ord && ord.bindingUid !== undefined, false, 'job.orders[*] 严禁泄露明文 bindingUid');
    assert.ok(typeof ord.uidMasked === 'string' && ord.uidMasked.length > 0 && !ord.uidMasked.includes(uidA));
  }

  const stateJson = JSON.stringify(h.engine.stateView());
  const openReceiptJson = JSON.stringify(opened);
  const forbiddenSecrets = [
    uidA, mainUidA, uidNative, uidOil,
    credsA1.apiKey, credsA1.apiSecret, credsA1.passphrase,
    credsA2SameUid.apiKey, credsA2SameUid.apiSecret, credsA2SameUid.passphrase,
    credsNative.apiKey, credsNative.apiSecret, credsNative.passphrase,
    credsOil.apiKey, credsOil.apiSecret, credsOil.passphrase,
  ];
  for (const secret of forbiddenSecrets) {
    assert.equal(stateJson.includes(secret), false, `stateView() 严禁泄露敏感字段：${secret}`);
    assert.equal(openReceiptJson.includes(secret), false, `executeOpen 回执严禁泄露敏感字段：${secret}`);
  }

  // 8. 满 16 专户拒接 409 pool_full（独立 16 户池测试）
  const extra17: FakeOkxAccountSpec[] = [];
  const creds17: { apiKey: string; apiSecret: string; passphrase: string }[] = [];
  for (let i = 1; i <= MAX_POOL_DEDICATED_ACCOUNTS + 1; i++) {
    const c = makeCreds(`t2-cap-${i}`);
    creds17.push(c);
    extra17.push({ uid: makeUid(22, i), ...c, posMode: 'net_mode' });
  }
  const hFull = createPoolHarness(t, { prefix: 'tp-okx-pool-t2full-', nowMs, extraAccounts: extra17 });
  for (let i = 0; i < MAX_POOL_DEDICATED_ACCOUNTS; i++) {
    await hFull.engine.addPoolAccount({
      kind: 'dedicated',
      label: `Pool-Slot-${i + 1}`,
      ...creds17[i]!,
    }, signal());
  }
  assert.equal(hFull.engine.stateView().pool?.accounts.length, MAX_POOL_DEDICATED_ACCOUNTS);
  await assert.rejects(
    () => hFull.engine.addPoolAccount({
      kind: 'dedicated',
      label: 'Pool-Slot-17',
      ...creds17[MAX_POOL_DEDICATED_ACCOUNTS]!,
    }, signal()),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'pool_full',
    '满 16 个专户后再新增须抛 409 pool_full',
  );

  // 9. L207 外部删除/篡改 exdiv-okx-account.json 后 beforeSend 瞬时触发 409 okx_account_revoked 零发单，同时 l205Claims 仍保留持仓 UID
  // 9a. 底层 assertStillValid() 直接核验删除与篡改均瞬时抛 409 okx_account_revoked
  const l207Dir = makeTempDir('tp-okx-pool-t2l207-');
  t.after(() => removeTempDir(l207Dir));
  const l207Client = createOkxKoruClient({ fetchImpl: (u, i) => h.fake.fetch(u, i), now: () => h.fake.clock });
  const l207Accounts = createOkxKoruAccounts({
    dataDir: l207Dir,
    client: l207Client,
    now: () => h.fake.clock,
    activePositionOrJob: () => false,
  });
  await l207Accounts.addDedicatedEntry({
    accountId: 'acc-l207',
    label: 'L207-Direct',
    ...credsA2SameUid,
    existingUids: new Set(),
  }, signal());
  const resolvedDirect = l207Accounts.resolveEntry({ accountId: 'acc-l207', kind: 'dedicated', expectedUid: uidA });
  writeFileSync(join(l207Dir, EXDIV_OKX_ACCOUNT_FILE), '{"tampered":true}\n', { mode: 0o600 });
  assert.throws(
    () => resolvedDirect.assertStillValid(),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'okx_account_revoked',
    '外部篡改凭据文件后 assertStillValid() 必须瞬时抛 409 okx_account_revoked',
  );

  // 9b. 引擎端到端：发单前夕外部删除 exdiv-okx-account.json -> beforeSend 瞬时阻断零发单，同时 l205Claims() 仍保留持仓 UID 声明
  const openPrev2 = await h.engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    accountIds: [idA],
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 0,
  }, signal());
  const ordersBeforeDelete = h.fake.count('POST /api/v5/trade/order');
  let deletedBeforePlace = false;
  // executeOpen 在 preflightRemoteState 后、下单前刷新公开盘口 GET /api/v5/market/books；此时外部删除凭据文件，确保命中 placeOrder.beforeSend
  h.fake.script('GET /api/v5/market/books', () => {
    if (!deletedBeforePlace) {
      deletedBeforePlace = true;
      unlinkSync(join(h.dir, EXDIV_OKX_ACCOUNT_FILE));
    }
    return null;
  });
  const revokedRun = await h.engine.executeOpen({ previewId: openPrev2.previewId }, 'req-t2-l207-del', 'sess-1', signal());
  assert.equal(deletedBeforePlace, true, '前置条件：须在下单前夕外部删除 exdiv-okx-account.json');
  assert.equal(h.fake.count('POST /api/v5/trade/order'), ordersBeforeDelete, 'L207 外部删档后 beforeSend 必须阻断发单（零新单）');
  assert.equal(revokedRun.job.status, 'failed');
  assert.equal(revokedRun.job.orders[0]?.status, 'not_sent');
  assert.match(revokedRun.job.errorMessage ?? '', /L207|失效|变更/, 'L207 拦截错误须明示凭据失效/文件身份变更');

  // 外部删档后，l205Claims() 必须仍保留已开仓账户 A 的真实 UID 占用声明不丢
  const claimsAfterDelete = h.engine.l205Claims();
  const claimA = claimsAfterDelete.accountClaims?.find(c => c.uid === uidA);
  assert.ok(claimA, '外部删档后 l205Claims().accountClaims 必须继续保留持仓 UID 声明');
  assert.equal(claimA.hasActivePositionOrJob, true);
  assert.deepEqual([...claimA.busySymbols].sort(), [OKX_EWY_SYMBOL, OKX_KORU_SYMBOL].sort());
});

// ==================== T3：多 UID 排序锁与 L205/attention 移除拦截 ====================

test('T3：多 UID 字典序加锁失败回滚释放首锁（409 uid_lock_busy 零发单）、持仓/attention/未决/barrier 禁删与停用号只减（L084）', async t => {
  const nowMs = Date.UTC(2026, 11, 22, 16, 0, 0);
  // 故意倒序添加 UID：uid3 > uid2 > uid1，验证加锁严格按字典序 [uid1, uid2, uid3]
  const uid1 = makeUid(3, 1);
  const uid2 = makeUid(3, 2);
  const uid3 = makeUid(3, 3);
  const creds1 = makeCreds('t3-1');
  const creds2 = makeCreds('t3-2');
  const creds3 = makeCreds('t3-3');

  const acquiredOrder: string[] = [];
  const releasedOrder: string[] = [];
  let failSecondUid = true;

  const dir = makeTempDir('tp-okx-pool-t3-');
  const rawStore = openOkxKoruStore(dir, () => nowMs);
  const fake = new FakeOkxKoru(nowMs, {
    extraAccounts: [
      { uid: uid3, ...creds3, posMode: 'net_mode' },
      { uid: uid1, ...creds1, posMode: 'net_mode' },
      { uid: uid2, ...creds2, posMode: 'net_mode' },
    ],
  });
  configureStandardMarket(fake);

  const engine = createOkxKoruEngine({
    dataDir: dir,
    store: rawStore,
    fetchImpl: (url, init) => fake.fetch(url, init),
    now: () => fake.clock,
    sleep: async ms => { fake.clock += ms; },
    acquireUidLock: (uid: string): OkxKoruUidLock => {
      acquiredOrder.push(uid);
      if (failSecondUid && uid === uid2) {
        throw new Error(`simulated lock busy on ${uid}`);
      }
      return {
        release() {
          releasedOrder.push(uid);
        },
      };
    },
  });
  t.after(() => { engine.close(); rawStore.close(); removeTempDir(dir); });

  // 按倒序录入账户
  const a3 = await engine.addPoolAccount({ kind: 'dedicated', label: 'Acct-3', ...creds3 }, signal());
  const a1 = await engine.addPoolAccount({ kind: 'dedicated', label: 'Acct-1', ...creds1 }, signal());
  const a2 = await engine.addPoolAccount({ kind: 'dedicated', label: 'Acct-2', ...creds2 }, signal());
  const id1 = a1.account.accountId;
  const id2 = a2.account.accountId;
  const id3 = a3.account.accountId;

  await engine.refreshMarket(signal());
  const lockPrev = await engine.previewOpen({
    totalNotionalUsd: 24_000, // 180 EWY -> 3 户各 60 EWY
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 0,
  }, signal());

  // 1. 第 2 个 UID（字典序 uid2）加锁失败 -> 自动回滚释放第 1 号锁 uid1，返回 409 uid_lock_busy 且零发单
  await assert.rejects(
    () => engine.executeOpen({ previewId: lockPrev.previewId }, 'req-t3-lock-fail', 'sess-1', signal()),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'uid_lock_busy',
    '第 2 个 UID 加锁失败必须抛 409 uid_lock_busy',
  );
  assert.deepEqual(acquiredOrder, [uid1, uid2], '多 UID 加锁必须严格按字典序执行且在第 2 号失败时不再尝试第 3 号');
  assert.deepEqual(releasedOrder, [uid1], '第 2 号加锁失败时必须自动回滚释放已获得的第 1 号锁');
  assert.equal(fake.count('POST /api/v5/trade/order'), 0, '加锁失败必须零发单');

  // 解除故障后重演并开仓（验证进程内 PROCESS_UID_LOCKS 亦已回滚清理，无锁残留）
  failSecondUid = false;
  acquiredOrder.length = 0;
  releasedOrder.length = 0;
  const openPrev = await engine.previewOpen({
    totalNotionalUsd: 24_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 0,
  }, signal());
  const opened = await engine.executeOpen({ previewId: openPrev.previewId }, 'req-t3-open-ok', 'sess-1', signal());
  assert.equal(opened.job.status, 'completed');
  assert.deepEqual(acquiredOrder, [uid1, uid2, uid3], '正常多户开仓须按字典序锁齐全部参与 UID');
  assert.deepEqual([...releasedOrder].sort(), [uid1, uid2, uid3], '任务结束后须释放全部锁');

  // 2. 移除拦截：open 持仓 -> 409 account_has_position
  await assert.rejects(
    () => engine.removePoolAccount({ accountId: id1 }, 'req-t3-rem-open', 'sess-1'),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_has_position',
    'open 持仓账户严禁移除',
  );
  assert.equal(findPoolRow(engine, id1).canRemove, false);

  // 3. 停用 open 账户 id2 后：池级新开仓跳过 id2，但单号只减平仓仍可正常执行（L084）
  await engine.updatePoolAccount({ accountId: id2, enabled: false }, 'req-t3-dis-2', 'sess-1');
  assert.equal(findPoolRow(engine, id2).enabled, false);

  const ewy2Before = findPoolRow(engine, id2).ewyQty;
  const addPrev = await engine.previewOpen({
    totalNotionalUsd: 16_000, // 120 EWY -> 仅由 id1 / id3 分摊
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 0,
  }, signal());
  assert.equal(addPrev.allocations?.some(a => a.accountId === id2 && !isZero(a.plannedEwyQty)), false, '停用账户不得参与新开仓分摊');
  const addRes = await engine.executeOpen({ previewId: addPrev.previewId }, 'req-t3-open-skip2', 'sess-1', signal());
  assert.equal(addRes.job.status, 'completed');
  assert.equal(cmp(findPoolRow(engine, id2).ewyQty, ewy2Before), 0, '停用账户新开仓必须零增量');

  // L084：对已停用的 open 账户 id2 发起单号只减平仓须正常放行并平清至 flat
  const close2Prev = await engine.previewClose({
    accountId: id2,
    fullClose: true,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 0,
  }, signal());
  assert.equal(close2Prev.targetAccountId, id2);
  const close2Res = await engine.executeClose({ previewId: close2Prev.previewId }, 'req-t3-close-dis2', 'sess-1', signal());
  assert.equal(close2Res.job.status, 'completed');
  assert.equal(findPoolRow(engine, id2).positionStatus, 'flat');
  assert.equal(cmp(findPoolRow(engine, id2).ewyQty, '0'), 0);

  // 4. 移除拦截：attention / 未决单 / L234 barrier 均抛 409 account_has_position
  // 4a. attention 账户禁删
  const ap2 = rawStore.getAccountPosition(uid2)!;
  ap2.position.status = 'attention';
  ap2.position.attentionReason = '测试 attention 禁止移除';
  rawStore.saveAccountPosition(ap2);
  await assert.rejects(
    () => engine.removePoolAccount({ accountId: id2 }, 'req-t3-rem-attn', 'sess-1'),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_has_position',
    'attention 状态账户严禁移除',
  );
  // 恢复 flat 后注入未决单 -> 仍禁删
  const ap2Flat = rawStore.getAccountPosition(uid2)!;
  ap2Flat.position.status = 'flat';
  ap2Flat.position.attentionReason = null;
  rawStore.saveAccountPosition(ap2Flat);

  const dummyJobId = 'okj-33334444555566';
  const dummyClOrdId = formatOkxKoruClOrdId('33334444555566', 'mo', 0, 0);
  rawStore.upsertJob({
    id: dummyJobId,
    requestId: 'req-t3-dummy',
    action: 'open',
    status: 'attention',
    bindingUid: uid2,
    totalTargetEwyQty: '10',
    completedEwyQty: '0',
    completedKoruQty: '0',
    plannedSlices: 1,
    completedSlices: 0,
    repostCount: 0,
    hedgeRetryCount: 0,
    stopRequested: false,
    stopReason: null,
    errorMessage: 'unresolved test',
    summary: 'unresolved test',
    orders: [{
      clOrdId: dummyClOrdId,
      jobId: dummyJobId,
      bindingUid: uid2,
      accountId: id2,
      batchIndex: 0,
      role: 'mo',
      instId: OKX_EWY_INST_ID,
      side: 'buy',
      posSide: 'net',
      ordType: 'post_only',
      reduceOnly: false,
      requestedPx: '100.00',
      requestedSz: '10',
      remoteOrdId: null,
      status: 'uncertain',
      filledSz: '0',
      bookedFilledSz: '0',
      bookedFee: '0',
      hedgedEwySz: '0',
      avgPx: null,
      fee: '0',
      cancelSource: null,
      errorCode: null,
      errorMessage: 'uncertain',
      fillsByTradeId: {},
      notFoundChecks: 0,
      firstNotFoundAt: null,
      lastNotFoundAt: null,
      sentAt: nowMs,
      exchangeUpdatedAt: null,
      createdAt: nowMs,
      updatedAt: nowMs,
    }],
    createdAt: nowMs,
    updatedAt: nowMs,
    finishedAt: nowMs,
  });
  await assert.rejects(
    () => engine.removePoolAccount({ accountId: id2 }, 'req-t3-rem-unres', 'sess-1'),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_has_position',
    '存在未决订单的账户严禁移除',
  );
  // 结清未决单后注入 L234 barrier -> 仍禁删
  const unresOrder = rawStore.getOrder(dummyClOrdId)!;
  unresOrder.status = 'not_created';
  rawStore.recordOrderProgress(unresOrder);
  rawStore.putAccountSettledBarrier(uid2, {
    clOrdId: dummyClOrdId,
    remoteOrdId: '900000000000009991',
    bindingUid: uid2,
    accountId: id2,
    instId: OKX_EWY_INST_ID,
    side: 'buy',
    reduceOnly: false,
    ordType: 'post_only',
    requestedSz: '10',
    requestedPx: '100.00',
    filledSz: '0',
    status: 'canceled',
    settledAt: nowMs,
    exchangeUpdatedAt: nowMs,
  });
  await assert.rejects(
    () => engine.removePoolAccount({ accountId: id2 }, 'req-t3-rem-barrier', 'sess-1'),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_has_position',
    '存在 L234 已结清屏障的账户严禁移除',
  );

  // 清除 L234 barrier 后（完全空仓无未决无屏障）允许移除
  rawStore.deleteAccountSettledBarrier(uid2, dummyClOrdId);
  const removed2 = await engine.removePoolAccount({ accountId: id2 }, 'req-t3-rem-ok', 'sess-1');
  assert.equal(removed2.removedAccountId, id2);
  assert.equal(engine.stateView().pool?.accounts.some(a => a.accountId === id2), false);
});

// ==================== T4：单号 40× 甜点档硬帽（935/950 & 50,000）与达帽移出轮转 ====================

test('T4：单号 40× 硬帽（A 默认 935、B 覆写 300、C 低 KORU 硬帽 550）精确十进制裁剪、达帽移出与全池满帽 409 pool_all_capped', async t => {
  const nowMs = Date.UTC(2026, 11, 22, 16, 0, 0);
  const uidA = makeUid(4, 1);
  const uidB = makeUid(4, 2);
  const uidC = makeUid(4, 3);
  const credsA = makeCreds('t4-a');
  const credsB = makeCreds('t4-b');
  const credsC = makeCreds('t4-c');

  // 纯定点裁剪边界验证：当前 260 + 在途 15.55 + 硬帽 300 => 余量精确 24.45
  const headroomCheck = computeAccountOpenHeadroomEwy({
    currentEwyQty: '260',
    inflightEwyQty: '15.55',
    currentKoruQty: '0',
    effectiveMaxEwy: 300,
    effectiveMaxKoru: OKX_KORU_DEFAULT_MAX_SHARES,
    ewyIndexPx: '100.00',
    koruIndexPx: '50.000',
    ewyLotSz: '0.01',
    koruLotSz: '0.01',
  });
  assert.equal(headroomCheck.ewyRemainingCap, '24.45', '当前 + 在途 + 本批 <= 硬帽须精确十进制裁剪');

  const h = createPoolHarness(t, {
    prefix: 'tp-okx-pool-t4-',
    nowMs,
    extraAccounts: [
      { uid: uidA, ...credsA, posMode: 'net_mode', equityUsd: '500000', availUsdt: '400000' },
      { uid: uidB, ...credsB, posMode: 'net_mode', equityUsd: '500000', availUsdt: '400000' },
      { uid: uidC, ...credsC, posMode: 'net_mode', equityUsd: '500000', availUsdt: '400000' },
    ],
  });

  // 提高 maxTotalNotionalUsd 以便测试超全池容量裁剪
  const cfg0 = h.engine.stateView().config;
  assert.equal(cfg0.defaultMaxEwySharesPerAccount, OKX_EWY_DEFAULT_MAX_SHARES);
  assert.equal(cfg0.defaultMaxKoruSharesPerAccount, OKX_KORU_DEFAULT_MAX_SHARES);
  h.engine.saveConfig({
    expectedRevision: cfg0.revision,
    config: { maxTotalNotionalUsd: 500_000 },
  }, 'req-t4-cfg', 'sess-1');

  const resA = await h.engine.addPoolAccount({ kind: 'dedicated', label: 'Cap-A-935', ...credsA }, signal());
  const resB = await h.engine.addPoolAccount({ kind: 'dedicated', label: 'Cap-B-300', ...credsB, maxEwySharesOverride: 300 }, signal());
  // EWY=100, KORU=50 => 550 KORU 空单硬帽反推最大 EWY = 3 * 550 * 50 / 100 = 825 股
  const resC = await h.engine.addPoolAccount({ kind: 'dedicated', label: 'Cap-C-Koru550', ...credsC, maxKoruSharesOverride: 550 }, signal());
  const idA = resA.account.accountId;
  const idB = resB.account.accountId;
  const idC = resC.account.accountId;

  // 在每笔真实下单瞬间断言：当前持仓 + 本批下单量 <= 硬帽（绝不越帽）
  const capViolation: string[] = [];
  const capGuard = (acct: FakeOkxAccount, maxEwy: number, maxKoru: number) => {
    acct.onPlaceOrder = call => {
      const instId = String(call.body?.instId ?? '');
      const sz = String(call.body?.sz ?? '0');
      if (instId === OKX_EWY_INST_ID) {
        const next = add(acct.ewyLong, sz);
        if (cmp(next, String(maxEwy)) > 0) capViolation.push(`${acct.uid} EWY ${next} > ${maxEwy}`);
      } else if (instId === OKX_KORU_INST_ID) {
        const next = add(acct.koruShort, sz);
        if (cmp(next, String(maxKoru)) > 0) capViolation.push(`${acct.uid} KORU ${next} > ${maxKoru}`);
      }
      return null;
    };
  };
  capGuard(h.fake.getAccount(uidA)!, 935, 50_000);
  capGuard(h.fake.getAccount(uidB)!, 300, 50_000);
  capGuard(h.fake.getAccount(uidC)!, 935, 550);

  await h.engine.refreshMarket(signal());

  // 第 1 轮开仓：总目标 2,025 EWY（总名义 $270,000），单批 180 EWY（$18,000）
  // 第 10 批 B 从 180 -> 300 精确裁剪 120 股达帽并自动移出轮转；剩余 285 股由 A(+180 -> 900) 与 C(+105 -> 825/550 KORU 达帽) 继续完成
  const prev1 = await h.engine.previewOpen({
    totalNotionalUsd: 270_000,
    sliceEwyNotionalUsd: 18_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 0,
  }, signal());
  assert.equal(cmp(prev1.ewyTotalQty, '2025'), 0);
  assert.equal(cmp(prev1.unallocatedEwyQty ?? '0', '0'), 0);
  assert.equal(prev1.allocations?.find(a => a.accountId === idB)?.cappedByAccountLimit, true);
  assert.equal(prev1.allocations?.find(a => a.accountId === idC)?.cappedByAccountLimit, true);

  const open1 = await h.engine.executeOpen({ previewId: prev1.previewId }, 'req-t4-open-1', 'sess-1', signal());
  assert.equal(open1.job.status, 'completed');
  assert.deepEqual(capViolation, [], '任意批次下单均不得突破单号 EWY/KORU 硬帽');

  const ewyOrdersRound1 = h.fake.callsFor('POST /api/v5/trade/order').filter(c => c.body?.instId === OKX_EWY_INST_ID);
  const lastBIdx = ewyOrdersRound1.map(c => c.uid).lastIndexOf(uidB);
  const afterBOrders = ewyOrdersRound1.slice(lastBIdx + 1);
  assert.ok(afterBOrders.some(c => c.uid === uidA) && afterBOrders.some(c => c.uid === uidC), 'B 满 300 股移出轮转后须由 A 与 C 继续完成剩余批次');

  const rowA1 = findPoolRow(h.engine, idA);
  const rowB1 = findPoolRow(h.engine, idB);
  const rowC1 = findPoolRow(h.engine, idC);
  assert.equal(cmp(rowB1.ewyQty, '300'), 0, 'B 须精确触达 300 股硬帽后自动移出轮转');
  assert.equal(rowB1.status, 'capped');
  assert.equal(cmp(rowB1.ewyRemainingCapShares, '0'), 0);
  assert.equal(cmp(rowA1.ewyQty, '900'), 0);
  assert.equal(rowA1.status, 'healthy');
  assert.equal(cmp(rowA1.ewyRemainingCapShares, '35'), 0);
  assert.equal(rowA1.ewyTierStatus, 'sweet_40x');
  assert.equal(cmp(rowC1.ewyQty, '825'), 0, 'C 须受 550 股 KORU 硬帽精确裁剪封顶在 825 股 EWY');
  assert.equal(cmp(rowC1.koruQty, '550'), 0);
  assert.equal(rowC1.status, 'capped');
  assert.equal(cmp(rowC1.koruRemainingCapShares, '0'), 0);

  // 第 2 轮开仓：请求 75 EWY（总名义 $10,000），全池仅剩 A(35 股余量)，B/C 均已满额跳过
  const prev2 = await h.engine.previewOpen({
    totalNotionalUsd: 10_000,
    sliceEwyNotionalUsd: 10_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 0,
  }, signal());
  assert.equal(cmp(prev2.ewyTotalQty, '35'), 0);
  assert.equal(cmp(prev2.unallocatedEwyQty ?? '0', '40'), 0);
  assert.equal(prev2.allocations?.find(a => a.accountId === idB)?.plannedEwyQty, '0');
  assert.equal(prev2.allocations?.find(a => a.accountId === idC)?.plannedEwyQty, '0');

  const open2 = await h.engine.executeOpen({ previewId: prev2.previewId }, 'req-t4-open-2', 'sess-1', signal());
  assert.equal(open2.job.status, 'completed');
  assert.deepEqual(capViolation, []);
  const rowA2 = findPoolRow(h.engine, idA);
  assert.equal(cmp(rowA2.ewyQty, '935'), 0, 'A 须精确封顶在 935 股 40× 甜点档硬帽');
  assert.equal(rowA2.status, 'capped');
  assert.equal(rowA2.ewyTierStatus, 'sweet_40x');
  assert.equal(cmp(rowA2.ewyRemainingCapShares, '0'), 0);

  // 第 3 轮开仓：全池 3 户全部满帽 -> 409 pool_all_capped
  await assert.rejects(
    () => h.engine.previewOpen({
      totalNotionalUsd: 8_000,
      sliceEwyNotionalUsd: 4_000,
      slippageBp: 35,
      maxChaseTicks: 5,
      maxRepostsPerSlice: 5,
      sliceIntervalSec: 0,
    }, signal()),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'pool_all_capped',
    '全池满帽必须返回 409 pool_all_capped',
  );
});

// ==================== T5：全局单令牌 Round-Robin 均衡轮转与混模零串账 ====================

test('T5：全局单令牌 Round-Robin 均衡轮转（同 mainUid + 混用 one-way/hedge）、批间冷却/门控与 unhedgedEwyQty 按 UID 隔离', async t => {
  const nowMs = Date.UTC(2026, 11, 22, 16, 0, 0);
  const sharedMainUid = makeUid(5, 99);
  const uidA = makeUid(5, 1);
  const uidB = makeUid(5, 2);
  const uidC = makeUid(5, 3);
  const credsA = makeCreds('t5-a');
  const credsB = makeCreds('t5-b');
  const credsC = makeCreds('t5-c');

  const h = createPoolHarness(t, {
    prefix: 'tp-okx-pool-t5-',
    nowMs,
    extraAccounts: [
      { uid: uidA, mainUid: sharedMainUid, ...credsA, posMode: 'net_mode' },
      { uid: uidB, mainUid: sharedMainUid, ...credsB, posMode: 'long_short_mode' },
      { uid: uidC, mainUid: uidC, ...credsC, posMode: 'net_mode' },
    ],
  });

  // 让三户 EWY Maker 挂单短暂静候 2 次查单后成交，真实驱动并发活单探针
  for (const uid of [uidA, uidB, uidC]) {
    const acct = h.fake.getAccount(uid)!;
    acct.ewyFillMode = 'rest';
    acct.ewyFillAfterQueries = 2;
  }

  const addA = await h.engine.addPoolAccount({ kind: 'dedicated', label: 'RR-A-OneWay', ...credsA }, signal());
  const addB = await h.engine.addPoolAccount({ kind: 'dedicated', label: 'RR-B-Hedge', ...credsB }, signal());
  const addC = await h.engine.addPoolAccount({ kind: 'dedicated', label: 'RR-C-OneWay', ...credsC }, signal());
  const idByUid = new Map<string, string>([
    [uidA, addA.account.accountId],
    [uidB, addB.account.accountId],
    [uidC, addC.account.accountId],
  ]);
  const expectedOrder = [addA.account.accountId, addB.account.accountId, addC.account.accountId].sort();

  const prePool = h.engine.stateView().pool!;
  assert.equal(prePool.summary.hasSharedMainUid, true, 'A/B 共享 mainUid 须被识别');
  assert.ok(findPoolRow(h.engine, addA.account.accountId).sharedMainUidGroup !== null);
  assert.equal(
    findPoolRow(h.engine, addA.account.accountId).sharedMainUidGroup,
    findPoolRow(h.engine, addB.account.accountId).sharedMainUidGroup,
  );
  assert.equal(findPoolRow(h.engine, addC.account.accountId).sharedMainUidGroup, null);
  assert.equal(JSON.stringify(prePool).includes(sharedMainUid), false, '同主号分组标签严禁透出明文 mainUid');

  await h.engine.refreshMarket(signal());
  h.fake.resetProbes();
  h.sleepCalls.length = 0;
  const startClock = h.fake.clock;

  // 6 批 × 10 EWY（总名义 $8,000 -> 60 EWY），批间冷却 3 秒
  // 10 EWY @ 100 / 50 => 首轮每号对冲 floor(6.6666)=6.66 KORU（留 0.01 EWY 尾差），次轮携带各自 0.01 尾差对冲 6.67 KORU
  const prev = await h.engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 1_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 3,
  }, signal());
  assert.equal(prev.plannedSlices, 6);

  const opened = await h.engine.executeOpen({ previewId: prev.previewId }, 'req-t5-open-1', 'sess-1', signal());
  assert.equal(opened.job.status, 'completed');
  assert.equal(opened.job.completedSlices, 6);

  // 1. 并发与 SMP 探针硬性断言
  assert.equal(h.fake.maxConcurrentActiveUids, 1, '全局单令牌任意时刻最多 1 个活跃 UID');
  assert.equal(h.fake.concurrentOverlapEvents.length, 0, '严禁出现跨账户并发重叠挂单/在途对冲');
  assert.equal(h.fake.sameMasterReverseOverlapEvents.length, 0, '同 mainUid 严禁出现反向活单重叠');

  // 2. 水位最低优先交替轮转（A→B→C→A→B→C）与均衡水位
  const allOrderCalls = h.fake.callsFor('POST /api/v5/trade/order');
  const ewyOrderCalls = allOrderCalls.filter(c => c.body?.instId === OKX_EWY_INST_ID);
  const koruOrderCalls = allOrderCalls.filter(c => c.body?.instId === OKX_KORU_INST_ID);
  assert.equal(ewyOrderCalls.length, 6);
  assert.equal(koruOrderCalls.length, 6);
  const actualAccountSeq = ewyOrderCalls.map(c => idByUid.get(c.uid!)!);
  assert.deepEqual(
    actualAccountSeq,
    [...expectedOrder, ...expectedOrder],
    '6 批轮转须严格按水位最低优先交替 A→B→C→A→B→C',
  );
  for (const id of expectedOrder) {
    const row = findPoolRow(h.engine, id);
    assert.equal(cmp(row.ewyQty, '20'), 0, `账户 ${id} 水位须均衡达到 20 EWY`);
    assert.equal(cmp(row.koruQty, '13.33'), 0, `账户 ${id} 须精确对冲 13.33 KORU`);
  }

  // 3. unhedgedEwyQty 按 UID 独立追踪绝不跨号串账（前 3 批各 6.66，后 3 批各带着各自 0.01 尾差对冲 6.67）
  assert.deepEqual(
    koruOrderCalls.map(c => String(c.body?.sz ?? '')),
    ['6.66', '6.66', '6.66', '6.67', '6.67', '6.67'],
    'unhedgedEwyQty 尾差必须按 UID 独立累积，绝不跨号串账',
  );

  // 4. 混模 posSide 校验（one-way 用 net + reduceOnly=false；hedge 用 long/short 且不传 reduceOnly）
  for (const c of allOrderCalls) {
    if (c.uid === uidB) {
      const expectedPosSide = c.body?.instId === OKX_EWY_INST_ID ? 'long' : 'short';
      assert.equal(c.body?.posSide, expectedPosSide, 'hedge 模式须下出正确 posSide');
      assert.equal(c.body?.reduceOnly, undefined, 'hedge 模式开仓不得传 reduceOnly');
    } else {
      assert.equal(c.body?.posSide, 'net', 'one-way 模式须下出 posSide=net');
      assert.equal(c.body?.reduceOnly, false, 'one-way 模式开仓须传 reduceOnly=false');
    }
  }

  // 5. 批间冷却生效（5 次 3000ms 冷却与时钟推进）
  const cooldownSleeps = h.sleepCalls.filter(ms => ms === 3_000);
  assert.equal(cooldownSleeps.length, 5, '6 批之间必须执行 5 次 3s 批间冷却');
  assert.ok(h.fake.clock - startClock >= 15_000, '批间冷却须真实推进逻辑时钟');

  // 6. 可选批间进场贴水门控（maxEntryBasisKoruBp）与日化资金费门控（maxDailyFundingKoruBp）生效
  for (const uid of [uidA, uidB, uidC]) {
    h.fake.getAccount(uid)!.ewyFillMode = 'full';
  }
  const cfgBasis = h.engine.stateView().config;
  h.engine.saveConfig({
    expectedRevision: cfgBasis.revision,
    config: { maxEntryBasisKoruBp: 50, maxDailyFundingKoruBp: null },
  }, 'req-t5-cfg-basis', 'sess-1');
  await h.engine.refreshMarket(signal());
  const basisPrev = await h.engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 2_000, // 3 批
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  const ordersBeforeBasis = h.fake.count('POST /api/v5/trade/order');
  // 第 1 批 KORU 对冲成交后拉大贴水（KORU 买一 48.00 vs 指数 50.00 => 400 bp > 50 bp）
  const firstKoruGateAcct = h.fake.getAccount(
    [uidA, uidB, uidC].find(u => idByUid.get(u) === expectedOrder[0])!,
  )!;
  firstKoruGateAcct.onPlaceOrder = call => {
    if (call.body?.instId === OKX_KORU_INST_ID) {
      h.fake.books[OKX_KORU_INST_ID].bid = '48.000';
      h.fake.books[OKX_KORU_INST_ID].ask = '48.020';
    }
    return null;
  };
  const basisRun = await h.engine.executeOpen({ previewId: basisPrev.previewId }, 'req-t5-open-basis', 'sess-1', signal());
  firstKoruGateAcct.onPlaceOrder = null;
  assert.equal(basisRun.job.completedSlices, 1, '批间进场贴水超上限须立即停发剩余批次');
  assert.match(basisRun.job.stopReason ?? '', /贴水/);
  assert.equal(h.fake.count('POST /api/v5/trade/order') - ordersBeforeBasis, 2, '仅允许执行第 1 批 EWY+KORU');

  // 恢复盘口，测试日化净资金费门控（maxDailyFundingKoruBp: 20）
  configureStandardMarket(h.fake);
  const cfgFund = h.engine.stateView().config;
  h.engine.saveConfig({
    expectedRevision: cfgFund.revision,
    config: { maxEntryBasisKoruBp: null, maxDailyFundingKoruBp: 20 },
  }, 'req-t5-cfg-fund', 'sess-1');
  await h.engine.refreshMarket(signal());
  const fundPrev = await h.engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 2_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  const ordersBeforeFund = h.fake.count('POST /api/v5/trade/order');
  let fundingSpiked = false;
  for (const uid of [uidA, uidB, uidC]) {
    h.fake.getAccount(uid)!.onPlaceOrder = call => {
      if (!fundingSpiked && call.body?.instId === OKX_KORU_INST_ID) {
        fundingSpiked = true;
        // EWY 多头高付息 0.002/8h => 3 × 3 × 20bp = 180bp/天 >> 20bp 上限
        h.fake.funding[OKX_EWY_INST_ID].fundingRate = '0.002';
        h.fake.funding[OKX_EWY_INST_ID].nextFundingRate = '0.002';
      }
      return null;
    };
  }
  const fundRun = await h.engine.executeOpen({ previewId: fundPrev.previewId }, 'req-t5-open-fund', 'sess-1', signal());
  for (const uid of [uidA, uidB, uidC]) h.fake.getAccount(uid)!.onPlaceOrder = null;
  assert.equal(fundRun.job.completedSlices, 1, '批间日化净资金费超上限须立即停发剩余批次');
  assert.match(fundRun.job.stopReason ?? '', /资金费/);
  assert.equal(h.fake.count('POST /api/v5/trade/order') - ordersBeforeFund, 2);
});

// ==================== T6：故障单号隔离（pause_all vs isolate_faulty）与 memoryLedgerBlocked ====================

test('T6：故障单号隔离（pause_all 暂停全池 vs isolate_faulty 余号续跑）与 memoryLedgerBlocked 任意策略锁停全池', async t => {
  const nowMs = Date.UTC(2026, 11, 22, 16, 0, 0);

  // 构造统一 3 户池工厂，按排序返回 [acct0, acct1(故障目标B), acct2] 以便精确命中第 2 批轮转到 B
  const makeThreeAccountPool = async (
    suiteTag: number,
    policy: 'pause_all' | 'isolate_faulty',
    extraOpts?: {
      minMarginRatioAlarm?: number;
      storeWrapper?: (raw: ReturnType<typeof openOkxKoruStore>) => ReturnType<typeof openOkxKoruStore>;
    },
  ) => {
    const uids = [makeUid(suiteTag, 1), makeUid(suiteTag, 2), makeUid(suiteTag, 3)];
    const creds = [makeCreds(`t6-${suiteTag}-1`), makeCreds(`t6-${suiteTag}-2`), makeCreds(`t6-${suiteTag}-3`)];
    const dir = makeTempDir(`tp-okx-pool-t6-${suiteTag}-`);
    const rawStore = openOkxKoruStore(dir, () => nowMs);
    const wrappedStore = extraOpts?.storeWrapper ? extraOpts.storeWrapper(rawStore) : rawStore;
    const fake = new FakeOkxKoru(nowMs, {
      extraAccounts: uids.map((uid, i) => ({
        uid,
        ...creds[i]!,
        posMode: 'net_mode',
        equityUsd: '200000',
        availUsdt: '150000',
        forceMarginRatio: '8.0',
      })),
    });
    configureStandardMarket(fake);
    const alerts: { category: string; text: string }[] = [];
    const engine = createOkxKoruEngine({
      dataDir: dir,
      store: wrappedStore,
      fetchImpl: (url, init) => fake.fetch(url, init),
      now: () => fake.clock,
      notify: (category, text) => { alerts.push({ category, text }); },
      notifyOnce: (_k, category, text) => { alerts.push({ category, text }); return true; },
      pendingLagRetryDelayMs: 10,
      sleep: async ms => { fake.clock += ms; },
    });
    t.after(() => { engine.close(); rawStore.close(); removeTempDir(dir); });

    const cfg0 = engine.stateView().config;
    engine.saveConfig({
      expectedRevision: cfg0.revision,
      config: {
        poolFaultPolicy: policy,
        ...(extraOpts?.minMarginRatioAlarm !== undefined ? { minMarginRatioAlarm: extraOpts.minMarginRatioAlarm } : {}),
        makerOrderTimeoutMs: 500,
      },
    }, `req-t6-cfg-${suiteTag}`, 'sess-1');

    const added: { accountId: string; uid: string; fakeAcct: FakeOkxAccount }[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await engine.addPoolAccount({ kind: 'dedicated', label: `T6-${suiteTag}-${i}`, ...creds[i]! }, signal());
      added.push({ accountId: r.account.accountId, uid: uids[i]!, fakeAcct: fake.getAccount(uids[i]!)! });
    }
    // 按 accountId 字典序排列，确定轮转顺位 [A, B, C]
    added.sort((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0));
    await engine.refreshMarket(signal());
    return { dir, fake, engine, alerts, A: added[0]!, B: added[1]!, C: added[2]! };
  };

  // 1. pause_all：4 类单号故障注入（KORU IOC 耗尽 / 超时 uncertain / L234 持续滞留 / 保证金率告警）
  // 1a. KORU IOC 耗尽
  {
    const p = await makeThreeAccountPool(61, 'pause_all');
    p.B.fakeAcct.failNextKoruIoc = 5;
    const prev = await p.engine.previewOpen({
      totalNotionalUsd: 24_000, // 180 EWY -> 6 批 × 30 EWY
      sliceEwyNotionalUsd: 3_000,
      slippageBp: 35,
      maxChaseTicks: 5,
      maxRepostsPerSlice: 5,
      sliceIntervalSec: 0,
    }, signal());
    const run = await p.engine.executeOpen({ previewId: prev.previewId }, 'req-t6-ioc-pause', 'sess-1', signal());
    assert.equal(run.job.status, 'attention', 'pause_all 下 B 对冲 IOC 耗尽须立刻停发全池');
    assert.equal(findPoolRow(p.engine, p.B.accountId).positionStatus, 'attention');
    assert.equal(findPoolRow(p.engine, p.A.accountId).positionStatus, 'open');
    assert.equal(cmp(findPoolRow(p.engine, p.C.accountId).ewyQty, '0'), 0, 'pause_all 停发全池后 C 不得继续下单');
    assert.ok(p.alerts.some(a => a.category === 'exdiv-arb-fault'), '须推送 exdiv-arb-fault 高优告警');
    await assert.rejects(
      () => p.engine.previewOpen({ totalNotionalUsd: 8_000, sliceEwyNotionalUsd: 4_000 }, signal()),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'pool_paused_by_fault',
      'pause_all 存在 attention 账户时必须拒绝后续新开仓（409 pool_paused_by_fault）',
    );
  }

  // 1b. 超时 uncertain
  {
    const p = await makeThreeAccountPool(62, 'pause_all');
    p.B.fakeAcct.forceUncertainOnce = 'timeout';
    const prev = await p.engine.previewOpen({
      totalNotionalUsd: 24_000,
      sliceEwyNotionalUsd: 3_000,
      slippageBp: 35,
      maxChaseTicks: 5,
      maxRepostsPerSlice: 5,
      sliceIntervalSec: 0,
    }, signal());
    const run = await p.engine.executeOpen({ previewId: prev.previewId }, 'req-t6-unc-pause', 'sess-1', signal());
    assert.equal(run.job.status, 'attention');
    assert.equal(findPoolRow(p.engine, p.B.accountId).positionStatus, 'attention');
    assert.equal(findPoolRow(p.engine, p.B.accountId).hasUncertainOrder, true);
    assert.equal(cmp(findPoolRow(p.engine, p.C.accountId).ewyQty, '0'), 0);
    assert.ok(p.alerts.some(a => a.category === 'exdiv-arb-fault'));
  }

  // 1c. L234 orders-pending 持续滞留
  {
    const p = await makeThreeAccountPool(63, 'pause_all');
    p.B.fakeAcct.ewyFillMode = 'partial_rest';
    p.B.fakeAcct.ewyPartialRatio = 0.5;
    p.B.fakeAcct.pendingLagReads = Number.POSITIVE_INFINITY;
    const prev = await p.engine.previewOpen({
      totalNotionalUsd: 24_000,
      sliceEwyNotionalUsd: 3_000,
      slippageBp: 35,
      maxChaseTicks: 5,
      maxRepostsPerSlice: 5,
      sliceIntervalSec: 0,
    }, signal());
    const run = await p.engine.executeOpen({ previewId: prev.previewId }, 'req-t6-l234-pause', 'sess-1', signal());
    assert.equal(run.job.status, 'attention');
    assert.equal(findPoolRow(p.engine, p.B.accountId).positionStatus, 'attention');
    assert.equal(cmp(findPoolRow(p.engine, p.C.accountId).ewyQty, '0'), 0);
    assert.ok(p.alerts.some(a => a.category === 'exdiv-arb-fault'));
  }

  // 1d. 保证金率低于 minMarginRatioAlarm 触发告警与停池
  {
    const p = await makeThreeAccountPool(64, 'pause_all', { minMarginRatioAlarm: 2.5 });
    const prev = await p.engine.previewOpen({
      totalNotionalUsd: 24_000,
      sliceEwyNotionalUsd: 3_000,
      slippageBp: 35,
      maxChaseTicks: 5,
      maxRepostsPerSlice: 5,
      sliceIntervalSec: 0,
    }, signal());
    // 预演通过后、B 轮到接令牌前保证金率跌破 2.5
    p.B.fakeAcct.forceMarginRatio = '1.8';
    const run = await p.engine.executeOpen({ previewId: prev.previewId }, 'req-t6-mgn-pause', 'sess-1', signal());
    assert.equal(run.job.status, 'attention');
    assert.equal(findPoolRow(p.engine, p.B.accountId).positionStatus, 'attention');
    assert.match(findPoolRow(p.engine, p.B.accountId).attentionReason ?? '', /保证金率/);
    assert.equal(cmp(findPoolRow(p.engine, p.C.accountId).ewyQty, '0'), 0);
    assert.ok(p.alerts.some(a => a.category === 'exdiv-arb-fault'));
    await assert.rejects(
      () => p.engine.previewOpen({ totalNotionalUsd: 8_000, sliceEwyNotionalUsd: 4_000 }, signal()),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'pool_paused_by_fault',
    );
  }

  // 2. isolate_faulty：仅隔离故障号 B，健康账户 A/C 继续轮转完成全部剩余额度
  {
    const p = await makeThreeAccountPool(65, 'isolate_faulty');
    p.B.fakeAcct.failNextKoruIoc = 5;
    p.fake.resetProbes();

    const prev = await p.engine.previewOpen({
      totalNotionalUsd: 40_000, // 300 EWY -> 6 批 × 50 EWY
      sliceEwyNotionalUsd: 5_000,
      slippageBp: 35,
      maxChaseTicks: 5,
      maxRepostsPerSlice: 5,
      sliceIntervalSec: 0,
    }, signal());
    const run = await p.engine.executeOpen({ previewId: prev.previewId }, 'req-t6-isolate', 'sess-1', signal());
    assert.equal(run.job.status, 'completed', 'isolate_faulty 隔离 B 后健康账户 A/C 须继续完成剩余额度');
    assert.equal(p.fake.maxConcurrentActiveUids, 1);
    assert.equal(p.fake.concurrentOverlapEvents.length, 0);

    const rowA = findPoolRow(p.engine, p.A.accountId);
    const rowB = findPoolRow(p.engine, p.B.accountId);
    const rowC = findPoolRow(p.engine, p.C.accountId);
    assert.equal(rowB.positionStatus, 'attention', 'B 须隔离转 attention');
    assert.equal(cmp(rowB.ewyQty, '50'), 0);
    assert.equal(cmp(rowB.koruQty, '0'), 0);
    assert.equal(rowA.positionStatus, 'open', 'A 须保持健康 open');
    assert.equal(rowC.positionStatus, 'open', 'C 须保持健康 open');
    assert.equal(cmp(add(add(rowA.ewyQty, rowB.ewyQty), rowC.ewyQty), '300'), 0, 'A/C 须接管并完成全部剩余额度（全池合计 300 EWY）');
    assert.ok(cmp(rowA.ewyQty, '100') >= 0 && cmp(rowC.ewyQty, '100') >= 0, 'A 与 C 均须轮转接管多批');
    assert.ok(p.alerts.some(a => a.category === 'exdiv-arb-fault'));
  }

  // 3. memoryLedgerBlocked=true：即使在 isolate_faulty 下也立即锁停全池零续单！
  {
    let failOnAcceptedOnce = true;
    let injectedDbFail = false;
    const p = await makeThreeAccountPool(66, 'isolate_faulty', {
      storeWrapper: raw => ({
        ...raw,
        recordOrderProgress(order, job, ledger, ap) {
          if (failOnAcceptedOnce && order.status === 'working' && order.remoteOrdId !== null) {
            failOnAcceptedOnce = false;
            injectedDbFail = true;
            throw new Error('simulated sqlite write failure after order accepted');
          }
          return raw.recordOrderProgress(order, job, ledger, ap);
        },
      }),
    });

    const prev = await p.engine.previewOpen({
      totalNotionalUsd: 24_000, // 180 EWY -> 6 批 × 30 EWY
      sliceEwyNotionalUsd: 3_000,
      slippageBp: 35,
      maxChaseTicks: 5,
      maxRepostsPerSlice: 5,
      sliceIntervalSec: 0,
    }, signal());

    await assert.rejects(
      () => p.engine.executeOpen({ previewId: prev.previewId }, 'req-t6-ledger-blk', 'sess-1', signal()),
      (err: unknown) => err instanceof ContractError && err.status === 500 && err.code === 'ledger_blocked',
      '发单后写盘失败触发 memoryLedgerBlocked 时，即使 isolate_faulty 也必须立刻锁停全池抛 500 ledger_blocked',
    );
    assert.equal(injectedDbFail, true, '前置条件：须命中发单受理后写盘异常');
    assert.equal(p.engine.stateView().ledgerBlocked, true);
    assert.equal(p.fake.count('POST /api/v5/trade/order'), 1, 'memoryLedgerBlocked 激活后绝不得向 B/C 或对冲腿续发任何新单');
    assert.ok(p.alerts.some(a => a.category === 'exdiv-arb-fault' && a.text.includes('ledgerBlocked')));

    await assert.rejects(
      () => p.engine.previewOpen({ totalNotionalUsd: 8_000, sliceEwyNotionalUsd: 4_000 }, signal()),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'ledger_blocked',
    );
  }
});

// ==================== T7：进程重启按 UID 隔离恢复与单号修复/L233 交接 ====================

test('T7：进程重启按 UID 隔离恢复（仅 B 转 attention、A 保持 open、零自动发撤单）、多号歧义 400 与单号独立修复/交接', async t => {
  const nowMs = Date.UTC(2026, 11, 22, 16, 0, 0);
  const uidA = makeUid(7, 1);
  const uidB = makeUid(7, 2);
  const credsA = makeCreds('t7-a');
  const credsB = makeCreds('t7-b');

  const dir = makeTempDir('tp-okx-pool-t7-');
  const fake = new FakeOkxKoru(nowMs, {
    extraAccounts: [
      { uid: uidA, ...credsA, posMode: 'net_mode' },
      { uid: uidB, ...credsB, posMode: 'net_mode' },
    ],
  });
  configureStandardMarket(fake);

  const engine1 = createOkxKoruEngine({
    dataDir: dir,
    fetchImpl: (url, init) => fake.fetch(url, init),
    now: () => fake.clock,
    sleep: async ms => { fake.clock += ms; },
  });

  const addA = await engine1.addPoolAccount({ kind: 'dedicated', label: 'Rec-A', ...credsA }, signal());
  const addB = await engine1.addPoolAccount({ kind: 'dedicated', label: 'Rec-B', ...credsB }, signal());
  const idA = addA.account.accountId;
  const idB = addB.account.accountId;

  // 1. 先让 A 和 B 各建立 60 EWY / 40 KORU 齐平持仓
  await engine1.refreshMarket(signal());
  const openPrev = await engine1.previewOpen({
    totalNotionalUsd: 16_000, // 120 EWY -> A 60 + B 60
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 0,
  }, signal());
  await engine1.executeOpen({ previewId: openPrev.previewId }, 'req-t7-open-base', 'sess-1', signal());

  const revABeforeCrash = findPoolRow(engine1, idA).positionRevision;
  assert.equal(findPoolRow(engine1, idA).positionStatus, 'open');
  assert.equal(findPoolRow(engine1, idB).positionStatus, 'open');

  // 2. 多号歧义下（A/B 均正常 open，无唯一 attention）不传 accountId 调 reconcile -> 400 account_id_required
  await assert.rejects(
    () => engine1.reconcile('req-t7-ambig', 'sess-1', signal()),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'account_id_required',
    '多号歧义下不传 accountId 调 reconcile 必须抛 400 account_id_required',
  );

  // 3. 模拟池级开仓中途崩溃：A 已齐平，B 持有全局令牌且有一笔状态为 sending 的 30 EWY 买单（远端实际已成交但尚未对冲 KORU）
  engine1.close();
  const crashStore = openOkxKoruStore(dir, () => fake.clock);
  const crashJobHex = '777788889999aa';
  const crashJobId = `okj-${crashJobHex}`;
  const crashClOrdId = formatOkxKoruClOrdId(crashJobHex, 'mo', 0, 0);
  crashStore.upsertJob({
    id: crashJobId,
    requestId: 'req-t7-crash-job',
    action: 'open',
    status: 'running',
    bindingUid: uidA,
    scope: 'pool',
    participatingAccountCount: 2,
    participantUids: [uidA, uidB],
    activeTokenUid: uidB,
    currentAccountId: idB,
    currentAccountLabel: 'Rec-B',
    totalTargetEwyQty: '60',
    completedEwyQty: '0',
    completedKoruQty: '0',
    plannedSlices: 2,
    completedSlices: 0,
    repostCount: 0,
    hedgeRetryCount: 0,
    stopRequested: false,
    stopReason: null,
    errorMessage: null,
    summary: '崩溃前运行中多户开仓任务',
    orders: [{
      clOrdId: crashClOrdId,
      jobId: crashJobId,
      bindingUid: uidB,
      accountId: idB,
      accountLabel: 'Rec-B',
      batchIndex: 0,
      role: 'mo',
      instId: OKX_EWY_INST_ID,
      side: 'buy',
      posSide: 'net',
      ordType: 'post_only',
      reduceOnly: false,
      requestedPx: '100.00',
      requestedSz: '30',
      remoteOrdId: null,
      status: 'sending',
      filledSz: '0',
      bookedFilledSz: '0',
      bookedFee: '0',
      hedgedEwySz: '0',
      avgPx: null,
      fee: '0',
      cancelSource: null,
      errorCode: null,
      errorMessage: null,
      fillsByTradeId: {},
      notFoundChecks: 0,
      firstNotFoundAt: null,
      lastNotFoundAt: null,
      sentAt: fake.clock - 5_000,
      exchangeUpdatedAt: null,
      createdAt: fake.clock - 6_000,
      updatedAt: fake.clock - 5_000,
    }],
    createdAt: fake.clock - 6_000,
    updatedAt: fake.clock - 5_000,
    finishedAt: null,
  });
  crashStore.close();

  // 在 FakeOkxKoru 账户 B 远端写入该笔已成交的 30 股 EWY 买单及对应持仓增量（60 -> 90 EWY，KORU 仍 40）
  const fakeB = fake.getAccount(uidB)!;
  const remoteOrdIdB = '900000000000077701';
  fakeB.orders.set(crashClOrdId, {
    queryCount: 0,
    row: {
      instType: 'SWAP',
      instId: OKX_EWY_INST_ID,
      ordId: remoteOrdIdB,
      clOrdId: crashClOrdId,
      tag: '',
      px: '100.00',
      sz: '30',
      ordType: 'post_only',
      side: 'buy',
      posSide: 'net',
      tdMode: 'cross',
      accFillSz: '30',
      fillPx: '100.00',
      avgPx: '100.00',
      fee: '-0.6',
      feeCcy: 'USDT',
      state: 'filled',
      reduceOnly: 'false',
      cancelSource: '',
      cTime: String(fake.clock - 5_000),
      uTime: String(fake.clock - 4_000),
    },
  });
  fakeB.fills.push({
    instType: 'SWAP',
    instId: OKX_EWY_INST_ID,
    tradeId: '7770001',
    ordId: remoteOrdIdB,
    clOrdId: crashClOrdId,
    billId: '8880001',
    fillPx: '100.00',
    fillSz: '30',
    side: 'buy',
    posSide: 'net',
    execType: 'M',
    feeCcy: 'USDT',
    fee: '-0.6',
    ts: String(fake.clock - 4_000),
  });
  fakeB.setPosition(OKX_EWY_INST_ID, 'long', '90', '100.00');

  // 4. 模拟进程重启打开新引擎实例
  const ordersBeforeRestart = fake.count('POST /api/v5/trade/order');
  const cancelsBeforeRestart = fake.count('POST /api/v5/trade/cancel-order');
  const alerts2: { category: string; text: string }[] = [];
  const engine2 = createOkxKoruEngine({
    dataDir: dir,
    fetchImpl: (url, init) => fake.fetch(url, init),
    now: () => fake.clock,
    notify: (category, text) => { alerts2.push({ category, text }); },
    notifyOnce: (_k, category, text) => { alerts2.push({ category, text }); return true; },
    handoffReadGapMs: 3_000,
    sleep: async ms => { fake.clock += ms; },
  });
  t.after(() => { engine2.close(); removeTempDir(dir); });

  assert.equal(fake.count('POST /api/v5/trade/order'), ordersBeforeRestart, '重启恢复严禁自动发单');
  assert.equal(fake.count('POST /api/v5/trade/cancel-order'), cancelsBeforeRestart, '重启恢复严禁自动撤单');
  assert.ok(alerts2.some(a => a.category === 'exdiv-arb-fault'), '重启恢复须推送高优告警');

  const rowAAfterRestart = findPoolRow(engine2, idA);
  const rowBAfterRestart = findPoolRow(engine2, idB);
  assert.equal(rowAAfterRestart.positionStatus, 'open', '重启隔离恢复：已齐平账户 A 必须保持 open');
  assert.equal(rowAAfterRestart.positionRevision, revABeforeCrash, '账户 A 修订号必须毫发无伤');
  assert.equal(cmp(rowAAfterRestart.ewyQty, '60'), 0);
  assert.equal(cmp(rowAAfterRestart.koruQty, '40'), 0);
  assert.equal(rowBAfterRestart.positionStatus, 'attention', '重启隔离恢复：持令牌/在途账户 B 必须转 attention');
  assert.equal(rowBAfterRestart.hasUncertainOrder, true);

  // 5. 传 accountId: B 独立完成 reconcile -> previewRepair -> executeRepair -> handoff，全程校验 A 毫发无伤
  const recB = await engine2.reconcile('req-t7-rec-b', 'sess-1', signal(), { accountId: idB });
  assert.equal(recB.accountId, idB);
  assert.equal(cmp(recB.position.ewyQty, '90'), 0, 'B 核单须补记远端 30 股 EWY 成交（60->90）');
  assert.equal(cmp(recB.position.koruQty, '40'), 0);
  assert.equal(recB.recommendedRepair, 'hedge_fill');
  assert.equal(recB.resolved, false);
  assert.equal(findPoolRow(engine2, idA).positionRevision, revABeforeCrash, 'B 核单绝不可改动 A 的修订号');
  assert.equal(cmp(findPoolRow(engine2, idA).ewyQty, '60'), 0);

  const repPrev = await engine2.previewRepair({ mode: 'hedge_fill', accountId: idB }, signal());
  assert.equal(repPrev.accountId, idB);
  assert.equal(repPrev.instId, OKX_KORU_INST_ID);
  assert.equal(cmp(repPrev.qty, '20'), 0, 'B 缺口 30 EWY 须补空 20 张 KORU');

  const repRes = await engine2.executeRepair({ previewId: repPrev.previewId }, 'req-t7-rep-b', 'sess-1', signal());
  assert.equal(repRes.job.status, 'completed');
  assert.equal(findPoolRow(engine2, idB).positionStatus, 'open', 'B 残腿补齐后须恢复 open');
  assert.equal(cmp(findPoolRow(engine2, idB).ewyQty, '90'), 0);
  assert.equal(cmp(findPoolRow(engine2, idB).koruQty, '60'), 0);
  assert.equal(findPoolRow(engine2, idA).positionRevision, revABeforeCrash, 'B 残腿修复绝不可改动 A 的修订号');
  assert.equal(cmp(findPoolRow(engine2, idA).ewyQty, '60'), 0);
  assert.equal(cmp(findPoolRow(engine2, idA).koruQty, '40'), 0);

  // 外部手动清仓 B 后仅对 B 执行 L233 handoff(flat_confirm) -> 仅归零 B，A 仍毫发无伤
  fakeB.setPosition(OKX_EWY_INST_ID, 'long', '0');
  fakeB.setPosition(OKX_KORU_INST_ID, 'short', '0');
  const hoB = await engine2.handoff(
    { mode: 'flat_confirm', accountId: idB, note: '仅交接子户 B' },
    'req-t7-ho-b',
    'sess-1',
    signal(),
  );
  assert.equal(hoB.accountId, idB);
  assert.equal(hoB.position.status, 'flat');
  assert.equal(findPoolRow(engine2, idB).positionStatus, 'flat');
  assert.equal(findPoolRow(engine2, idA).positionStatus, 'open', 'B 交接后 A 必须保持 open');
  assert.equal(findPoolRow(engine2, idA).positionRevision, revABeforeCrash, 'B 交接绝不可改动 A 的修订号');
  assert.equal(cmp(findPoolRow(engine2, idA).ewyQty, '60'), 0);
  assert.equal(cmp(findPoolRow(engine2, idA).koruQty, '40'), 0);
});

// ==================== T8：串行收盘调仓（先减后加防 SMP + 950 股红线三路径）与串行只减平仓 ====================

test('T8：串行收盘调仓（同 mainUid 先减后加防 SMP + 950 股红线三路径）与串行只减平仓 + /stop 优雅排空 + 一键全平', async t => {
  const closeWindowUtc = Date.UTC(2026, 11, 23, 20, 40, 0); // 2026-12-23 15:40 ET（美股常规收盘调仓窗口内）

  // ---------- 8A. 同 mainUid 子户 A 需 reduce_long_ewy、子户 B 需 add_long_ewy：先减后加 + L234 归零 + 0 SMP ----------
  {
    const sharedMaster = makeUid(81, 90);
    const uidA = makeUid(81, 1);
    const uidB = makeUid(81, 2);
    const credsA = makeCreds('t8a-a');
    const credsB = makeCreds('t8a-b');
    const h = createPoolHarness(t, {
      prefix: 'tp-okx-pool-t8a-',
      nowMs: closeWindowUtc,
      extraAccounts: [
        { uid: uidA, mainUid: sharedMaster, ...credsA, posMode: 'net_mode', ewyLong: '200', ewyAvgPx: '100.00', koruShort: '100', koruAvgPx: '50.000' },
        { uid: uidB, mainUid: sharedMaster, ...credsB, posMode: 'net_mode', ewyLong: '100', ewyAvgPx: '100.00', koruShort: '100', koruAvgPx: '50.000' },
      ],
    });
    const addA = await h.engine.addPoolAccount({ kind: 'dedicated', label: 'SMP-Reduce-A', ...credsA }, signal());
    const addB = await h.engine.addPoolAccount({ kind: 'dedicated', label: 'SMP-Add-B', ...credsB }, signal());
    const idA = addA.account.accountId;
    const idB = addB.account.accountId;

    await h.engine.refreshMarket(signal());
    // 通过 L233 sync_remote 同步两号初始偏离仓位：A(200 EWY / 100 KORU -> 减多 50)，B(100 EWY / 100 KORU -> 加多 50)
    await h.engine.handoff({ mode: 'sync_remote', accountId: idA }, 'req-t8a-sync-a', 'sess-1', signal());
    await h.engine.handoff({ mode: 'sync_remote', accountId: idB }, 'req-t8a-sync-b', 'sess-1', signal());

    // 让减多账户 A 走 Post-Only 挂单静候 + L234 短暂滞留，真实校验 L234 归零完成后才切入加多 B
    const fakeA = h.fake.getAccount(uidA)!;
    fakeA.ewyFillMode = 'rest';
    fakeA.ewyFillAfterQueries = 2;
    fakeA.keepStaleOpenOrderOnce = 2;

    const rebPrev = await h.engine.previewRebalance({ ordType: 'post_only' }, signal());
    assert.equal(rebPrev.allocations?.length, 2);
    assert.equal(rebPrev.allocations![0]!.accountId, idA, 'SMP 规划须强制将 reduce_long_ewy 账户 A 排在首位');
    assert.equal(rebPrev.allocations![0]!.direction, 'reduce_long_ewy');
    assert.equal(rebPrev.allocations![1]!.accountId, idB, 'SMP 规划须将 add_long_ewy 账户 B 排在减多之后');
    assert.equal(rebPrev.allocations![1]!.direction, 'add_long_ewy');

    h.fake.resetProbes();
    const rebRes = await h.engine.executeRebalance({ previewId: rebPrev.previewId }, 'req-t8a-reb', 'sess-1', signal());
    assert.equal(rebRes.job.status, 'completed');
    assert.equal(h.fake.sameMasterReverseOverlapEvents.length, 0, '同 mainUid 反向调仓严禁触发 SMP 重叠');
    assert.equal(h.fake.maxConcurrentActiveUids, 1, '串行收盘调仓任意时刻最多 1 个活跃 UID');
    assert.equal(h.fake.concurrentOverlapEvents.length, 0);

    const aEvents = h.fake.timeline.filter(e => e.uid === uidA);
    const bEvents = h.fake.timeline.filter(e => e.uid === uidB);
    assert.ok(aEvents.length > 0 && bEvents.length > 0);
    const lastASettleSeq = Math.max(...aEvents.filter(e => e.event === 'settle').map(e => e.seq));
    const firstBPlaceSeq = Math.min(...bEvents.filter(e => e.event === 'place').map(e => e.seq));
    assert.ok(lastASettleSeq < firstBPlaceSeq, `减多账户 A 终态结清 seq(${lastASettleSeq}) 必须严格早于加多账户 B 发单 seq(${firstBPlaceSeq})`);
    assert.equal(cmp(findPoolRow(h.engine, idA).ewyQty, '150'), 0);
    assert.equal(cmp(findPoolRow(h.engine, idB).ewyQty, '150'), 0);
  }

  // ---------- 8B. 950 股红线三路径 ----------
  // 路径 ①：自动调仓从 935 补多 25 股硬裁至 950（+15 股、partial_capped + exdiv-arb-fault）；次日已达 950 则 blocked_cap + 告警
  {
    const uid = makeUid(82, 1);
    const creds = makeCreds('t8b-auto');
    const h = createPoolHarness(t, {
      prefix: 'tp-okx-pool-t8b1-',
      nowMs: closeWindowUtc,
      extraAccounts: [
        // 935 EWY @ 100 ($93,500), 640 KORU @ 50 ($32,000 => target EWY = $96,000 = 960 股，需补多 +25 股 -> 硬裁 +15 到 950)
        { uid, ...creds, posMode: 'net_mode', ewyLong: '935', ewyAvgPx: '100.00', koruShort: '640', koruAvgPx: '50.000', equityUsd: '300000', availUsdt: '200000' },
      ],
    });
    const addA = await h.engine.addPoolAccount({ kind: 'dedicated', label: 'Tier950-Auto', ...creds }, signal());
    const idA = addA.account.accountId;
    await h.engine.refreshMarket(signal());
    await h.engine.handoff({ mode: 'sync_remote', accountId: idA }, 'req-t8b1-sync', 'sess-1', signal());

    const cfg0 = h.engine.stateView().config;
    h.engine.saveConfig({
      expectedRevision: cfg0.revision,
      config: { autoRebalanceEnabled: true, rebalanceBlockAboveTierLine: true },
    }, 'req-t8b1-cfg', 'sess-1');

    await h.engine.evaluateAutoRebalance(signal());
    assert.equal(cmp(findPoolRow(h.engine, idA).ewyQty, String(OKX_EWY_TIER2_CROSSOVER_SHARES)), 0, '自动调仓从 935 补多 25 股须硬裁至 950（+15 股）');
    assert.equal(h.engine.stateView().rebalanceState.lastOutcome, 'partial_capped');
    assert.ok(
      h.alerts.some(a => a.category === 'exdiv-arb-fault' && a.text.includes('950')),
      '自动调仓硬顶裁剪至 950 股必须推送 exdiv-arb-fault 告警',
    );

    // 推进至次日 12/24 半日市收盘窗口（12:40 ET = 17:40 UTC），且 KORU 涨至 52.00（目标 998.4 股），当前已达 950 -> blocked_cap + 告警、零发单
    h.fake.clock = Date.UTC(2026, 11, 24, 17, 40, 0);
    h.fake.indexes[OKX_KORU_ULY] = { idxPx: '52.000', tsOffsetMs: -100 };
    h.alerts.length = 0;
    const ordersBeforeBlock = h.fake.count('POST /api/v5/trade/order');
    await h.engine.refreshMarket(signal());
    await h.engine.evaluateAutoRebalance(signal());
    assert.equal(h.fake.count('POST /api/v5/trade/order'), ordersBeforeBlock, '已达 950 股红线自动调仓必须零发单');
    assert.equal(h.engine.stateView().rebalanceState.lastOutcome, 'blocked_cap');
    assert.ok(
      h.alerts.some(a => a.category === 'exdiv-arb-fault' && a.text.includes('950')),
      '已达 950 股拦截必须推送 exdiv-arb-fault 告警',
    );
  }

  // 路径 ② & ③：手动 rebalanceBlockAboveTierLine=true 拒 allowCrossTier950；false 需 confirmCrossTier950 与 preview_stale 防绕过
  {
    const uid = makeUid(83, 1);
    const creds = makeCreds('t8b-man');
    const h = createPoolHarness(t, {
      prefix: 'tp-okx-pool-t8b2-',
      nowMs: closeWindowUtc,
      extraAccounts: [
        // 935 EWY / 640 KORU -> 目标 960 股（+25 股跨 950）
        { uid, ...creds, posMode: 'net_mode', ewyLong: '935', ewyAvgPx: '100.00', koruShort: '640', koruAvgPx: '50.000', equityUsd: '300000', availUsdt: '200000' },
      ],
    });
    const addA = await h.engine.addPoolAccount({ kind: 'dedicated', label: 'Tier950-Manual', ...creds }, signal());
    const idA = addA.account.accountId;
    await h.engine.refreshMarket(signal());
    await h.engine.handoff({ mode: 'sync_remote', accountId: idA }, 'req-t8b2-sync', 'sess-1', signal());

    // 路径 ②：rebalanceBlockAboveTierLine=true（默认）拒 allowCrossTier950: true -> 409 tier_950_cross_blocked
    await assert.rejects(
      () => h.engine.previewRebalance({ allowCrossTier950: true }, signal()),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'tier_950_cross_blocked',
      'rebalanceBlockAboveTierLine=true 必须拒绝 allowCrossTier950=true',
    );
    const cappedManualPrev = await h.engine.previewRebalance({}, signal());
    assert.equal(cappedManualPrev.tierCrossBlocked, true);
    assert.equal(cmp(cappedManualPrev.deltaEwyQty, '15'), 0, '硬顶拦截开启时手动预览须裁至 +15 股（投后 950）');

    // 路径 ③：关闭 rebalanceBlockAboveTierLine=false
    const cfg0 = h.engine.stateView().config;
    h.engine.saveConfig({
      expectedRevision: cfg0.revision,
      config: { rebalanceBlockAboveTierLine: false },
    }, 'req-t8b2-allow-cfg', 'sess-1');

    const crossPrev = await h.engine.previewRebalance({}, signal());
    assert.equal(crossPrev.tierCrossBlocked, false);
    assert.equal(crossPrev.tierCrossRequiresConfirm, true);
    assert.equal(crossPrev.tierCrossAccounts?.length, 1);
    assert.equal(cmp(crossPrev.deltaEwyQty, '25'), 0);

    // 未传 confirmCrossTier950: true -> 409 tier_950_confirm_required 且保留预览不销毁
    const ordersBeforeConfirm = h.fake.count('POST /api/v5/trade/order');
    await assert.rejects(
      () => h.engine.executeRebalance({ previewId: crossPrev.previewId }, 'req-t8b2-no-cfm', 'sess-1', signal()),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'tier_950_confirm_required',
      '未勾选 confirmCrossTier950 必须抛 409 tier_950_confirm_required',
    );
    assert.equal(h.fake.count('POST /api/v5/trade/order'), ordersBeforeConfirm);

    // 换新 requestId 并显式传 confirmCrossTier950: true -> 正常执行至 960 股
    const crossExec = await h.engine.executeRebalance(
      { previewId: crossPrev.previewId, confirmCrossTier950: true },
      'req-t8b2-yes-cfm',
      'sess-1',
      signal(),
    );
    assert.equal(crossExec.job.status, 'completed');
    assert.equal(cmp(findPoolRow(h.engine, idA).ewyQty, '960'), 0);
    assert.equal(findPoolRow(h.engine, idA).ewyTierStatus, 'crossed_20x');

    // 路径 ③ 防绕过：预览未标跨档（920 -> 945 <= 950），执行前偏离扩大新跨 950 -> 409 preview_stale 零发单
    const fakeA = h.fake.getAccount(uid)!;
    fakeA.setPosition(OKX_EWY_INST_ID, 'long', '920', '100.00');
    fakeA.setPosition(OKX_KORU_INST_ID, 'short', '630', '50.000'); // target = 945 <= 950 (+25 股)
    await h.engine.handoff({ mode: 'sync_remote', accountId: idA }, 'req-t8b2-sync-920', 'sess-1', signal());
    await h.engine.refreshMarket(signal());

    const safePrev = await h.engine.previewRebalance({}, signal());
    assert.equal(safePrev.tierCrossRequiresConfirm, false, '投后 945 <= 950 时预览不标跨档确认');
    assert.equal(cmp(safePrev.deltaEwyQty, '25'), 0);

    // 执行前 KORU 指数涨至 51.000 => 新目标 963.9 股（新跨 950 红线）
    h.fake.indexes[OKX_KORU_ULY] = { idxPx: '51.000', tsOffsetMs: -100 };
    const ordersBeforeStale = h.fake.count('POST /api/v5/trade/order');
    await assert.rejects(
      () => h.engine.executeRebalance({ previewId: safePrev.previewId }, 'req-t8b2-stale', 'sess-1', signal()),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'preview_stale',
      '预览未标跨档但执行前偏离扩大新跨 950 时必须抛 409 preview_stale',
    );
    assert.equal(h.fake.count('POST /api/v5/trade/order'), ordersBeforeStale, 'preview_stale 拦截必须零发单');
  }

  // ---------- 8C. 池级按比例只减平仓 + 中途 /stop 优雅排空 + 一键全平（maxConcurrentActiveUids === 1） ----------
  {
    const uid1 = makeUid(84, 1);
    const uid2 = makeUid(84, 2);
    const uid3 = makeUid(84, 3);
    const creds1 = makeCreds('t8c-1');
    const creds2 = makeCreds('t8c-2');
    const creds3 = makeCreds('t8c-3');

    let triggerStopOnSecondSleep = false;
    let closeSleepCount = 0;
    let stopTriggered = false;
    let engineRef: OkxKoruEngine | undefined;

    const h = createPoolHarness(t, {
      prefix: 'tp-okx-pool-t8c-',
      nowMs: closeWindowUtc,
      extraAccounts: [
        { uid: uid1, ...creds1, posMode: 'net_mode' },
        { uid: uid2, ...creds2, posMode: 'long_short_mode' },
        { uid: uid3, ...creds3, posMode: 'net_mode' },
      ],
      onSleep: async ms => {
        if (triggerStopOnSecondSleep && ms === 1_000) {
          closeSleepCount++;
          if (closeSleepCount === 2 && !stopTriggered && engineRef) {
            stopTriggered = true;
            await engineRef.stopJob({ reason: '测试中途优雅排空' }, 'req-t8c-stop', 'sess-1');
          }
        }
      },
    });
    engineRef = h.engine;

    const r1 = await h.engine.addPoolAccount({ kind: 'dedicated', label: 'Close-1', ...creds1 }, signal());
    const r2 = await h.engine.addPoolAccount({ kind: 'dedicated', label: 'Close-2', ...creds2 }, signal());
    const r3 = await h.engine.addPoolAccount({ kind: 'dedicated', label: 'Close-3', ...creds3 }, signal());
    const ids = [r1.account.accountId, r2.account.accountId, r3.account.accountId];

    // 先开仓：3 户各 120 EWY / 80 KORU（全池 360 EWY / 240 KORU）
    await h.engine.refreshMarket(signal());
    const openPrev = await h.engine.previewOpen({
      totalNotionalUsd: 48_000,
      sliceEwyNotionalUsd: 12_000,
      slippageBp: 35,
      maxChaseTicks: 5,
      maxRepostsPerSlice: 5,
      sliceIntervalSec: 0,
    }, signal());
    await h.engine.executeOpen({ previewId: openPrev.previewId }, 'req-t8c-open', 'sess-1', signal());
    for (const id of ids) {
      assert.equal(cmp(findPoolRow(h.engine, id).ewyQty, '120'), 0);
      assert.equal(cmp(findPoolRow(h.engine, id).koruQty, '80'), 0);
    }

    // 1. 池级按比例 25% 只减平仓（每户平 30 EWY / 20 KORU -> 剩 90 EWY / 60 KORU）
    h.fake.resetProbes();
    const ratioPrev = await h.engine.previewClose({
      fullClose: false,
      closeRatio: 0.25,
      sliceEwyNotionalUsd: 3_000,
      slippageBp: 35,
      maxChaseTicks: 5,
      maxRepostsPerSlice: 5,
      sliceIntervalSec: 0,
    }, signal());
    const ratioRes = await h.engine.executeClose({ previewId: ratioPrev.previewId }, 'req-t8c-close-ratio', 'sess-1', signal());
    assert.equal(ratioRes.job.status, 'completed');
    assert.equal(h.fake.maxConcurrentActiveUids, 1);
    assert.equal(h.fake.concurrentOverlapEvents.length, 0);
    for (const id of ids) {
      assert.equal(cmp(findPoolRow(h.engine, id).ewyQty, '90'), 0);
      assert.equal(cmp(findPoolRow(h.engine, id).koruQty, '60'), 0);
    }

    // 2. 池级分批只减平仓中途触发 /stop 优雅排空（已完成批次对冲齐平、停发剩余批次）
    h.fake.resetProbes();
    const drainPrev = await h.engine.previewClose({
      fullClose: false,
      closeRatio: 0.6, // 每户平 54 EWY -> 总 162 EWY，单批 15 EWY => 约 12 批
      sliceEwyNotionalUsd: 1_500,
      slippageBp: 35,
      maxChaseTicks: 5,
      maxRepostsPerSlice: 5,
      sliceIntervalSec: 1,
    }, signal());
    assert.ok(drainPrev.plannedSlices >= 6);
    triggerStopOnSecondSleep = true;
    const drainRes = await h.engine.executeClose({ previewId: drainPrev.previewId }, 'req-t8c-close-drain', 'sess-1', signal());
    triggerStopOnSecondSleep = false;

    assert.equal(stopTriggered, true, '前置条件：须在平仓批间触发 /stop');
    assert.equal(drainRes.job.status, 'stopped', '中途 /stop 须优雅排空并收敛为 stopped');
    assert.ok(drainRes.job.completedSlices >= 2 && drainRes.job.completedSlices < drainPrev.plannedSlices);
    assert.equal(h.fake.maxConcurrentActiveUids, 1);
    assert.equal(h.fake.concurrentOverlapEvents.length, 0);
    for (const id of ids) {
      const row = findPoolRow(h.engine, id);
      assert.equal(row.positionStatus, 'open', '优雅排空后已执行批次双腿齐平，不得转 attention');
    }

    // 3. 全池一键全平（fullClose: true）
    h.fake.resetProbes();
    const fullPrev = await h.engine.previewClose({
      fullClose: true,
      sliceEwyNotionalUsd: 5_000,
      slippageBp: 35,
      maxChaseTicks: 5,
      maxRepostsPerSlice: 5,
      sliceIntervalSec: 0,
    }, signal());
    const fullRes = await h.engine.executeClose({ previewId: fullPrev.previewId }, 'req-t8c-close-full', 'sess-1', signal());
    assert.equal(fullRes.job.status, 'completed');
    assert.equal(fullRes.position.status, 'flat');
    assert.equal(h.fake.maxConcurrentActiveUids, 1);
    assert.equal(h.fake.concurrentOverlapEvents.length, 0);
    for (const id of ids) {
      const row = findPoolRow(h.engine, id);
      assert.equal(row.positionStatus, 'flat');
      assert.equal(cmp(row.ewyQty, '0'), 0);
      assert.equal(cmp(row.koruQty, '0'), 0);
    }
  }
});
