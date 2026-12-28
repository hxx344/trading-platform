import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { accountKey, ContractError, type AccountBinding } from '../src/contracts.ts';
import { createExDivAccounts } from '../src/exdiv-arb/accounts.ts';
import { createExDivEngine, type ExDivBinanceAdapter } from '../src/exdiv-arb/executor.ts';
import { createHlXyzClient } from '../src/exdiv-arb/hl-xyz-client.ts';
import { createExDivMarketFeed } from '../src/exdiv-arb/market-feed.ts';
import { openExDivStore } from '../src/exdiv-arb/store.ts';
import type { ExDivJob, ExDivPosition } from '../src/exdiv-arb/types.ts';
import { createVenueAccountStore } from '../src/live/venue-account-store.ts';
import { createNativeAdlGuard } from '../src/native-spread/adl-guard.ts';
import { activeConfig, type ServiceConfig } from '../src/service/config.ts';
import { domainRequest, openDomainRequestJournal, preflightRefusal } from '../src/service/domain-request-journal.ts';
import { openExDivArb } from '../src/service/exdiv-arb.ts';
import { wireL205Arbiter } from '../src/service/l205-wiring.ts';
import { readLocalBinanceL205, readLocalVenueL205 } from '../src/service/local-l205.ts';
import { SIM_ACCOUNTS } from '../src/simulation.ts';
import { bindAccounts, createHarness, SESSION } from './harness.ts';

function makeNoopWiringSources(overrides: Partial<Parameters<typeof wireL205Arbiter>[0]> = {}): Parameters<typeof wireL205Arbiter>[0] {
  return {
    executorDb: () => undefined,
    oil: () => undefined,
    oilRules: () => undefined,
    oilBinanceBinding: () => undefined,
    apyx: () => undefined,
    exdivArb: () => undefined,
    crossEx: () => undefined,
    options: () => undefined,
    fundingbook: () => undefined,
    ...overrides,
  };
}

test('P2-1 domain-request-journal：前置 502/503 未派发异常清理 accepted=NULL 占位行，markDispatched 后保留防双发', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const journal = openDomainRequestJournal(db);
    const req = domainRequest('aaaaaaaa-1111-4111-8111-111111111111', 'sess-1')!;
    const refusal = (err: unknown) => (err instanceof ContractError ? preflightRefusal(err.status, err.code, err.message) : undefined);

    // 1. 发网及 record 前抛 503（如 l205_store_unavailable）：不写 refusal 且自动清除 NULL 占位行，允许同 requestId 重试
    await assert.rejects(
      journal.run(req, 'task-start', { qty: '1' }, async () => {
        throw new ContractError(503, 'l205_store_unavailable', 'L205 暂不可用');
      }, { refusal }),
      (err: unknown) => err instanceof ContractError && err.status === 503,
    );
    assert.equal(journal.has(req.requestId), false, '未派发前置 503 后必须清除占位行避免 requestId 死锁');

    // 同 requestId 在依赖恢复后重试应正常成功落回执
    const ok = await journal.run(req, 'task-start', { qty: '1' }, async editor => {
      editor?.record({ kind: 'options-task', id: 'task-1' }, { id: 'task-1', ok: true }, 1_000);
      return { id: 'task-1', ok: true };
    }, { refusal });
    assert.deepEqual(ok, { id: 'task-1', ok: true });
    assert.equal(journal.status('task-start', req.requestId, 'sess-1').state, 'accepted');

    // 2. 一旦调用 markDispatched() 后抛 502，必须保留 NULL 未决行，后续同号重试返 409 trade_request_pending 严禁重发
    const reqDispatched = domainRequest('bbbbbbbb-2222-4222-8222-222222222222', 'sess-1')!;
    await assert.rejects(
      journal.run(reqDispatched, 'deploy', { nonce: 1 }, async editor => {
        editor?.markDispatched?.();
        throw new ContractError(502, 'rpc_timeout', '已广播但回执超时');
      }, { refusal }),
      (err: unknown) => err instanceof ContractError && err.status === 502,
    );
    assert.equal(journal.has(reqDispatched.requestId), true);
    await assert.rejects(
      journal.run(reqDispatched, 'deploy', { nonce: 1 }, async () => ({ unexpected: true }), { refusal }),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'trade_request_pending',
    );
  } finally {
    db.close();
  }
});

