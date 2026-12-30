import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createPositionsService } from '../src/asset/positions-service.ts';
import { equitySourceWindow, mergePerpetualQuote, withMarketMetadata, type PerpetualQuote } from '../src/vendor/perpetual-stream.mjs';
import type { Quote } from '../src/crossex/market.ts';
import { PAIR_PRESETS } from '../src/crossex/pair.ts';
import type { Order, PairConfig } from '../src/crossex/types.ts';
import { ContractError } from '../src/contracts.ts';
import { DexOutcomeUnknown } from '../src/dex/ipc.ts';
import { OrderRejected } from '../src/crossex/client.ts';
import { openCrossEx } from '../src/crossex/service.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { hashPassword, parsePasswordHash } from '../src/login-password.ts';
import { createReadTokens } from '../src/read-token.ts';
import { generateTotp } from '../src/security/totp.ts';
import { STEP_UP_HEADER } from '../src/security/types.ts';
import { cockpitHttp } from '../src/service/cockpit-http.ts';
import { openCockpit } from '../src/service/cockpit-wiring.ts';
import { createCredentialReuseManager, hashGateUid } from '../src/service/credential-reuse.ts';
import { collectGlobalRiskOverview } from '../src/service/global-risk.ts';
import { createSecurityRuntime } from '../src/service/security-wiring.ts';
import {
  createKillSwitchController,
  KILL_SWITCH_CONFIRM_PHRASE,
  KillSwitchUnknownError,
  RISK_CONTROL_DB_FILE,
  type KillSwitchTarget,
} from '../src/service/kill-switch.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { withPositionEvidence } from './crossex-positions-fixture.ts';
import { createHarness } from './harness.ts';
import {
  buildKillSwitchBody,
  effectiveL205,
  effectiveOverallLevel,
  formatHealthFactor,
  formatSignedUsd,
  formatUsd,
  isConfirmPhraseReady,
  parseExternalL205,
  unresolvedKillSwitchModules,
} from '../web/src/overview/overview-model.ts';

function makeTempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'tp-global-risk-'));
  return { dir, cleanup: () => { rmSync(dir, { recursive: true, force: true }); } };
}

test('全局急停：参数校验拒绝非法短语/编号/模块，零副作用', async t => {
  const tmp = makeTempDir();
  let called = 0;
  const controller = createKillSwitchController({
    dir: tmp.dir,
    targets: [{
      module: 'oil-rules',
      label: '原油自动规则',
      enabled: () => true,
      execute: async () => {
        called += 1;
        return { status: 'paused', pausedCount: 1, message: '已暂停 1 条' };
      },
    }],
    log() {},
  });
  t.after(() => { controller.close(); tmp.cleanup(); });

  await assert.rejects(
    controller.trigger({ confirmPhrase: 'emergency-stop', requestId: 'req-bad-phrase-1' }, 'sess-1'),
    err => err instanceof ContractError && err.status === 400 && err.code === 'confirm_required',
  );
  await assert.rejects(
    controller.trigger({ confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE, requestId: 'bad id!' }, 'sess-1'),
    err => err instanceof ContractError && err.status === 400 && err.code === 'invalid_request_id',
  );
  await assert.rejects(
    controller.trigger({
      confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
      requestId: 'req-bad-reason-1',
      reason: 'bad\u0007reason',
    }, 'sess-1'),
    err => err instanceof ContractError && err.status === 400 && err.code === 'invalid_reason',
  );
  await assert.rejects(
    controller.trigger({
      confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
      requestId: 'req-unknown-mod-1',
      modules: ['non-existent-mod'],
    }, 'sess-1'),
    err => err instanceof ContractError && err.status === 400 && err.code === 'invalid_modules',
  );
  assert.equal(called, 0, '参数校验未通过时严禁调用任何下游停止动作');
});

test('全局急停：并发同 requestId 单飞去重、完成后幂等回放与载荷篡改 409', async t => {
  const tmp = makeTempDir();
  let calls = 0;
  let resolveGate = () => {};
  const gate = new Promise<void>(resolve => { resolveGate = resolve; });
  const alertTexts: string[] = [];

  const controller = createKillSwitchController({
    dir: tmp.dir,
    targets: [{
      module: 'native-spread',
      label: '原生跨所套利',
      enabled: () => true,
      execute: async ctx => {
        calls += 1;
        assert.match(ctx.deriveUuid('leg-1'), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        assert.ok(ctx.deriveExecutionRequestId('leg-1').startsWith('exec-v1-'));
        await gate;
        return { status: 'paused', pausedCount: 2, message: '已暂停 2 条跨所规则' };
      },
    }],
    alert: {
      notify(text) {
        alertTexts.push(text);
        return 1;
      },
    },
    log() {},
  });
  t.after(() => { controller.close(); tmp.cleanup(); });

  const reqId = 'ks-idem-concurrent-001';
  const p1 = controller.trigger({ confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE, requestId: reqId, reason: '风控演练' }, 'sess-a');
  const p2 = controller.trigger({ confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE, requestId: reqId, reason: '风控演练' }, 'sess-a');
  // 等待目标进入在途态
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(controller.snapshot().inProgress, true);
  resolveGate();

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(calls, 1, '并发相同 requestId 必须单飞只执行一次');
  assert.equal(r1.id, r2.id);
  assert.equal(r1.allConfirmedStopped, true);
  assert.equal(r1.status, 'completed');
  assert.equal(r2.replayed, true);
  assert.equal(alertTexts.length, 1, 'P0 告警只发送一次');

  // 完成后同会话重放相同 requestId + 相同载荷 -> 返回历史记录不重复执行
  const r3 = await controller.trigger({ confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE, requestId: reqId, reason: '风控演练' }, 'sess-a');
  assert.equal(calls, 1);
  assert.equal(r3.id, r1.id);
  assert.equal(r3.replayed, true);

  // 跨不同会话复用相同 requestId -> 409 request_reused（P2-1）
  await assert.rejects(
    controller.trigger({ confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE, requestId: reqId, reason: '风控演练' }, 'sess-b'),
    err => err instanceof ContractError && err.status === 409 && err.code === 'request_reused',
  );

  // 同 requestId 改 reason 或 modules -> 409 request_reused
  await assert.rejects(
    controller.trigger({ confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE, requestId: reqId, reason: '改成别的理由' }, 'sess-a'),
    err => err instanceof ContractError && err.status === 409 && err.code === 'request_reused',
  );
  await assert.rejects(
    controller.trigger({ confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE, requestId: reqId, reason: '风控演练', modules: ['native-spread'] }, 'sess-a'),
    err => err instanceof ContractError && err.status === 409 && err.code === 'request_reused',
  );
});

test('全局急停：部分模块失败、超时与未知结果绝不谎报完成，脱敏落盘并支持按模块定点重试', async t => {
  const tmp = makeTempDir();
  const dir = tmp.dir;
  let failOnce = true;
  let hangOnce = true;
  const alerts: string[] = [];

  const targets: KillSwitchTarget[] = [
    {
      module: 'oil-rules',
      label: '原油自动规则',
      enabled: () => true,
      execute: async () => ({ status: 'paused', pausedCount: 3, message: '已暂停 3 条规则' }),
    },
    {
      module: 'executor-jobs',
      label: '双腿执行任务',
      enabled: () => true,
      execute: async () => ({ status: 'cancelled', cancelledCount: 2, message: '已中止 2 个任务' }),
    },
    {
      module: 'mev',
      label: 'MEV 套利',
      enabled: () => false,
      execute: async () => ({ status: 'idle', message: '未启用' }),
    },
    {
      module: 'exdiv-arb',
      label: '除息套利',
      enabled: () => true,
      execute: async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error('upstream rejected Bearer sk_secret_token_99999999');
        }
        return { status: 'cancelled', pausedCount: 1, cancelledCount: 4, message: '重试撤单成功' };
      },
    },
    {
      module: 'crossex',
      label: 'CrossEx',
      enabled: () => true,
      execute: async () => {
        throw new KillSwitchUnknownError('撤单请求发出后连接中断');
      },
    },
    {
      module: 'dex',
      label: 'DEX 价差',
      enabled: () => true,
      execute: async ctx => {
        if (hangOnce) {
          hangOnce = false;
          await new Promise<void>(resolve => {
            ctx.signal.addEventListener('abort', () => {
              setTimeout(resolve, 40);
            }, { once: true });
          });
          return { status: 'paused', message: '晚到的成功' };
        }
        return { status: 'paused', pausedCount: 1, message: '重试已暂停' };
      },
    },
  ];

  const controller = createKillSwitchController({
    dir,
    targets,
    moduleTimeoutMs: 80,
    alert: { notify(text) { alerts.push(text); return 1; } },
    log() {},
  });
  t.after(() => { controller.close(); tmp.cleanup(); });

  const first = await controller.trigger({
    confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
    requestId: 'ks-partial-timeout-001',
    reason: '市场闪崩止损',
  }, 'sess-ops-1');

  assert.equal(first.allConfirmedStopped, false, '任一模块失败或超时严禁回报全部确认停止');
  assert.equal(first.status, 'partial');
  assert.equal(first.persisted, true);
  assert.equal(first.alertSent, true);
  assert.equal(first.summary.paused, 1);
  assert.equal(first.summary.cancelled, 1);
  assert.equal(first.summary.idle, 1);
  assert.equal(first.summary.failed, 1);
  assert.equal(first.summary.unknown, 2);

  const exdivRes = first.modules.find(m => m.module === 'exdiv-arb');
  const crossexRes = first.modules.find(m => m.module === 'crossex');
  const dexRes = first.modules.find(m => m.module === 'dex');
  assert.equal(exdivRes?.status, 'failed');
  assert.ok(!exdivRes?.error?.includes('sk_secret_token_99999999'), '错误信息必须脱敏，严禁泄漏令牌');
  assert.equal(crossexRes?.status, 'unknown');
  assert.equal(dexRes?.status, 'unknown');
  assert.match(dexRes?.error ?? '', /超时/);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0]!, /存在未确认停止模块/);
  assert.ok(!alerts[0]!.includes('sk_secret_token_99999999'));

  // 校验独立 SQLite 库 PRAGMA 配置与记录落盘
  const db = new DatabaseSync(join(dir, RISK_CONTROL_DB_FILE));
  try {
    const mode = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string };
    assert.equal(mode.journal_mode?.toLowerCase(), 'wal');
    const row = db.prepare('SELECT status, request_id FROM kill_switch_events WHERE request_id = ?')
      .get('ks-partial-timeout-001') as { status?: string; request_id?: string } | undefined;
    assert.equal(row?.status, 'partial');
  } finally {
    db.close();
  }

  // 定点重试失败与超时的两个模块
  const retry = await controller.trigger({
    confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
    requestId: 'ks-partial-retry-002',
    reason: '定点重试未确认模块',
    modules: ['exdiv-arb', 'dex'],
  }, 'sess-ops-1');
  assert.equal(retry.allConfirmedStopped, true);
  assert.equal(retry.status, 'completed');
  assert.deepEqual(retry.targetModules, ['dex', 'exdiv-arb']);
  assert.equal(retry.modules.length, 2);
  assert.equal(controller.history(10).items.length, 2);
});

test('全局急停：进程重启自动收口遗留 in_progress 记录为 unknown', async t => {
  const tmp = makeTempDir();
  const dir = tmp.dir;
  const c1 = createKillSwitchController({ dir, targets: [], log() {} });
  c1.close();

  const db = new DatabaseSync(join(dir, RISK_CONTROL_DB_FILE));
  try {
    db.prepare(`INSERT INTO kill_switch_events(
      id, request_id, payload_hash, session_id_hash, reason, target_modules_json,
      status, started_at, finished_at, summary_json, modules_json, alert_sent
    ) VALUES (?, ?, ?, ?, ?, NULL, 'in_progress', ?, NULL, ?, ?, 0)`).run(
      'ks-crashed-1',
      'ks-crashed-req-1',
      'hash-1',
      'sess-hash',
      '崩前急停',
      Date.now() - 5_000,
      JSON.stringify({ total: 1, paused: 0, cancelled: 0, idle: 0, failed: 0, unknown: 1 }),
      JSON.stringify([{
        module: 'exdiv-arb', label: '除息套利', enabled: true, status: 'unknown',
        pausedCount: 0, cancelledCount: 0, durationMs: 0, message: '执行中', error: null,
      }]),
    );
  } finally {
    db.close();
  }

  const c2 = createKillSwitchController({ dir, targets: [], log() {} });
  t.after(() => { c2.close(); tmp.cleanup(); });
  const snap = c2.snapshot();
  assert.equal(snap.inProgress, false);
  assert.equal(snap.lastEvent?.id, 'ks-crashed-1');
  assert.equal(snap.lastEvent?.status, 'unknown');
  assert.equal(snap.lastEvent?.allConfirmedStopped, false);
  assert.ok(snap.lastEvent?.finishedAt !== null);
});

test('全局风险总览：0 外网请求、跨策略多空轧差/去重、保证金与 DeFi 健康因子、L205 与缺省降级', async () => {
  const now = Date.UTC(2026, 11, 17, 12, 0, 0);
  let cachedPositionsCalls = 0;

  const overview = await collectGlobalRiskOverview({
    now: () => now,
    asset: {
      ledger: async () => ({
        imported: true,
        ledger: {
          dataKind: 'personal',
          connections: {
            bn: { configured: true, lastSync: new Date(now - 60_000).toISOString(), error: null },
          },
        },
        summary: {
          valuation: { total: 320_000, missingValues: 0, partial: false },
          measures: { held: 320_000, adjusted: 318_000 },
        },
      }),
      dailyChanges: async () => ({
        days: [
          { date: '2026-12-17', change: 3_000, previousAdjusted: 315_000 },
        ],
      }),
      cachedPositions: async () => {
        cachedPositionsCalls += 1;
        return {
          exchanges: [
            {
              id: 'binance',
              accounts: [{
                configured: true,
                scopes: [{
                  status: 'live',
                  positions: [
                    // BTC long on binance 已由 native-spread 上报，应去重不重复累加
                    { symbol: 'BTCUSDT', side: 'long', notional: 15_000 },
                  ],
                }],
              }],
            },
            {
              id: 'okx',
              accounts: [{
                configured: true,
                scopes: [{
                  status: 'live',
                  positions: [
                    // ETH 未在策略中上报，净多 60,000（>=25,000 -> warn）
                    { symbol: 'ETHUSDT', side: 'long', notional: 60_000 },
                    // SOL 净多 120,000（>=100,000 -> danger）
                    { symbol: 'SOLUSDT', side: 'long', notional: 120_000 },
                  ],
                }],
              }],
            },
          ],
        };
      },
    },
    nativeState: () => ({
      rules: [{ id: 'r1', phase: 'active' }],
      jobs: [],
      portfolio: {
        summary: { complete: true, balanceComplete: true },
        pairs: [{
          symbol: 'BTCUSDT',
          longVenue: 'binance',
          shortVenue: 'okx',
          long: { venue: 'binance', matchedNotional: 15_000 },
          short: { venue: 'okx', matchedNotional: 15_000 },
        }],
        unmatched: [],
        accounts: [
          {
            venue: 'binance',
            balance: {
              receivedAt: now - 5_000,
              data: {
                equity: 100_000,
                available: 12_000,
                initialMargin: 88_000,
                maintMargin: 62_000,
              },
            },
            positions: {},
          },
        ],
      },
    }),
    apyx: {
      view: () => ({}),
      execState: () => ({
        status: 'running',
        mode: 'live',
        activePositions: [{ buyNotionalUsd: 12_000, hedgedNotionalUsd: 12_000 }],
        activeOrders: [],
      }),
      flashLoopState: () => ({
        status: 'running',
        activePositions: [{ collateralNotionalUsd: 200_000, debtUsd: 170_000, hedgedNotionalUsd: 0 }],
        wallet: {
          onchain: {
            checkedAt: now - 5_000,
            positionState: { ltvBps: 8500, healthFactor1e4: 10_750 },
            vaultState: { lltv: '915000000000000000' },
          },
        },
        anchor: { currentLtvPct: 85, projectedLtvPct: 86.5, oracleSkewDetected: false },
        config: { emergencyDeLoopLtvPct: 80, targetSafeLtvPct: 70 },
      }),
    },
    alerts: {
      unacked: () => ({
        counts: { total: 2, p0: 1, p1: 1 },
        items: [
          { id: 101, createdAt: now - 10_000, severity: 'P0', category: 'margin', title: 'Binance 保证金守卫', text: '维持保证金率达到 62%' },
        ],
      }),
      policyView: () => ({ quiet: { active: false, until: null } }),
    },
    readL205: () => ({
      updatedAt: now - 2_000,
      failClosed: true,
      providers: [
        { module: 'native-spread', status: 'ok', claimCount: 2 },
        { module: 'exdiv-arb', status: 'degraded', claimCount: 0, error: 'timeout' },
      ],
      claims: [{ module: 'native-spread', venue: 'binance', accountMasked: 'bn***01', symbol: 'BTCUSDT', kind: 'position', reason: 'active' }],
      conflicts: [{
        kind: 'overlap',
        venue: 'binance',
        accountMasked: 'bn***01',
        symbol: 'BTCUSDT',
        modules: ['native-spread', 'exdiv-arb'],
        reason: '同账户标的占用重叠',
      }],
      quotas: [],
      activeReservationCount: 1,
    }),
    oilState: () => { throw new Error('oil snapshot corrupted'); },
  });

  assert.equal(cachedPositionsCalls, 1, '仅通过本地 cachedPositions 读取持仓');
  assert.equal(overview.overallLevel, 'danger');
  assert.equal(overview.asset.available, true);
  assert.equal(overview.asset.totalUsd, 320_000);
  assert.equal(overview.asset.dailyChangeUsd, 3_000);

  // BTC: native-spread (+15000 - 15000) => 净 Delta = 0（资产缓存 BTC 已去重）
  const btc = overview.risk.symbolExposures.find(s => s.symbol === 'BTC');
  assert.ok(btc, '应聚合 BTC 跨策略敞口');
  assert.equal(btc.longNotionalUsd, 15_000);
  assert.equal(btc.shortNotionalUsd, 15_000);
  assert.equal(btc.netDeltaUsd, 0);
  assert.equal(btc.hedgeRatioPct, 100);

  // ETH: 仅来自资产缓存 -> 净多 60,000 -> warn；SOL: 净多 120,000 -> danger
  const eth = overview.risk.symbolExposures.find(s => s.symbol === 'ETH');
  assert.ok(eth, '应纳入未与策略重叠的资产持仓 ETH');
  assert.equal(eth.netDeltaUsd, 60_000);
  assert.equal(eth.level, 'warn');
  const sol = overview.risk.symbolExposures.find(s => s.symbol === 'SOL');
  assert.ok(sol, '应纳入超大单边敞口 SOL');
  assert.equal(sol.netDeltaUsd, 120_000);
  assert.equal(sol.level, 'danger');

  // 保证金高水位 -> danger
  const bnMargin = overview.risk.venueMargins.find(m => m.venue === 'binance');
  assert.ok(bnMargin);
  assert.equal(bnMargin.maintMarginRatePct, 62);
  assert.equal(bnMargin.level, 'danger');

  // DeFi Morpho 健康因子 1.075 -> danger
  const morpho = overview.risk.defiHealth.find(d => d.protocol.includes('Morpho'));
  assert.ok(morpho, '应聚合 Apyx Morpho 健康因子');
  assert.equal(morpho.healthFactor, 1.075);
  assert.equal(morpho.level, 'danger');

  // L205 冲突与 failClosed 对齐 #43
  assert.equal(overview.l205.available, true);
  assert.equal(overview.l205.failClosed, true);
  assert.equal(overview.l205.conflictCount, 1);
  assert.equal(overview.l205.degradedProviderCount, 1);
  assert.equal(overview.l205.conflicts[0]?.accountMasked, 'bn***01');

  // 故障子源隔离：oilState 抛错记为 error 且标记 partial，不阻塞其他模块
  const oilStrat = overview.strategies.find(s => s.key === 'oil');
  assert.equal(oilStrat?.state, 'error');
  assert.equal(overview.risk.dataQuality.partial, true);
  assert.ok(overview.risk.dataQuality.missingSources.some(s => s.includes('原油')));
});

test('全局风险总览：L205 缺席与零启用策略平滑降级不报错', async () => {
  const overview = await collectGlobalRiskOverview({
    now: () => Date.UTC(2026, 11, 17, 12, 0, 0),
  });
  assert.equal(overview.l205.available, false);
  assert.equal(overview.l205.conflictCount, 0);
  assert.equal(overview.asset.available, false);
  assert.equal(overview.strategySummary.totalEnabled, 0);
  assert.equal(overview.overallLevel, 'normal');
});

