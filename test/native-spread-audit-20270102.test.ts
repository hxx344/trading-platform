import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { VenueError, type OrderRequest } from '../src/connector.ts';
import { accountKey, ContractError, type AccountBinding } from '../src/contracts.ts';
import { createExecutor } from '../src/executor.ts';
import type { LighterSigner } from '../src/core/lighter-signer.ts';
import { createAsterConnector } from '../src/live/aster.ts';
import type { AsterKey } from '../src/live/aster-account.ts';
import { createBitgetConnector } from '../src/live/bitget.ts';
import type { BitgetKey } from '../src/live/bitget-account.ts';
import { createGateConnector, encodeGateClientOrderId } from '../src/live/gate.ts';
import { GATE_ACCOUNT_FILE, type GateKey } from '../src/live/gate-account.ts';
import { createHyperliquidConnector, toCloid } from '../src/live/hyperliquid.ts';
import type { HyperliquidKey } from '../src/live/hyperliquid-account.ts';
import { createHyperliquidMarket } from '../src/live/hyperliquid-market.ts';
import { clientOrderIndexOf, createLighterConnector } from '../src/live/lighter.ts';
import type { LighterKey } from '../src/live/lighter-account.ts';
import { OKX_ACCOUNT_FILE } from '../src/live/okx-account.ts';
import { VARIATIONAL_SESSION_FILE } from '../src/monitor/variational-session.ts';
import { nativeSpreadHttp } from '../src/native-spread/module-http.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';
import { activeConfig, type ServiceConfig } from '../src/service/config.ts';
import { normalizeL205Symbol } from '../src/service/l205-arbiter.ts';
import { wireL205Arbiter } from '../src/service/l205-wiring.ts';
import { readLocalBinanceL205 } from '../src/service/local-l205.ts';
import { assembleNativeVenues } from '../src/service/native-accounts-assembly.ts';
import { SIM_ACCOUNTS, SIM_BINDINGS } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { bindAccounts, createHarness, SESSION } from './harness.ts';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function fakeVarJwt(expMs: number, address: string, tag = 't1'): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ exp: Math.floor(expMs / 1000), address, sub: tag }),
  ).toString('base64url');
  return `${header}.${payload}.sig_${tag}`;
}

const minimalServiceConfig: ServiceConfig = activeConfig({
  port: 0,
  host: '127.0.0.1',
  budget: { limitPerMinute: 1200 },
  secretsFile: 'secrets.json',
});