test('P2-2 local-l205：同所异 UID 锁与规则互不误锁，保留非 USDT / HIP-3 标的并对畸形锁 fail-closed', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE locks (resource TEXT PRIMARY KEY, job_id TEXT NOT NULL);
      CREATE TABLE native_spread_rules (id TEXT PRIMARY KEY, json TEXT NOT NULL, ended INTEGER NOT NULL);
    `);
    const selfBn = 'binance:mainnet:UID_SELF';
    const otherBn = 'binance:mainnet:UID_OTHER';

    // 异 UID 持有 BTCUSDT 锁与活动规则，本 UID 持有 ETHUSDC 锁与 SOLUSDT 规则
    db.prepare('INSERT INTO locks (resource, job_id) VALUES (?, ?)').run(`${otherBn}:BTCUSDT`, 'j-other');
    db.prepare('INSERT INTO locks (resource, job_id) VALUES (?, ?)').run(`${selfBn}:ETHUSDC`, 'j-self');
    db.prepare('INSERT INTO native_spread_rules (id, json, ended) VALUES (?, ?, 0)').run('r-other', JSON.stringify({
      ticket: { symbol: 'ADAUSDT', longVenue: 'binance', shortVenue: 'gate' },
      principals: [{ accountKey: otherBn }, { accountKey: 'gate:mainnet:7788' }],
    }));
    db.prepare('INSERT INTO native_spread_rules (id, json, ended) VALUES (?, ?, 0)').run('r-self', JSON.stringify({
      ticket: { symbol: 'SOLUSDT', longVenue: 'binance', shortVenue: 'gate' },
      principals: [{ accountKey: selfBn }, { accountKey: 'gate:mainnet:7788' }],
    }));

    const selfBlocked = readLocalBinanceL205(db, selfBn);
    assert.equal(selfBlocked.has('BTCUSDT'), false, '异 UID 合约锁不得误锁当前账户');
    assert.equal(selfBlocked.has('ADAUSDT'), false, '异 UID 活动规则不得误锁当前账户');
    assert.equal(selfBlocked.has('ETHUSDC'), true, 'ETHUSDC 必须保持原计价币不被篡改为 ETHUSDCUSDT');
    assert.equal(selfBlocked.has('ETHUSDCUSDT'), false);
    assert.equal(selfBlocked.has('SOLUSDT'), true);

    const otherBlocked = readLocalBinanceL205(db, otherBn);
    assert.equal(otherBlocked.has('BTCUSDT'), true);
    assert.equal(otherBlocked.has('ADAUSDT'), true);
    assert.equal(otherBlocked.has('SOLUSDT'), false);

    const gateOther = readLocalVenueL205(db, 'gate:mainnet:9999', 'gate');
    assert.equal(gateOther.size, 0);

    // 畸形锁记录必须 fail-closed 抛错，绝不静默跳过
    db.prepare('INSERT INTO locks (resource, job_id) VALUES (?, ?)').run('malformed_lock_without_colons', 'j-bad');
    assert.throws(() => readLocalBinanceL205(db, selfBn), /fail-closed/);
  } finally {
    db.close();
  }
});

test('P1-1 原生跨所活动规则（ended=0）：拦截无锁期删号与跨 UID/模式换绑，放行同 UID Key 轮换平仓，L205 与 ADL 锁定 principals.accountKey', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-p1-1-native-'));
  const h = createHarness({ nativeSpread: true });
  t.after(() => {
    h.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  bindAccounts(h.ex);
  h.binance.setBook('BTCUSDT', { bid: '98999', ask: '99000' });
  h.bybit.setBook('BTCUSDT', { bid: '100100', ask: '100101' });

  const ticket = {
    symbol: 'BTCUSDT',
    longVenue: 'binance',
    shortVenue: 'bybit',
    action: 'open',
    quantity: '0.01',
    slippageBps: 10,
    automation: { openPercent: '1', closePercent: '0.1', rounds: 1, maxLegUsdt: '1200' },
  } as const;
  const preview = await h.ex.nativePreview(ticket, SESSION);
  const startReq = randomUUID();
  h.ex.startNative({ previewId: preview.id, requestId: startReq, confirmLive: true }, SESSION);

  // 驱动开仓成交进入 holding 阶段，此时开仓任务已完结、locks 表为空，但 native_spread_rules.ended = 0
  await h.ex.tickNative();
  for (let i = 0; i < 6; i++) {
    h.advance(1_000);
    await h.ex.tickJobs();
  }
  await h.ex.tickNative();
  const holdingRule = h.ex.nativeState().rules.find(r => r.id === preview.id);
  assert.equal(holdingRule?.phase, 'holding');
  assert.equal(holdingRule?.held, '0.01');
  const lockCount = (h.store.db.prepare('SELECT COUNT(*) AS n FROM locks').get() as { n: number }).n;
  assert.equal(lockCount, 0, 'holding 阶段合约锁已释放');

  // 1) 无锁期删号、换新 UID、换账户模式均被拦截（409 account_busy / false）
  assert.equal(h.ex.unregisterAccount('binance'), false, '存在活动规则时禁止 unregisterAccount');
  assert.throws(
    () => h.ex.registerAccount({ venue: 'binance', environment: 'simulated', accountId: 'UID_NEW_999', accountMode: 'standard', credentialVersion: 2 }),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_busy',
  );
  assert.throws(
    () => h.ex.registerAccount({ venue: 'binance', environment: 'simulated', accountId: SIM_ACCOUNTS.binance, accountMode: 'portfolio-margin', credentialVersion: 2 }),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_busy',
  );

  // 验证 venue-account-store + beforeChange 同样拦截删号与跨 UID 换绑，放行同 UID Key 轮换
  type TestTarget = { action: 'register'; accountId: string; credentialVersion: number } | { action: 'unregister' };
  let verifiedUid: string = SIM_ACCOUNTS.binance;
  const acctStore = createVenueAccountStore<
    { userId: string; apiKey: string; credentialVersion: number },
    { userId: string; apiKey: string; credentialVersion: number },
    { configured: boolean; uid: string | null; version: number },
    TestTarget,
    { apiKey: string },
    { userId: string }
  >({
    dir,
    venueName: 'BinanceTest',
    fileName: 'bn-test.json',
    maxBytes: 4096,
    saveIntervalMs: 0,
    codes: { rate: 'rate', denied: 'denied', unavailable: 'unavail', changed: 'changed', remove: 'rm' },
    unavailableFallback: '暂不可用',
    storedVersion: () => 1,
    beforeChange: (intent) => {
      if (!intent || intent.action === 'remove') {
        throw new ContractError(409, 'account_busy', '活动规则占用禁止删号');
      }
      if (intent.target && intent.target.action === 'register' && intent.target.accountId !== SIM_ACCOUNTS.binance) {
        throw new ContractError(409, 'account_busy', '活动规则占用禁止换 UID');
      }
    },
    parseSaved: raw => JSON.parse(raw) as { userId: string; apiKey: string; credentialVersion: number },
    serialize: s => JSON.stringify(s),
    isSameCredentials: (a, b) => a.apiKey === b.apiKey && a.userId === b.userId,
    toTarget: s => s ? { action: 'register' as const, accountId: s.userId, credentialVersion: s.credentialVersion } : { action: 'unregister' as const },
    toCredentials: s => s,
    buildView: ({ state }) => ({ configured: Boolean(state), uid: state?.userId ?? null, version: state?.credentialVersion ?? 0 }),
    parseInput: body => body as { apiKey: string },
    verifyInput: async () => ({ userId: verifiedUid }),
    isDeniedError: () => false,
    buildSaved: (inp, ver, credentialVersion) => ({ userId: ver.userId, apiKey: inp.apiKey, credentialVersion }),
    formatLoadedLog: () => 'loaded',
    formatSavedLog: () => 'saved',
  });
  try {
    await acctStore.account.update({ apiKey: 'key-v1' });
    assert.equal(acctStore.account.view().uid, SIM_ACCOUNTS.binance);
    await assert.rejects(acctStore.account.remove({}), (err: unknown) => err instanceof ContractError && err.status === 409);
    verifiedUid = 'UID_OTHER_888';
    await assert.rejects(acctStore.account.update({ apiKey: 'key-other-uid' }), (err: unknown) => err instanceof ContractError && err.status === 409);
    assert.equal(acctStore.account.view().uid, SIM_ACCOUNTS.binance, '跨 UID 被拒后原账户文件与状态保持不变');
    verifiedUid = SIM_ACCOUNTS.binance;
    await acctStore.account.update({ apiKey: 'key-v2-rotated' });
    assert.equal(acctStore.account.view().version, 3, '同 UID 轮换新 Key 成功推进 credentialVersion');
  } finally {
    acctStore.account.stop();
  }

  // 2) L205 提供方优先消费 rule.principals[].accountKey：即便 accounts 表被外部异常清空，原持仓账户仍受 L205 锁定
  const origBnKey = `binance:simulated:${SIM_ACCOUNTS.binance}`;
  const l205Dir = mkdtempSync(join(tmpdir(), 'tp-p1-1-l205-'));
  const wired = wireL205Arbiter(makeNoopWiringSources({ executorDb: () => h.store.db }), { dir: l205Dir });
  try {
    const checkBefore = wired.arbiter.checkSymbolConflict('crossex', 'binance', origBnKey, 'BTCUSDT');
    assert.equal(checkBefore.ok, false);
    assert.equal(checkBefore.blockerModule, 'native-spread');

    // 模拟同 UID Key 轮换（credentialVersion: 1 -> 2）
    const rotated = h.ex.registerAccount({
      venue: 'binance',
      environment: 'simulated',
      accountId: SIM_ACCOUNTS.binance,
      accountMode: 'standard',
      credentialVersion: 2,
    });
    assert.equal(rotated.credentialVersion, 2);

    // 3) ADL 基线巡检：即便同标的存在第三场所多仓干扰，仍按活动规则 principals.accountKey 锚定并在临时缺槽时保留基线
    const bnBinding: AccountBinding = { venue: 'binance', environment: 'simulated', accountId: SIM_ACCOUNTS.binance, accountMode: 'standard', credentialVersion: 2 };
    const bbBinding: AccountBinding = { venue: 'bybit', environment: 'simulated', accountId: SIM_ACCOUNTS.bybit, accountMode: 'standard', credentialVersion: 1 };
    const gateBinding: AccountBinding = { venue: 'gate', environment: 'simulated', accountId: 'GATE999', accountMode: 'one-way', credentialVersion: 1 };
    h.advance(1_000);
    let bybitAdled = false;
    const bybitAdlView = {
      venue: h.bybit.venue,
      capabilities: h.bybit.capabilities,
      instrument: h.bybit.instrument.bind(h.bybit),
      quote: h.bybit.quote.bind(h.bybit),
      place: h.bybit.place.bind(h.bybit),
      query: h.bybit.query.bind(h.bybit),
      cancel: h.bybit.cancel.bind(h.bybit),
      account: async (...args: Parameters<typeof h.bybit.account>) => {
        const snap = await h.bybit.account(...args);
        return bybitAdled ? { ...snap, positions: [] } : snap;
      },
    };
    const bnAdlView = {
      venue: h.binance.venue,
      capabilities: h.binance.capabilities,
      instrument: h.binance.instrument.bind(h.binance),
      quote: h.binance.quote.bind(h.binance),
      account: h.binance.account.bind(h.binance),
      query: h.binance.query.bind(h.binance),
      cancel: h.binance.cancel.bind(h.binance),
      place: async (_b: AccountBinding, req: Parameters<typeof h.binance.place>[1], opts: Parameters<typeof h.binance.place>[2]) => {
        opts.beforeSend();
        return {
          clientOrderId: req.clientOrderId,
          remoteId: `r-${req.clientOrderId}`,
          symbol: req.symbol,
          side: req.side,
          quantity: req.quantity,
          filledQuantity: '0',
          averagePrice: null,
          status: 'rejected' as const,
          terminal: true,
          updatedAt: h.clock.now,
        };
      },
    };
    const adl = createNativeAdlGuard({
      db: h.store.db,
      connectors: [bnAdlView, bybitAdlView],
      boundAccount: v => (v === 'binance' ? bnBinding : v === 'bybit' ? bbBinding : undefined),
      assertWriter: () => {},
      fence: fn => fn(),
      now: () => h.clock.now,
    });
    const makePos = (qty: string, side: 'long' | 'short') => ({
      symbol: 'BTCUSDT', venueSymbol: 'BTCUSDT', side, quantity: qty, contracts: qty, contractSize: '1',
      entryPrice: '100000', markPrice: '99500', notional: '1000', unrealizedPnl: side === 'short' ? '5' : '-5',
      quoteCurrency: 'USDT' as const, marginMode: 'cross' as const, tradableNative: true,
    });
    const slot = (binding: AccountBinding, rows: ReturnType<typeof makePos>[]) => ({
      binding,
      positions: { data: rows, receivedAt: h.clock.now, failedAt: null, error: null },
    });
    await adl.inspectPortfolio([
      slot(bnBinding, [makePos('0.01', 'long')]),
      slot(bbBinding, [makePos('0.01', 'short')]),
      slot(gateBinding, [makePos('0.05', 'long')]),
    ]);
    // 模拟临时缺槽一轮（如连接器短暂未返回 bbBinding 槽位），活动规则归属基线不被删除
    await adl.inspectPortfolio([
      slot(bnBinding, [makePos('0.01', 'long')]),
    ]);
    // 下一轮空腿被动 ADL 降至 0，由于基线得以保留，立即识别出被动减仓并触发 ADL 事件
    bybitAdled = true;
    await adl.inspectPortfolio([
      slot(bnBinding, [makePos('0.01', 'long')]),
      slot(bbBinding, []),
    ]);
    assert.equal(adl.view().incidents.length, 1, '活动规则持仓基线在同标的多仓与临时缺槽后仍准确触发 ADL 保护');
    // 清掉测试 ADL 记录以便验证后续规则正常自动平仓
    h.store.db.exec('DELETE FROM native_adl_incidents');

    // 4) 同 UID 轮换 Key 后价差收敛，自动平仓不抛 native_binding 卡 review，正常平仓至 ended
    h.binance.setBook('BTCUSDT', { bid: '100050', ask: '100051' });
    h.bybit.setBook('BTCUSDT', { bid: '100000', ask: '100001' });
    h.advance(6_000);
    await h.ex.tickNative();
    for (let i = 0; i < 6; i++) {
      h.advance(1_000);
      await h.ex.tickJobs();
    }
    await h.ex.tickNative();
    const endedRule = h.ex.nativeState().rules.find(r => r.id === preview.id);
    assert.equal(endedRule?.phase, 'ended', `同 UID Key 轮换后应正常平仓至 ended，实际 phase=${endedRule?.phase} note=${endedRule?.note}`);
    assert.equal(endedRule?.held, '0');
  } finally {
    wired.close();
    rmSync(l205Dir, { recursive: true, force: true });
  }
});

test('P1-2 & P2-4 除息双子库 L205 独立 subOwner 互锁（禁止自豁免吞仓）与实盘 dismissPosition 远端核验', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-p1-2-exdiv-'));
  const l205Dir = mkdtempSync(join(tmpdir(), 'tp-p1-2-l205-'));
  let closeStore: (() => void) | undefined;
  let closeWired: (() => void) | undefined;
  t.after(() => {
    try { closeStore?.(); } catch { /* ignore */ }
    try { closeWired?.(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
    rmSync(l205Dir, { recursive: true, force: true });
  });

  const oilBnBinding: AccountBinding = {
    venue: 'binance',
    environment: 'mainnet',
    accountId: '10008899',
    accountMode: 'standard',
    credentialVersion: 1,
  };
  let mainBusy = new Set<string>();
  let mainDegraded: string | null = null;
  let bkDegraded: string | null = null;
  let bkClaims: {
    venue: 'bitget' | 'binance' | 'okx';
    uid: string;
    accountSource: 'oil' | 'native' | 'dedicated';
    symbols: ('KORUUSDT' | 'SKHYNIXUSDT' | 'SKHYUSDT' | '*')[];
    inFlight: boolean;
    attention: boolean;
    owning: boolean;
    qtyBySymbol: Record<string, string>;
  }[] = [];

  const wired = wireL205Arbiter(makeNoopWiringSources({
    oilBinanceBinding: () => oilBnBinding,
    exdivArb: () => ({
      degradedReason: mainDegraded,
      bitgetKoruDegradedReason: bkDegraded,
      engineUsesOilBinance: () => true,
      usesOilBinance: () => true,
      busySymbols: () => mainBusy,
      bitgetKoruL205Claims: () => bkClaims,
    }),
  }), { dir: l205Dir });
  closeWired = () => wired.close();

  // 1) bitget-koru 在共享 oil Binance 持有 KORUUSDT 时，主引擎 open 与 close（sync-remote / L039 空仓核验）均被拦截
  bkClaims = [{
    venue: 'binance',
    uid: '10008899',
    accountSource: 'oil',
    symbols: ['KORUUSDT'],
    inFlight: false,
    attention: false,
    owning: true,
    qtyBySymbol: { KORUUSDT: '120' },
  }];
  assert.equal(wired.exdivExternalOilConflicts(['KORUUSDT'], 'open').length, 1);
  assert.equal(wired.exdivExternalOilConflicts(['KORUUSDT'], 'close').length, 1);
  assert.equal(wired.exdivBitgetKoruConflictCheck({ venue: 'binance', uid: '10008899', symbols: ['KORUUSDT'] }).blocked, false, '不能自锁 bitget-koru 自身');

  // 2) 对称互锁：主引擎持有 KORUUSDT 时拦截 bitget-koru，且 snapshot().conflicts 识别同域双子库重叠
  mainBusy = new Set(['KORUUSDT']);
  const bkCheck = wired.exdivBitgetKoruConflictCheck({ venue: 'binance', uid: '10008899', symbols: ['KORUUSDT'] });
  assert.equal(bkCheck.blocked, true);
  assert.match(bkCheck.reason ?? '', /除息套利/);
  const snap = wired.arbiter.snapshot();
  assert.equal(snap.conflicts.some(c => c.kind === 'overlap' && c.symbol === 'KORUUSDT'), true, 'snapshot 必须检出主库与四腿子库的同账户占标重叠');

  // 3) 单子库损坏降级双向 fail-closed 拦截
  mainBusy = new Set();
  bkClaims = [];
  bkDegraded = 'corrupt_bk_sqlite';
  assert.equal(wired.exdivExternalOilConflicts(['KORUUSDT'], 'open').length, 1);
  assert.equal(wired.exdivExternalOilConflicts(['KORUUSDT'], 'close').length, 1);
  bkDegraded = null;
  mainDegraded = 'corrupt_main_sqlite';
  assert.equal(wired.exdivBitgetKoruConflictCheck({ venue: 'binance', uid: '10008899', symbols: ['KORUUSDT'] }).blocked, true);
  mainDegraded = null;

  // 4) 接入真实 ExDivEngine 验证：① bitget-koru 占用 KORUUSDT 时阻断主库 syncPositionFromRemote 吞仓；② dismissPosition 实盘核验
  let clock = Date.UTC(2026, 11, 28, 22, 0, 0);
  const store = openExDivStore(dir, () => clock);
  closeStore = () => store.close();
  const hlClient = createHlXyzClient({ fetchImpl: async () => new Response('{}', { status: 500 }), now: () => clock });
  const accounts = createExDivAccounts({
    dataDir: dir,
    oilBinanceBinding: oilBnBinding,
    oilBinanceCredentials: { apiKey: 'k-oil', apiSecret: 's-oil' },
    hlClient,
    now: () => clock,
  });
  const feed = createExDivMarketFeed({ fetchImpl: async () => new Response('{}', { status: 500 }), now: () => clock });
  let remotePositions: { symbol: string; side: 'long' | 'short'; quantity: string }[] = [
    { symbol: 'KORUUSDT', side: 'short', quantity: '120' },
    { symbol: 'EWYUSDT', side: 'long', quantity: '360' },
  ];
  let remoteOpenOrders: { symbol: string; clientOrderId: string | null; remoteId: string }[] = [];
  const bnAdapter: ExDivBinanceAdapter = {
    placeIoc: async p => ({ status: 'filled', filledQty: p.quantity, avgPrice: '50', remoteOrderId: `rm-${p.clientOrderId}`, error: null }),
    queryOrder: async p => ({ status: 'canceled', filledQty: '0', avgPrice: null, remoteOrderId: p.remoteOrderId, error: null }),
    readAccountSnapshot: async () => ({
      venue: 'binance',
      accountId: oilBnBinding.accountId,
      positionModes: { KORUUSDT: 'one-way', EWYUSDT: 'one-way' },
      positions: remotePositions,
      openOrders: remoteOpenOrders,
      receivedAt: clock,
    }),
  };
  const engine = createExDivEngine({
    store,
    feed,
    accounts,
    hlClient,
    binanceAdapter: bnAdapter,
    externalOilConflicts: wired.exdivExternalOilConflicts,
    now: () => clock,
  });

  const attnPos: ExDivPosition = {
    id: 'exp-koru-sync-1',
    eventId: 'seed-b-koru-ewy-2026-12-29',
    eventName: 'KORU/EWY',
    path: 'B',
    mode: 'live',
    status: 'attention',
    leg1Venue: 'binance',
    leg1Symbol: 'KORUUSDT',
    leg1Side: 'short',
    leg1Qty: '10',
    leg1EntryPrice: 50,
    leg1ClosePrice: null,
    leg2Venue: 'binance',
    leg2Symbol: 'EWYUSDT',
    leg2Side: 'long',
    leg2Qty: '30',
    leg2EntryPrice: 50,
    leg2ClosePrice: null,
    notionalLeg1Usd: 500,
    estimatedPnlUsd: 0,
    realizedPnlUsd: null,
    attentionReason: '待核对',
    openedAt: clock - 1_000,
    closedAt: null,
    updatedAt: clock - 1_000,
  };
  store.upsertPosition(attnPos);

  // bitget-koru 持有 KORUUSDT 时，syncPositionFromRemote 必须被 409 external_conflict 拦截，严禁吞入四腿对冲空仓
  bkClaims = [{
    venue: 'binance',
    uid: '10008899',
    accountSource: 'oil',
    symbols: ['KORUUSDT'],
    inFlight: false,
    attention: false,
    owning: true,
    qtyBySymbol: { KORUUSDT: '110' },
  }];
  await assert.rejects(
    engine.syncPositionFromRemote(attnPos.id, 'req-sync-blocked', 'sess-1', new AbortController().signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'external_conflict',
  );
  bkClaims = [];

  // P2-4：存在未决 submitted 腿时 dismissPosition 拒 409 unsettled_job
  const unsettledJob: ExDivJob = {
    id: 'exj-unsettled-1',
    requestId: 'req-open-1',
    eventId: attnPos.eventId,
    positionId: attnPos.id,
    action: 'open',
    mode: 'live',
    source: 'manual',
    status: 'attention',
    notionalLeg1Usd: 500,
    message: 'timeout',
    createdAt: clock - 900,
    updatedAt: clock - 900,
    legs: [{
      id: 'leg-u-1',
      jobId: 'exj-unsettled-1',
      legIndex: 1,
      venue: 'binance',
      symbol: 'KORUUSDT',
      side: 'short',
      reduceOnly: false,
      clientOrderId: 'cl-u-1',
      remoteOrderId: null,
      requestedQty: '10',
      filledQty: '0',
      limitPrice: '49.5',
      avgPrice: null,
      feeUsd: null,
      status: 'uncertain',
      error: 'timeout',
      updatedAt: clock - 900,
    }],
  };
  store.upsertJob(unsettledJob);
  assert.throws(
    () => engine.dismissPosition(attnPos.id, 'req-dis-unsettled', 'sess-1', 'try', new AbortController().signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'unsettled_job',
  );

  // 核清委托为 canceled，但远端仍有挂单 -> 拒 409 remote_open_orders
  store.upsertJob({
    ...unsettledJob,
    legs: [{ ...unsettledJob.legs[0]!, status: 'canceled' }],
  });
  remoteOpenOrders = [{ symbol: 'KORUUSDT', clientOrderId: 'ext-1', remoteId: 'r-1' }];
  await assert.rejects(
    Promise.resolve(engine.dismissPosition(attnPos.id, 'req-dis-orders', 'sess-1', 'try', new AbortController().signal)),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'remote_open_orders',
  );

  // 远端无挂单但仍有实仓 -> 拒 409 remote_position_exists 并保持 attention
  remoteOpenOrders = [];
  await assert.rejects(
    Promise.resolve(engine.dismissPosition(attnPos.id, 'req-dis-pos', 'sess-1', 'try', new AbortController().signal)),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'remote_position_exists',
  );
  assert.equal(store.getPosition(attnPos.id)?.status, 'attention');

  // 远端零挂单且空仓后，dismissPosition 正常解除为 closed
  remotePositions = [];
  const closed = await engine.dismissPosition(attnPos.id, 'req-dis-ok', 'sess-1', '已核实平清', new AbortController().signal);
  assert.equal(closed.status, 'closed');

  // #106 P2: HL XYZ 实盘持仓在不传 signal 时同样默认启用 needsRemoteVerify，且 frontendOpenOrders 返回非数组畸形载荷时 fail-closed 抛 503
  let hlOpenPayload: unknown = { malformed: true };
  const hlAddr = '0x' + '33'.repeat(20);
  const hlKey = '0x' + '44'.repeat(32);
  const hlAgent = (await import('../src/core/secp256k1.ts')).addressOf(hlKey).toLowerCase();
  const hlClientFailClosed = {
    async info(body: { type: string; user?: string }) {
      if (body.type === 'userRole') {
        return String(body.user).toLowerCase() === hlAgent ? { role: 'agent', data: { user: hlAddr } } : { role: 'user' };
      }
      if (body.type === 'extraAgents') {
        return [{ address: hlAgent, validUntil: clock + 86_400_000 }];
      }
      if (body.type === 'frontendOpenOrders') return hlOpenPayload;
      return [];
    },
    async placeIocOrder() { return { outcome: 'rejected' as const, filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'noop' }; },
    async reconcileOrder() { return { outcome: 'canceled' as const, filledQty: '0', avgPrice: null, remoteOrderId: null, error: null }; },
    async cancelByCloid() { return true; },
    async readClearinghouse() { return { accountValueUsd: 1000, withdrawableUsd: 1000, positions: [] }; },
  };
  const hlDir = mkdtempSync(join(tmpdir(), 'tp-l205-hl-dismiss-'));
  const hlStore = openExDivStore(hlDir, () => clock);
  t.after(() => { hlStore.close(); rmSync(hlDir, { recursive: true, force: true }); });
  const hlAccounts = createExDivAccounts({ dataDir: hlDir, hlClient: hlClientFailClosed, now: () => clock });
  await hlAccounts.saveHyperliquidXyz({ address: hlAddr, privateKey: hlKey }, new AbortController().signal);
  const hlEngine = createExDivEngine({ store: hlStore, feed, accounts: hlAccounts, hlClient: hlClientFailClosed, now: () => clock });
  const hlAttnPos: ExDivPosition = {
    ...attnPos,
    id: 'pos-hl-attn-1',
    leg1Venue: 'hyperliquid-xyz',
    leg1Symbol: 'xyz:NVDA',
    leg2Venue: 'hyperliquid-xyz',
    leg2Symbol: 'xyz:TSLA',
  };
  hlStore.upsertPosition(hlAttnPos);
  await assert.rejects(
    Promise.resolve(hlEngine.dismissPosition(hlAttnPos.id, 'req-hl-bad-json', 'sess-1', '无 signal 调用')),
    (err: unknown) => err instanceof ContractError && err.status === 503 && err.code === 'remote_position_unavailable',
  );
  assert.equal(hlStore.getPosition(hlAttnPos.id)?.status, 'attention');
  hlOpenPayload = [];
  const hlClosed = await hlEngine.dismissPosition(hlAttnPos.id, 'req-hl-ok', 'sess-1', '无 signal 正常核清');
  assert.equal(hlClosed.status, 'closed');
});

test('Infra P1-4：disabledModules 关闭 oil 时透传 configuredOilAccounts 保持 OKX/Binance L205 与降级/遗留围栏，且禁止停用凭据开新仓', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-infra-p1-4-'));
  const l205Dir = mkdtempSync(join(tmpdir(), 'tp-infra-p1-4-l205-'));
  let exdivRef: ReturnType<typeof openExDivArb> | undefined;
  let closeWired: (() => void) | undefined;
  t.after(async () => {
    await exdivRef?.drain();
    closeWired?.();
    rmSync(dir, { recursive: true, force: true });
    rmSync(l205Dir, { recursive: true, force: true });
  });

  const bnBinding: AccountBinding = { venue: 'binance', environment: 'mainnet', accountId: 'BN_MANAGED_01', accountMode: 'standard', credentialVersion: 1 };
  const okxBinding: AccountBinding = { venue: 'okx', environment: 'mainnet', accountId: 'OKX_MANAGED_01', accountMode: 'one-way', credentialVersion: 1 };
  const rawConfig = {
    port: 0,
    disabledModules: ['oil'],
    oil: { accounts: [bnBinding, okxBinding] },
  } as unknown as ServiceConfig;

  const effective = activeConfig(rawConfig);
  assert.equal(effective.oil, undefined, 'activeConfig 剥离已停用 oil 模块');
  const configuredOilAccounts = rawConfig.oil!.accounts;

  // 注入损坏的 exdiv-bitget-koru.sqlite 与未清的旧库 exdiv-okx-koru.sqlite 以同时触发 bitgetKoruDegradedReason 与 legacyOkxBlocker
  writeFileSync(join(dir, 'exdiv-bitget-koru.sqlite'), 'not-a-valid-sqlite-header');
  writeFileSync(join(dir, 'exdiv-okx-koru.sqlite'), 'corrupt-legacy-okx-ledger');

  const allConfiguredOilAccounts = () => configuredOilAccounts;
  const wired = wireL205Arbiter(makeNoopWiringSources({
    configuredOilAccounts: allConfiguredOilAccounts,
    oilBinanceBinding: () => allConfiguredOilAccounts().find(a => a.venue === 'binance'),
    platformOkxAccountKey: () => {
      const oilOkx = allConfiguredOilAccounts().find(a => a.venue === 'okx');
      return oilOkx ? `okx:${oilOkx.environment}:${oilOkx.accountId}` : undefined;
    },
    exdivArb: () => exdivRef,
  }), { dir: l205Dir });
  closeWired = () => wired.close();

  // 模拟 domain-assembly 在 oil 停用时的装配：仅传只读身份绑定 oilBinanceBinding / oilOkxBinding，不传实盘密钥与 loader
  exdivRef = openExDivArb({
    dataDir: dir,
    oilBinanceBinding: bnBinding,
    oilOkxBinding: okxBinding,
    oilBinance: null,
    oilOkx: null,
    externalOilConflicts: wired.exdivExternalOilConflicts,
    checkL205Quota: wired.exdivQuotaCheck,
    checkBitgetKoruL205Conflict: wired.exdivBitgetKoruConflictCheck,
    checkBitgetKoruL205Quota: wired.exdivBitgetKoruQuotaCheck,
    reserveBitgetKoruL205Quota: wired.exdivBitgetKoruReserveQuota,
    reserveBitgetKoruL205QuotaGroup: wired.exdivBitgetKoruReserveQuotaGroup,
  });

  assert.ok(exdivRef.bitgetKoruDegradedReason, '损坏的四腿库应进入降级保护态');
  assert.equal(exdivRef.usesOilOkx(), true, 'oil 停用时 legacyOkxBlocker / 降级围栏仍须锁定托管 OKX');
  assert.equal(exdivRef.usesOilBinance(), true, 'oil 停用时降级围栏仍须锁定托管 Binance');
  const blockers = exdivRef.oilSwitchBlockers();
  assert.ok(blockers.some(b => b.includes('exdiv-okx-koru.sqlite')), 'oilSwitchBlockers 须包含 legacyOkxBlocker');
  assert.ok(blockers.some(b => b.includes('Binance')), 'oilSwitchBlockers 须包含托管 Binance 降级阻断');
  assert.ok(blockers.some(b => b.includes('OKX')), 'oilSwitchBlockers 须包含托管 OKX 降级阻断');

  // L205 仲裁器对托管 OKX 与托管 Binance 的跨模块开仓保持 fail-closed 阻断（platformOkxAccountKey 生效）
  assert.throws(
    () => wired.checkExternalNativeConflict('KORUUSDT', ['okx'], 'open'),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'exdiv_arb_busy',
  );
  const bnConflict = wired.arbiter.checkSymbolConflict('native-spread', 'binance', accountKey(bnBinding), 'BTCUSDT');
  assert.equal(bnConflict.ok, false);
  assert.equal(bnConflict.failClosed, true);

  // 同时：已停用的 oil 模块凭据未注入引擎，切到 live 模式尝试用 oil Binance 发起新开仓预览必然因缺凭据被拒
  assert.ok(exdivRef.engine);
  exdivRef.engine.saveSettings({ expectedRevision: 1, settings: { mode: 'live', binanceSource: 'oil' } }, 'req-live-mode', 'sess-1');
  await assert.rejects(
    exdivRef.engine.previewOpen({ eventId: 'seed-b-soxs-soxl-2026-12-29', notionalLeg1Usd: 500, mode: 'live' }, new AbortController().signal),
    (err: unknown) => err instanceof ContractError && err.status === 409,
  );
});

test('ADL 双腿在途、待核和未确认人工事件按原 UID 互斥，确认后释放', t => {
  const h = createHarness({ nativeSpread: true });
  bindAccounts(h.ex);
  const dir = mkdtempSync(join(tmpdir(), 'tp-adl-claims-'));
  const wired = wireL205Arbiter(makeNoopWiringSources({ executorDb: () => h.store.db }), { dir });
  t.after(() => { wired.close(); h.ex.close(); h.dispose(); rmSync(dir, { recursive: true, force: true }); });
  const id = randomUUID(), symbol = 'BTCUSDT';
  const longAccountKey = 'binance:simulated:' + SIM_ACCOUNTS.binance;
  const shortAccountKey = 'bybit:simulated:' + SIM_ACCOUNTS.bybit;
  const conflict = (venue: string, key: string, sym = symbol) => wired.arbiter.checkSymbolConflict('fundingbook', venue, key, sym);
  for (const status of ['completed', 'reducing', 'awaiting_reconcile', 'manual_review']) {
    h.store.db.prepare('INSERT OR REPLACE INTO native_adl_incidents VALUES (?,?,?,?,?,?)').run(id, 'pair', status, 1, 1,
      JSON.stringify({ id, status, symbol, pairKey: 'pair', createdAt: 1, updatedAt: 1, longVenue: 'binance', longAccountKey, shortVenue: 'bybit', shortAccountKey,
        attempts: status === 'completed' ? [{ state: 'sending' }] : [], acknowledgedAt: null }));
    if (status === 'completed') {
      assert.equal(h.ex.nativeState().adl.incidents[0]?.status, 'awaiting_reconcile');
      assert.throws(() => h.ex.acknowledgeNativeAdl({ id, requestId: 'exec-v1-' + randomUUID() }), { code: 'adl_incident_active' });
    }
    assert.equal(conflict('binance', longAccountKey).blockerModule, 'native-spread');
    assert.equal(conflict('bybit', shortAccountKey).blockerModule, 'native-spread');
    assert.equal(conflict('binance', 'binance:simulated:other').ok, true);
    assert.equal(conflict('binance', longAccountKey, 'ETHUSDT').ok, true);
    assert.equal(readLocalBinanceL205(h.store.db, longAccountKey).has(symbol), true);
    assert.equal(readLocalBinanceL205(h.store.db, 'binance:simulated:other').has(symbol), false);
    assert.equal(h.ex.unregisterAccount('binance'), false);
  }
  h.ex.acknowledgeNativeAdl({ id, requestId: 'exec-v1-' + randomUUID() });
  assert.equal(conflict('binance', longAccountKey).ok, true);
  assert.equal(conflict('bybit', shortAccountKey).ok, true);
  assert.equal(readLocalBinanceL205(h.store.db, longAccountKey).has(symbol), false);
  assert.equal(h.ex.unregisterAccount('binance'), true);
});