test('HTTP 鉴权与 R3 边界：只读令牌全 403、缺 CSRF 头 403、登录会话完整闭环', async t => {
  const harness = createHarness();
  const readTokens = createReadTokens({ dir: harness.dir, log() {} });
  const publicTok = readTokens.generate({ name: 'ro-pub', scopes: ['public'] }).token;
  const systemTok = readTokens.generate({ name: 'ro-sys', scopes: ['system'] }).token;
  const portfolioTok = readTokens.generate({ name: 'ro-port', scopes: ['portfolio'] }).token;

  let stopCalled = 0;
  const ks = createKillSwitchController({
    dir: harness.dir,
    targets: [{
      module: 'oil-rules',
      label: '原油自动规则',
      enabled: () => true,
      execute: async () => {
        stopCalled += 1;
        return { status: 'paused', pausedCount: 1, message: '已暂停 1 条' };
      },
    }],
    log() {},
  });

  const accessToken = 'cockpit-http-test-token';
  const server = createExecutorServer({
    executor: harness.ex,
    accessToken,
    readTokens,
    moduleHttp: registerModuleHttp([cockpitHttp({
      overview: async () => collectGlobalRiskOverview({
        killSwitchSnapshot: limit => ks.snapshot(limit),
      }),
      killSwitch: (input, sessionId) => ks.trigger(input, sessionId),
      killSwitchHistory: limit => ks.history(limit),
    })]),
    log() {},
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    ks.close();
    harness.dispose();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const origin = `http://127.0.0.1:${addr.port}`;

  // 1. 匿名访问一律 401
  assert.equal((await fetch(`${origin}/api/risk/overview`)).status, 401);
  assert.equal((await fetch(`${origin}/api/risk/kill-switch/history`)).status, 401);
  assert.equal((await fetch(`${origin}/api/risk/kill-switch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE, requestId: 'anon-req-001' }),
  })).status, 401);

  // 2. 所有 scope 的只读令牌访问 /api/risk/* 一律 403
  for (const tok of [publicTok, systemTok, portfolioTok]) {
    const h = { authorization: `Bearer ${tok}` };
    assert.equal((await fetch(`${origin}/api/risk/overview`, { headers: h })).status, 403);
    assert.equal((await fetch(`${origin}/api/risk/kill-switch/history`, { headers: h })).status, 403);
    assert.equal((await fetch(`${origin}/api/risk/kill-switch`, {
      method: 'POST',
      headers: { ...h, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify({ confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE, requestId: 'ro-req-00001' }),
    })).status, 403);
  }
  assert.equal(stopCalled, 0, '只读令牌与匿名请求绝不能触发急停');

  // 3. 登录会话 Cookie
  const loginRes = await fetch(`${origin}/login?token=${accessToken}`, { redirect: 'manual' });
  assert.ok([302, 303].includes(loginRes.status));
  const rawCookie = loginRes.headers.get('set-cookie');
  assert.ok(rawCookie);
  const cookie = rawCookie.split(';')[0]!;

  // 4. 登录会话读取总览（带非法 query 返回 400）
  assert.equal((await fetch(`${origin}/api/risk/overview?foo=1`, { headers: { cookie } })).status, 400);
  const ovRes = await fetch(`${origin}/api/risk/overview`, { headers: { cookie } });
  assert.equal(ovRes.status, 200);
  const ovJson = await ovRes.json() as { overallLevel?: string; killSwitch?: { available?: boolean } };
  assert.equal(ovJson.overallLevel, 'normal');
  assert.equal(ovJson.killSwitch?.available, true);

  // 5. POST /api/risk/kill-switch 缺 x-pa-executor: 1 -> 403
  const noCsrf = await fetch(`${origin}/api/risk/kill-switch`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE, requestId: 'sess-no-csrf-01' }),
  });
  assert.equal(noCsrf.status, 403);
  assert.equal(stopCalled, 0);

  // 6. 登录会话 + x-pa-executor: 1 成功执行并落盘历史
  const ksRes = await fetch(`${origin}/api/risk/kill-switch`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({
      confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
      requestId: 'sess-valid-ks-01',
      reason: 'HTTP 联调验证',
    }),
  });
  assert.equal(ksRes.status, 200);
  const ksJson = await ksRes.json() as { allConfirmedStopped?: boolean; status?: string };
  assert.equal(ksJson.allConfirmedStopped, true);
  assert.equal(ksJson.status, 'completed');
  assert.equal(stopCalled, 1);

  const histRes = await fetch(`${origin}/api/risk/kill-switch/history?limit=5`, { headers: { cookie } });
  assert.equal(histRes.status, 200);
  const histJson = await histRes.json() as { items?: Array<{ requestId: string }> };
  assert.equal(histJson.items?.[0]?.requestId, 'sess-valid-ks-01');
});

test('前端总览纯模型：确认短语、重试目标提取、L205 兼容解析与格式化', () => {
  assert.equal(isConfirmPhraseReady('EMERGENCY-STOP'), true);
  assert.equal(isConfirmPhraseReady(' EMERGENCY-STOP '), true);
  assert.equal(isConfirmPhraseReady('emergency-stop'), false);
  assert.equal(isConfirmPhraseReady(''), false);

  assert.deepEqual(
    buildKillSwitchBody({ confirmPhrase: ' EMERGENCY-STOP ', requestId: 'req-12345678', reason: '  异常行情  ' }),
    { confirmPhrase: 'EMERGENCY-STOP', requestId: 'req-12345678', reason: '异常行情' },
  );
  assert.deepEqual(
    buildKillSwitchBody({ confirmPhrase: 'EMERGENCY-STOP', requestId: 'req-12345678', reason: '', modules: ['dex', 'exdiv-arb'] }),
    { confirmPhrase: 'EMERGENCY-STOP', requestId: 'req-12345678', modules: ['dex', 'exdiv-arb'] },
  );

  assert.deepEqual(
    unresolvedKillSwitchModules({
      id: '1', requestId: 'r1', sessionHash: 's', reason: 'test', targetModules: null,
      status: 'partial', allConfirmedStopped: false, startedAt: 1, finishedAt: 2,
      summary: { total: 3, paused: 1, cancelled: 0, idle: 0, failed: 1, unknown: 1 },
      modules: [
        { module: 'oil-rules', label: '原油', enabled: true, status: 'paused', pausedCount: 1, cancelledCount: 0, durationMs: 10, message: 'ok', error: null },
        { module: 'exdiv-arb', label: '除息', enabled: true, status: 'failed', pausedCount: 0, cancelledCount: 0, durationMs: 12, message: 'fail', error: 'err' },
        { module: 'dex', label: 'DEX', enabled: true, status: 'unknown', pausedCount: 0, cancelledCount: 0, durationMs: 8000, message: 'timeout', error: 'timeout' },
      ],
      alertSent: true, persisted: true, persistError: null,
    }),
    ['exdiv-arb', 'dex'],
  );

  const parsedL205 = parseExternalL205({
    updatedAt: 1_700_000_000_000,
    failClosed: false,
    providers: [{ module: 'exdiv-arb', status: 'ok', claimCount: 1 }, { module: 'apyx', status: 'degraded', claimCount: 0 }],
    claims: [{ module: 'exdiv-arb', venue: 'binance', accountMasked: 'bn***88', symbol: 'ETHUSDT', kind: 'position', reason: 'hedge' }],
    conflicts: [{ kind: 'quota_exceeded', venue: 'binance', accountMasked: 'bn***88', symbol: 'ETHUSDT', modules: ['exdiv-arb', 'native-spread'], reason: '超配额' }],
    quotas: [{ venue: 'binance' }],
    activeReservationCount: 2,
  });
  assert.ok(parsedL205);
  assert.equal(parsedL205.available, true);
  assert.equal(parsedL205.conflictCount, 1);
  assert.equal(parsedL205.degradedProviderCount, 1);
  assert.equal(parsedL205.conflicts[0]?.kind, 'quota_exceeded');
  assert.equal(parseExternalL205({ bad: true }), null);

  const baseOverview = {
    generatedAt: 1,
    overallLevel: 'normal' as const,
    asset: { available: false, imported: false, dataKind: null, totalUsd: null, adjustedUsd: null, dailyChangeUsd: null, dailyChangePct: null, dailyChangeDate: null, stale: false, missingValues: 0, partial: false, lastSyncAt: null, staleReason: null, error: null },
    strategySummary: { totalEnabled: 0, running: 0, paused: 0, stopped: 0, error: 0, attention: 0, pendingTotal: 0, attentionTotal: 0, idle: 0, simulated: 0 },
    strategies: [],
    risk: { level: 'normal' as const, totalGrossNotionalUsd: 0, totalNetDeltaUsd: 0, symbolExposures: [], venueMargins: [], defiHealth: [], dataQuality: { partial: false, missingSources: [], note: null } },
    alerts: { available: false, unackedCounts: { total: 0, p0: 0, p1: 0 }, recentUnacked: [], quietActive: false, quietUntil: null },
    l205: { available: false, updatedAt: null, failClosed: false, degradedProviderCount: 0, providerCount: 0, claimCount: 0, conflictCount: 0, quotaCount: 0, activeReservationCount: 0, conflicts: [] },
    killSwitch: { available: true, inProgress: false, lastEvent: null, recentEvents: [], storeError: null },
  };
  const mergedL205 = effectiveL205(baseOverview, parsedL205);
  assert.equal(mergedL205.conflictCount, 1);
  assert.equal(effectiveOverallLevel(baseOverview, mergedL205), 'danger');

  assert.equal(formatUsd(123456.7), '$123,456.7');
  assert.equal(formatSignedUsd(-420.5), '-$420.5');
  assert.equal(formatHealthFactor(1.2345), '1.23');
  assert.equal(formatHealthFactor(null), '—');
});

test('cockpit-wiring：DEX IPC 急停在未配置子引擎时不误发写请求，开启态精准调用 maker/stop 与 live/arb 停机', async t => {
  const tmp = makeTempDir();
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  let active = false;
  const runtime = openCockpit({
    dir: tmp.dir,
    log() {},
    dexForward: {
      page: async req => {
        calls.push({ method: req.method, path: req.path, ...(req.body !== undefined ? { body: req.body } : {}) });
        if (req.method === 'GET' && req.path === 'report-summary') {
          return {
            status: 200,
            body: active
              ? { live: { settings: { on: true } }, scalp: null, arb: { config: { enabled: true }, liveOn: true } }
              : { live: null, scalp: null, arb: { config: { enabled: false }, liveOn: false } },
          };
        }
        if (req.method === 'GET' && req.path === 'order-bench') return { status: 200, body: { active: null, pending: [] } };
        if (req.method === 'GET' && req.path === 'maker') {
          return {
            status: 200,
            body: active
              ? { sessionId: 'mk-123456', mode: 'live', config: { on: true, mode: 'live' } }
              : { sessionId: 'mk-idle', mode: 'paper', config: { on: false, mode: 'paper' } },
          };
        }
        return { status: 200, body: { ok: true } };
      },
    },
  });
  t.after(() => { runtime.close(); tmp.cleanup(); });

  // 1. 未配置 live/scalp 且 arb/maker 关闭 -> idle，0 POST 写请求
  const idleRes = await runtime.views.killSwitch({
    confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
    requestId: 'dex-wiring-idle-01',
    modules: ['dex'],
  }, 'sess-dex');
  assert.equal(idleRes.allConfirmedStopped, true);
  assert.equal(idleRes.modules[0]?.status, 'idle');
  assert.equal(calls.filter(c => c.method === 'POST').length, 0);

  // 2. live + arb + maker 开启 -> 只向开启项发送 POST，且 maker 使用 { sessionId, mode } 调 maker/stop
  calls.length = 0;
  active = true;
  const stopRes = await runtime.views.killSwitch({
    confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
    requestId: 'dex-wiring-stop-02',
    modules: ['dex'],
  }, 'sess-dex');
  assert.equal(stopRes.allConfirmedStopped, true);
  assert.equal(stopRes.modules[0]?.status, 'cancelled');
  const posts = calls.filter(c => c.method === 'POST');
  assert.deepEqual(posts.map(p => p.path).sort(), ['arb/config', 'live/settings', 'maker/stop']);
  assert.deepEqual(posts.find(p => p.path === 'maker/stop')?.body, { sessionId: 'mk-123456', mode: 'live' });

  // 3. DEX report-summary 返回非 200 -> 保留状态码细节并 fail-closed
  const errRuntime = openCockpit({
    dir: tmp.dir,
    log() {},
    dexForward: {
      page: async req => {
        if (req.method === 'GET' && req.path === 'report-summary') return { status: 503, body: { error: 'booting' } };
        if (req.method === 'GET' && req.path === 'maker') return { status: 200, body: { sessionId: 'mk-1', mode: 'paper', config: { on: false } } };
        if (req.method === 'GET' && req.path === 'order-bench') return { status: 200, body: { active: null, pending: [] } };
        return { status: 200, body: { ok: true } };
      },
    },
  });
  try {
    const errRes = await errRuntime.views.killSwitch({
      confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
      requestId: 'dex-wiring-503-03',
      modules: ['dex'],
    }, 'sess-dex');
    assert.equal(errRes.allConfirmedStopped, false);
    assert.equal(errRes.modules[0]?.status, 'failed');
    assert.match(errRes.modules[0]?.error ?? '', /report-summary HTTP 503/);
  } finally {
    errRuntime.close();
  }
});

test('cockpit-wiring 真实契约回归：CrossEx confirm:true/在途批次、Options 数组任务/RFQ、MEV 远端失联、ExDiv events.autoRule/closing、Apyx Kyber', async t => {
  const tmp = makeTempDir();
  const crossExPayloads: unknown[] = [];
  const optionsStopped: string[] = [];
  const optionsRfqCancelled: string[] = [];
  const exdivSavedRules: unknown[] = [];
  let apyxCancelCalls = 0;

  let crossExAfterInBatch = true;
  let optionsRfqState: unknown = { rfq: { rfqId: 'rfq-live-1', status: 'Active' }, finished: false };
  let mevStateObj: unknown = {
    mode: 'observe',
    setup: { stage: 'ready', remote: true },
    worker: { mode: 'remote', status: 'offline', stale: true, error: '远端心跳超时' },
  };
  let apyxKyberAfter: unknown[] = [{ id: 'kyber-stuck-1' }];

  const runtime = openCockpit({
    dir: tmp.dir,
    log() {},
    crossEx: () => ({
      readonlyState: () => ({
        ledgerBlocked: false,
        working: false,
        inBatch: crossExAfterInBatch,
        pendingId: null,
        job: { id: 'cx-job-1', status: 'running' },
      }),
      command: async (op, body) => {
        assert.equal(op, 'control');
        const obj = body as Record<string, unknown>;
        assert.equal(obj.confirm, true, 'CrossEx control 必须显式携带 confirm: true');
        assert.equal(obj.jobId, 'cx-job-1');
        assert.equal(obj.action, 'stop');
        crossExPayloads.push(obj);
        return { ok: true };
      },
    }),
    options: {
      running: () => true,
      views: {
        state: () => ({
          schedule: { enabled: false },
          busy: optionsRfqCancelled.length === 0,
          reconciliation: { pendingOrders: 2 - optionsStopped.length },
          tasks: [
            { id: 'opt-run-1', status: optionsStopped.includes('opt-run-1') ? 'stopped' : 'running' },
            { id: 'opt-rec-2', status: optionsStopped.includes('opt-rec-2') ? 'stopped' : 'recovery_needed' },
            { id: 'opt-done-3', status: 'completed' },
          ],
        }),
        rfq: () => optionsRfqState,
        autoOpen: () => ({ ok: true }),
        stop: id => { optionsStopped.push(id); return { ok: true }; },
        rfqCancel: async body => {
          optionsRfqCancelled.push(String((body as { rfqId?: unknown }).rfqId ?? ''));
          optionsRfqState = { rfq: { rfqId: 'rfq-live-1', status: 'Canceled' }, finished: true };
          return { ok: true };
        },
      },
    },
    mev: {
      state: () => mevStateObj,
      stop: () => ({ ok: true }),
    },
    exdivArb: {
      degradedReason: () => null,
      engine: {
        stateView: () => ({
          events: [
            { event: { id: 'ev-koru' }, autoRule: { eventId: 'ev-koru', enabled: true, mode: 'live' } },
            { event: { id: 'ev-off' }, autoRule: { eventId: 'ev-off', enabled: false } },
          ],
          positions: [{ id: 'ex-pos-1', status: 'closing', mode: 'live' }],
          recentJobs: [],
          koruRebalance: { config: { enabled: false, revision: 1 } },
        }),
        saveAutoRule: raw => { exdivSavedRules.push(raw); return { ok: true }; },
        saveKoruRebalanceConfig: () => ({ ok: true }),
      },
    },
    apyx: {
      view: () => ({}),
      exec: {
        stateView: () => ({
          status: apyxCancelCalls > 0 ? 'halted' : 'stopped',
          mode: 'live',
          activeOrders: [],
          activeKyberOrders: apyxCancelCalls > 0 ? apyxKyberAfter : [{ id: 'kyber-1' }],
          activePositions: [],
        }),
        emergencyCancel: async () => { apyxCancelCalls += 1; return { ok: true }; },
      },
    },
  });
  t.after(() => { runtime.close(); tmp.cleanup(); });

  const r1 = await runtime.views.killSwitch({
    confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
    requestId: 'real-contracts-001',
    modules: ['crossex', 'options', 'mev', 'exdiv-arb', 'apyx-exec'],
  }, 'sess-real');

  assert.equal(r1.allConfirmedStopped, false);
  const byMod = new Map(r1.modules.map(m => [m.module, m]));

  // P0-1 / P0-3 CrossEx: 携带 confirm: true，因停后仍在途批次 -> unknown
  assert.equal(crossExPayloads.length, 1);
  assert.equal(byMod.get('crossex')?.status, 'unknown');

  // P0-2 / P0-1 Options: 数组任务停 2 条 + 撤 RFQ rfq-live-1
  assert.deepEqual(optionsStopped, ['opt-run-1', 'opt-rec-2']);
  assert.deepEqual(optionsRfqCancelled, ['rfq-live-1']);
  assert.equal(byMod.get('options')?.status, 'cancelled');
  assert.equal(byMod.get('options')?.cancelledCount, 3);

  // P0-3 MEV: 远端 worker offline/stale 即使 mode='observe' 也必须 fail-closed -> unknown
  assert.equal(byMod.get('mev')?.status, 'unknown');

  // P0-2 / P1-3 ExDiv: 从 events[i].autoRule 禁用 ev-koru，并因 closing 持仓标 unknown
  assert.equal(exdivSavedRules.length, 1);
  assert.equal((exdivSavedRules[0] as { eventId?: string; enabled?: boolean }).eventId, 'ev-koru');
  assert.equal((exdivSavedRules[0] as { enabled?: boolean }).enabled, false);
  assert.equal(byMod.get('exdiv-arb')?.status, 'unknown');

  // P0-4 Apyx: 仅有 activeKyberOrders 时仍触发急停，急停后 Kyber 未撤清 -> failed
  assert.equal(apyxCancelCalls, 1);
  assert.equal(byMod.get('apyx-exec')?.status, 'failed');
  assert.match(byMod.get('apyx-exec')?.error ?? '', /remaining_kyber=1/);

  // 额外 fail-closed 边界：Options CreationUnknown（无 rfqId）-> unknown；MEV 本地库损坏 -> failed
  optionsRfqState = { rfq: { rfqId: null, status: 'CreationUnknown' }, finished: false };
  mevStateObj = { setup: { stage: 'ready', remote: false, error: '打不开 mev.sqlite' } };
  apyxKyberAfter = [];
  crossExAfterInBatch = false;

  const r2 = await runtime.views.killSwitch({
    confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
    requestId: 'real-contracts-002',
    modules: ['options', 'mev', 'crossex'],
  }, 'sess-real');
  const byMod2 = new Map(r2.modules.map(m => [m.module, m]));
  assert.equal(byMod2.get('options')?.status, 'unknown');
  assert.equal(byMod2.get('mev')?.status, 'failed');
  assert.equal(byMod2.get('crossex')?.status, 'cancelled');
});

test('全局风险总览：5 大策略真实生产持仓结构、影子仓过滤、单边 DEX 剥头皮与 MEV 异常暴露', async () => {
  const now = Date.UTC(2026, 11, 17, 15, 0, 0);

  const overview = await collectGlobalRiskOverview({
    now: () => now,
    apyx: {
      view: () => ({}),
      execState: () => ({
        status: 'running',
        mode: 'live',
        activeOrders: [],
        activeKyberOrders: [{ id: 'kyber-ord-1' }],
        activePositions: [
          {
            id: 'apx-live-1',
            mode: 'live',
            baseAsset: 'apxUSD',
            status: 'hedged',
            apxQtyRaw: '15000000000000000000000',  // 15,000 apxUSD
            apxSoldRaw: '5000000000000000000000',  // 已卖 5,000 -> 剩 10,000
            entryAvgPriceUsd: 0.98,                // 9,800 USD
            hedgedStrcQty: '100',
            unwoundStrcQty: '20',                  // 剩 80 STRC
            hedgeAvgPrice: '100',                  // 8,000 USD 空头
          },
          {
            id: 'apx-obs-2',
            mode: 'observe',
            baseAsset: 'apxUSD',
            status: 'hedged',
            apxQtyRaw: '999000000000000000000000',
            apxSoldRaw: '0',
            entryAvgPriceUsd: 1,
            hedgedStrcQty: '0',
            unwoundStrcQty: '0',
          },
        ],
      }),
      flashLoopState: () => ({
        status: 'running',
        mode: 'live',
        activePositions: [{
          id: 'fl-live-1',
          mode: 'live',
          status: 'active',
          equityUsdc: 40_000,
          debtUsdc: 160_000,
          repaidDebtUsdcRaw: '10000000000', // 已还 10,000 -> 剩 150,000
          collateralApy: 200_000,
          closedCollateralApyRaw: '10000000000000000000000', // 已撤 10,000 -> 剩 190,000
          entryPriceUsdc: 1.0,                               // 抵押 190,000 USD
          hedgeSymbol: 'STRC',
          hedgeQty: '500',
          unwoundHedgeQty: '100',
          hedgeAvgPrice: '100',                              // 空头 40,000 USD
        }],
        wallet: {
          onchain: {
            checkedAt: now - 5_000,
            positionState: { ltvBps: 7895, healthFactor1e4: 11_600 },
            vaultState: { lltv: '915000000000000000' },
          },
        },
        anchor: { currentLtvPct: 78.95, projectedLtvPct: 78.95, oracleSkewDetected: false },
        config: { emergencyDeLoopLtvPct: 80, targetSafeLtvPct: 70 },
      }),
    },
    exdivArb: {
      degradedReason: () => null,
      state: () => ({
        events: [{ event: { id: 'ev-1' }, autoRule: { eventId: 'ev-1', enabled: true } }],
        positions: [
          {
            id: 'ex-live-1',
            mode: 'live',
            status: 'open',
            leg1Venue: 'binance',
            leg1Symbol: 'KORUUSDT',
            leg1Side: 'short',
            leg1Qty: '100',
            leg1EntryPrice: 50,
            notionalLeg1Usd: 5_000,
            leg2Venue: 'hl-xyz',
            leg2Symbol: 'EWYUSDT',
            leg2Side: 'long',
            leg2Qty: '250',
            leg2EntryPrice: 60,
            initialLeg2NotionalUsd: 15_000,
          },
          {
            id: 'ex-shadow-2',
            mode: 'shadow',
            status: 'open',
            leg1Symbol: 'SHADOWUSDT',
            leg1Side: 'long',
            notionalLeg1Usd: 999_000,
            leg2Symbol: 'SHADOW2USDT',
            leg2Side: 'short',
            initialLeg2NotionalUsd: 999_000,
          },
        ],
        recentJobs: [],
        koruRebalance: { config: { enabled: false } },
      }),
    },
    options: {
      running: () => true,
      state: () => ({
        schedule: { enabled: false },
        tasks: [
          { id: 't1', status: 'running' },
          { id: 't2', status: 'recovery_needed' },
        ],
        positions: {
          rows: [{ symbol: 'BTC-27MAR26-90000-C', side: 'Sell', size: '2', avgPrice: 1200, markPrice: 1500, unrealisedPnl: -600 }],
        },
      }),
    },
    mevState: () => ({
      setup: { stage: 'ready', remote: true, error: '远端节点断连' },
      worker: { mode: 'remote', status: 'offline', stale: true, error: '远端节点断连' },
    }),
    dexRead: async () => ({
      live: {
        settings: { on: true },
        positions: [{
          id: 'dex-live-1',
          symbol: 'ETH',
          state: 'stuck',
          singleLeg: false,
          direction: 'long_a',
          a: { venue: 'lighter', symbol: 'ETH', side: 'buy', qty: 10, exitQty: 2, entryQuote: 30_000 }, // 剩 24,000 多
          b: { venue: 'entropy', symbol: 'ETH', side: 'sell', qty: 10, exitQty: 5, entryQuote: 30_000 }, // 剩 15,000 空 -> 净多 9,000
        }],
      },
      scalp: {
        config: { on: true },
        positions: [{
          id: 'dex-scalp-1',
          symbol: 'AVAX',
          entropySymbol: 'AVAX',
          side: 'buy',
          state: 'open',
          qty: 1000,
          exitQty: 200,
          entryQuote: 50_000, // 单边多头剩余 40,000 USD（绝不可轧为 0）
        }],
      },
      arb: { config: { enabled: false }, liveOn: false },
    }),
  });

  // Apyx Exec + Flash-Loop：真实 raw 换算与 DeFi 抵押/债务
  const apxUsd = overview.risk.symbolExposures.find(s => s.symbol === 'APXUSD');
  assert.ok(apxUsd);
  assert.equal(apxUsd.longNotionalUsd, 9_800);
  const strc = overview.risk.symbolExposures.find(s => s.symbol === 'STRC');
  assert.ok(strc);
  assert.equal(strc.shortNotionalUsd, 48_000); // 8,000 + 40,000
  assert.equal(overview.strategies.find(s => s.key === 'apyx-exec')?.pendingCount, 1, '应计入 activeKyberOrders');
  const morpho = overview.risk.defiHealth[0];
  assert.ok(morpho);
  assert.equal(morpho.collateralUsd, 190_000);
  assert.equal(morpho.debtUsd, 150_000);

  // ExDiv：从 events.autoRule 识别自动规则 1，过滤 shadow，真实 notionalLeg1Usd / initialLeg2NotionalUsd 入账
  const exdivStrat = overview.strategies.find(s => s.key === 'exdiv-arb');
  assert.match(exdivStrat?.summary ?? '', /自动规则 1/);
  assert.equal(overview.risk.symbolExposures.find(s => s.symbol === 'KORU')?.shortNotionalUsd, 5_000);
  assert.equal(overview.risk.symbolExposures.find(s => s.symbol === 'EWY')?.longNotionalUsd, 15_000);
  assert.equal(overview.risk.symbolExposures.find(s => s.symbol === 'SHADOW'), undefined);

  // Options：数组 tasks 识别 2 活动 + 1 recovery_needed，持仓按 size*markPrice=3,000 入账
  const optStrat = overview.strategies.find(s => s.key === 'options');
  assert.equal(optStrat?.state, 'attention');
  assert.equal(optStrat?.attentionCount, 1);
  assert.equal(optStrat?.pendingCount, 2);
  assert.equal(overview.risk.symbolExposures.find(s => s.symbol === 'BTC')?.shortNotionalUsd, 3_000);

  // MEV：远端离线须暴露为 error 并进入 missingSources
  const mevStrat = overview.strategies.find(s => s.key === 'mev');
  assert.equal(mevStrat?.state, 'error');
  assert.ok(overview.risk.dataQuality.missingSources.includes('MEV 套利'));

  // DEX：stuck 计为 attention，双腿剩余不等额正确轧差（ETH 净多 9,000），单边剥头皮 AVAX 净多 40,000 绝不归零
  const dexStrat = overview.strategies.find(s => s.key === 'dex');
  assert.equal(dexStrat?.state, 'attention');
  assert.equal(dexStrat?.attentionCount, 1);
  const eth = overview.risk.symbolExposures.find(s => s.symbol === 'ETH');
  assert.equal(eth?.longNotionalUsd, 24_000);
  assert.equal(eth?.shortNotionalUsd, 15_000);
  assert.equal(eth?.netDeltaUsd, 9_000);
  const avax = overview.risk.symbolExposures.find(s => s.symbol === 'AVAX');
  assert.equal(avax?.longNotionalUsd, 40_000);
  assert.equal(avax?.shortNotionalUsd, 0);
  assert.equal(avax?.netDeltaUsd, 40_000);
});

test('全局风险总览：原生跨所手动仓位计入净 Delta 但不定级、不算待核', async () => {
  const now = Date.UTC(2026, 11, 18, 13, 0, 0);
  const overview = await collectGlobalRiskOverview({
    now: () => now,
    nativeState: () => ({
      rules: [],
      jobs: [],
      portfolio: {
        summary: { complete: true, balanceComplete: true },
        pairs: [],
        unmatched: [
          { symbol: 'BTC', venue: 'binance', side: 'short', notional: 44_500, manual: true },
          { symbol: 'CAP', venue: 'binance', side: 'short', notional: 5_200, manual: true },
          { symbol: 'ETH', venue: 'gate', side: 'long', notional: 1_000 },
        ],
        accounts: [],
      },
    }),
  });
  const native = overview.strategies.find(s => s.key === 'native-spread');
  assert.equal(native?.attentionCount, 1, '只有非手动的未配对腿算待核');
  assert.match(native?.summary ?? '', /手动仓位 2/);
  const btc = overview.risk.symbolExposures.find(s => s.symbol === 'BTC');
  assert.equal(btc?.netDeltaUsd, -44_500, '手动仓位仍计入净 Delta');
  assert.equal(btc?.manualNetUsd, -44_500);
  assert.equal(btc?.level, 'normal', '手动仓位不触发敞口预警');
  assert.ok(btc?.sources.includes('native-manual:binance'));
  assert.equal(overview.risk.symbolExposures.find(s => s.symbol === 'ETH')?.manualNetUsd, 0);
  assert.equal(overview.risk.level, 'normal');
});

test('全局风险总览：模拟/观察/影子模块不计入健康度计数与风险定级', async () => {
  const now = Date.UTC(2026, 11, 18, 13, 0, 0);
  const overview = await collectGlobalRiskOverview({
    now: () => now,
    apyx: {
      view: () => ({}),
      execState: () => ({
        status: 'running',
        mode: 'observe',
        activeOrders: [{ id: 'cow-obs-1', mode: 'observe' }],
        kyber: { activeOrders: [{ orderHash: 'k-obs-1', mode: 'observe' }, { orderHash: 'k-obs-2', mode: 'observe' }] },
        activePositions: [],
      }),
    },
    exdivArb: {
      degradedReason: () => null,
      state: () => ({
        events: [{ event: { id: 'ev-s' }, autoRule: { eventId: 'ev-s', enabled: true, mode: 'shadow' } }],
        positions: [{ id: 'ex-s', mode: 'shadow', status: 'attention', leg1Symbol: 'AUSDT', leg1Side: 'long', notionalLeg1Usd: 9_000 }],
        recentJobs: [{ id: 'j-s', mode: 'shadow', status: 'running' }],
        attentionCount: 1,
      }),
    },
    mevState: () => ({ mode: 'observe', haltReason: '用户停止' }),
    fundingbookState: () => ({ settings: { enabled: true }, running: true, solving: true, roundError: '模拟回测拉取超时' }),
  });

  const byKey = (key: string) => overview.strategies.find(s => s.key === key);
  assert.equal(overview.risk.venueMargins.length, 0, '观察/模拟模式不上报保证金水位');
  const apyx = byKey('apyx-exec');
  assert.equal(apyx?.simulated, true);
  assert.equal(apyx?.pendingCount, 0, '观察模式挂单不算未决');
  const exdiv = byKey('exdiv-arb');
  assert.equal(exdiv?.attentionCount, 0);
  assert.equal(exdiv?.pendingCount, 0);
  assert.equal(overview.risk.symbolExposures.find(s => s.symbol === 'A'), undefined);
  const mev = byKey('mev');
  assert.equal(mev?.simulated, true);
  assert.equal(mev?.attentionCount, 0);
  assert.equal(mev?.level, 'normal');
  assert.equal(byKey('fundingbook')?.simulated, true);
  assert.equal(byKey('fundingbook')?.level, 'warn', '模拟资金费出错不标红');

  const sum = overview.strategySummary;
  assert.equal(sum.attentionTotal, 0);
  assert.equal(sum.pendingTotal, 0);
  assert.equal(sum.error, 0);
  assert.equal(sum.simulated, overview.strategies.filter(s => s.simulated).length);
  assert.equal(sum.totalEnabled + sum.simulated, overview.strategies.length);
  assert.ok(!overview.strategies.some(s => s.simulated && s.level === 'danger'), '不计入的模块不得标红');
  assert.equal(overview.risk.level, 'normal');
});

test('全局风险总览：实盘 Apyx 的嵌套 kyber.activeOrders 计入未决', async () => {
  const now = Date.UTC(2026, 11, 18, 13, 0, 0);
  const overview = await collectGlobalRiskOverview({
    now: () => now,
    apyx: {
      view: () => ({}),
      execState: () => ({
        status: 'running',
        mode: 'live',
        activeOrders: [],
        activeKyberOrders: [{ orderHash: 'k-1', mode: 'live' }],
        kyber: { activeOrders: [{ orderHash: 'k-1', mode: 'live' }, { orderHash: 'k-2', mode: 'live' }, { orderHash: 'k-3', mode: 'observe' }] },
        activePositions: [],
      }),
    },
  });
  const apyx = overview.strategies.find(s => s.key === 'apyx-exec');
  assert.equal(apyx?.pendingCount, 2, '两处 Kyber 列表按哈希去重，观察单不计');
  assert.equal(apyx?.simulated, undefined);
});

test('全局风险总览：模拟/观察模式下出现真实风险（MEV异常停机/未结交易、Apyx停机/链上在途）不得被排除', async () => {
  const now = Date.UTC(2026, 11, 18, 13, 0, 0);
  const overview = await collectGlobalRiskOverview({
    now: () => now,
    mevState: () => ({
      mode: 'observe',
      haltReason: '连续回滚达上限',
      transactions: [{ hash: '0x1', status: 'sent' }],
      today: { reservedEth: 0.05 },
    }),
    apyx: {
      view: () => ({}),
      execState: () => ({
        status: 'running',
        mode: 'observe',
        activeOrders: [{ id: 'obs-1', mode: 'observe' }],
        activePositions: [],
        wallet: { pendingApproves: [{ hash: '0xa' }], pendingVaultTxs: [{ hash: '0xb' }] },
      }),
      flashLoopState: () => ({
        status: 'halted',
        mode: 'observe',
        activePositions: [{ id: 'fl-obs', mode: 'observe', status: 'open' }],
        wallet: { pendingFinalityTxCount: 1, onchain: { error: 'RPC 节点超时', checkedAt: now } },
      }),
    },
  });
  const byKey = (key: string) => overview.strategies.find(s => s.key === key);
  const mev = byKey('mev');
  assert.equal(mev?.simulated, undefined, 'MEV 异常停机或有未结链上交易必须计入');
  assert.equal(mev?.state, 'error');
  assert.equal(mev?.level, 'danger');
  assert.equal(mev?.attentionCount, 1);
  assert.equal(mev?.pendingCount, 1);

  const apyx = byKey('apyx-exec');
  assert.equal(apyx?.simulated, undefined, '观察模式有链上在途交易时必须计入');
  assert.equal(apyx?.pendingCount, 2);

  const loop = byKey('apyx-flash-loop');
  assert.equal(loop?.simulated, undefined, '循环贷 halted/链上在途/链上错误必须计入');
  assert.equal(loop?.state, 'error');
  assert.equal(loop?.pendingCount, 1);
  assert.match(loop?.summary ?? '', /仓位 0/);

  // Pure observe flash-loop with observe-only position is excluded and shows live position count 0.
  const pureLoop = await collectGlobalRiskOverview({
    now: () => now,
    apyx: {
      view: () => ({}),
      flashLoopState: () => ({
        status: 'running',
        mode: 'observe',
        activePositions: [{ id: 'fl-obs', mode: 'observe', status: 'open' }],
        wallet: { pendingFinalityTxCount: 0, onchain: { checkedAt: now } },
      }),
    },
  });
  const pureLoopCard = pureLoop.strategies.find(s => s.key === 'apyx-flash-loop');
  assert.equal(pureLoopCard?.simulated, true);
  assert.match(pureLoopCard?.summary ?? '', /仓位 0.*（观察，不计入）/);

  // Observe flash-loop with wallet.lastError (onchain=null) or live inflight recentTxs must stay counted.
  const loopFault = await collectGlobalRiskOverview({
    now: () => now,
    apyx: {
      view: () => ({}),
      flashLoopState: () => ({
        status: 'running',
        mode: 'observe',
        activePositions: [],
        wallet: { pendingFinalityTxCount: 0, onchain: null, lastError: 'RPC 连接失败' },
      }),
    },
  });
  const loopFaultCard = loopFault.strategies.find(s => s.key === 'apyx-flash-loop');
  assert.equal(loopFaultCard?.simulated, undefined, 'wallet.lastError 存在时循环贷不得标为不计入');
  assert.equal(loopFaultCard?.level, 'warn');
  assert.match(loopFaultCard?.summary ?? '', /链上异常/);

  const loopInflight = await collectGlobalRiskOverview({
    now: () => now,
    apyx: {
      view: () => ({}),
      flashLoopState: () => ({
        status: 'running',
        mode: 'observe',
        activePositions: [],
        recentTxs: [
          { mode: 'live', status: 'inflight' },
          { mode: 'observe', status: 'prepared' },
        ],
        wallet: { pendingFinalityTxCount: 0, onchain: { checkedAt: now } },
      }),
    },
  });
  const loopInflightCard = loopInflight.strategies.find(s => s.key === 'apyx-flash-loop');
  assert.equal(loopInflightCard?.simulated, undefined, '存在未打包实盘在途交易时循环贷不得标为不计入');
  assert.equal(loopInflightCard?.pendingCount, 1);
  assert.equal(loopInflightCard?.level, 'warn');

  // MEV observe mode with only reservedEth > 0 (openTxCount === 0) must stay counted with accurate text.
  const mevReserved = await collectGlobalRiskOverview({
    now: () => now,
    mevState: () => ({ mode: 'observe', transactions: [], today: { reservedEth: 0.02 } }),
  });
  const mevReservedCard = mevReserved.strategies.find(s => s.key === 'mev');
  assert.equal(mevReservedCard?.simulated, undefined);
  assert.match(mevReservedCard?.summary ?? '', /仍有预留 Gas 未释放/);
  assert.doesNotMatch(mevReservedCard?.summary ?? '', /0 笔未结清/);
});

const riskNow = Date.UTC(2026, 11, 18, 14);
const riskAsset = {
  ledger: async () => ({ imported: true, importedAt: new Date(riskNow).toISOString(), summary: { measures: { held: 1000 } } }),
  dailyChanges: async () => ({}),
};
function assetScope(id: string, positions: unknown[]) {
  return { id, status: 'live', fetchedAt: new Date(riskNow).toISOString(), positions };
}
function riskPositions(id: string, accounts: unknown[]) {
  return { ...riskAsset, cachedPositions: async () => ({ exchanges: [{ id, accounts }] }) };
}

test('#249 总览按账户、清算范围、合约及方向汇总资产，重复事实只计一次', async () => {
  const btc = { symbol: 'BTC', instrumentId: 'BTCUSDT', side: 'long', notional: 60_000 };
  const usdc = { ...btc, instrumentId: 'BTCUSDC' };
  const first = assetScope('linear-usdt', [btc, { ...btc }]);
  const other = assetScope('linear-usdc', [usdc]);
  const account = (id: string, ...scopes: unknown[]) => ({ id, configured: true, scopes });
  for (const asset of [
    riskPositions('aster', [account('private-1', first), account('private-2', first)]),
    riskPositions('bybit', [account('private-1', first, other)]),
    riskPositions('bybit', [account('private-1', assetScope('linear', [btc, usdc]))]),
  ]) {
    const overview = await collectGlobalRiskOverview({ asset, now: () => riskNow });
    const { risk } = overview;
    assert.equal(risk.totalGrossNotionalUsd, 120_000);
    assert.equal(risk.totalNetDeltaUsd, 120_000);
    assert.equal(risk.symbolExposures.length, 1);
    assert.equal(risk.symbolExposures[0]?.longNotionalUsd, 120_000);
    assert.equal(risk.symbolExposures[0]?.level, 'danger');
    assert.equal(risk.level, 'danger');
    assert.equal(overview.overallLevel, 'danger');
    assert.doesNotMatch(JSON.stringify(overview), /private-/);
  }
  const { risk } = await collectGlobalRiskOverview({
    now: () => riskNow,
    asset: riskPositions('bybit', [account('private-1', assetScope('linear', [btc, { ...btc, side: 'short' }]))]),
    nativeState: () => ({ portfolio: { unmatched: [{ ...btc, venue: 'bybit', manual: true }] } }),
  });
  assert.equal(risk.totalGrossNotionalUsd, 120_000);
  assert.equal(risk.totalNetDeltaUsd, 0);
  assert.equal(risk.symbolExposures[0]?.manualNetUsd, 60_000);
});

test('#250 总览独立处理持仓读取失败、冷缓存、陈旧、空仓及未配置源', async t => {
  const now = () => riskNow;
  const position = { symbol: 'BTCUSDT', side: 'long', notional: 1000 };
  const live = assetScope('linear', [position]);
  const cached = (scope: unknown, configured = true) => riskPositions('bybit', [{ configured, scopes: [scope] }]);
  const failed = { status: 'error', error: 'private-raw-detail', positions: [] };
  const fetchedAt = new Date(riskNow - 90_000).toISOString();
  const cold = createPositionsService({
    now, read: async () => assert.fail('总览不得刷新持仓'),
    credentialFallback: {
      gate: () => null, revision: () => '1',
      hyperliquid: () => ({ revision: '1', walletAddress: '0x' + '1'.repeat(40), sourceId: 'hl', sourceLabel: 'HL' }),
    },
  });
  t.after(() => cold.close());
  const reject = () => { throw new Error('private-raw-detail'); };
  for (const asset of [
    { ...riskAsset, cachedOverviewPositions: async () => reject() },
    { ...riskAsset, cachedPositions: reject },
    { ...riskAsset, cachedOverviewPositions: () => cold.readCachedOverview(() => null, reject) },
    cached(failed),
  ]) {
    const overview = await collectGlobalRiskOverview({ now, asset, nativeState: () => ({
      portfolio: { unmatched: [{ symbol: 'ETH', venue: 'gate', side: 'long', notional: 500, manual: true }] },
    }) });
    assert.equal(overview.risk.totalGrossNotionalUsd, 500);
    assert.equal(overview.risk.dataQuality.partial, true);
    assert.match(overview.risk.dataQuality.note!, /资产持仓/);
    assert.doesNotMatch(JSON.stringify(overview), /private-raw-detail/);
    assert.equal(overview.risk.level, 'warn');
    assert.equal(overview.overallLevel, 'warn');
  }
  for (const status of ['live', 'stale']) {
    const overview = await collectGlobalRiskOverview({ now, asset: cached({ ...live, status, fetchedAt }) });
    assert.equal(overview.risk.totalGrossNotionalUsd, 1000);
    assert.ok(overview.risk.dataQuality.note?.includes(fetchedAt));
    assert.equal(overview.overallLevel, 'warn');
  }
  for (const asset of [cached(assetScope('linear', [])), cached(failed, false)]) {
    const overview = await collectGlobalRiskOverview({ now, asset });
    assert.equal(overview.risk.totalGrossNotionalUsd, 0);
    assert.equal(overview.risk.dataQuality.partial, false);
    assert.equal(overview.overallLevel, 'normal');
  }
});

test('#251 Gate 常规池正保证金与非正权益为 100%，同 UID 保留新鲜且风险更严的一行', async () => {
  const uidHash = hashGateUid('12345678');
  for (const equity of [0, -100, 10_000]) {
    for (const used of [0, 500]) {
      const nativeState = () => ({ portfolio: { accounts: [{
        venue: 'gate', balance: { data: { equity, initialMargin: used, maintMargin: used / 5 }, receivedAt: riskNow },
      }] } });
      const usage = !used ? 0 : equity <= 0 ? 100 : 5;
      const maint = !used ? 0 : equity <= 0 ? 100 : 1;
      for (const mode of ['native', 'same', 'worse', 'stale']) {
        const danger = mode === 'worse' || mode === 'stale';
        const overview = await collectGlobalRiskOverview({
          now: () => riskNow, nativeState, nativeGateUidHash: () => uidHash,
          gateMargins: mode === 'native' ? undefined : () => ({ items: [{
            venue: 'gate', source: 'crossex', uidHash, uidMasked: null, accountMode: 'unified-multi', reuseSource: 'crossex',
            equityUsd: danger ? 0 : 10_000, initialMarginUsd: danger ? 500 : 0, maintMarginUsd: danger ? 100 : 0,
            marginUsagePct: danger ? 100 : 0, maintMarginRatePct: danger ? 100 : 0,
            updatedAt: riskNow - (mode === 'stale' ? 100_000 : 1000), availableUsd: 0,
            stale: mode === 'stale', error: null, permissionDenied: false,
          }] }),
        });
        const [row] = overview.risk.venueMargins;
        assert.equal(overview.risk.venueMargins.length, 1);
        assert.equal(row!.marginUsagePct, mode === 'worse' ? 100 : usage);
        assert.equal(row!.maintMarginRatePct, mode === 'worse' ? 100 : maint);
        assert.equal(row!.level, mode === 'worse' || usage === 100 ? 'danger' : 'normal');
        assert.equal(row!.level, overview.risk.level);
        assert.equal(row!.level, overview.overallLevel);
        assert.equal(row!.stale, false);
        assert.equal('uidHash' in row!, false);
      }
    }
  }
});

test('#252 前 30 项以外仍定级，手动仓不触发或抵消策略风险', async () => {
  const manual = Array.from({ length: 30 }, (_, i) =>
    ({ symbol: 'M' + i, venue: 'gate', side: 'long', notional: 150_000, manual: true }));
  const overview = (symbol: string, notional: number) => collectGlobalRiskOverview({
    now: () => riskNow,
    nativeState: () => ({ portfolio: { unmatched: manual } }),
    asset: riskPositions('bybit', [{ configured: true, scopes: [assetScope('linear', [{ symbol, notional, side: 'short' }])] }]),
  });
  for (const [amount, level] of [[0, 'normal'], [24_999.99, 'normal'], [25_000, 'warn'], [100_000, 'danger'],
    [120_000, 'danger'], [160_000, 'danger']] as const) {
    const { risk, overallLevel } = await overview('BTC', amount);
    assert.equal(risk.symbolExposures.length, 30);
    assert.equal(risk.symbolExposures.some(item => item.symbol === 'BTC'), amount > 150_000);
    assert.equal(risk.totalGrossNotionalUsd, 4_500_000 + amount);
    assert.equal(risk.totalNetDeltaUsd, 4_500_000 - amount);
    assert.equal(risk.level, level);
    assert.equal(overallLevel, level);
  }
  const { risk } = await overview('M0', 150_000);
  assert.equal(risk.symbolExposures.at(-1)?.netDeltaUsd, 0);
  assert.equal(risk.symbolExposures.at(-1)?.level, 'danger');
  assert.equal(risk.level, 'danger');
});

const btcRiskPair: PairConfig = {
  id: 'btc', ratioMode: 'qty', ratio: '1',
  legA: { venue: 'GATE', symbol: 'GATE_FUTURE_BTC_USDT', side: 'LONG' },
  legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_BTC_USDT', side: 'SHORT' },
};

async function openRiskPair(t: import('node:test').TestContext, pair: PairConfig, secondFill?: string) {
  const tmp = makeTempDir();
  let clock = riskNow;
  const orders = new Map<string, Order>();
  const a = pair.legA.symbol, b = pair.legB.symbol;
  const positions = { [a]: '0', [b]: '0' };
  const sameVenue = pair.legA.venue === pair.legB.venue;
  const qty = sameVenue ? '30' : '10';
  const price = (symbol: string) => symbol === a ? '100' : sameVenue ? '50' : '102';
  const quote = ({ venue, symbol }: PairConfig['legA']): Quote => {
    const mark = price(symbol), bid = (Number(mark) - 0.01).toFixed(2), ask = (Number(mark) + 0.01).toFixed(2);
    return {
      venue, symbol, quoteCoin: 'USDT', at: clock, mark, markAt: clock, bid, ask,
      bids: [[bid, '5000']], asks: [[ask, '5000']], funding: '0', nextFunding: clock + 3600_000,
      capacity: null, capacityAt: clock, capacityError: null, error: null, ruleAt: clock,
      rule: {
        min: '0.1', minNotional: '5', step: '0.1', maxLimit: '10000', maxMarket: '5000', tick: '0.01',
        defaultLeverage: '10', supportRpi: true, supportCross: true,
        tiers: [{ min: '0', max: '1000000', leverage: '20', maintenance: '0.02', deduction: '0' }],
      },
    };
  };
  const read = async () => ({ gate: quote(pair.legA), short: quote(pair.legB) });
  const open = () => openCrossEx({
    dir: tmp.dir, now: () => clock, assertWriter() {}, pause: async ms => { clock += ms; },
    holdLocks: async () => ({ release() {} }),
    market: { read, readPair: read, isBookCurrent: () => true },
    clientFactory: (_creds, _fetch, guard) => ({
      async account() {
        return {
          uid: '1001', at: clock, positions: { GATE: '0', BINANCE: sameVenue ? positions[a]! : '0', OKX: '0' },
          positionDetailsBySymbol: {
            [a]: { qty: '2000', markPrice: price(a) },
            [b]: { qty: positions[b]!, markPrice: price(b) },
          },
          positionsBySymbol: { ...positions }, leverage: { GATE: '20', BINANCE: '20', OKX: '20' },
          leverageBySymbol: { [a]: '20', [b]: '20' }, risks: {}, assetPrices: { USDT: '1' },
          openOrders: [], available: '400000', equity: '500000', initialMargin: '0', maintenanceMargin: '0',
          openBlocked: null, positionVersion: 'p1',
        };
      },
      async history() { return { orders: [...orders.values()], trades: [] }; },
      async place(intent) {
        guard?.();
        const symbol = intent.symbol!, id = String(orders.size + 1);
        const filled = symbol === b && secondFill !== undefined ? secondFill : intent.qty;
        const status = filled === intent.qty ? 'FILLED' : 'CANCELLED';
        positions[symbol] = String(Number(positions[symbol]) + Number(filled) * (intent.side === 'BUY' ? 1 : -1));
        orders.set(intent.text, { ...intent, id, at: clock, terminal: true, filled, average: filled === '0' ? null : price(symbol), status });
        return id;
      },
      async lookup(intent) { return orders.get(intent.text) ?? null; },
      async proveMissing() {}, async setLeverage() {},
    }),
  });
  let svc = open();
  let quotes: PerpetualQuote[] = [];
  const cockpit = openCockpit({ dir: tmp.dir, log() {}, now: () => clock, crossEx: () => svc, perpetualQuotes: () => quotes });
  t.after(() => { cockpit.close(); svc.close(); tmp.cleanup(); });
  await svc.command('setup', {
    requestId: 'risk-setup', confirm: true, bindingVersion: (await svc.state('BINANCE')).bindingVersion,
    credentials: { key: 'k'.repeat(24), secret: 's'.repeat(40) },
  }, 'tester');
  const preview = await svc.preview({
    pair, action: 'open', mode: 'fok', short: 'BINANCE', qty, slice: qty, intervalSec: 60,
    spreadBps: '0', slippageBps: '20', capital: '100000', gateLeverage: '20', shortLeverage: '20',
    legALeverage: '20', legBLeverage: '20', feeBps: '5', dividend: '0',
  }, 'tester');
  const { jobId } = await svc.command('start', { requestId: 'risk-start', confirm: true, previewId: preview.previewId, mode: 'fok' }, 'tester');
  await svc.tick();
  assert.equal(orders.size, 2, svc.readonlyState().job?.message);
  const control = (action: string) => svc.command('control', { action, jobId, requestId: 'risk-' + action, confirm: true }, 'tester');
  return {
    state: () => svc.readonlyState(),
    advance(ms: number) { clock += ms; return clock; },
    setQuotes(rows: PerpetualQuote[]) { quotes = rows; },
    refreshAccount: () => svc.state('BINANCE', 'tester', { pair, history: false }),
    overview() { clock += 1100; return cockpit.views.overview(new AbortController().signal); },
    stop: () => control('stop'),
    async restart() { svc.close(); svc = open(); await svc.state('BINANCE', 'tester', { pair }); },
    async handoff() { positions[a] = positions[b] = '0'; clock += 11_000; await control('handoff'); },
  };
}

function riskQuote(exchange: string, symbol: string, at: number, extra: Partial<PerpetualQuote> = {}): PerpetualQuote {
  return {
    exchange, symbol, base: 'BTC', rawBase: 'BTC', multiplier: 1, assetClass: 'crypto', identitySource: 'fixture',
    quoteCurrency: 'USDT', settlementCurrency: 'USDT', bid: null, ask: null, last: null, mark: 100,
    markAt: at, receivedAt: at, sourceTime: at, transport: 'ws', fundingRate: null, fundingIntervalHours: null,
    nextFundingAt: null, ...extra,
  };
}

test('驾驶舱独立打开时从后台行情补价，订单过期后也可复用账户单价，过期或错约不补', async t => {
  const ctx = await openRiskPair(t, btcRiskPair);
  const now = ctx.advance(31 * 60_000);
  const missing = await ctx.overview();
  assert.match(missing.risk.dataQuality.note!, /GATE_FUTURE_BTC_USDT/);
  assert.match(missing.risk.dataQuality.note!, /BINANCE_FUTURE_BTC_USDT/);
  const gate = riskQuote('gate', 'BTC_USDT', now);
  const bn = riskQuote('binance', 'BTCUSDT', now, { mark: null, bid: 101, ask: 103, bidAskAt: now });
  ctx.setQuotes([gate, bn]);
  const priced = (await ctx.overview()).risk;
  assert.equal(priced.totalGrossNotionalUsd, 2020);
  assert.equal(priced.totalNetDeltaUsd, -20);
  assert.equal(priced.dataQuality.partial, false);
  for (const bad of [
    { ...bn, bidAskAt: now - 31_000 }, { ...bn, bidAskAt: now + 60_000 }, { ...bn, bid: 104 },
    { ...bn, multiplier: 1000 }, { ...bn, symbol: 'BTCUSDC' }, { ...bn, rawBase: 'OTHER' },
    { ...bn, settlementCurrency: 'USDC' }, { ...bn, contractKind: 'quanto' as const },
  ]) {
    ctx.setQuotes([gate, bad]);
    const view = await ctx.overview();
    assert.equal(view.risk.totalGrossNotionalUsd, 1000);
    assert.match(view.risk.dataQuality.note!, /BINANCE_FUTURE_BTC_USDT/);
    assert.doesNotMatch(view.risk.dataQuality.note!, /GATE_FUTURE/);
  }
  ctx.advance(31_000);
  assert.equal((await ctx.overview()).risk.totalGrossNotionalUsd, 0);
  await ctx.refreshAccount();
  const cached = await ctx.overview();
  assert.equal(cached.risk.totalGrossNotionalUsd, 2020, '只用归属数量，不能计入账户全部 2000 股');
  assert.equal(cached.risk.dataQuality.partial, false);
  assert.doesNotMatch(JSON.stringify(cached), /positionDetails|bindingFingerprint|accountUid/);
  ctx.advance(90_001);
  assert.equal((await ctx.overview()).risk.totalGrossNotionalUsd, 0);
  // #263 重启会刷新账户。独立来源再次过期后，新的 readonlyState.now 不能给旧单续期。
  await ctx.restart();
  const nextDay = ctx.advance(86_400_000);
  const stale = (await ctx.overview()).risk;
  assert.equal(stale.totalGrossNotionalUsd, 0);
  assert.ok(stale.dataQuality.missingSources.includes('CrossEx 持仓参考价'));
  ctx.setQuotes([riskQuote('gate', 'BTC_USDT', nextDay, { mark: 200 }), riskQuote('binance', 'BTCUSDT', nextDay, { mark: 205 })]);
  assert.equal((await ctx.overview()).risk.totalGrossNotionalUsd, 4050);
});

test('CrossEx 股票标记价冲突时回退到无歧义盘口，两侧任一冲突则等新报价', async () => {
  const at = riskNow - 1000;
  const market = { id: 'gate:KORU_USDT', exchange: 'gate', symbol: 'KORU_USDT', base: 'EQUITY:KORU', rawBase: 'KORU',
    quoteCurrency: 'USDT', multiplier: 1, assetClass: 'equity', identitySource: 'fixture', comparable: true };
  let quote: PerpetualQuote | undefined;
  const update = (time: number, fields: Partial<PerpetualQuote>) => {
    quote = withMarketMetadata(mergePerpetualQuote(quote, {
      ...market, ...fields, sourceTime: time, equitySourceUs: equitySourceWindow(time), transport: 'ws',
    }, riskNow)!, market);
    return quote;
  };
  const bn = riskQuote('binance', 'KORUUSDT', at, { base: market.base, rawBase: 'KORU', assetClass: 'equity', mark: 50 });
  const overview = () => collectGlobalRiskOverview({
    now: () => riskNow, crossExState: () => ({ owned: { GATE: '2500', BINANCE: '-2500' } }),
    perpetualQuotes: () => [quote!, bn],
  });
  update(at, { mark: 100, bid: 49, ask: 51 });
  assert.equal(update(at, { mark: 50 }).equityEvidence?.mark?.ambiguous, true);
  const mid = await overview();
  assert.equal(mid.overallLevel, 'normal');
  assert.equal(mid.risk.totalGrossNotionalUsd, 250_000);
  const markOnly = quote;
  for (const side of ['bid', 'ask'] as const) {
    quote = markOnly;
    const conflict = update(at, { [side]: 50 });
    assert.equal(conflict.equityEvidence?.[side]?.ambiguous, true);
    assert.equal(conflict.equityEvidence?.[side === 'bid' ? 'ask' : 'bid']?.ambiguous, false);
    const missing = await overview();
    assert.equal(missing.overallLevel, 'warn');
    assert.match(missing.risk.dataQuality.note!, /GATE_FUTURE_KORU_USDT/);
  }
  update(at + 1, { mark: 50 });
  assert.equal((await overview()).overallLevel, 'normal');
});

test('总览资产 OKX USDC 永续不为 CrossEx X-Perps 补价，也不覆盖同账户有效价格', async () => {
  const symbol = 'OKX_FUTURE_BTC_USDC';
  const overview = (uid: string) => collectGlobalRiskOverview({
    now: () => riskNow,
    crossExState: () => ({
      configured: true, accountUid: 'example', ownedBySymbol: { [symbol]: '2' },
      quoteRates: { at: riskNow, assetPrices: { USDC: '1' } },
    }),
    crossExAccount: () => ({
      uid, at: riskNow - 2000, equity: '1', available: '1', initialMargin: '0', openOrders: [], risks: {},
      leverage: { GATE: '1', BINANCE: '1', OKX: '1' }, positions: { GATE: '0', BINANCE: '0', OKX: '0' },
      positionDetailsBySymbol: { [symbol]: { qty: '2', markPrice: '74000' } }, openBlocked: null,
    }),
    asset: {
      ledger: async () => ({ imported: false }), dailyChanges: async () => null,
      cachedPositions: async () => ({ exchanges: [{ id: 'okx', accounts: [{ configured: true, scopes: [{
        status: 'live', fetchedAt: new Date(riskNow).toISOString(), positions: [
          { symbol: 'BTC-USDC-SWAP', side: 'short', notional: 45000, markPrice: 70000, priceCurrency: 'USDC' },
        ],
      }] }] }] }),
    },
  });
  const ok = (await overview('example')).risk.symbolExposures[0]!;
  assert.equal(ok.longNotionalUsd, 148_000);
  assert.equal(ok.netDeltaUsd, 103_000);
  assert.equal(ok.level, 'danger');
  const missing = (await overview('other')).risk;
  assert.match(missing.dataQuality.note!, /OKX_FUTURE_BTC_USDC/);
  assert.equal(missing.symbolExposures[0]!.longNotionalUsd, 0);
  assert.equal(missing.symbolExposures[0]!.shortNotionalUsd, 45_000);
});

test('同标的等量配平缺价只预警，独立策略风险和真实残腿仍高危', async () => {
  const quote = riskQuote('gate', 'KORU_USDT', riskNow, { base: 'EQUITY:KORU', rawBase: 'KORU', assetClass: 'equity', mark: 50 });
  const overview = (short: string, other = 0, full = false) => collectGlobalRiskOverview({
    now: () => riskNow,
    crossExState: () => ({ owned: { GATE: '2500', BINANCE: short }, job: { status: 'completed' } }),
    perpetualQuotes: () => full ? [quote, { ...quote, exchange: 'binance', symbol: 'KORUUSDT' }] : [quote],
    asset: !other ? null : {
      ledger: async () => ({ imported: false }), dailyChanges: async () => null,
      cachedPositions: async () => ({ exchanges: [{ id: 'okx', accounts: [{ configured: true, scopes: [{
        status: 'live', fetchedAt: new Date(riskNow).toISOString(), positions: [
          { symbol: 'KORU', side: 'short', notional: other },
        ],
      }] }] }] }),
    },
  });
  const partial = await overview('-2500');
  assert.equal(partial.overallLevel, 'warn');
  assert.equal(partial.risk.totalGrossNotionalUsd, 125_000);
  assert.equal(partial.risk.symbolExposures[0]!.level, 'warn');
  assert.equal(partial.risk.symbolExposures[0]!.partial, true);
  assert.equal((await overview('-2500', 125_000)).risk.symbolExposures[0]!.level, 'danger');
  assert.equal((await overview('-2100')).overallLevel, 'danger');
  const complete = await overview('-2500', 0, true);
  assert.equal(complete.overallLevel, 'normal');
  assert.equal(complete.risk.totalNetDeltaUsd, 0);
  assert.equal(complete.risk.totalGrossNotionalUsd, 250_000);
});

test('#261 CrossEx 同 Binance 组合通过实际 readonlyState 接线按完整合约及时间选价', async t => {
  const pair = PAIR_PRESETS.find(p => p.id === 'bn-koru-bn-ewy-3x')!;
  const ctx = await openRiskPair(t, pair);
  const state = ctx.state();
  assert.equal(state.job?.status, 'completed');
  assert.equal(state.ownedBySymbol?.[pair.legA.symbol], '-30');
  assert.equal(state.ownedBySymbol?.[pair.legB.symbol], '180');
  const check = (view: Awaited<ReturnType<typeof ctx.overview>>) => {
    assert.equal(view.risk.symbolExposures.find(s => s.symbol === 'KORU')?.shortNotionalUsd, 3000);
    assert.equal(view.risk.symbolExposures.find(s => s.symbol === 'EWY')?.longNotionalUsd, 9000);
    assert.equal(view.risk.totalGrossNotionalUsd, 12_000);
    assert.equal(view.risk.totalNetDeltaUsd, 6000);
    assert.equal(view.strategies.find(s => s.key === 'crossex')?.attentionCount, 0);
  };
  check(await ctx.overview());
  const orders = state.job!.lastOrders;
  const now = state.now;
  const fromOrders = (lastOrders: unknown[]) => collectGlobalRiskOverview({
    now: () => now, crossExState: () => ({ ...state, job: { ...state.job, lastOrders } }),
  });
  const [ewy, koru] = orders;
  assert.equal(ewy?.symbol, pair.legB.symbol);
  check(await fromOrders([{ ...koru, at: now }, { ...ewy, at: now - 1000 }, { ...koru, at: now - 2000, average: '1' }]));
  for (const wrong of [
    { ...koru, at: now - 31 * 60_000 }, { ...koru, symbol: 'BINANCE_FUTURE_KORU_USDC' },
    { ...koru, venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT' }, { ...koru, venue: 'GATE' },
  ]) {
    const view = await fromOrders([ewy, wrong]);
    assert.equal(view.risk.totalGrossNotionalUsd, 9000);
    assert.ok(view.risk.dataQuality.missingSources.includes('CrossEx 持仓参考价'));
  }
});

test('#262 CrossEx 非 KORU 首腿成交后第二腿零成交、部分成交及完整成交，停止、重启与外部全平交接', async t => {
  for (const second of ['0', '4', '10']) {
    const ctx = await openRiskPair(t, btcRiskPair, second);
    const full = second === '10';
    assert.equal(ctx.state().job?.status, full ? 'completed' : 'review');
    assert.equal(ctx.state().job?.pending, null, ctx.state().job?.message);
    assert.ok(!ctx.state().inBatch && !ctx.state().job?.ioc, ctx.state().job?.message);
    if (!full) {
      await ctx.stop();
      assert.equal(ctx.state().job?.status, 'stopped');
    }
    const strategy = async () => (await ctx.overview()).strategies.find(s => s.key === 'crossex')!;
    for (const restart of [false, true]) {
      if (restart) await ctx.restart();
      const row = await strategy();
      assert.equal(row.attentionCount, full ? 0 : 1, row.summary);
      if (!full) {
        assert.equal(row.state, 'attention');
        assert.match(row.summary, /残腿/);
      }
    }
    await ctx.handoff();
    assert.equal((await strategy()).attentionCount, 0);
  }
});

test('#261 恢复补对冲的 startedAt 不能刷新旧成交均价', async () => {
  for (const expired of [true, false]) {
    const view = await collectGlobalRiskOverview({
      now: () => riskNow,
      crossExState: () => ({
        configured: true, owned: { GATE: '10', BINANCE: '0', OKX: '0' },
        job: {
          status: 'review', pendingHedge: { gateAvgPrice: '50', startedAt: riskNow },
          lastOrders: [{ venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT', average: '50',
            at: riskNow - (expired ? 31 : 1) * 60_000 }],
        },
      }),
    });
    assert.equal(view.risk.dataQuality.missingSources.includes('CrossEx 持仓参考价'), expired);
    assert.equal(view.risk.totalGrossNotionalUsd, expired ? 0 : 500);
  }
});

test('#261/#262 总览按报价币折算，精确判断停止后的配比、方向与清零', async () => {
  const a = 'GATE_FUTURE_BTC_USDC', b = 'BINANCE_FUTURE_BTC_USDT';
  const pair = { ...btcRiskPair, legA: { ...btcRiskPair.legA, symbol: a }, ratio: '2' };
  const overview = (qtyB: string, at: number, price?: string) => collectGlobalRiskOverview({
    now: () => riskNow,
    crossExState: () => ({
      configured: true, ownedBySymbol: { [a]: '10', [b]: qtyB }, activePair: pair,
      quoteRates: { at, assetPrices: { USDC: price } },
      job: {
        status: 'stopped', lastOrders: [
          { venue: 'GATE', symbol: a, at: riskNow, average: '100' },
          { venue: 'GATE', symbol: 'GATE_FUTURE_BTC_USDT', at: riskNow, average: '800' },
          { venue: 'BINANCE', symbol: b, at: riskNow, average: '50' },
        ],
      },
    }),
  });
  const balanced = await overview('-20', riskNow, '0.95');
  assert.equal(balanced.risk.totalGrossNotionalUsd, 1950);
  assert.equal(balanced.risk.totalNetDeltaUsd, -50);
  assert.equal(balanced.strategySummary.attentionTotal, 0);
  for (const q of ['-10', '20', '0']) {
    const view = await overview(q, riskNow, '1');
    assert.equal(view.strategySummary.attentionTotal, 1);
  }
  for (const view of [await overview('-20', riskNow), await overview('-20', riskNow - 31 * 60_000, '1')]) {
    assert.equal(view.risk.totalGrossNotionalUsd, 1000);
    assert.match(view.risk.dataQuality.note!, /USDC 换算价缺失/);
    assert.ok(view.risk.dataQuality.missingSources.includes('CrossEx 持仓参考价'));
  }
});

test('全局风险总览：资产账本 hyperliquid xyz/io 与策略侧 hl-xyz/hyperliquid/entropy 真实结构去重，未覆盖仓位正常补入', async () => {
  const now = Date.UTC(2026, 11, 18, 13, 0, 0);
  const overview = await collectGlobalRiskOverview({
    now: () => now,
    nativeState: () => ({
      rules: [],
      jobs: [],
      portfolio: {
        summary: { complete: true, balanceComplete: true },
        pairs: [],
        unmatched: [
          { symbol: 'NVDA', venue: 'hl-xyz', side: 'short', notional: 40_000, manual: true },
          { symbol: 'TSLA', venue: 'hyperliquid', side: 'long', notional: 20_000, manual: true },
          { symbol: 'AAPL', venue: 'entropy', side: 'short', notional: 10_000, manual: true },
        ],
        accounts: [],
      },
    }),
    asset: {
      ledger: async () => ({ imported: false }),
      dailyChanges: async () => ({}),
      cachedPositions: async () => ({
        exchanges: [{
          id: 'hyperliquid',
          accounts: [{
            configured: true,
            scopes: [
              {
                id: 'xyz',
                status: 'live',
                fetchedAt: new Date(now).toISOString(),
                positions: [
                  { symbol: 'xyz:NVDA', side: 'short', notional: 40_000 },
                  { symbol: 'xyz:META', side: 'long', notional: 15_000 },
                ],
              },
              {
                id: 'io',
                status: 'live',
                fetchedAt: new Date(now).toISOString(),
                positions: [
                  { symbol: 'io:TSLA', side: 'long', notional: 20_000 },
                  { symbol: 'io:AAPL', side: 'short', notional: 10_000 },
                ],
              },
            ],
          }],
        }],
      }),
    },
  });
  const bySym = (sym: string) => overview.risk.symbolExposures.find(s => s.symbol === sym);
  const nvda = bySym('NVDA');
  assert.equal(nvda?.grossNotionalUsd, 40_000, 'hyperliquid/xyz 与 hl-xyz 手动单腿应去重');
  assert.equal(nvda?.netDeltaUsd, -40_000);
  assert.equal(nvda?.manualNetUsd, -40_000);
  assert.equal(nvda?.level, 'normal');

  const tsla = bySym('TSLA');
  assert.equal(tsla?.grossNotionalUsd, 20_000, 'hyperliquid/io 与 native-spread hyperliquid 盘应去重');
  assert.equal(tsla?.manualNetUsd, 20_000);
  assert.equal(tsla?.level, 'normal');

  const aapl = bySym('AAPL');
  assert.equal(aapl?.grossNotionalUsd, 10_000, 'hyperliquid/io 与 entropy 盘应去重');
  assert.equal(aapl?.manualNetUsd, -10_000);

  const meta = bySym('META');
  assert.equal(meta?.grossNotionalUsd, 15_000, '策略侧未覆盖的缓存仓位必须正常补入，确认步骤 13 实际执行');
  assert.ok(meta?.sources.includes('asset:hl-xyz'));
  assert.equal(overview.risk.level, 'normal');
});

test('全局风险总览：dailyChanges 倒序多日数组选取最新一日（修复 days.at(-1) 取旧日缺陷）并优先走 overviewSnapshot 快速通道', async () => {
  const now = Date.UTC(2026, 11, 18, 12, 0, 0);
  // 1. 真实生产倒序数组（最新日在索引 0）
  const descOverview = await collectGlobalRiskOverview({
    now: () => now,
    asset: {
      ledger: async () => ({
        imported: true,
        today: '2026-12-18',
        summary: { valuation: { total: 500_000, missing: 0, partial: false }, adjusted: 500_000, freshness: { stale: false, lastSyncAt: new Date(now - 30_000).toISOString() } },
      }),
      dailyChanges: async () => ({
        imported: true,
        days: [
          { date: '2026-12-18', change: 12_500, previousAdjusted: 487_500, adjusted: 500_000 },
          { date: '2026-12-17', change: -3_000, previousAdjusted: 490_500, adjusted: 487_500 },
          { date: '2026-10-01', change: -99_000, previousAdjusted: 589_500, adjusted: 490_500 },
        ],
      }),
    },
  });
  assert.equal(descOverview.asset.dailyChangeDate, '2026-12-18');
  assert.equal(descOverview.asset.dailyChangeUsd, 12_500);
  assert.equal(descOverview.asset.dailyChangePct, 2.56);

  // 2. 兼容升序数组（历史单测构造）
  const ascOverview = await collectGlobalRiskOverview({
    now: () => now,
    asset: {
      ledger: async () => ({ imported: true, today: '2026-12-18', summary: { valuation: { total: 200_000, missing: 0, partial: false }, adjusted: 200_000 } }),
      dailyChanges: async () => ({
        imported: true,
        days: [
          { date: '2026-10-01', change: -50_000, previousAdjusted: 250_000, adjusted: 200_000 },
          { date: '2026-12-18', change: 4_000, previousAdjusted: 196_000, adjusted: 200_000 },
        ],
      }),
    },
  });
  assert.equal(ascOverview.asset.dailyChangeDate, '2026-12-18');
  assert.equal(ascOverview.asset.dailyChangeUsd, 4_000);

  // 3. 配置了 overviewSnapshot + cachedOverviewPositions 时优先走快速通道，不触发全量接口
  let legacyCalled = 0;
  let fastCalled = 0;
  const fastOverview = await collectGlobalRiskOverview({
    now: () => now,
    asset: {
      ledger: async () => { legacyCalled += 1; return {}; },
      dailyChanges: async () => { legacyCalled += 1; return {}; },
      cachedPositions: async () => { legacyCalled += 1; return {}; },
      overviewSnapshot: async () => {
        fastCalled += 1;
        return {
          ledger: { imported: true, today: '2026-12-18', summary: { valuation: { total: 310_000, missing: 0, partial: false }, adjusted: 310_000 } },
          dailyChanges: { imported: true, days: [{ date: '2026-12-18', change: 3_100, previousAdjusted: 306_900, adjusted: 310_000 }] },
        };
      },
      cachedOverviewPositions: async () => {
        fastCalled += 1;
        return { scopes: [] };
      },
    },
  });
  assert.equal(legacyCalled, 0, '提供快速通道时不应再调用慢路径 ledger/dailyChanges/cachedPositions');
  assert.equal(fastCalled, 2);
  assert.equal(fastOverview.asset.totalUsd, 310_000);
  assert.equal(fastOverview.asset.dailyChangeUsd, 3_100);
});

test('cockpit-wiring：总览 1s 单飞合并缓存（保真 generatedAt 与急停即失效）及非阻塞 DEX 缓存（overview-summary 404 回退、15s 超期诚实报错）', async t => {
  const tmp = makeTempDir();
  let clock = Date.UTC(2026, 11, 18, 13, 0, 0);
  let assetReads = 0;
  let dexCalls: string[] = [];
  let dexMode: 'fallback404' | 'ok' | 'fail503' = 'fallback404';
  let dexVersion = 1;

  const cockpit = openCockpit({
    dir: tmp.dir,
    now: () => clock,
    asset: {
      ledger: async () => ({}),
      dailyChanges: async () => ({}),
      overviewSnapshot: async () => {
        assetReads += 1;
        return {
          ledger: { imported: true, today: '2026-12-18', summary: { valuation: { total: 100_000 + assetReads * 1_000, missing: 0, partial: false }, adjusted: 100_000 + assetReads * 1_000 } },
          dailyChanges: { imported: true, days: [{ date: '2026-12-18', change: 1_000, previousAdjusted: 100_000, adjusted: 101_000 }] },
        };
      },
      cachedOverviewPositions: async () => ({ scopes: [] }),
    },
    dexForward: {
      page: async req => {
        dexCalls.push(`${req.method}:${req.path}`);
        if (req.method === 'POST') return { status: 200, body: { ok: true } };
        if (dexMode === 'fail503') return { status: 503, body: { error: 'dex unavailable' } };
        if (dexMode === 'fallback404' && req.path === 'overview-summary') {
          return { status: 404, body: { error: 'not found' } };
        }
        return {
          status: 200,
          body: {
            live: { settings: { on: true }, positions: [{ id: `p-${dexVersion}`, symbol: 'ETH', state: 'open', direction: 'long_a', a: { venue: 'lighter', symbol: 'ETH', side: 'buy', qty: 1, exitQty: 0, entryQuote: 3_000 * dexVersion } }] },
            scalp: { config: { on: false }, positions: [] },
            arb: { config: { enabled: false }, liveOn: false },
          },
        };
      },
    },
  });
  t.after(() => { cockpit.close(); tmp.cleanup(); });

  // 1. 并发 10 路请求总览：单飞合并仅采集 1 次；DEX 首次探测 overview-summary 遇 404 后自动回退 report-summary
  const reqSig = () => new AbortController().signal;
  const batch1 = await Promise.all(Array.from({ length: 10 }, () => cockpit.views.overview(reqSig())));
  assert.equal(assetReads, 1, '10 路并发只触发 1 次底层采集');
  assert.deepEqual(dexCalls, ['GET:overview-summary', 'GET:report-summary']);
  const firstGeneratedAt = batch1[0]!.generatedAt;
  assert.equal(firstGeneratedAt, clock);
  assert.equal(batch1.every(item => item === batch1[0]), true);

  // 2. 500ms 内二次轮询命中 1s 微缓存，保留真实原始 generatedAt（守 L049），0 新增采集与 DEX IPC
  clock += 500;
  const cached = await cockpit.views.overview(reqSig());
  assert.equal(assetReads, 1);
  assert.equal(cached.generatedAt, firstGeneratedAt, '命中微缓存必须保留原真实 generatedAt');
  assert.equal(dexCalls.length, 2, 'DEX 3s 缓存期内零 IPC');

  // 3. 超过 1s 后重算总览，但 DEX 仍在 3s 新鲜期内 -> 0 新增 DEX IPC
  clock += 600; // +1100ms
  const second = await cockpit.views.overview(reqSig());
  assert.equal(assetReads, 2);
  assert.equal(second.generatedAt, clock);
  assert.equal(dexCalls.length, 2, 'DEX 3s 新鲜期内不发起新 IPC');

  // 4. 急停前后立即失效总览与 DEX 缓存（守 L089），即使间隔 < 1000ms 也必须立刻重采
  clock += 100;
  dexVersion = 2;
  await cockpit.views.killSwitch({
    confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
    requestId: 'ks-cache-invalidation-1',
    reason: '验证缓存失效',
    modules: ['dex'],
  }, 'session-cache-test');
  const afterKs = await cockpit.views.overview(reqSig());
  assert.equal(assetReads, 3, '急停后必须立即穿透总览缓存重新采集');
  assert.equal(afterKs.generatedAt, clock);
  assert.ok(dexCalls.filter(c => c === 'GET:report-summary').length >= 2, '急停后 DEX 缓存亦必须失效并重新读取');

  // 5. L228：DEX 缓存超过 15s 且上游故障（503）时，严禁返回过期快照，必须诚实标为 error + missingSources
  clock += 16_000;
  dexMode = 'fail503';
  const expired = await cockpit.views.overview(reqSig());
  const dexStrat = expired.strategies.find(s => s.key === 'dex');
  assert.equal(dexStrat?.state, 'error', '超过 15s 且上游异常必须诚实标错，绝不复用陈旧快照');
  assert.ok(expired.risk.dataQuality.missingSources.includes('DEX 价差'));
});

test('全局风险总览微基准：13 模块全量采集与并发单飞合并延迟保持毫秒级', async t => {
  const tmp = makeTempDir();
  const now = Date.UTC(2026, 11, 18, 14, 0, 0);
  const collectors = {
    now: () => now,
    asset: {
      ledger: async () => ({}),
      dailyChanges: async () => ({}),
      overviewSnapshot: async () => ({
        ledger: { imported: true, today: '2026-12-18', summary: { valuation: { total: 800_000, missing: 0, partial: false }, adjusted: 800_000 } },
        dailyChanges: { imported: true, days: [{ date: '2026-12-18', change: 5_000, previousAdjusted: 795_000, adjusted: 800_000 }] },
      }),
      cachedOverviewPositions: async () => ({ scopes: [] }),
    },
    oilState: () => ({ ok: true, updatedAt: now, balance: { venues: [] } }),
    oilRules: () => ({ available: true, rules: [] }),
    hynixState: () => ({ ok: true, updatedAt: now, balance: { venues: [] } }),
    goldoilState: () => ({ ok: true, updatedAt: now }),
    nativeState: () => ({ rules: [], jobs: [] }),
    apyx: {
      execState: () => ({ state: 'running', activeOrders: [], activeKyberOrders: [], positions: [] }),
      flashLoopState: () => ({ state: 'running', morpho: { healthFactor: 1.85, ltv: 0.45, collateralUsd: 200_000, debtUsd: 90_000 } }),
    },
    crossExState: () => ({ running: true, activeJobs: [], positions: [], margin: [] }),
    exdivArb: { state: () => ({ activePositions: [], autoRules: [], recentJobs: [], koruRebalance: { config: { enabled: false } } }), degradedReason: () => null },
    options: { running: () => true, state: () => ({ schedule: { enabled: false }, tasks: [], positions: { rows: [] } }) },
    mevState: () => ({ setup: { stage: 'ready', remote: false }, worker: { status: 'idle', running: false } }),
    fundingbookState: () => ({ running: true, status: 'running', hasHeldPositions: false }),
    dexRead: async () => ({ live: { settings: { on: false }, positions: [] }, scalp: { config: { on: false }, positions: [] }, arb: { config: { enabled: false }, liveOn: false } }),
    monitorStatus: () => ({ perpetual: { state: 'ok', stale: false } }),
    capYtView: () => ({ stale: false, generatedAt: now }),
    fundingArbState: () => ({ stale: false, watchlistCount: 5 }),
    tokenRegimeState: () => ({ stale: false, watchedCount: 12 }),
    alerts: { unacked: () => ({ total: 0, bySeverity: { P0: 0, P1: 0, P2: 0 }, items: [] }), policyView: () => ({}) },
    readL205: () => ({ available: true, updatedAt: now, failClosed: true, storeAvailable: true, storeError: null, providers: [], claims: [], conflicts: [], quotas: [], activeReservationCount: 0 }),
  };

  // 预热
  await collectGlobalRiskOverview(collectors);

  const iterations = 50;
  const t0 = performance.now();
  for (let i = 0; i < iterations; i++) {
    await collectGlobalRiskOverview(collectors);
  }
  const avgUncachedMs = (performance.now() - t0) / iterations;

  const cockpit = openCockpit({ dir: tmp.dir, now: () => now, asset: collectors.asset });
  t.after(() => { cockpit.close(); tmp.cleanup(); });
  const reqSig = () => new AbortController().signal;
  await cockpit.views.overview(reqSig());
  const t1 = performance.now();
  await Promise.all(Array.from({ length: 50 }, () => cockpit.views.overview(reqSig())));
  const cachedBatchMs = performance.now() - t1;

  t.diagnostic(JSON.stringify({ avgUncachedMs: Number(avgUncachedMs.toFixed(3)), cached50ConcurrentMs: Number(cachedBatchMs.toFixed(3)) }));
  assert.ok(avgUncachedMs < 50, `13 模块全量采集单次均耗应远低于 50ms，实测 ${avgUncachedMs.toFixed(2)}ms`);
  assert.ok(cachedBatchMs < 50, `50 并发命中缓存总耗时应低于 50ms，实测 ${cachedBatchMs.toFixed(2)}ms`);
});

test('openCockpit DEX 慢刷新与急停并发竞态（L089）及 startedAt 采样时效锚点（L049）', async t => {
  const tmp = makeTempDir();
  let clock = Date.UTC(2026, 11, 18, 16, 0, 0);
  let callIndex = 0;
  let releaseSecond: ((reply: { status: number; body: unknown }) => void) | null = null;
  let secondSignal: AbortSignal | null = null;
  let thirdAdvancesClockMs = 0;
  const cockpit = openCockpit({
    dir: tmp.dir,
    now: () => clock,
    dexForward: {
      page: async (req, signal) => {
        if (req.method !== 'GET' || req.path !== 'overview-summary') {
          return { status: 200, body: { live: { settings: { on: false }, positions: [] }, scalp: { config: { on: false }, positions: [] }, arb: { liveOn: false } } };
        }
        callIndex += 1;
        if (callIndex === 1) {
          return { status: 200, body: { live: { settings: { on: true }, positions: [] }, scalp: { config: { on: false }, positions: [] }, arb: { liveOn: false } } };
        }
        if (callIndex === 2) {
          secondSignal = signal ?? null;
          return await new Promise(resolve => { releaseSecond = resolve; });
        }
        if (thirdAdvancesClockMs > 0) {
          clock += thirdAdvancesClockMs;
          thirdAdvancesClockMs = 0;
        }
        return { status: 200, body: { live: { settings: { on: false }, halt: '急停已触发', positions: [] }, scalp: { config: { on: false }, positions: [] }, arb: { liveOn: false } } };
      },
    },
  });
  t.after(() => { cockpit.close(); tmp.cleanup(); });
  const reqSig = () => new AbortController().signal;

  // 1. 首次写入 DEX 缓存（on=true）
  const initial = await cockpit.views.overview(reqSig());
  assert.equal(initial.strategies.find(s => s.key === 'dex')?.state, 'running');
  assert.equal(callIndex, 1);

  // 2. 4s 后超过 3s TTL（仍在 15s 上限内）：返回缓存并触发后台刷新（callIndex=2 挂起）
  clock += 4_000;
  const staleHit = await cockpit.views.overview(reqSig());
  assert.equal(staleHit.strategies.find(s => s.key === 'dex')?.state, 'running');
  assert.equal(callIndex, 2);
  assert.ok(releaseSecond && secondSignal);

  // 3. 急停触发：必须立刻递增 dexEpoch 并中止在途的 callIndex=2
  await cockpit.views.killSwitch({
    confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
    requestId: 'ks-race-dex-epoch',
    reason: '验证急停打断在途 DEX 刷新',
    modules: ['dex'],
  }, 'session-race');
  assert.equal((secondSignal as AbortSignal).aborted, true, '急停必须中止在途 DEX IPC 请求');

  // 4. 即使急停前的慢返回无视 AbortSignal 延迟回包（仍带 on=true），也绝不得覆盖急停后缓存
  (releaseSecond as (reply: { status: number; body: unknown }) => void)({
    status: 200,
    body: { live: { settings: { on: true }, positions: [] }, scalp: { config: { on: false }, positions: [] }, arb: { liveOn: false } },
  });
  await new Promise(resolve => setImmediate(resolve));

  // 5. 急停后立即读总览：必须发起新 IPC（callIndex=3）并拿到急停后状态；同时验证 L049 startedAt（IPC 耗时 2000ms）
  thirdAdvancesClockMs = 2_000;
  const afterKs = await cockpit.views.overview(reqSig());
  assert.equal(callIndex, 3, '慢回包不得污染缓存，急停后读取必须发起新 IPC');
  assert.equal(afterKs.strategies.find(s => s.key === 'dex')?.state, 'error');

  // 6. L049：距 IPC 发起（startedAt）已过 2_000 + 13_500 = 15_500ms（距完成仅 13_500ms），必须视为超过 15s 硬上限
  clock += 13_500;
  const afterExpiry = await cockpit.views.overview(reqSig());
  assert.equal(callIndex, 4, '15s 硬过期必须按 IPC 发起前 startedAt 计算，而非完成后时间戳');
  assert.equal(afterExpiry.strategies.find(s => s.key === 'dex')?.state, 'error');
});

test('openCockpit DEX 冷启动慢返回（500ms~1200ms）：超时诚实报错且不复用旧 503 错误，后台完成后次次命中', async t => {
  const tmp = makeTempDir();
  let clock = Date.UTC(2026, 11, 18, 16, 10, 0);
  let phase: 'fail503' | 'slowOk' = 'fail503';
  let slowCalls = 0;
  const cockpit = openCockpit({
    dir: tmp.dir,
    now: () => clock,
    dexForward: {
      page: async () => {
        if (phase === 'fail503') return { status: 503, body: { message: 'busy' } };
        slowCalls += 1;
        await new Promise(resolve => setTimeout(resolve, 650));
        return { status: 200, body: { live: { settings: { on: true }, positions: [] }, scalp: { config: { on: false }, positions: [] }, arb: { liveOn: false } } };
      },
    },
  });
  t.after(() => { cockpit.close(); tmp.cleanup(); });
  const reqSig = () => new AbortController().signal;

  // 1. 先写入一次 503 错误
  const fail1 = await cockpit.views.overview(reqSig());
  assert.match(fail1.strategies.find(s => s.key === 'dex')?.summary ?? '', /503/);

  // 2. 切为健康但 650ms 慢响应（介于 500ms 冷等待与 1200ms IPC 超时之间）
  phase = 'slowOk';
  clock += 1_500;
  const timedOut = await cockpit.views.overview(reqSig());
  const dexTimedOut = timedOut.strategies.find(s => s.key === 'dex');
  assert.equal(dexTimedOut?.state, 'error', '超过 500ms 冷等待必须诚实报错（L228）');
  assert.doesNotMatch(dexTimedOut?.summary ?? '', /503/, '新刷新开始时必须清空旧错误，不得误报旧 503');
  assert.ok(timedOut.risk.dataQuality.missingSources.includes('DEX 价差'));

  // 3. 等待后台 650ms IPC 自然落盘后再次读取，应直接命中缓存且不再发起新 IPC
  await new Promise(resolve => setTimeout(resolve, 300));
  clock += 1_100;
  const recovered = await cockpit.views.overview(reqSig());
  assert.equal(recovered.strategies.find(s => s.key === 'dex')?.state, 'running');
  assert.equal(slowCalls, 1, '后台完成的慢刷新应直接复用，无须重复 IPC');
});

test('openCockpit readOverview 支持预中止与在途中止 AbortSignal 且不破坏并发单飞调用方', async t => {
  const tmp = makeTempDir();
  let assetCalls = 0;
  let releaseAsset: (() => void) | null = null;
  const cockpit = openCockpit({
    dir: tmp.dir,
    asset: {
      ledger: async () => {
        assetCalls += 1;
        await new Promise<void>(resolve => { releaseAsset = resolve; });
        return { imported: true, today: '2026-12-18', summary: { valuation: { total: 100_000, missing: 0, partial: false }, adjusted: 100_000 } };
      },
      dailyChanges: async () => ({ imported: true, days: [] }),
    },
  });
  t.after(() => { cockpit.close(); tmp.cleanup(); });

  // 1. 预中止信号：直接拒绝且绝不触发底层采集
  const preAborted = new AbortController();
  preAborted.abort(new Error('client gone'));
  await assert.rejects(() => cockpit.views.overview(preAborted.signal), /client gone/);
  assert.equal(assetCalls, 0, '预中止请求不应触发后端采集');

  // 2. 并发单飞期间仅中止调用方 A，调用方 B 仍应正常拿到结果
  const ctrlA = new AbortController();
  const ctrlB = new AbortController();
  const reqA = cockpit.views.overview(ctrlA.signal);
  const reqB = cockpit.views.overview(ctrlB.signal);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(assetCalls, 1);
  ctrlA.abort(new Error('tab closed'));
  await assert.rejects(() => reqA, /tab closed/);
  assert.ok(releaseAsset);
  (releaseAsset as () => void)();
  const resultB = await reqB;
  assert.equal(resultB.asset.totalUsd, 100_000);
});

test('v0.320.0 模拟排噪与轻量投影对齐：apyx-exec/flash-loop/mev 在途实盘风险字段完整保留', async () => {
  const now = Date.UTC(2026, 11, 18, 16, 20, 0);
  const overview = await collectGlobalRiskOverview({
    now: () => now,
    apyx: {
      execState: () => ({
        status: 'stopped',
        mode: 'observe',
        wallet: { pendingApproves: [{ hash: '0x1' }], pendingVaultTxs: [] },
        activePositions: [],
        activeOrders: [],
        activeKyberOrders: [],
      }),
      flashLoopState: () => ({
        status: 'stopped',
        mode: 'observe',
        config: { marketKey: 'apyUSD/USDC' },
        wallet: { onchain: null, pendingFinalityTxCount: 1, lastError: 'rpc down' },
        anchor: { projectedLtvPct: null, oracleSkewDetected: false },
        activePositions: [],
        recentTxs: [{ mode: 'live', status: 'inflight' }],
      }),
    },
    mevState: () => ({
      mode: 'observe',
      haltReason: null,
      fault: null,
      rpcError: null,
      lagging: false,
      worker: { mode: 'local', status: 'online', stale: false, error: null },
      today: { reservedEth: 0.05 },
      transactions: [{ status: 'sent' }],
    }),
  });

  const execStrat = overview.strategies.find(s => s.key === 'apyx-exec');
  assert.equal(execStrat?.simulated, undefined, '存在 pendingApproves 时观察模式不得判为 simulated');
  assert.equal(execStrat?.pendingCount, 1);

  const flStrat = overview.strategies.find(s => s.key === 'apyx-flash-loop');
  assert.equal(flStrat?.simulated, undefined, '存在在途 live tx / 终局待确认 / wallet.lastError 时不得判为 simulated');
  assert.equal(flStrat?.pendingCount, 2);

  const mevStrat = overview.strategies.find(s => s.key === 'mev');
  assert.equal(mevStrat?.simulated, undefined, '存在未结清交易与预留 Gas 时观察模式不得判为 simulated');
  assert.equal(mevStrat?.pendingCount, 1);
  assert.equal(overview.strategySummary.simulated, 0);
});

test('cockpit-wiring：apyx-flash-loop 全局 Kill-Switch 在 stopped+observe 下抢占在途 liveTestOpen，并对已落盘未决交易返 unknown', async t => {
  const tmp = makeTempDir();
  let preemptCalls = 0;
  let stopCalls = 0;
  let scenario: 'in_flight_preempt' | 'pending_tx' | 'pure_idle' = 'in_flight_preempt';

  const runtime = openCockpit({
    dir: tmp.dir,
    log() {},
    apyx: {
      view: () => ({}),
      flashLoop: {
        stateView: () => ({
          status: 'stopped',
          mode: 'observe',
          sessionId: null,
          recentTxs: scenario === 'pending_tx' ? [{ id: 'tx-1', mode: 'live', status: 'inflight' }] : [],
          activePositions: [],
        }),
        stop: async () => { stopCalls += 1; return { ok: true }; },
        cancelAutoResume: async () => ({ ok: true }),
        preemptInFlightLiveTestOpens: () => {
          preemptCalls += 1;
          if (scenario === 'in_flight_preempt') {
            return { preempted: true, inFlightLiveTestOpens: 1, pendingLiveTxs: 0, unsettledLiveHedges: 0 };
          }
          if (scenario === 'pending_tx') {
            return { preempted: true, inFlightLiveTestOpens: 1, pendingLiveTxs: 1, unsettledLiveHedges: 0 };
          }
          return { preempted: false, inFlightLiveTestOpens: 0, pendingLiveTxs: 0, unsettledLiveHedges: 0 };
        },
        busy: () => (scenario === 'pure_idle' ? [] : ['apyx-flash-loop:live-test-open']),
      },
    },
  });
  t.after(() => { runtime.close(); tmp.cleanup(); });

  // 1) stopped + observe 下存在签名前在途 liveTestOpen -> 抢占成功且返回 paused (pausedCount: 1)，绝不可误报 idle
  scenario = 'in_flight_preempt';
  const r1 = await runtime.views.killSwitch({
    confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
    requestId: 'fl-lt-ks-001',
    modules: ['apyx-flash-loop'],
  }, 'sess-ks');
  assert.equal(preemptCalls, 1);
  assert.equal(stopCalls, 0);
  const m1 = r1.modules.find(m => m.module === 'apyx-flash-loop');
  assert.equal(m1?.status, 'paused');
  assert.equal(m1?.pausedCount, 1);
  assert.equal(r1.allConfirmedStopped, true);

  // 2) 已签名落盘未决实盘交易（pendingLiveTxs > 0）-> fail-closed 返回 unknown (error: in_flight_tx)
  scenario = 'pending_tx';
  const r2 = await runtime.views.killSwitch({
    confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
    requestId: 'fl-lt-ks-002',
    modules: ['apyx-flash-loop'],
  }, 'sess-ks');
  assert.equal(preemptCalls, 2);
  const m2 = r2.modules.find(m => m.module === 'apyx-flash-loop');
  assert.equal(m2?.status, 'unknown');
  assert.equal(m2?.error, 'in_flight_tx');
  assert.equal(r2.allConfirmedStopped, false);

  // 3) 无在途试单、无未决交易/对冲 -> 正常返回 idle
  scenario = 'pure_idle';
  const r3 = await runtime.views.killSwitch({
    confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
    requestId: 'fl-lt-ks-003',
    modules: ['apyx-flash-loop'],
  }, 'sess-ks');
  assert.equal(preemptCalls, 3);
  const m3 = r3.modules.find(m => m.module === 'apyx-flash-loop');
  assert.equal(m3?.status, 'idle');
  assert.equal(r3.allConfirmedStopped, true);
});

test('全局风险总览：Gate 常规与 CrossEx 双池独立共存、同 UID 去重/异 UID 保留、绝不透出 uidHash 且权限不足标 danger', async () => {
  const now = Date.UTC(2026, 11, 18, 14, 0, 0);
  const sameHash = hashGateUid('88001122');
  const diffHash = hashGateUid('99003344');

  // 场景 A：native-spread:gate 与 gate 常规池 UID 相同 -> 仅去重常规池，绝不去重 gate-crossex
  const ovSame = await collectGlobalRiskOverview({
    now: () => now,
    nativeState: () => ({
      rules: [],
      jobs: [],
      portfolio: {
        summary: { complete: true, balanceComplete: true },
        pairs: [],
        unmatched: [],
        accounts: [{
          venue: 'gate',
          balance: {
            data: { equity: 10_000, available: 7_500, initialMargin: 2_500, maintMargin: 500 },
            receivedAt: now - 2_000,
          },
        }],
      },
    }),
    nativeGateUidHash: () => sameHash,
    gateMargins: () => ({
      items: [
        {
          venue: 'gate',
          source: 'crossex',
          equityUsd: 10_000,
          availableUsd: 7_500,
          initialMarginUsd: 2_500,
          maintMarginUsd: 500,
          marginUsagePct: 25,
          maintMarginRatePct: 5,
          accountMode: 'unified-multi',
          reuseSource: 'crossex',
          uidMasked: '8800…1122',
          uidHash: sameHash,
          stale: false,
          error: null,
          permissionDenied: false,
          updatedAt: now - 5_000,
        },
        {
          venue: 'gate-crossex',
          source: 'crossex',
          equityUsd: 22_000,
          availableUsd: 16_000,
          initialMarginUsd: 4_400,
          maintMarginUsd: 1_100,
          marginUsagePct: 20,
          maintMarginRatePct: 5,
          accountMode: 'crossex',
          reuseSource: 'crossex',
          uidMasked: '8800…1122',
          uidHash: sameHash,
          stale: false,
          error: null,
          permissionDenied: false,
          updatedAt: now - 5_000,
        },
      ],
    }),
  });

  const gateRowsA = ovSame.risk.venueMargins.filter(m => m.venue === 'gate');
  const cxRowsA = ovSame.risk.venueMargins.filter(m => m.venue === 'gate-crossex');
  assert.equal(gateRowsA.length, 1, '同 UID 时 gate 常规池与 native-spread:gate 去重为 1 行');
  assert.equal(gateRowsA[0]!.source, 'native-spread');
  assert.equal(gateRowsA[0]!.equityUsd, 10_000, '真实 balance.data 结构下应正确保留 native-spread:gate 权益与保证金率');
  assert.equal(gateRowsA[0]!.maintMarginRatePct, 5);
  assert.equal(cxRowsA.length, 1, 'gate-crossex 独立清算池绝不与 native-spread:gate 去重');
  assert.equal(cxRowsA[0]!.accountMode, 'crossex');
  assert.equal('uidHash' in cxRowsA[0]!, false, 'uidHash 绝不可透出至 HTTP 响应');

  // 场景 B：不同 UID 且 gate 常规池权限不足 -> 同时保留 native-spread:gate、gate（权限不足 danger）与 gate-crossex
  const ovDiff = await collectGlobalRiskOverview({
    now: () => now,
    nativeState: () => ({
      rules: [],
      jobs: [],
      portfolio: {
        summary: { complete: true, balanceComplete: true },
        pairs: [],
        unmatched: [],
        accounts: [{
          venue: 'gate',
          balance: {
            data: { equity: 5_000, available: 4_000, initialMargin: 1_000, maintMargin: 250 },
            receivedAt: now - 2_000,
          },
        }],
      },
    }),
    nativeGateUidHash: () => sameHash,
    gateMargins: () => ({
      items: [
        {
          venue: 'gate',
          source: 'asset-readonly',
          equityUsd: null,
          availableUsd: null,
          initialMarginUsd: null,
          maintMarginUsd: null,
          marginUsagePct: null,
          maintMarginRatePct: null,
          accountMode: null,
          reuseSource: 'asset:gate',
          uidMasked: '9900…3344',
          uidHash: diffHash,
          stale: false,
          error: '资产只读 Gate API 缺少统一账户权限（FORBIDDEN）',
          permissionDenied: true,
          updatedAt: now - 1_000,
        },
        {
          venue: 'gate-crossex',
          source: 'crossex',
          equityUsd: 15_000,
          availableUsd: 12_000,
          initialMarginUsd: 3_000,
          maintMarginUsd: 750,
          marginUsagePct: 20,
          maintMarginRatePct: 5,
          accountMode: 'crossex',
          reuseSource: 'crossex',
          uidMasked: '9900…3344',
          uidHash: diffHash,
          stale: false,
          error: null,
          permissionDenied: false,
          updatedAt: now - 1_000,
        },
      ],
    }),
  });

  const gateRowsB = ovDiff.risk.venueMargins.filter(m => m.venue === 'gate');
  assert.equal(gateRowsB.length, 2, '异 UID 时保留双方 Gate 账户行');
  const deniedRow = gateRowsB.find(m => m.source === 'asset-readonly')!;
  assert.equal(deniedRow.permissionDenied, true);
  assert.equal(deniedRow.level, 'danger');
  assert.equal(deniedRow.uidMasked, '9900…3344');
  assert.equal('uidHash' in deniedRow, false);
});

test('HTTP /api/credential-reuse：匿名 401、只读令牌 403、缺 CSRF 403、会话读写与二次确认闭环', async t => {
  const harness = createHarness();
  const readTokens = createReadTokens({ dir: harness.dir, log() {} });
  const tok = readTokens.generate({ name: 'ro-reuse', scopes: ['system'] }).token;
  let changed = 0;
  const reuse = createCredentialReuseManager({
    dir: harness.dir,
    onChange: () => { changed += 1; },
    providers: {
      crossex: () => ({ apiKey: 'cx-k', apiSecret: 'cx-s', uid: '12345678', revision: 'r1' }),
    },
  });

  const accessToken = 'reuse-http-test-token';
  const server = createExecutorServer({
    executor: harness.ex,
    accessToken,
    readTokens,
    moduleHttp: registerModuleHttp([cockpitHttp({
      overview: async () => collectGlobalRiskOverview({}),
      killSwitch: async () => { throw new Error('unused'); },
      killSwitchHistory: () => ({ items: [], storeError: null }),
      credentialReuseView: () => reuse.view(),
      credentialReuseUpdate: raw => reuse.update(raw),
    })]),
    log() {},
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    harness.dispose();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const origin = `http://127.0.0.1:${addr.port}`;

  // 匿名 401 & 只读令牌 403
  assert.equal((await fetch(`${origin}/api/credential-reuse`)).status, 401);
  assert.equal((await fetch(`${origin}/api/credential-reuse`, { headers: { authorization: `Bearer ${tok}` } })).status, 403);
  assert.equal((await fetch(`${origin}/api/credential-reuse`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ bindings: { 'overview:gate': 'off' } }),
  })).status, 403);

  // 登录会话
  const loginRes = await fetch(`${origin}/login?token=${accessToken}`, { redirect: 'manual' });
  const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;

  // GET 200（非法查询参数 400）
  assert.equal((await fetch(`${origin}/api/credential-reuse?x=1`, { headers: { cookie } })).status, 400);
  const getRes = await fetch(`${origin}/api/credential-reuse`, { headers: { cookie } });
  assert.equal(getRes.status, 200);
  const view = await getRes.json() as { providers: unknown[]; consumers: Array<{ id: string; selectedChoice: string }> };
  assert.equal(view.consumers.length, 5);
  assert.ok(view.consumers.some(c => c.id === 'asset:bitget' && c.selectedChoice === 'off'));

  // POST 缺 CSRF -> 403
  assert.equal((await fetch(`${origin}/api/credential-reuse`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ bindings: { 'overview:gate': 'crossex' } }),
  })).status, 403);

  // POST asset:gate 未带 confirmTradeKeyRead -> 400 confirm_required
  const needConfirm = await fetch(`${origin}/api/credential-reuse`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ bindings: { 'asset:gate': 'crossex' } }),
  });
  assert.equal(needConfirm.status, 400);
  assert.equal((await needConfirm.json() as { code: string }).code, 'confirm_required');

  // POST 携带 confirmTradeKeyRead: true -> 200 并触发 onChange
  const okRes = await fetch(`${origin}/api/credential-reuse`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ bindings: { 'overview:gate': 'crossex', 'asset:gate': 'crossex' }, confirmTradeKeyRead: true }),
  });
  assert.equal(okRes.status, 200);
  const updated = await okRes.json() as { consumers: Array<{ id: string; selectedChoice: string; active: boolean }> };
  assert.equal(updated.consumers.find(c => c.id === 'asset:gate')?.active, true);
  assert.equal(changed, 1);
});