function makeNoopL205Sources(overrides: Partial<Parameters<typeof wireL205Arbiter>[0]> = {}): Parameters<typeof wireL205Arbiter>[0] {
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

test('P1-1 native-accounts-assembly：未决 ADL 事件与损坏 ADL 记录阻止删号、换绑与同 UID 轮换（含 Variational remove）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-audit-adl-acct-'));
  const store = openStore(join(dir, 'executor.sqlite'));
  let executorRef: ReturnType<typeof createExecutor> | null = null;
  let gateUid = '700001';
  let varAddr = '0x1111111111111111111111111111111111111111';
  // 账户装配使用系统时钟，模拟会话的有效期也从本次测试开始计算。
  const now = Date.now();

  const gateFetch = async (url: string) => {
    const u = new URL(url);
    if (u.pathname === '/api/v4/futures/usdt/accounts') {
      return json({ user: Number(gateUid), in_dual_mode: false, enable_credit: false, total: '1000', available: '1000', unrealised_pnl: '0' });
    }
    return json({ label: 'NOT_FOUND' }, 404);
  };
  const varFetch = async (url: string) => {
    const u = new URL(url);
    if (u.pathname === '/api/me') {
      return json({ token: fakeVarJwt(now + 3_600_000, varAddr, 'confirmed'), address: varAddr });
    }
    return json({ message: 'not mocked' }, 404);
  };

  const venues = assembleNativeVenues({
    config: minimalServiceConfig,
    secrets: { accounts: new Map(), exchanges: new Map(), bybitOptions: undefined, feishu: null },
    dir,
    db: store.db,
    gateFetch,
    variationalFetch: varFetch as never,
    getExecutor: () => executorRef,
    getExdivArb: () => undefined,
    getPerpetual: () => null,
    notifyJobFault: () => {},
    log: () => {},
  });
  const ex = createExecutor({
    store,
    environment: 'mainnet',
    connectors: [...venues.venueConnectors, venues.varConnector, venues.hlConnector],
    nativeRules: createNativeRules,
  });
  executorRef = ex;
  assert.ok(ex.acquire());

  try {
    await venues.gateAccount.update({ apiKey: 'gate-key-v1-aaaa1111', apiSecret: 'gate-secret-v1-bbbb2222cccc3333' });
    const tok1 = fakeVarJwt(now + 3_600_000, varAddr, 'v1');
    const savedVar = await venues.variationalSession.update({ token: tok1, revision: 0 });
    venues.variationalSession.syncTradingAccount();
    venues.syncVenueAccounts();

    const gateFile = join(dir, GATE_ACCOUNT_FILE);
    const varFile = join(dir, VARIATIONAL_SESSION_FILE);
    const gateBytesBefore = readFileSync(gateFile);
    const varBytesBefore = readFileSync(varFile);

    const adlId = randomUUID();
    const incident = {
      id: adlId,
      pairKey: 'BTCUSDT:gate:variational',
      symbol: 'BTCUSDT',
      longVenue: 'gate',
      longAccountKey: 'gate:mainnet:700001',
      shortVenue: 'variational',
      shortAccountKey: `variational:mainnet:${varAddr}`,
      status: 'awaiting_reconcile',
      acknowledgedAt: null,
      attempts: [{ clientOrderId: 'adl-c1', state: 'unknown' }],
    };
    store.db.prepare(
      'INSERT INTO native_adl_incidents(id, pair_key, status, created_at, updated_at, json) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(adlId, incident.pairKey, 'awaiting_reconcile', now, now, JSON.stringify(incident));

    // 1) Gate remove 与同 UID 轮换均在触盘前被 409 account_busy 拦截，磁盘与内存版本保持一致
    await assert.rejects(
      venues.gateAccount.remove({}),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_busy',
    );
    assert.deepEqual(readFileSync(gateFile), gateBytesBefore);
    assert.equal(venues.gateAccount.credentials()?.credentialVersion, 1);

    // 绕过 3s 限频：验证同 UID 轮换在写盘重命名钩子中同样被拦截，不会造成内存版本领先 SQLite accounts 表
    await new Promise(resolve => setTimeout(resolve, 3_050));
    await assert.rejects(
      venues.gateAccount.update({ apiKey: 'gate-key-v2-dddd4444', apiSecret: 'gate-secret-v2-eeee5555ffff6666' }),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_busy',
    );
    assert.deepEqual(readFileSync(gateFile), gateBytesBefore);
    assert.equal(venues.gateAccount.credentials()?.credentialVersion, 1);
    const dbGateVer = (store.db.prepare('SELECT credential_version FROM accounts WHERE venue = ?').get('gate') as { credential_version: number }).credential_version;
    assert.equal(dbGateVer, 1);

    // 2) Variational remove 在删盘前被 409 account_busy 拦截（保留原参数格式 400 与版本冲突 409 语义）
    await assert.rejects(
      venues.variationalSession.remove({ revision: -1 }),
      (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'invalid_session',
    );
    await assert.rejects(
      venues.variationalSession.remove({ revision: 999 }),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'session_conflict',
    );
    await assert.rejects(
      venues.variationalSession.remove({ revision: savedVar.revision }),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_busy',
    );
    assert.equal(existsSync(varFile), true);
    assert.deepEqual(readFileSync(varFile), varBytesBefore);
    assert.equal(venues.variationalSession.tradingCredentials()?.address, varAddr);

    // 3) 损坏的 native_adl_incidents JSON 按 fail-closed 拦截删号
    store.db.prepare('UPDATE native_adl_incidents SET json = ? WHERE id = ?').run('{corrupt-json', adlId);
    await assert.rejects(
      venues.gateAccount.remove({}),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_busy',
    );
    await assert.rejects(
      venues.variationalSession.remove({ revision: savedVar.revision }),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_busy',
    );

    // 4) ADL 转为已人工确认 manual_review 后允许正常移除
    store.db.prepare('UPDATE native_adl_incidents SET status = ?, json = ? WHERE id = ?').run(
      'manual_review',
      JSON.stringify({ ...incident, status: 'manual_review', acknowledgedAt: now + 1_000, attempts: [] }),
      adlId,
    );
    await venues.gateAccount.remove({});
    assert.equal(existsSync(gateFile), false);
    await venues.variationalSession.remove({ revision: savedVar.revision });
    assert.equal(existsSync(varFile), false);
  } finally {
    venues.stopAllAccounts();
    ex.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-2 人工接管后待核原单：阻止删号、跨 UID/跨模式换绑与 unregisterAccount，放行同 UID 同模式轮换恢复对账', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-audit-handoff-acct-'));
  const store = openStore(join(dir, 'executor.sqlite'));
  let executorRef: ReturnType<typeof createExecutor> | null = null;
  let okxUid = '880011';
  let okxAcctLv = '2'; // 全仓单币种保证金 -> cross & isolated 均支持，按用户所选 accountMode 绑定
  const now = Date.UTC(2027, 0, 2, 3, 0, 0);

  const okxFetch = async (url: string) => {
    const u = new URL(url);
    if (u.pathname === '/api/v5/account/config') {
      return json({ code: '0', msg: '', data: [{ uid: okxUid, mainUid: okxUid, acctLv: okxAcctLv, posMode: 'net_mode', perm: 'read_only,trade', ip: '203.0.113.10' }] });
    }
    if (u.pathname === '/api/v5/account/balance') {
      return json({ code: '0', msg: '', data: [{ totalEq: '1000', details: [{ ccy: 'USDT', eq: '1000', availEq: '1000', cashBal: '1000', upl: '0' }] }] });
    }
    return json({ code: '50000', msg: 'unexpected', data: [] }, 400);
  };

  const venues = assembleNativeVenues({
    config: minimalServiceConfig,
    secrets: { accounts: new Map(), exchanges: new Map(), bybitOptions: undefined, feishu: null },
    dir,
    db: store.db,
    okxFetch,
    getExecutor: () => executorRef,
    getExdivArb: () => undefined,
    getPerpetual: () => null,
    notifyJobFault: () => {},
    log: () => {},
  });
  const ex = createExecutor({
    store,
    environment: 'mainnet',
    connectors: [...venues.venueConnectors, venues.varConnector, venues.hlConnector],
    nativeRules: createNativeRules,
  });
  executorRef = ex;
  assert.ok(ex.acquire());

  try {
    assert.ok(venues.okxAccount, '未托管 oil.okx 时应启用动态 okxAccount');
    await venues.okxAccount.update({
      apiKey: 'okx-key-v1-11112222',
      apiSecret: 'okx-secret-v1-333344445555',
      passphrase: 'okx-pass-v1',
      accountMode: 'cross',
    });
    venues.syncVenueAccounts();

    // 插入已 acknowledge（无 locks 行）但仍处于 o.settled = 0 的原生 attention 任务
    const jobId = randomUUID();
    const opId = randomUUID();
    const jobJson = JSON.stringify({
      id: jobId,
      market: 'native',
      status: 'attention',
      action: 'close',
      acknowledgedAt: now,
      legs: [
        { index: 0, venue: 'okx', accountKey: 'okx:mainnet:880011', accountMode: 'cross', symbol: 'BTCUSDT' },
      ],
    });
    const opJson = JSON.stringify({
      id: opId,
      jobId,
      leg: 0,
      venue: 'okx',
      state: 'unknown',
      filledQuantity: '0',
    });
    store.db.prepare(
      'INSERT INTO jobs(id, status, final, version, created_at, updated_at, json) VALUES (?, ?, 1, 1, ?, ?, ?)',
    ).run(jobId, 'attention', now, now, jobJson);
    store.db.prepare(
      'INSERT INTO operations(id, job_id, leg, venue, client_order_id, state, settled, version, json) VALUES (?, ?, 0, ?, ?, ?, 0, 1, ?)',
    ).run(opId, jobId, 'okx', 'cl-handoff-1', 'unknown', opJson);

    // 1) unregisterAccount 与页面 remove 均被阻止
    assert.equal(ex.unregisterAccount('okx'), false);
    await assert.rejects(
      venues.okxAccount.remove({}),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_busy',
    );
    assert.equal(existsSync(join(dir, OKX_ACCOUNT_FILE)), true);

    // 2) 跨 UID 或跨 accountMode（cross -> isolated）换绑均被阻止，不覆写磁盘文件
    const beforeBytes = readFileSync(join(dir, OKX_ACCOUNT_FILE));
    await new Promise(resolve => setTimeout(resolve, 3_050));
    okxUid = '990022';
    await assert.rejects(
      venues.okxAccount.update({
        apiKey: 'okx-key-other-1111',
        apiSecret: 'okx-secret-other-22223333',
        passphrase: 'okx-pass-other',
        accountMode: 'cross',
      }),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_busy',
    );
    assert.deepEqual(readFileSync(join(dir, OKX_ACCOUNT_FILE)), beforeBytes);

    await new Promise(resolve => setTimeout(resolve, 3_050));
    okxUid = '880011';
    await assert.rejects(
      venues.okxAccount.update({
        apiKey: 'okx-key-mode-1111',
        apiSecret: 'okx-secret-mode-22223333',
        passphrase: 'okx-pass-mode',
        accountMode: 'isolated',
      }),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_busy',
    );
    assert.deepEqual(readFileSync(join(dir, OKX_ACCOUNT_FILE)), beforeBytes);

    // 3) 同 UID 同模式（880011 + cross）轮换新密钥被放行，credentialVersion 同步升至 2 以支持恢复对账
    await new Promise(resolve => setTimeout(resolve, 3_050));
    await venues.okxAccount.update({
      apiKey: 'okx-key-v2-rotated',
      apiSecret: 'okx-secret-v2-rotated-9999',
      passphrase: 'okx-pass-v2',
      accountMode: 'cross',
    });
    assert.equal(venues.okxAccount.credentials()?.credentialVersion, 2);
    const dbRow = store.db.prepare('SELECT account_id, account_mode, credential_version FROM accounts WHERE venue = ?').get('okx') as {
      account_id: string;
      account_mode: string;
      credential_version: number;
    };
    assert.deepEqual([dbRow.account_id, dbRow.account_mode, dbRow.credential_version], ['880011', 'cross', 2]);
  } finally {
    venues.stopAllAccounts();
    ex.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0/P1-3 人工接管后未决原单：阻止 ADL 守护误建基线触发幽灵减仓，并维持原生双腿与跨模块 L205 隔离', async () => {
  const l205Dir = mkdtempSync(join(tmpdir(), 'tp-audit-postack-l205-'));
  const h = createHarness({ nativeSpread: true });
  bindAccounts(h.ex);
  const wired = wireL205Arbiter(makeNoopL205Sources({ executorDb: () => h.store.db }), { dir: l205Dir });

  try {
    const symbol = 'BTCUSDT';
    h.binance.setBook(symbol, { bid: '100000', ask: '100010' });
    h.bybit.setBook(symbol, { bid: '100000', ask: '100010' });
    // 建立一多一空且多腿浮盈的初始仓位（先在 Binance 以 95000 建立多仓 0.02，再把行情升至 100000，满足多腿浮盈 ADL 条件）
    h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '0.02');
    h.bybit.setPosition(SIM_ACCOUNTS.bybit, symbol, 'short', '0.02');

    // 通过真实双腿平仓预览 -> 确认 -> Binance 首腿回执丢失且查单失败 -> 超时转 attention -> acknowledge 释放 locks（此时 settled = 0）
    const preview = await h.ex.nativePreview({
      symbol,
      longVenue: 'binance',
      shortVenue: 'bybit',
      action: 'close',
      quantity: '0.01',
      slippageBps: 20,
    }, SESSION);
    const { job } = h.ex.confirm({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, SESSION);
    h.binance.inject({ operation: 'place', mode: 'lost-response' });
    await h.ex.tickJobs();
    // 先把 Binance 实仓恢复为成交前的 0.02（模拟延迟撮合尚未落定）并让查单失败 2 次进入 attention
    h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '0.02');
    h.binance.inject({ operation: 'query', mode: 'read-fail', times: 2 });
    h.advance(200_000);
    await h.ex.tickJobs();
    assert.equal(h.ex.jobView(job.id).status, 'attention');
    const acked = h.ex.acknowledge(job.id, randomUUID(), SESSION);
    assert.equal(acked.locked, false);

    const bnBinding = SIM_BINDINGS[0]!;
    const bnKey = accountKey(bnBinding);

    // 1) L205 跨模块与本地 SQLite L205 均须继续锁定 (binance, bnKey, BTCUSDT)
    const crossCheck = wired.arbiter.checkSymbolConflict('crossex', 'binance', bnKey, symbol);
    assert.equal(crossCheck.ok, false);
    assert.equal(crossCheck.blockerModule, 'native-spread');
    assert.equal(readLocalBinanceL205(h.store.db, bnKey).has(symbol), true);

    // 2) 原生双腿新预览须以 409 native_order_pending 拒绝并发发单
    await assert.rejects(
      h.ex.nativePreview({
        symbol,
        longVenue: 'binance',
        shortVenue: 'bybit',
        action: 'close',
        quantity: '0.01',
        slippageBps: 20,
      }, SESSION),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'native_order_pending',
    );

    // 3) 首次刷新组合：ADL 守护不得在原单未决期间建立 monitoring 基线或签发加仓 baselineId
    const snap1 = await h.ex.refreshNativePortfolio();
    assert.equal(snap1.portfolio.pairs[0]?.adlStatus, 'waiting');
    assert.equal(snap1.portfolio.pairs[0]?.increaseBaselineId, undefined);

    // 4) 模拟该笔延迟在途平多单随后在 Binance 成交（多仓从 0.02 降至 0.01），绝不能误判为外部 ADL 触发 Bybit 减仓
    h.advance(6_000);
    h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '0.01');
    const snap2 = await h.ex.refreshNativePortfolio();
    assert.equal(snap2.adl.incidents.length, 0);
    assert.equal(h.bybit.arrived.place, 0, '严禁将接管后迟到成交的本机委托误判为 ADL 打出对侧市价单');

    // 5) 耗尽/放开查单使原单核清（settled = 1 且实仓已与预期 0.01 一致无 nativePositionPending）后，L205 与双腿预览恢复可用
    for (let i = 0; i < 6; i++) {
      h.advance(15_000);
      await h.ex.tickJobs();
    }
    h.advance(6_000);
    await h.ex.refreshNativePortfolio();
    assert.equal(wired.arbiter.checkSymbolConflict('crossex', 'binance', bnKey, symbol).ok, true);
    assert.equal(readLocalBinanceL205(h.store.db, bnKey).has(symbol), false);
    const planAfter = await h.ex.nativePreview({
      symbol,
      longVenue: 'binance',
      shortVenue: 'bybit',
      action: 'close',
      quantity: '0.01',
      slippageBps: 20,
    }, SESSION);
    assert.ok(planAfter.id);
  } finally {
    wired.close();
    h.dispose();
    rmSync(l205Dir, { recursive: true, force: true });
  }
});

test('P1-4 动态实盘连接器 L207 读途吊销与 Lighter 成交翻页保护：Bitget 经典/UTA、Gate、Lighter、Hyperliquid、Aster', async () => {
  const now = 1_770_000_000_000;
  const orderReq: OrderRequest = {
    clientOrderId: 'pa1-0123456789abcdef01234567-0',
    symbol: 'BTCUSDT',
    side: 'buy',
    positionSide: 'long',
    quantity: '0.01',
    type: 'limit',
    limitPrice: '80000',
    timeInForce: 'ioc',
    reduceOnly: false,
  };

  // 1. Bitget 经典账户：查单返回 40109 查无期间凭据文件被吊销，严禁返回 null（误证未创建）；零成交带非零 priceAvg 按矛盾拒采信
  {
    let bgKey: BitgetKey | null = {
      userId: 'BG_U1',
      apiKey: 'bg-k1',
      apiSecret: 'bg-s1',
      passphrase: 'bg-p1',
      credentialVersion: 1,
    };
    const binding: AccountBinding = { venue: 'bitget', environment: 'mainnet', accountId: 'BG_U1', accountMode: 'one-way', credentialVersion: 1 };
    let mode: 'revoke-on-not-found' | 'zero-fill-nonzero-avg' = 'revoke-on-not-found';
    const bgConn = createBitgetConnector({
      credentials: () => bgKey,
      now: () => now,
      fetchImpl: async (url) => {
        const u = new URL(url);
        if (u.pathname === '/api/v2/public/time') return json({ code: '00000', msg: 'success', data: { serverTime: String(now) } });
        if (u.pathname === '/api/v2/mix/market/contracts') {
          return json({
            code: '00000',
            data: [{
              symbol: 'BTCUSDT', baseCoin: 'BTC', quoteCoin: 'USDT', supportMarginCoins: ['USDT'],
              symbolType: 'perpetual', symbolStatus: 'normal', offTime: '-1', limitOpenTime: '-1',
              sizeMultiplier: '0.0001', minTradeNum: '0.0001', pricePlace: '1', priceEndStep: '1', volumePlace: '4',
              minTradeUSDT: '5', maxOrderQty: '100', maxMarketOrderQty: '50',
            }],
          });
        }
        if (u.pathname === '/api/v2/mix/order/detail') {
          if (mode === 'revoke-on-not-found') {
            bgKey = null; // 响应返回后、结果采信前本地磁盘凭据已吊销
            return json({ code: '40109', msg: 'The data of the order cannot be found' }, 400);
          }
          return json({
            code: '00000',
            data: {
              orderId: '991100',
              clientOid: orderReq.clientOrderId.replaceAll('-', ''),
              symbol: 'BTCUSDT',
              side: 'buy',
              orderType: 'limit',
              force: 'ioc',
              price: '80000',
              size: '0.01',
              baseVolume: '0',
              priceAvg: '79995.5',
              state: 'canceled',
              marginMode: 'crossed',
              marginCoin: 'USDT',
              posMode: 'one_way_mode',
              reduceOnly: 'NO',
              cTime: String(now),
              uTime: String(now),
            },
          });
        }
        if (u.pathname === '/api/v2/mix/order/fills') {
          return json({ code: '00000', data: { fillList: [], endId: '' } });
        }
        return json({ code: '50000', msg: 'unexpected' }, 500);
      },
    });
    await assert.rejects(
      bgConn.query(binding, orderReq, { signal: new AbortController().signal }),
      (err: unknown) => err instanceof VenueError && err.kind === 'read-failed',
    );

    bgKey = { userId: 'BG_U1', apiKey: 'bg-k1', apiSecret: 'bg-s1', passphrase: 'bg-p1', credentialVersion: 1 };
    mode = 'zero-fill-nonzero-avg';
    await assert.rejects(
      bgConn.query(binding, orderReq, { signal: new AbortController().signal }),
      (err: unknown) => err instanceof VenueError && err.kind === 'read-failed' && /零成交委托有非零均价/.test(err.message),
    );
  }

  // 2. Gate：查单返回 ORDER_NOT_FOUND 期间凭据被吊销，严禁返回 null
  {
    let gateKey: GateKey | null = { userId: 'GT_U1', apiKey: 'gt-k1', apiSecret: 'gt-s1', credentialVersion: 1 };
    const binding: AccountBinding = { venue: 'gate', environment: 'mainnet', accountId: 'GT_U1', accountMode: 'one-way', credentialVersion: 1 };
    const gateReq: OrderRequest = { ...orderReq, quantity: '0.01' };
    const gateConn = createGateConnector({
      credentials: () => gateKey,
      now: () => now,
      fetchImpl: async (url) => {
        const u = new URL(url);
        if (u.pathname === '/api/v4/futures/usdt/contracts/BTC_USDT') {
          return json({
            name: 'BTC_USDT', type: 'direct', quanto_multiplier: '0.0001',
            order_price_round: '0.1', order_size_min: 1, order_size_max: 1000000,
            in_delisting: false, mark_price: '80000', index_price: '80000',
            funding_rate: '0.0001', funding_interval: 28800, funding_next_apply: Math.floor(now / 1000) + 3600,
          });
        }
        if (u.pathname.startsWith('/api/v4/futures/usdt/orders/')) {
          gateKey = null;
          return json({ label: 'ORDER_NOT_FOUND', message: `order ${encodeGateClientOrderId(gateReq.clientOrderId)} not found` }, 404);
        }
        return json({ label: 'UNEXPECTED' }, 500);
      },
    });
    await assert.rejects(
      gateConn.query(binding, gateReq, { signal: new AbortController().signal }),
      (err: unknown) => err instanceof VenueError && err.kind === 'read-failed',
    );
  }

  // 3. Lighter：非字符串数值 next_cursor 拒绝静默截断；缺时间戳成交行禁止误触发时间窗早停；读途吊销拒绝返回
  {
    let ltKey: LighterKey | null = {
      venue: 'lighter',
      accountIndex: 42,
      apiKeyIndex: 5,
      privateKey: 'a1'.repeat(40),
      accountId: '42',
      credentialVersion: 1,
    };
    const binding: AccountBinding = { venue: 'lighter', environment: 'mainnet', accountId: '42', accountMode: 'one-way', credentialVersion: 1 };
    const coi = clientOrderIndexOf(orderReq.clientOrderId);
    let cursorShape: 'numeric' | 'missing-ts-two-pages' | 'revoke-mid-trades' = 'numeric';
    const stubSigner: LighterSigner = {
      signCreateOrder: () => ({ txType: 14, txInfo: '{}', txHash: '0x00' }),
      createAuthToken: () => 'auth-token-stub',
      close: () => {},
    };
    const ltConn = createLighterConnector({
      venue: 'lighter',
      credentials: () => ltKey,
      now: () => now,
      signerProblem: () => null,
      signerFactory: async () => stubSigner,
      fetchImpl: async (url) => {
        const u = new URL(url);
        if (u.pathname === '/api/v1/orderBookDetails') {
          return json({
            code: 200,
            order_book_details: [{
              symbol: 'BTC', market_id: 1, market_type: 'perp', status: 'active',
              funding_premium_multiplier: 100, multiplier: 1, quote_multiplier: 1,
              supported_size_decimals: 4, supported_price_decimals: 1,
              min_base_amount: '0.0001', min_quote_amount: '5', mark_price: '80000', index_price: '80000', current_funding_rate: '0.01',
            }],
          });
        }
        if (u.pathname === '/api/v1/accountOrders') {
          return json({
            code: 200,
            orders: [{
              order_id: '5001',
              client_order_index: coi,
              market_index: 1,
              owner_account_index: 42,
              is_ask: false,
              reduce_only: false,
              type: 'market',
              time_in_force: 'immediate-or-cancel',
              price: '80000.0',
              initial_base_amount: '0.01',
              filled_base_amount: '0.01',
              remaining_base_amount: '0',
              status: 'filled',
              created_at: now,
              updated_at: now,
            }],
          });
        }
        if (u.pathname === '/api/v1/trades') {
          const cur = u.searchParams.get('cursor');
          if (cursorShape === 'numeric') {
            return json({
              code: 200,
              trades: [{ trade_id: '1', market_id: 1, bid_id: '5001', bid_account_id: 42, bid_client_id: coi, size: '0.005', price: '80000', timestamp: now }],
              next_cursor: 98765,
            });
          }
          if (!cur) {
            // 第一页含两条已越过 5 分钟窗口的严格递减历史成交，以及一条 timestamp 缺失的记录；不得早停跳过第二页的真实成交
            return json({
              code: 200,
              trades: [
                { trade_id: '90', market_id: 1, bid_id: '4999', bid_account_id: 42, size: '0.01', price: '79000', timestamp: now - 400_000 },
                { trade_id: '89', market_id: 1, bid_id: '4998', bid_account_id: 42, size: '0.01', price: '79000', timestamp: now - 500_000 },
                { trade_id: '88', market_id: 1, bid_id: '4997', bid_account_id: 42, size: '0.01', price: '79000' },
              ],
              next_cursor: 'page-2',
            });
          }
          if (cursorShape === 'revoke-mid-trades') ltKey = null;
          return json({
            code: 200,
            trades: [
              { trade_id: '91', market_id: 1, bid_id: '5001', bid_account_id: 42, bid_client_id: coi, size: '0.01', price: '79990', timestamp: now },
            ],
            next_cursor: '',
          });
        }
        return json({ code: 500 }, 500);
      },
    });

    await assert.rejects(
      ltConn.query(binding, orderReq, { signal: new AbortController().signal }),
      (err: unknown) => err instanceof VenueError && err.kind === 'read-failed' && /游标格式无效/.test(err.message),
    );

    cursorShape = 'missing-ts-two-pages';
    const okReport = await ltConn.query(binding, orderReq, { signal: new AbortController().signal });
    assert.equal(okReport?.status, 'filled');
    assert.equal(okReport?.filledQuantity, '0.01');
    assert.equal(okReport?.averagePrice, '79990');

    cursorShape = 'revoke-mid-trades';
    await assert.rejects(
      ltConn.query(binding, orderReq, { signal: new AbortController().signal }),
      (err: unknown) => err instanceof VenueError && err.kind === 'read-failed',
    );
  }

  // 4. Hyperliquid 与 Aster：查单/账户快照读途本地凭据吊销时按 read-failed 拒绝返回
  {
    const hlAddr = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    let hlKey: HyperliquidKey | null = { address: hlAddr, privateKey: `0x${'11'.repeat(32)}`, credentialVersion: 1, validUntil: now + 86_400_000 };
    const hlBinding: AccountBinding = { venue: 'hyperliquid', environment: 'mainnet', accountId: hlAddr, accountMode: 'one-way', credentialVersion: 1 };
    const hlFetch = async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { type?: string };
      if (body.type === 'orderStatus') {
        hlKey = null;
        return json({ status: 'unknownOid' });
      }
      return json({ error: 'unexpected' }, 500);
    };
    const hlConn = createHyperliquidConnector({
      credentials: () => hlKey,
      market: createHyperliquidMarket({ fetchImpl: hlFetch, now: () => now }),
      fetchImpl: hlFetch,
      now: () => now,
    });
    assert.ok(toCloid(orderReq.clientOrderId));
    await assert.rejects(
      hlConn.query(hlBinding, orderReq, { signal: new AbortController().signal }),
      (err: unknown) => err instanceof VenueError && err.kind === 'read-failed',
    );

    const asterUser = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    let asterKey: AsterKey | null = {
      user: asterUser,
      signer: '0xcccccccccccccccccccccccccccccccccccccccc',
      privateKey: `0x${'22'.repeat(32)}`,
      credentialVersion: 1,
    };
    const asterBinding: AccountBinding = { venue: 'aster', environment: 'mainnet', accountId: asterUser, accountMode: 'one-way', credentialVersion: 1 };
    const asterConn = createAsterConnector({
      credentials: () => asterKey,
      now: () => now,
      fetchImpl: async (url) => {
        const u = new URL(url);
        if (u.pathname === '/fapi/v3/openOrders') {
          asterKey = null; // 活动委托读回后、后续账户/持仓读取前吊销凭据
          return json([]);
        }
        return json({ positions: [], assets: [] });
      },
    });
    await assert.rejects(
      asterConn.account(asterBinding, ['BTCUSDT'], { signal: new AbortController().signal }),
      (err: unknown) => err instanceof VenueError && err.kind === 'read-failed',
    );
  }
});