test('HTTP /api/credential-reuse Step-Up 2FA 拦截：启用 2FA 后缺令牌返回 403 step_up_required，带有效令牌放行', async t => {
  const harness = createHarness();
  let clock = 1_760_000_000_000;
  const password = 'step-up-reuse-test-password-123';
  const passwordHash = parsePasswordHash(await hashPassword(password));
  const security = createSecurityRuntime({
    dir: harness.dir,
    password: passwordHash,
    now: () => clock,
    log() {},
  });
  const reuse = createCredentialReuseManager({
    dir: harness.dir,
    now: () => clock,
    providers: {
      crossex: () => ({ apiKey: 'cx-k', apiSecret: 'cx-s', uid: '12345678', revision: 'r1' }),
    },
  });
  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'reuse-stepup-access-token',
    password: passwordHash,
    security: security.bridge,
    moduleHttp: registerModuleHttp([cockpitHttp({
      overview: async () => collectGlobalRiskOverview({}),
      killSwitch: async () => { throw new Error('unused'); },
      killSwitchHistory: () => ({ items: [], storeError: null }),
      credentialReuseView: () => reuse.view(),
      credentialReuseUpdate: raw => reuse.update(raw),
    })]),
    log() {},
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    security.close();
    harness.dispose();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const origin = `http://127.0.0.1:${addr.port}`;

  const loginRes = await fetch(`${origin}/login?token=reuse-stepup-access-token`, { redirect: 'manual' });
  const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
  const postJson = (path: string, body: unknown, extraHeaders: Record<string, string> = {}) =>
    fetch(`${origin}${path}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1', ...extraHeaders },
      body: JSON.stringify(body),
    });

  // 启用 2FA
  const setup = await (await postJson('/api/security/totp/setup', {})).json() as { secretBase32: string };
  const confirm = await postJson('/api/security/totp/confirm', { code: generateTotp(setup.secretBase32, clock) });
  assert.equal(confirm.status, 200);

  // 未携带 Step-Up 令牌 -> 403 step_up_required
  const blocked = await postJson('/api/credential-reuse', { bindings: { 'overview:gate': 'off' } });
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json() as { code: string }).code, 'step_up_required');

  // 签发会话绑定 Step-Up 令牌并重试 -> 200
  clock += 30_000;
  const stepUp = await (await postJson('/api/security/step-up', { code: generateTotp(setup.secretBase32, clock) })).json() as { token: string };
  const allowed = await postJson('/api/credential-reuse', { bindings: { 'overview:gate': 'off' } }, { [STEP_UP_HEADER]: stepUp.token });
  assert.equal(allowed.status, 200);
});

test('P0-1 全局急停 CrossEx：扩展 hasInFlight 全覆盖，并抢占中止在途 balance/leverage/resume-hedge 命令', async t => {
  // 1. 静态状态矩阵：即使无 running/paused 计划，只要存在 commanding/iocId/pendingConflict/iocConflict/pendingLeverage/job.pending/job.ioc，均须 fail-closed 返回 unknown
  const baseIdle = {
    ledgerBlocked: false,
    working: false,
    commanding: false,
    inBatch: false,
    pendingId: null,
    iocId: null,
    pendingConflict: false,
    iocConflict: false,
    pendingLeverage: null,
    job: { id: 'cx-rev', status: 'review', pending: null, ioc: null },
  };
  const inFlightCases: Array<[string, Record<string, unknown>]> = [
    ['commanding', { commanding: true }],
    ['iocId', { iocId: 'ioc-99' }],
    ['pendingConflict', { pendingConflict: true }],
    ['iocConflict', { iocConflict: true }],
    ['pendingLeverage', { pendingLeverage: { venue: 'BINANCE', target: '10', requestedAt: 1, requestId: 'lev-1' } }],
    ['job.pending', { job: { id: 'cx-rev', status: 'review', pending: { text: 'koru-f-1' }, ioc: null } }],
    ['job.ioc', { job: { id: 'cx-rev', status: 'review', pending: null, ioc: { text: 'koru-i-1' } } }],
  ];
  for (const [label, patch] of inFlightCases) {
    const tmp = makeTempDir();
    let preemptCalls = 0;
    const rt = openCockpit({
      dir: tmp.dir,
      log() {},
      crossEx: () => ({
        readonlyState: () => ({ ...baseIdle, ...patch }),
        command: async () => { throw new Error('should not issue stop when job is review'); },
        preemptInFlight: () => { preemptCalls++; return { preempted: Boolean(patch.commanding), commanding: Boolean(patch.commanding), working: false }; },
      }),
    });
    try {
      const res = await rt.views.killSwitch({
        confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
        requestId: `cx-inflight-${label}`,
        modules: ['crossex'],
      }, 'sess-p01');
      assert.equal(preemptCalls, 1, `${label}: 必须先触发 preemptInFlight`);
      assert.equal(res.allConfirmedStopped, false, `${label}: 不得标为已确认停止`);
      assert.equal(res.modules[0]?.status, 'unknown', `${label}: 必须返回 unknown 而非 idle`);
    } finally {
      rt.close();
      tmp.cleanup();
    }
  }

  // 2. 真实 openCrossEx 接线：在途 leverage / balance / resume-hedge 正在 await 交易所读取期间触发急停 -> 返回 unknown 且被抢占中止零派发
  const makeGate = () => {
    let release!: () => void;
    const ready = new Promise<void>(r => { release = r; });
    return { ready, release };
  };
  const tmp = makeTempDir();
  const cxDir = join(tmp.dir, 'crossex');
  mkdirSync(cxDir, { recursive: true });
  let nowMs = 1_760_000_000_000;
  const positions = { GATE: '0', BINANCE: '0', OKX: '0' };
  let accountGate: ReturnType<typeof makeGate> | null = null;
  let accountEntered: ReturnType<typeof makeGate> | null = null;
  let placeCalls = 0;
  let setLeverageCalls = 0;
  let failHedge = false;
  const quote = (venue: 'GATE' | 'BINANCE' | 'OKX') => {
    const bid = venue === 'GATE' ? '9.99' : '10.05';
    const ask = venue === 'GATE' ? '10.00' : '10.06';
    return {
      venue, at: nowMs, bid, ask, bids: [[bid, '10000'] as [string, string]], asks: [[ask, '10000'] as [string, string]],
      mark: '10', markAt: nowMs, capacity: null, capacityAt: nowMs, capacityError: null,
      funding: '0', nextFunding: nowMs + 90_000, ruleAt: nowMs, error: null,
      rule: {
        min: '0.1', minNotional: '5', step: '0.1', maxLimit: '50000', maxMarket: '1000', tick: '0.001',
        defaultLeverage: '5', tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }],
        supportRpi: true,
      },
    };
  };
  const orders: Array<Record<string, unknown>> = [];
  const crossEx = openCrossEx({
    dir: cxDir,
    assertWriter: () => {},
    now: () => nowMs,
    pause: async ms => { nowMs += ms; },
    market: {
      async read(short) { return { gate: quote('GATE'), short: quote(short) }; },
      async readQuote(venue) { return quote(venue as 'GATE' | 'BINANCE' | 'OKX'); },
    },
    holdLocks: async () => ({ release: () => {} }),
    clientFactory: (_creds, _fetch, guard) => ({
      async account(_watch, _expected, options) {
        if (accountEntered) accountEntered.release();
        if (accountGate) await accountGate.ready;
        const account = {
          uid: '42', at: nowMs, positions: { ...positions }, openOrders: [],
          leverage: { GATE: '5', BINANCE: '5', OKX: '5' }, risks: {},
          available: '10000', equity: '10000', initialMargin: '0', maintenanceMargin: '0',
          initialRate: '0', maintenanceRate: '0', openBlocked: null, positionVersion: 'pv-1',
        };
        return options?.requireComplete && Object.values(account.positions).some(qty => qty !== '0')
          ? withPositionEvidence(account) : account;
      },
      async history() { return { orders: orders as never[], trades: [] }; },
      async place(intent) {
        guard?.();
        placeCalls++;
        if (intent.venue !== 'GATE' && failHedge) {
          throw new OrderRejected('交易所拒绝', true);
        }
        const order = {
          ...intent, id: String(orders.length + 1), at: nowMs, terminal: true, filled: intent.qty,
          average: intent.price, status: 'FILLED',
        };
        orders.push(order);
        const iv = intent.venue as 'GATE' | 'BINANCE' | 'OKX';
        positions[iv] = String(Number(positions[iv]) + Number(intent.qty) * (intent.side === 'BUY' ? 1 : -1));
        return order.id;
      },
      async lookup(intent) { return (orders.find(o => o.text === intent.text) ?? null) as never; },
      async proveMissing() {},
      async setLeverage(venue, lev) {
        guard?.();
        setLeverageCalls++;
        void venue;
        void lev;
      },
    }),
  });
  const cockpit = openCockpit({
    dir: tmp.dir,
    log() {},
    crossEx: () => crossEx,
  });
  t.after(() => { cockpit.close(); crossEx.close(); tmp.cleanup(); });

  const s0 = await crossEx.state('BINANCE', 's1');
  await crossEx.command('setup', {
    requestId: '11111111-1111-4111-8111-111111111111',
    confirm: true,
    bindingVersion: s0.bindingVersion,
    credentials: { key: 'k'.repeat(24), secret: 's'.repeat(40) },
  }, 's1');

  // 2a. 在途 leverage 命令被急停抢占：急停返 unknown，leverage 中止且 setLeverageCalls === 0
  accountEntered = makeGate();
  accountGate = makeGate();
  const levPromise = crossEx.command('leverage', {
    requestId: '22222222-2222-4222-8222-222222222222',
    confirm: true,
    venue: 'BINANCE',
    leverage: '10',
    uid: '42',
    expectedLeverage: '5',
    positionVersion: 'pv-1',
  }, 's1');
  await accountEntered.ready;
  const ksLev = await cockpit.views.killSwitch({
    confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
    requestId: 'ks-crossex-lev-1',
    modules: ['crossex'],
  }, 'sess-ks');
  assert.equal(ksLev.allConfirmedStopped, false);
  assert.equal(ksLev.modules[0]?.status, 'unknown');
  accountGate.release();
  await assert.rejects(levPromise, /服务正在停止，禁止追加委托/);
  assert.equal(setLeverageCalls, 0, '被急停抢占的 leverage 绝不能发单');
  assert.equal(crossEx.readonlyState().pendingLeverage, null);
  accountEntered = null;
  accountGate = null;

  // 2b. 构造残腿 review 状态，测试在途 balance 与 resume-hedge 被急停抢占
  failHedge = true;
  const pv = await crossEx.preview({
    action: 'open', short: 'BINANCE', qty: '10', slice: '10', intervalSec: 5,
    spreadBps: '1', slippageBps: '20', capital: '10000', gateLeverage: '5', shortLeverage: '5', feeBps: '5', dividend: '0',
  }, 's1');
  await crossEx.command('start', {
    requestId: '33333333-3333-4333-8333-333333333333',
    confirm: true,
    previewId: pv.previewId,
  }, 's1');
  await crossEx.tick();
  const revState = crossEx.readonlyState();
  assert.equal(revState.job?.status, 'review');
  assert.equal(revState.job?.pending, null);
  assert.equal(revState.owned.GATE, '10');
  assert.equal(revState.owned.BINANCE, '0');
  const placeBeforePreempt = placeCalls;

  // 2b-1: 在途 balance 命令被急停抢占
  const balPrev = await crossEx.balancePreview({ strategy: 'reduce', slippageBps: '20', short: 'BINANCE' }, 's1');
  accountEntered = makeGate();
  accountGate = makeGate();
  const balPromise = crossEx.command('balance', {
    requestId: '55555555-5555-4555-8555-555555555555',
    confirm: true,
    previewId: balPrev.previewId,
  }, 's1');
  await accountEntered.ready;
  const ksBal = await cockpit.views.killSwitch({
    confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
    requestId: 'ks-crossex-bal-1',
    modules: ['crossex'],
  }, 'sess-ks');
  assert.equal(ksBal.allConfirmedStopped, false);
  assert.equal(ksBal.modules[0]?.status, 'unknown');
  accountGate.release();
  await assert.rejects(balPromise, /服务正在停止，禁止追加委托/);
  assert.equal(placeCalls, placeBeforePreempt, '被急停抢占的 balance 绝不能发单');
  assert.equal(crossEx.readonlyState().job?.pending, null);
  accountEntered = null;
  accountGate = null;

  // 2b-2: 在途 resume-hedge 命令被急停抢占
  const stForResume = await crossEx.state('BINANCE', 's1');
  accountEntered = makeGate();
  accountGate = makeGate();
  const rhPromise = crossEx.command('control', {
    requestId: '66666666-6666-4666-8666-666666666666',
    confirm: true,
    jobId: stForResume.job!.id,
    action: 'resume-hedge',
    uid: '42',
    residualQty: '10',
    revision: stForResume.revision,
  }, 's1');
  await accountEntered.ready;
  const ksRh = await cockpit.views.killSwitch({
    confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
    requestId: 'ks-crossex-rh-1',
    modules: ['crossex'],
  }, 'sess-ks');
  assert.equal(ksRh.allConfirmedStopped, false);
  assert.equal(ksRh.modules[0]?.status, 'unknown');
  accountGate.release();
  await assert.rejects(rhPromise, /服务正在停止，禁止追加委托/);
  assert.equal(crossEx.readonlyState().job?.status, 'review', '被急停抢占的 resume-hedge 绝不能切回 running');
});

test('审计回归[#51 P1-6 & #77 P1-3]：CrossEx 异常/在途/残腿/持仓敞口与 Bybit UTA >200% 保证金率', async () => {
  const now = Date.UTC(2026, 11, 18, 16, 0, 0);

  // 1. CrossEx review/iocConflict/非运行态残腿、完整 pendingCount、err/ledgerBlocked 入 missingSources、owned 入 exposure 且不压制资产账本独立仓
  const ov1 = await collectGlobalRiskOverview({
    now: () => now,
    asset: {
      ledger: async () => ({ imported: false }),
      dailyChanges: async () => ({ days: [] }),
      cachedPositions: async () => ({
        exchanges: [{
          id: 'binance',
          accounts: [{
            configured: true,
            scopes: [{
              status: 'live',
              fetchedAt: new Date(now).toISOString(),
              positions: [
                { symbol: 'KORUUSDT', side: 'long', size: 100, markPrice: 50, notional: 5_000 },
              ],
            }],
          }],
        }],
      }),
    },
    crossExState: () => ({
      configured: true,
      ledgerBlocked: false,
      iocConflict: true,
      working: true,
      inBatch: true,
      commanding: true,
      pendingId: 'p-1',
      iocId: 'ioc-1',
      pendingLeverage: { venue: 'BINANCE', target: '2' },
      job: {
        id: 'cx-review-1',
        status: 'review',
        pending: { clientOrderId: 'koru-m-1' },
        ioc: { clientOrderId: 'koru-i-1' },
        pendingHedge: { id: 'ph-1', price: '50' },
      },
      owned: { GATE: '10', BINANCE: '-4', OKX: '0' },
      market: {
        gate: { venue: 'GATE', bid: '49.9', ask: '50.1', at: now - 1_000 },
        short: { venue: 'BINANCE', bid: '49.8', ask: '50.2', at: now - 1_000 },
      },
    }),
    // #77 P1-3：Bybit UTA accountIMRate=2.05 (205%), accountMMRate=1.80 (180%) 必须无条件乘 100 并标 danger
    options: {
      running: () => true,
      state: () => ({
        schedule: { enabled: false },
        tasks: [],
        health: {
          available: true,
          totalEquityUsd: 10_000,
          availableBalanceUsd: 0,
          initialMarginRate: 2.05,
          maintenanceMarginRate: 1.8,
        },
      }),
    },
  });

  const cxStrat = ov1.strategies.find(s => s.key === 'crossex')!;
  assert.equal(cxStrat.state, 'attention', 'review / iocConflict / 非运行残腿必须升为 attention');
  assert.equal(cxStrat.level, 'danger');
  assert.ok(cxStrat.attentionCount >= 3, `应同时计入 review、iocConflict 与残腿，实际=${cxStrat.attentionCount}`);
  assert.equal(cxStrat.pendingCount, 4, '应补齐 pending/ioc/pendingHedge/pendingLeverage 4 类独立在途计数');

  // CrossEx owned (GATE +10 @ 50 = +500 long, BINANCE -4 @ 50 = -200 short) + 资产账本独立 Binance +5000 long 均应入账
  const koruExp = ov1.risk.symbolExposures.find(s => s.symbol === 'KORU')!;
  assert.ok(koruExp, 'CrossEx owned 仓位必须进入 KORU 敞口');
  assert.equal(koruExp.longNotionalUsd, 5_500, 'Gate CrossEx +500 与独立 Binance +5000 不得互相吞并');
  assert.equal(koruExp.shortNotionalUsd, 200);
  assert.equal(koruExp.netDeltaUsd, 5_300);

  // Bybit UTA > 2.0 必须无条件 * 100
  const bybitMargin = ov1.risk.venueMargins.find(m => m.venue === 'bybit' && m.source === 'options')!;
  assert.ok(bybitMargin);
  assert.equal(bybitMargin.marginUsagePct, 205, 'Bybit UTA >2.0 不得误当已乘百分比报 2.05%');
  assert.equal(bybitMargin.maintMarginRatePct, 180);
  assert.equal(bybitMargin.level, 'danger');

  // 2. CrossEx 有非零 owned 但缺新鲜参考价 + ledgerBlocked -> 两者均进入 missingSources，且仅残腿（无 job）在 ledgerBlocked=false 时标 attention
  const ov2 = await collectGlobalRiskOverview({
    now: () => now,
    crossExState: () => ({
      configured: true,
      ledgerBlocked: true,
      working: true,
      job: null,
      owned: { GATE: '5', BINANCE: '0', OKX: '0' },
      market: { at: now - 300_000, venues: { GATE: { bid: '50', ask: '50' } } },
    }),
  });
  const cx2 = ov2.strategies.find(s => s.key === 'crossex')!;
  assert.equal(cx2.state, 'error', 'ledgerBlocked 必须标 error');
  assert.equal(cx2.attentionCount, 1, '非运行态单边 owned 残腿必须计入 attentionCount');
  assert.equal(cx2.pendingCount, 1, 'working=true 必须计入 pendingCount');
  assert.ok(ov2.risk.dataQuality.missingSources.includes('CrossEx 跨所全仓'));
  assert.ok(ov2.risk.dataQuality.missingSources.includes('CrossEx 持仓参考价'));

  // 3. CrossEx 读取抛错（err）-> state='error' 且进入 missingSources
  const ov3 = await collectGlobalRiskOverview({
    now: () => now,
    crossExState: () => { throw new Error('sqlite corrupt'); },
  });
  assert.equal(ov3.strategies.find(s => s.key === 'crossex')?.state, 'error');
  assert.ok(ov3.risk.dataQuality.missingSources.includes('CrossEx 跨所全仓'));

  // 4. Verifier P1-1（L205 共用账户）：整户 positionDetails.notional 不得覆盖策略 owned * unitPx
  const ovL205 = await collectGlobalRiskOverview({
    now: () => now,
    crossExState: () => ({
      configured: true,
      ledgerBlocked: false,
      job: null,
      owned: { GATE: '10', BINANCE: '-10', OKX: '0' },
      account: {
        at: now - 1_000,
        positionDetails: {
          GATE: { qty: '1010', markPrice: '50', notional: '50500' },
          BINANCE: { qty: '-10', notional: '500' }, // 缺 markPrice 时按 notional/|qty| 反推单价 50
        },
      },
    }),
  });
  const l205Koru = ovL205.risk.symbolExposures.find(s => s.symbol === 'KORU')!;
  assert.ok(l205Koru, 'L205 共用账户应仅按 owned 计入 CrossEx 策略敞口');
  assert.equal(l205Koru.longNotionalUsd, 500, '绝不得将整户 $50,500 误算入策略 owned 敞口');
  assert.equal(l205Koru.shortNotionalUsd, 500);
  assert.equal(l205Koru.netDeltaUsd, 0);
  assert.equal(l205Koru.level, 'normal');

  // 5. Verifier P1-2：真实 HubPositions.Position 使用 quantity 字段（无 size/qty）且缺 markPrice 时须正常反推参考价
  const ovPosQty = await collectGlobalRiskOverview({
    now: () => now,
    asset: {
      ledger: async () => ({ imported: false }),
      dailyChanges: async () => ({ days: [] }),
      cachedPositions: async () => ({
        exchanges: [{
          id: 'binance',
          accounts: [{
            configured: true,
            scopes: [{
              status: 'live',
              fetchedAt: new Date(now).toISOString(),
              positions: [
                { symbol: 'KORUUSDT', side: 'long', quantity: '100', markPrice: null, notional: '5000' },
              ],
            }],
          }],
        }],
      }),
    },
    crossExState: () => ({
      configured: true,
      ledgerBlocked: false,
      job: null,
      owned: { GATE: '10', BINANCE: '-10', OKX: '0' },
      market: { gate: { venue: 'GATE', mark: '50', markAt: now } },
    }),
  });
  const qtyKoru = ovPosQty.risk.symbolExposures.find(s => s.symbol === 'KORU')!;
  assert.ok(qtyKoru, '真实 Position.quantity 字段须成功反推参考单价 $50');
  assert.equal(qtyKoru.longNotionalUsd, 5_500);
  assert.equal(qtyKoru.shortNotionalUsd, 500);
  assert.equal(ovPosQty.risk.dataQuality.missingSources.includes('CrossEx 持仓参考价'), false);
});

test('P0-1 全局急停：真实 stateView() 嵌套 kyber.activeOrders 识别与去重、停机后残留实盘买单绝不报 allConfirmedStopped', async t => {
  const tmp = makeTempDir();
  let cancelCalls = 0;
  let execStatus: 'stopped' | 'running' | 'halted' = 'stopped';
  let topMode: 'live' | 'observe' = 'live';
  let kyberNestedAfter: unknown[] = [{ orderHash: '0xkyber-live-1', mode: 'live', status: 'open' }];
  let kyberTopAfter: unknown[] = [];

  const runtime = openCockpit({
    dir: tmp.dir,
    log() {},
    apyx: {
      view: () => ({}),
      exec: {
        stateView: () => ({
          status: cancelCalls > 0 ? 'halted' : execStatus,
          mode: topMode,
          activeOrders: [],
          // Real production stateView() nests Kyber orders under kyber.activeOrders (no top-level activeKyberOrders).
          kyber: {
            activeOrders: cancelCalls > 0
              ? kyberNestedAfter
              : [{ orderHash: '0xkyber-live-1', mode: 'live', status: 'open' }],
          },
          ...(kyberTopAfter.length > 0 ? { activeKyberOrders: kyberTopAfter } : {}),
        }),
        emergencyCancel: async () => { cancelCalls += 1; return { ok: true }; },
      },
    },
  });
  t.after(() => { runtime.close(); tmp.cleanup(); });

  // Scenario A & B: stopped engine with nested live Kyber order MUST invoke emergencyCancel,
  // and if the live Kyber order remains after emergencyCancel, MUST fail-closed (allConfirmedStopped=false).
  const r1 = await runtime.views.killSwitch({
    confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
    requestId: 'p01-kyber-nested-stuck-01',
    modules: ['apyx-exec'],
  }, 'sess-p01');
  assert.equal(cancelCalls, 1, '即使引擎为 stopped，嵌套 kyber.activeOrders 有实盘买单也必须触发 emergencyCancel');
  assert.equal(r1.allConfirmedStopped, false, '实盘 Kyber 买单未撤清绝不得报 allConfirmedStopped=true');
  assert.equal(r1.modules[0]?.status, 'failed');
  assert.match(r1.modules[0]?.error ?? '', /remaining_kyber=1/);
  assert.match(r1.modules[0]?.error ?? '', /remaining_live_kyber=1/);

  // Scenario C: observe top-level mode with a leftover live Kyber order in kyber.activeOrders still fails closed.
  cancelCalls = 0;
  execStatus = 'running';
  topMode = 'observe';
  kyberNestedAfter = [{ orderHash: '0xkyber-live-leftover', mode: 'live', status: 'canceling' }];
  const r2 = await runtime.views.killSwitch({
    confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
    requestId: 'p01-kyber-observe-live-leftover-02',
    modules: ['apyx-exec'],
  }, 'sess-p01');
  assert.equal(cancelCalls, 1);
  assert.equal(r2.allConfirmedStopped, false);
  assert.equal(r2.modules[0]?.status, 'failed');
  assert.match(r2.modules[0]?.error ?? '', /remaining_live_kyber=1/);

  // Scenario D: duplicate orderHash in both kyber.activeOrders and activeKyberOrders is deduplicated and clears cleanly.
  const tmp2 = makeTempDir();
  let dupCancels = 0;
  const dupRuntime = openCockpit({
    dir: tmp2.dir,
    log() {},
    apyx: {
      view: () => ({}),
      exec: {
        stateView: () => ({
          status: dupCancels > 0 ? 'halted' : 'stopped',
          mode: 'live',
          activeOrders: [],
          activeKyberOrders: dupCancels > 0 ? [] : [{ orderHash: '0xdup-hash', mode: 'live', status: 'open' }],
          kyber: { activeOrders: dupCancels > 0 ? [] : [{ orderHash: '0xdup-hash', mode: 'live', status: 'open' }] },
        }),
        emergencyCancel: async () => { dupCancels += 1; return { ok: true }; },
      },
    },
  });
  t.after(() => { dupRuntime.close(); tmp2.cleanup(); });

  const r3 = await dupRuntime.views.killSwitch({
    confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
    requestId: 'p01-kyber-dedup-clear-03',
    modules: ['apyx-exec'],
  }, 'sess-p01');
  assert.equal(dupCancels, 1);
  assert.equal(r3.allConfirmedStopped, true);
  assert.equal(r3.modules[0]?.status, 'cancelled');
  assert.equal(r3.modules[0]?.cancelledCount, 1, '双处同 orderHash 应去重记 1 笔');
});

test('P2-1 全局急停：DEX IPC 急停同步中止活动中的实盘 order-bench 测速会话，失败/应答丢失均 fail-closed', async t => {
  const tmp = makeTempDir();
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  let benchMode: 'ok' | 'stop_500' | 'stop_unknown' | 'get_503' = 'ok';
  let benchStopped = false;
  const runtime = openCockpit({
    dir: tmp.dir,
    log() {},
    dexForward: {
      page: async req => {
        calls.push({ method: req.method, path: req.path, ...(req.body !== undefined ? { body: req.body } : {}) });
        if (req.method === 'GET' && req.path === 'report-summary') {
          return { status: 200, body: { live: null, scalp: null, arb: { config: { enabled: false }, liveOn: false } } };
        }
        if (req.method === 'GET' && req.path === 'maker') {
          return { status: 200, body: { sessionId: 'mk-idle', mode: 'paper', config: { on: false } } };
        }
        if (req.method === 'GET' && req.path === 'order-bench') {
          if (benchMode === 'get_503') return { status: 503, body: { code: 'unavailable' } };
          if (benchMode === 'ok' && benchStopped) {
            return { status: 200, body: { active: null, pending: [], history: [{ id: 'bench-run-42', status: 'stopped' }] } };
          }
          return { status: 200, body: { active: { id: 'bench-run-42', status: 'running' }, pending: [] } };
        }
        if (req.method === 'POST' && req.path === 'order-bench/stop') {
          if (benchMode === 'stop_500') return { status: 500, body: { code: 'internal' } };
          if (benchMode === 'stop_unknown') throw new DexOutcomeUnknown('order-bench stop lost');
          benchStopped = true;
          return { status: 200, body: { active: { id: 'bench-run-42', status: 'running' }, pending: [] } };
        }
        return { status: 200, body: { ok: true } };
      },
    },
  });
  t.after(() => { runtime.close(); tmp.cleanup(); });

  const rOk = await runtime.views.killSwitch({
    confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
    requestId: 'p21-order-bench-stop-01',
    modules: ['dex'],
  }, 'sess-bench');
  assert.equal(rOk.allConfirmedStopped, true);
  assert.equal(rOk.modules[0]?.status, 'cancelled');
  assert.equal(rOk.modules[0]?.cancelledCount, 1);
  const stopCall = calls.find(c => c.method === 'POST' && c.path === 'order-bench/stop');
  assert.deepEqual(stopCall?.body, { runId: 'bench-run-42' });

  benchMode = 'stop_500';
  const rFail = await runtime.views.killSwitch({
    confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
    requestId: 'p21-order-bench-fail-02',
    modules: ['dex'],
  }, 'sess-bench');
  assert.equal(rFail.allConfirmedStopped, false);
  assert.equal(rFail.modules[0]?.status, 'failed');
  assert.match(rFail.modules[0]?.error ?? '', /order-bench\/stop HTTP 500/);

  benchMode = 'stop_unknown';
  const rUnknown = await runtime.views.killSwitch({
    confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
    requestId: 'p21-order-bench-unknown-03',
    modules: ['dex'],
  }, 'sess-bench');
  assert.equal(rUnknown.allConfirmedStopped, false);
  assert.equal(rUnknown.modules[0]?.status, 'unknown');

  benchMode = 'get_503';
  const rGet503 = await runtime.views.killSwitch({
    confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE,
    requestId: 'p21-order-bench-get503-04',
    modules: ['dex'],
  }, 'sess-bench');
  assert.equal(rGet503.allConfirmedStopped, false);
  assert.equal(rGet503.modules[0]?.status, 'failed');
  assert.match(rGet503.modules[0]?.error ?? '', /order-bench HTTP 503/);
});

test('全局风险总览：已人工确认的历史 attention 任务不计入待人工，未确认/仍持锁/策略未决均保守计入', async () => {
  const now = Date.UTC(2026, 11, 20, 16, 0, 0);
  const ackedJob = { status: 'attention', acknowledgedAt: now - 60_000, locked: false, strategyPending: false };

  // 1. 原生跨所、原油、海力士、金油仅含已确认历史 attention 任务与手动仓位 -> 全部归零且全平台水位 normal
  const clean = await collectGlobalRiskOverview({
    now: () => now,
    oilState: () => ({ jobs: [ackedJob] }),
    oilRules: () => ({ available: true, rules: [] }),
    hynixState: () => ({ jobs: [ackedJob], balance: { venues: [] } }),
    goldoilState: () => ({ jobs: [ackedJob] }),
    nativeState: () => ({
      rules: [{ id: 'r-ended', phase: 'ended' }],
      jobs: [ackedJob, { status: 'completed' }, { status: 'failed' }],
      portfolio: {
        summary: { complete: true, balanceComplete: true },
        pairs: [],
        unmatched: [
          { symbol: 'BTC', venue: 'binance', side: 'short', notional: 46_000, manual: true },
          { symbol: 'CAP', venue: 'binance', side: 'short', notional: 1_800, manual: true },
        ],
        accounts: [],
      },
    }),
  });
  for (const key of ['oil', 'hynix', 'goldoil', 'native-spread'] as const) {
    const strat = clean.strategies.find(s => s.key === key);
    assert.ok(strat, `应包含 ${key}`);
    assert.equal(strat.attentionCount, 0, `${key} 已确认的 attention 任务不得计入待人工`);
    assert.equal(strat.state, 'idle', `${key} 应为 idle`);
    assert.equal(strat.level, 'normal', `${key} 应为 normal`);
  }
  const cleanNative = clean.strategies.find(s => s.key === 'native-spread')!;
  assert.equal(cleanNative.summary, '活跃规则 0，配对持仓 0，未配对/待核 0，手动仓位 2（不计入待核）');
  assert.equal(clean.overallLevel, 'normal');

  // 2. 保守口径：缺字段、非布尔/零/NaN 时间戳、仍持锁 locked=true 或 strategyPending=true 均 fail-closed 计入待人工；摘要列出单腿/规则/任务明细
  const pending = await collectGlobalRiskOverview({
    now: () => now,
    oilState: () => ({
      jobs: [
        { status: 'attention', acknowledgedAt: now - 10_000, locked: true, strategyPending: false },
        { status: 'attention', acknowledgedAt: now - 10_000, locked: false, strategyPending: true },
        { status: 'attention', acknowledgedAt: 0, locked: false, strategyPending: false },
        { status: 'attention', acknowledgedAt: Number.NaN, locked: false, strategyPending: false },
        { status: 'attention', acknowledgedAt: now - 10_000 },
        { status: 'attention', acknowledgedAt: now - 10_000, locked: 1, strategyPending: 0 },
        { status: 'attention', acknowledgedAt: now - 10_000, locked: 0, strategyPending: 1 },
        { status: 'attention' },
      ],
    }),
    oilRules: () => ({ available: true, rules: [] }),
    nativeState: () => ({
      rules: [{ id: 'r-rev', phase: 'review' }],
      jobs: [
        ackedJob,
        { status: 'attention', acknowledgedAt: null, locked: true, strategyPending: false },
      ],
      portfolio: {
        summary: { complete: true, balanceComplete: true },
        pairs: [],
        unmatched: [
          { symbol: 'ETH', venue: 'gate', side: 'long', notional: 1_000, manual: false },
          { symbol: 'BTC', venue: 'binance', side: 'short', notional: 46_000, manual: true },
        ],
        accounts: [],
      },
    }),
  });
  const pendingOil = pending.strategies.find(s => s.key === 'oil')!;
  assert.equal(pendingOil.attentionCount, 8, '持锁/策略未决/零或 NaN 时间戳/缺布尔字段/原始数字标志的 attention 均须 fail-closed 计入');
  assert.equal(pendingOil.state, 'attention');
  const pendingNative = pending.strategies.find(s => s.key === 'native-spread')!;
  assert.equal(pendingNative.attentionCount, 3, '应计入 1 条未配对单腿 + 1 条待核规则 + 1 笔未确认任务，排除已确认任务与手动仓位');
  assert.equal(pendingNative.summary, '活跃规则 1，配对持仓 0，未配对/待核 3（单腿 1、规则 1、任务 1），手动仓位 1（不计入待核）');
  assert.equal(pendingNative.state, 'attention');
  assert.equal(pendingNative.level, 'danger');
});

test('P0-2: 全局风险总览纳入 DEX M2 maker 实盘、double-maker 与 orderBench 未决探针，且观察盘严格隔离零敞口', async () => {
  const now = Date.UTC(2026, 11, 27, 12, 0, 0);

  // 1) M1 observe 观察盘开启并持模拟仓 -> 不计入实盘开启，也不计入符号风险敞口
  const observeOnly = await collectGlobalRiskOverview({
    now: () => now,
    dexRead: async () => ({
      live: { settings: { on: false }, halt: null, positions: [] },
      scalp: null,
      arb: { config: { enabled: false }, liveOn: false, liveHalt: null },
      maker: {
        mode: 'observe',
        on: true,
        liveActive: false,
        halt: null,
        dbPaused: false,
        activeOrderCount: 3,
        pendingReconcileCount: 0,
        attentionCount: 0,
        adlUnresolvedCount: 0,
        positionCount: 0,
        positions: [],
      },
      doubleMaker: { config: { enabled: false }, activeOrderCount: 0, pendingCount: 0, attentionCount: 0, positionCount: 0, positions: [] },
      orderBench: { activeRunId: null, pendingCount: 0, storageError: null },
    }),
  });
  const dexObserve = observeOnly.strategies.find(s => s.key === 'dex')!;
  assert.equal(dexObserve.state, 'idle');
  assert.equal(observeOnly.risk.symbolExposures.length, 0);

  // 2) M2 maker 实盘残腿 + double-maker 单腿敞口 + orderBench 未决探针 -> 精确聚合敞口、attentionCount 与 pendingCount
  const liveOverview = await collectGlobalRiskOverview({
    now: () => now,
    dexRead: async () => ({
      live: { settings: { on: false }, halt: null, positions: [] },
      scalp: null,
      arb: { config: { enabled: false }, liveOn: false, liveHalt: null },
      maker: {
        mode: 'live',
        on: true,
        liveActive: true,
        halt: null,
        dbPaused: false,
        activeOrderCount: 1,
        pendingReconcileCount: 1,
        attentionCount: 1,
        adlUnresolvedCount: 0,
        positionCount: 1,
        positions: [{
          id: 'mk-pos-1',
          pairKey: 'lighter:NVDA|entropy:NVDA',
          symbol: 'NVDA',
          side: 'buy',
          slowVenue: 'entropy',
          slowSymbol: 'NVDA',
          hedgeVenue: 'lighter',
          hedgeSymbol: 'NVDA',
          qty: 10,
          hedgedQty: 6,
          entryPriceE: 200,
          entryPriceL: 200,
          notionalUsd: 2_000,
          attention: true,
        }],
      },
      doubleMaker: {
        config: { enabled: true },
        activeOrderCount: 2,
        pendingCount: 1,
        attentionCount: 1,
        positionCount: 1,
        positions: [{
          pairKey: 'xyz:GOLD|lighter:GOLD',
          symbol: 'GOLD',
          hlVenue: 'xyz',
          lighterVenue: 'lighter',
          hlQty: 2,
          lighterQty: -1,
          hlNotionalUsd: 6_000,
          lighterNotionalUsd: 3_000,
          phase: 'passive_rebalance',
          unhedged: true,
        }],
      },
      orderBench: { activeRunId: null, pendingCount: 2, storageError: null },
    }),
  });
  const dexLive = liveOverview.strategies.find(s => s.key === 'dex')!;
  assert.equal(dexLive.state, 'attention');
  assert.equal(dexLive.level, 'danger');
  assert.equal(dexLive.attentionCount, 2);
  assert.equal(dexLive.pendingCount, 4);
  const nvdaExp = liveOverview.risk.symbolExposures.find(s => s.symbol === 'NVDA')!;
  assert.equal(nvdaExp.longNotionalUsd, 2_000);
  assert.equal(nvdaExp.shortNotionalUsd, 1_200);
  assert.equal(nvdaExp.netDeltaUsd, 800);
  const goldExp = liveOverview.risk.symbolExposures.find(s => s.symbol === 'GOLD')!;
  assert.equal(goldExp.longNotionalUsd, 6_000);
  assert.equal(goldExp.shortNotionalUsd, 3_000);
  assert.equal(goldExp.netDeltaUsd, 3_000);
});

test('Quant P1-10: Bybit inverse 反向合约按 USD 名义额精确折算（BTCUSD +$100k / XRPUSD -$60k -> 净 +$40k、总 $160k），无法折算时执行 markMissing (L228)', async () => {
  const now = Date.UTC(2026, 11, 27, 12, 0, 0);
  const fetchedAt = new Date(now).toISOString();
  const invOverview = await collectGlobalRiskOverview({
    now: () => now,
    asset: {
      ledger: async () => null,
      dailyChanges: async () => null,
      cachedPositions: async () => ({
        exchanges: [{
          id: 'bybit',
          accounts: [{
            id: 'bybit-inv-1',
            configured: true,
            scopes: [{
              id: 'inverse',
              status: 'live',
              fetchedAt,
              positions: [
                {
                  symbol: 'BTCUSD',
                  side: 'long',
                  quantity: '100000',
                  quantityUnit: 'USD',
                  contractSize: '1',
                  notional: '1',
                  notionalCurrency: 'BTC',
                  markPrice: '100000',
                  priceCurrency: 'USD',
                },
                {
                  symbol: 'XRPUSD',
                  side: 'short',
                  quantity: '60000',
                  quantityUnit: 'USD',
                  contractSize: '1',
                  notional: '120000',
                  notionalCurrency: 'XRP',
                  markPrice: '0.5',
                  priceCurrency: 'USD',
                },
              ],
            }],
          }],
        }],
      }),
    },
  });

  const btc = invOverview.risk.symbolExposures.find(s => s.symbol === 'BTC')!;
  assert.ok(btc, 'BTCUSD 应归一为 BTC 敞口桶');
  assert.equal(btc.longNotionalUsd, 100_000);
  assert.equal(btc.netDeltaUsd, 100_000);
  assert.equal(btc.level, 'danger');

  const xrp = invOverview.risk.symbolExposures.find(s => s.symbol === 'XRP')!;
  assert.ok(xrp, 'XRPUSD 应归一为 XRP 敞口桶');
  assert.equal(xrp.shortNotionalUsd, 60_000);
  assert.equal(xrp.netDeltaUsd, -60_000);
  assert.equal(xrp.level, 'warn');

  assert.equal(invOverview.risk.totalGrossNotionalUsd, 160_000);
  assert.equal(invOverview.risk.totalNetDeltaUsd, 40_000);

  // 无法折算 USD 的异币种持仓（无 USD quantityUnit 且缺 USD markPrice）：不得当 USD 数值入账，必须调用 markMissing 置 partial/warn 并记入 missingSources
  const unconvertiblePayload = {
    exchanges: [{
      id: 'okx',
      accounts: [{
        id: 'ext-coin-1',
        configured: true,
        scopes: [{
          id: 'SWAP',
          status: 'live',
          fetchedAt,
          positions: [{
            symbol: 'SOL-BTC-SWAP',
            side: 'short',
            quantity: '10',
            quantityUnit: 'SOL',
            notional: '0.02',
            notionalCurrency: 'BTC',
            markPrice: '0.002',
            priceCurrency: 'BTC',
          }],
        }],
      }],
    }],
  };
  const unconvertible = await collectGlobalRiskOverview({
    now: () => now,
    asset: {
      ledger: async () => null,
      dailyChanges: async () => null,
      cachedPositions: async () => unconvertiblePayload,
    },
  });
  assert.equal(unconvertible.risk.symbolExposures.find(s => s.symbol === 'SOL'), undefined, '无法折算的异币种持仓不得把币本位 0.02 伪造成 USD 入账');
  assert.ok(unconvertible.risk.dataQuality.missingSources.includes('资产非美元持仓折算价'), '无法折算的异币种持仓必须诚实记入 missingSources');

  // 同时配一笔已知 SOL 多腿使 SOL 桶存在，检验 markMissing(SOL) 将 partial 置 true、hedgeRatioPct 置 null 且 level 至少 warn（L228）
  const withKnownSol = await collectGlobalRiskOverview({
    now: () => now,
    nativeState: () => ({
      rules: [],
      jobs: [],
      portfolio: {
        summary: { complete: true, balanceComplete: true },
        pairs: [],
        unmatched: [{ symbol: 'SOL', venue: 'binance', side: 'long', notional: 500, manual: true }],
        accounts: [],
      },
    }),
    asset: {
      ledger: async () => null,
      dailyChanges: async () => null,
      cachedPositions: async () => unconvertiblePayload,
    },
  });
  const solBucket = withKnownSol.risk.symbolExposures.find(s => s.symbol === 'SOL')!;
  assert.equal(solBucket.partial, true);
  assert.equal(solBucket.hedgeRatioPct, null, 'L228: markMissing 后对冲率必须置 null 不伪造完整度');
  assert.equal(solBucket.level, 'warn');
});

test('原生跨所和期权取数失败时不能把缺失敞口标成完整', async () => {
  const fail = () => { throw new Error('读取中断'); };
  for (const [nativeState, state] of [
    [fail, fail],
    [() => ({ error: '快照读取失败' }), () => ({ reconciliation: { error: '对账失败' } })],
  ] as const) {
    const { risk, strategies } = await collectGlobalRiskOverview({ nativeState, options: { running: () => true, state } });
    assert.equal(risk.dataQuality.partial, true);
    assert.ok(risk.dataQuality.missingSources.includes('原生跨所持仓'));
    assert.ok(risk.dataQuality.missingSources.includes('期权持仓'));
    assert.ok(['native-spread', 'options'].every(key => strategies.some(s => s.key === key && s.state === 'error')));
  }
});