test('P2-5 L205 rh-lighter USDG 归一化与 module-http 只读令牌模块层自守卫', async () => {
  // 1) rh-lighter 结算币 USDG 统一归一为 <BASE>USDT，其他非 USDG 场所不误拼 USDT
  assert.equal(normalizeL205Symbol('NVDA-USDG', 'rh-lighter'), 'NVDAUSDT');
  assert.equal(normalizeL205Symbol('NVDA/USDG', 'rh-lighter'), 'NVDAUSDT');
  assert.equal(normalizeL205Symbol('NVDA_USDG', 'rh-lighter'), 'NVDAUSDT');
  assert.equal(normalizeL205Symbol('NVDAUSDG', 'rh-lighter'), 'NVDAUSDT');
  assert.equal(normalizeL205Symbol('FOOUSDG', 'gate'), 'FOOUSDG');

  // 2) nativeSpreadHttp：仅 state 与 symbols 对 read-token 放行，其余 GET 与全部 POST 在 readJson 前拦截 401 session
  let readJsonCalled = 0;
  const http = nativeSpreadHttp(
    {
      nativeConfigured: () => true,
      nativeRequestStatus: () => ({ state: 'unknown' }),
      nativeState: () => ({ ok: true }),
      refreshNativePortfolio: async () => ({ refreshed: true }),
      markNativeManual: () => ({ marked: true }),
      nativePreview: async () => ({ preview: true }),
      startNative: () => ({ started: true }),
      pauseNative: () => ({ paused: true }),
      previewNativeControl: () => ({ controlPreview: true }),
      confirmNativeControl: () => ({ controlConfirmed: true }),
      stopNative: () => ({ stopped: true }),
      acknowledgeNativeAdl: () => ({ acked: true }),
    },
    {
      varSession: { view: () => ({ configured: false }), update: async () => ({}) },
      hlAccount: { view: () => ({ configured: false }), update: async () => ({}), remove: async () => ({}) },
      venueAccounts: {
        gate: { view: () => ({ configured: false }), update: async () => ({}), remove: async () => ({}) },
      },
      cexAccounts: () => ({}),
      symbols: () => ({ symbols: ['BTCUSDT'], core: ['BTCUSDT'], source: 'static' }),
      details: async () => ({ pair: true }),
      funding: async () => ({ funding: true }),
    },
  );

  const makeReadTokenReq = (method: 'GET' | 'POST', path: string) => ({
    url: new URL(`http://localhost${path}`),
    method,
    params: [],
    signal: new AbortController().signal,
    access: 'read-token' as const,
    scopes: ['portfolio' as const],
    async readJson() {
      readJsonCalled++;
      return {};
    },
    guardReply: () => {},
  });

  for (const route of http.routes) {
    if (typeof route.path !== 'string') continue;
    if (route.method === 'GET' && (route.path === '/api/native-spread/state' || route.path === '/api/native-spread/symbols')) {
      const res = await route.handle(makeReadTokenReq('GET', route.path));
      assert.equal('status' in res ? res.status : 0, 200, `${route.path} 应对 read-token 保持可读`);
      continue;
    }
    await assert.rejects(
      async () => route.handle(makeReadTokenReq(route.method as 'GET' | 'POST', route.path as string)),
      (err: unknown) => err instanceof ContractError && err.status === 401 && err.code === 'session',
      `${route.method} ${route.path} 必须在模块层拒绝 read-token`,
    );
  }
  assert.equal(readJsonCalled, 0, '未通过 session 鉴权的 POST 请求不得提前解析请求体');
});
