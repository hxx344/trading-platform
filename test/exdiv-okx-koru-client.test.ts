// OKX 原生 1:3 客户端、公开行情、精度定价、专户 0600/L207 吊销与同 UID 锁单测（全离线，零实盘请求）。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { cmp } from '../src/decimal.ts';
import { createOkxKoruEngine } from '../src/exdiv-arb/okx-koru/engine.ts';
import { createOkxKoruClient } from '../src/exdiv-arb/okx-koru/okx-client.ts';
import { createOkxKoruMarket } from '../src/exdiv-arb/okx-koru/okx-market.ts';
import {
  ceilToTick,
  computeIocLimitPx,
  computeKoruHedgeQty,
  computeOkxKoruMetrics,
  floorToStep,
  floorToTick,
} from '../src/exdiv-arb/okx-koru/pricing.ts';
import { openOkxKoruStore } from '../src/exdiv-arb/okx-koru/store.ts';
import {
  defaultOkxKoruConfig,
  EXDIV_OKX_ACCOUNT_FILE,
  formatOkxKoruClOrdId,
  isOkxKoruClOrdId,
  OKX_EWY_INST_ID,
  OKX_EWY_ULY,
  OKX_GROUP4_DEFAULT_MAKER_FEE_BP,
  OKX_GROUP4_DEFAULT_TAKER_FEE_BP,
  OKX_KORU_CL_ORD_ID_RE,
  OKX_KORU_DB_FILE,
  OKX_KORU_INST_ID,
  OKX_KORU_ULY,
  OKX_KORU_VERIFIED_SPECS,
  type OkxKoruLegQuote,
  type OkxKoruPosition,
} from '../src/exdiv-arb/okx-koru/types.ts';
import { FAKE_OKX_CREDENTIALS, FAKE_OKX_UID, FakeOkxKoru, OKX_ALGO_ORD_TYPES } from './helpers/fake-okx-koru.ts';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';

const signal = () => new AbortController().signal;

test('确定性 25 位 clOrdId 编码与正则校验严格符合 OKX 32 位以内字母数字规则', () => {
  const roles = ['mo', 'ho', 'mc', 'hc', 'rb', 'rh', 'rr'] as const;
  for (const role of roles) {
    const id = formatOkxKoruClOrdId('0123456789abcd', role, 42, 3);
    assert.equal(id, `ek10123456789abcd${role}004203`);
    assert.equal(id.length, 25);
    assert.ok(id.length <= 32);
    assert.equal(OKX_KORU_CL_ORD_ID_RE.test(id), true);
    assert.equal(isOkxKoruClOrdId(id), true);
  }
  assert.equal(isOkxKoruClOrdId('manual-order-123'), false);
  assert.equal(isOkxKoruClOrdId('ek10123456789abcdXX000100'), false);
  assert.throws(() => formatOkxKoruClOrdId('short', 'mo', 1, 0));
  assert.throws(() => formatOkxKoruClOrdId('0123456789abcd', 'mo', 10_000, 0));
  assert.throws(() => formatOkxKoruClOrdId('0123456789abcd', 'mo', 1, 100));
});

test('OKX 客户端签名、50102 时钟偏移单次校时自愈、acctLv/权限/IP 核验与本地 HTTP Server 互通', async t => {
  const fake = new FakeOkxKoru(Date.UTC(2026, 11, 22, 16, 0, 0));

  // 1. 模拟服务端时钟比本机快 60s -> 首次触发 50102 -> 自动调 /api/v5/public/time 校时并重发 1 次通过
  fake.serverClockSkewMs = 60_000;
  const client = createOkxKoruClient({ fetchImpl: fake.fetch, now: () => fake.clock });
  const verified = await client.verifyCredentials(FAKE_OKX_CREDENTIALS, signal());
  assert.equal(verified.uid, FAKE_OKX_UID);
  assert.equal(verified.posMode, 'one-way');
  assert.ok(fake.count('GET /api/v5/public/time') >= 1, '遇到 50102 必须同步 /api/v5/public/time 校时重试');

  // 2. 切换双向持仓模式（long_short_mode）与 acctLv=3 多币种全仓均可通过
  fake.serverClockSkewMs = 0;
  fake.posMode = 'long_short_mode';
  fake.acctLv = '3';
  const hedgeVerified = await client.verifyCredentials(FAKE_OKX_CREDENTIALS, signal());
  assert.equal(hedgeVerified.posMode, 'hedge');

  // 3. 简单模式（acctLv=1）、开启提现权限、未绑 IP 必须明确拒接
  fake.acctLv = '1';
  await assert.rejects(() => client.verifyCredentials(FAKE_OKX_CREDENTIALS, signal()), /简单模式|acctLv|全仓|2|3/);

  fake.acctLv = '2';
  fake.perm = 'read_only,trade,withdraw';
  await assert.rejects(() => client.verifyCredentials(FAKE_OKX_CREDENTIALS, signal()), /提现|权限/);

  fake.perm = 'read_only,trade';
  fake.ip = '';
  await assert.rejects(() => client.verifyCredentials(FAKE_OKX_CREDENTIALS, signal()), /IP/);

  // 4. 启动本地 127.0.0.1 HTTP Server 验证 baseUrl 端到端签名链路（零外网）
  fake.ip = '203.0.113.10';
  fake.posMode = 'net_mode';
  const srv = await fake.startServer();
  t.after(() => srv.close());
  const httpClient = createOkxKoruClient({ baseUrl: srv.baseUrl, now: () => fake.clock });
  const viaHttp = await httpClient.verifyCredentials(FAKE_OKX_CREDENTIALS, signal());
  assert.equal(viaHttp.uid, FAKE_OKX_UID);
  assert.equal(viaHttp.posMode, 'one-way');

  // 5. queryOrder 51603 返回 null、readPendingOrders 覆盖全部 7 类条件单（含 iceberg）、readOrderFills 多页分页（>100条）与重复 tradeId 去重
  assert.equal(
    await client.queryOrder(FAKE_OKX_CREDENTIALS, { instId: OKX_EWY_INST_ID, clOrdId: formatOkxKoruClOrdId('11223344556677', 'mo', 99, 0) }, signal()),
    null,
    '51603 查无订单必须返回 null',
  );
  for (const algoType of OKX_ALGO_ORD_TYPES) {
    fake.addForeignAlgo(OKX_KORU_INST_ID, algoType);
  }
  const pending = await client.readPendingOrders(FAKE_OKX_CREDENTIALS, signal());
  assert.equal(pending.algos.length, OKX_ALGO_ORD_TYPES.length, 'readPendingOrders 须覆盖全部 7 类条件单（含 iceberg）');
  assert.ok(pending.algos.some(a => a.ordType === 'iceberg'), 'readPendingOrders 必须检出 iceberg 冰山策略委托');

  const fillOrdId = '9001234567890001';
  for (let i = 0; i < 105; i++) {
    fake.fills.push({
      instType: 'SWAP',
      instId: OKX_EWY_INST_ID,
      tradeId: String(800_000 + i),
      ordId: fillOrdId,
      clOrdId: formatOkxKoruClOrdId('11223344556677', 'mo', 1, 0),
      billId: String(900_000 + i),
      fillPx: '118.48',
      fillSz: '1',
      side: 'buy',
      posSide: 'net',
      execType: 'M',
      feeCcy: 'USDT',
      fee: '-0.02',
      ts: String(fake.clock + i),
    });
  }
  // 注入一条与第 0 条相同 tradeId 但不同 billId 的重复成交，验证分页去重
  fake.fills.push({ ...fake.fills[0]!, billId: '999999' });
  const allFills = await client.readOrderFills(FAKE_OKX_CREDENTIALS, { instId: OKX_EWY_INST_ID, ordId: fillOrdId }, signal());
  assert.equal(allFills.length, 105, '多页 fills（105 条 + 1 条重复 tradeId）去重后应恰好 105 条');
  assert.ok(fake.count('GET /api/v5/trade/fills') >= 2, '超过 100 条须触发多页游标翻页');

  // 6. createOkxKoruMarket.fetchAll 直调校验
  const market = createOkxKoruMarket({ fetchImpl: fake.fetch, now: () => fake.clock });
  const both = await market.fetchAll(signal());
  assert.equal(both.ewy.indexPrice, '118.49');
  assert.equal(both.koru.indexPrice, '42.900');
  assert.equal(both.ewy.bids.length, 20);
  assert.equal(both.koru.asks.length, 20);
});

test('公开行情严格读取 /api/v5/market/index-tickers（EWY-USDT/KORU-USDT）、对齐实查规格并校验鲜度与倒挂盘口', async t => {
  const dir = makeTempDir('tp-okx-koru-mkt-');
  const fake = new FakeOkxKoru(Date.UTC(2026, 11, 22, 16, 0, 0));
  const engine = createOkxKoruEngine({
    dataDir: dir,
    fetchImpl: (url, init) => fake.fetch(url, init),
    now: () => fake.clock,
    sleep: async (ms) => { fake.clock += ms; },
  });
  t.after(() => { engine.close(); removeTempDir(dir); });

  const view = await engine.refreshMarket(signal());
  assert.equal(view.market.fresh, true);
  assert.equal(view.market.indexFresh, true);
  assert.equal(view.market.staleReason, null);

  // 核对指数端点确为 /api/v5/market/index-tickers 且查询 EWY-USDT 与 KORU-USDT
  const idxCalls = fake.callsFor('GET /api/v5/market/index-tickers');
  const idxIds = new Set(idxCalls.map(c => c.params.get('instId')));
  assert.ok(idxIds.has(OKX_EWY_ULY), '须读取 EWY-USDT 指数价');
  assert.ok(idxIds.has(OKX_KORU_ULY), '须读取 KORU-USDT 指数价');

  // 核对两腿实查规格完全对齐 OKX_KORU_VERIFIED_SPECS
  const ewySpec = view.market.ewy.spec!;
  const koruSpec = view.market.koru.spec!;
  assert.equal(ewySpec.ctVal, OKX_KORU_VERIFIED_SPECS[OKX_EWY_INST_ID].ctVal);
  assert.equal(ewySpec.lotSz, '0.01');
  assert.equal(ewySpec.tickSz, '0.01');
  assert.equal(ewySpec.lever, '50');
  assert.equal(ewySpec.maxMktSz, '1400');
  assert.equal(ewySpec.groupId, '4');
  assert.equal(ewySpec.instCategory, '3');

  assert.equal(koruSpec.ctVal, OKX_KORU_VERIFIED_SPECS[OKX_KORU_INST_ID].ctVal);
  assert.equal(koruSpec.lotSz, '0.01');
  assert.equal(koruSpec.tickSz, '0.001');
  assert.equal(koruSpec.lever, '20');
  assert.equal(koruSpec.maxMktSz, '47000');
  assert.equal(koruSpec.groupId, '4');
  assert.equal(koruSpec.instCategory, '3');
  assert.equal(view.market.koru.fundingIntervalHours, 8);
  assert.equal(view.market.ewy.indexPrice, '118.49');
  assert.equal(view.market.koru.indexPrice, '42.900');

  // 1. 指数价缺失 -> indexFresh 必须为 false（fail-closed）
  fake.indexFaults[OKX_KORU_ULY] = 'missing';
  const missingIdx = await engine.refreshMarket(signal());
  assert.equal(missingIdx.market.indexFresh, false);

  // 2. 指数价陈旧超 maxQuoteAgeMs -> indexFresh 为 false
  fake.indexFaults[OKX_KORU_ULY] = { staleByMs: 30_000 };
  const staleIdx = await engine.refreshMarket(signal());
  assert.equal(staleIdx.market.indexFresh, false);

  // 3. 双腿盘口时间偏斜超 maxPairSkewMs (8000ms) -> fresh 为 false
  fake.indexFaults[OKX_KORU_ULY] = 'ok';
  fake.bookFaults[OKX_KORU_INST_ID] = { staleByMs: 11_000 };
  const skewed = await engine.refreshMarket(signal());
  assert.equal(skewed.market.fresh, false);

  // 4. 倒挂盘口（bestBid >= bestAsk）-> 该腿报错且 fresh 为 false
  fake.bookFaults[OKX_KORU_INST_ID] = 'crossed';
  const crossed = await engine.refreshMarket(signal());
  assert.equal(crossed.market.fresh, false);
  assert.ok(crossed.market.koru.error || crossed.market.staleReason);
});

test('pricing.ts 十进制 L208 无浮点误差、3:1 指数换算、滑点限价与 groupId=4 费率/贴水/日化资金费', () => {
  // L208 经典 IEEE 754 边界（0.3 / 0.1 = 2.9999999999999996 绝不能误截为 0.2）
  assert.equal(cmp(floorToStep('0.3', '0.1'), '0.3'), 0);
  assert.equal(cmp(floorToStep('12.349', '0.01'), '12.34'), 0);
  assert.equal(cmp(floorToTick('118.499', '0.01'), '118.49'), 0);
  assert.equal(cmp(ceilToTick('42.6801', '0.001'), '42.681'), 0);
  assert.equal(cmp(ceilToTick('42.680', '0.001'), '42.680'), 0);

  // 3:1 指数换算：ΔQ_KORU = floor_lotSz(ΔQ_EWY * P_idx_EWY / (3 * P_idx_KORU))
  assert.equal(cmp(computeKoruHedgeQty('30', '120', '40', '0.01'), '30'), 0);
  // 10 * 118.49 / (3 * 42.900) = 1184.9 / 128.7 = 9.206682... -> floor 0.01 = 9.20
  assert.equal(cmp(computeKoruHedgeQty('10', '118.49', '42.900', '0.01'), '9.2'), 0);
  assert.equal(cmp(computeKoruHedgeQty('0', '118.49', '42.900', '0.01'), '0'), 0);

  // 滑点保护限价：sell 向下 floorToTick，buy 向上 ceilToTick
  // sell: 42.680 * (1 - 35/10000) = 42.53062 -> floor 0.001 = 42.530
  assert.equal(cmp(computeIocLimitPx('sell', '42.680', 35, '0.001'), '42.53'), 0);
  // buy: 42.700 * (1 + 35/10000) = 42.84945 -> ceil 0.001 = 42.850
  assert.equal(cmp(computeIocLimitPx('buy', '42.700', 35, '0.001'), '42.85'), 0);

  // groupId=4 默认 2bp Maker / 5bp Taker 费率、进场贴水与日化净资金费
  const now = Date.UTC(2026, 11, 23, 20, 40, 0); // 15:40 ET（美股常规收盘前 20 分钟）
  const cfg = defaultOkxKoruConfig(now);
  assert.equal(cfg.makerFeeBp, OKX_GROUP4_DEFAULT_MAKER_FEE_BP);
  assert.equal(cfg.takerFeeBp, OKX_GROUP4_DEFAULT_TAKER_FEE_BP);

  const ewy: OkxKoruLegQuote = {
    instId: OKX_EWY_INST_ID,
    uly: OKX_EWY_ULY,
    spec: null,
    bids: [{ price: '118.48', size: '500' }],
    asks: [{ price: '118.50', size: '500' }],
    bestBid: '118.48',
    bestAsk: '118.50',
    mid: 118.49,
    bookSourceTs: now - 100,
    bookReceivedAt: now,
    indexPrice: '118.49',
    indexSourceTs: now - 100,
    indexReceivedAt: now,
    fundingRate: 0.0001, // 多头单期付 +1 bp，8h 一期 -> 3 bp/day，按 KORU 1× 口径乘 3 = +9 bp/day
    nextFundingRate: 0.0001,
    fundingTime: now + 3_600_000,
    nextFundingTime: now + 9 * 3_600_000,
    fundingIntervalHours: 8,
    fundingReceivedAt: now,
    effectiveBookAt: now - 100,
    effectiveIndexAt: now - 100,
    error: null,
  };
  const koru: OkxKoruLegQuote = {
    instId: OKX_KORU_INST_ID,
    uly: OKX_KORU_ULY,
    spec: null,
    bids: [{ price: '42.680', size: '500' }],
    asks: [{ price: '42.700', size: '500' }],
    bestBid: '42.680',
    bestAsk: '42.700',
    mid: 42.69,
    bookSourceTs: now - 100,
    bookReceivedAt: now,
    indexPrice: '42.900',
    indexSourceTs: now - 100,
    indexReceivedAt: now,
    fundingRate: -0.0001, // 负费率时 KORU 空头单期付 +1 bp，8h 一期 -> +3 bp/day
    nextFundingRate: -0.0001,
    fundingTime: now + 3_600_000,
    nextFundingTime: now + 9 * 3_600_000,
    fundingIntervalHours: 8,
    fundingReceivedAt: now,
    effectiveBookAt: now - 100,
    effectiveIndexAt: now - 100,
    error: null,
  };
  const flatPos: OkxKoruPosition = {
    status: 'flat',
    revision: 0,
    bindingUid: null,
    accountSource: null,
    posMode: null,
    ewyQty: '0',
    ewyAvgPx: null,
    koruQty: '0',
    koruAvgPx: null,
    initialEwyNotionalUsd: 0,
    realizedPnlUsd: 0,
    feesUsd: 0,
    attentionReason: null,
    openedAt: null,
    closedAt: null,
    updatedAt: now,
  };

  const metrics = computeOkxKoruMetrics({ config: cfg, ewy, koru, position: flatPos, now });
  assert.equal(Number(metrics.roundTripFeeKoruBp.toFixed(6)), 22);
  assert.equal(Number(metrics.roundTripFeeTotalBp.toFixed(6)), 5.5);
  assert.ok(metrics.koruEntryBasisBp !== null && metrics.koruEntryBasisBp > 45 && metrics.koruEntryBasisBp < 55, `KORU 进场贴水应约 51.3bp，实得 ${metrics.koruEntryBasisBp}`);
  assert.ok(metrics.dailyNetFundingKoruBp !== null && Math.abs(metrics.dailyNetFundingKoruBp - 12) < 0.5, `组合日化净资金费应约 +12bp，实得 ${metrics.dailyNetFundingKoruBp}`);
  assert.equal(metrics.pastCutoff, false);
  assert.equal(metrics.nyClose.inRebalanceWindow, true);
  assert.equal(metrics.nyClose.isEarlyClose, false);
});

test('专户 0600 落盘、L207 外部删档/篡改即时吊销、同 UID 锁互斥与高版本 SQLite fail-closed', async t => {
  const dir = makeTempDir('tp-okx-koru-acct-');
  const fake = new FakeOkxKoru(Date.UTC(2026, 11, 22, 16, 0, 0));

  // 1. SQLite 高版本 user_version fail-closed 拒绝打开
  const hiDir = makeTempDir('tp-okx-koru-hi-', t);
  const hiDb = new DatabaseSync(join(hiDir, OKX_KORU_DB_FILE));
  hiDb.exec('PRAGMA user_version = 99;');
  hiDb.close();
  assert.throws(() => openOkxKoruStore(hiDir), /99|版本/);

  // 2. 专户保存 0600 落盘且视图绝不回显明文 Secret/Passphrase
  let lockHeld = false;
  const engine = createOkxKoruEngine({
    dataDir: dir,
    fetchImpl: (url, init) => fake.fetch(url, init),
    now: () => fake.clock,
    acquireUidLock: (uid) => {
      assert.equal(uid, FAKE_OKX_UID);
      if (lockHeld) throw new ContractError(409, 'uid_lock_busy', '同 UID 写锁已被占用');
      lockHeld = true;
      return { release: () => { lockHeld = false; } };
    },
    sleep: async (ms) => { fake.clock += ms; },
  });
  t.after(() => { engine.close(); removeTempDir(dir); });

  const acctView = await engine.saveDedicatedAccount(FAKE_OKX_CREDENTIALS, signal());
  assert.equal(acctView.ready, true);
  assert.equal(acctView.sources.dedicated.configured, true);
  const acctJson = JSON.stringify(acctView);
  assert.equal(acctJson.includes(FAKE_OKX_CREDENTIALS.apiSecret), false, '账户视图不得回显 apiSecret');
  assert.equal(acctJson.includes(FAKE_OKX_CREDENTIALS.passphrase), false, '账户视图不得回显 passphrase');

  const acctFile = join(dir, EXDIV_OKX_ACCOUNT_FILE);
  assert.equal(existsSync(acctFile), true, '专户文件 exdiv-okx-account.json 须落盘');
  if (process.platform !== 'win32') {
    assert.equal(statSync(acctFile).mode & 0o777, 0o600, '专户文件权限须为 0600');
  }

  // 3. 同 UID 锁被外部占用时，执行开仓必须返回 409 uid_lock_busy 且零发单
  await engine.refreshMarket(signal());
  const preview = await engine.previewOpen({ totalNotionalUsd: 2000, sliceEwyNotionalUsd: 1500 }, signal());
  lockHeld = true;
  await assert.rejects(
    () => engine.executeOpen({ previewId: preview.previewId }, 'req-uid-lock-1', 'sess-1', signal()),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'uid_lock_busy',
  );
  assert.equal(fake.count('POST /api/v5/trade/order'), 0, '未取得 UID 锁严禁发单');
  lockHeld = false;

  // 4. L207：外部删除磁盘专户文件后，内存缓存必须即时失效且不复活旧文件
  rmSync(acctFile, { force: true });
  const afterDelete = engine.stateView();
  assert.equal(afterDelete.account.sources.dedicated.configured, false, '删档后 dedicated 必须立即吊销');
  assert.equal(afterDelete.account.ready, false);
  assert.equal(existsSync(acctFile), false, '删档后不得写回旧密钥');

  // 5. L207：磁盘文件被外部篡改为损坏 JSON 时 fail-closed
  writeFileSync(acctFile, '{corrupt-json', { mode: 0o600 });
  const afterCorrupt = engine.stateView();
  assert.equal(afterCorrupt.account.sources.dedicated.configured, false);
  assert.equal(afterCorrupt.account.ready, false);
  assert.ok(readFileSync(acctFile, 'utf8').startsWith('{corrupt'));
});

test('B-P1-7：首次写请求前未遇 50102 也须主动调用 /api/v5/public/time 校时，且 readPendingOrders 检出 iceberg 策略委托', async () => {
  // 1. 零时钟偏移、零 50102 场景下，新客户端首次 placeOrder 必须先调 /api/v5/public/time 再发 POST /api/v5/trade/order
  const fake = new FakeOkxKoru(Date.UTC(2026, 11, 22, 16, 0, 0));
  fake.serverClockSkewMs = 0;
  fake.inject50102Count = 0;
  const client = createOkxKoruClient({
    fetchImpl: (url, init) => fake.fetch(url, init),
    now: () => fake.clock,
  });

  assert.equal(fake.count('GET /api/v5/public/time'), 0);
  const placeRes = await client.placeOrder(
    FAKE_OKX_CREDENTIALS,
    {
      instId: OKX_EWY_INST_ID,
      clOrdId: formatOkxKoruClOrdId('aabbccddeeff01', 'mo', 1, 0),
      side: 'buy',
      posMode: 'one-way',
      posSide: 'net',
      ordType: 'post_only',
      px: '118.48',
      sz: '1',
      reduceOnly: false,
    },
    { signal: signal() },
  );
  assert.equal(placeRes.kind, 'accepted', '首次写请求校时后应正常受理');
  assert.equal(fake.count('GET /api/v5/public/time'), 1, '首次写请求前必须主动调用 1 次 /api/v5/public/time 校时');
  const timeIdx = fake.calls.findIndex(c => c.method === 'GET' && c.path === '/api/v5/public/time');
  const postIdx = fake.calls.findIndex(c => c.method === 'POST' && c.path === '/api/v5/trade/order');
  assert.ok(timeIdx >= 0 && postIdx > timeIdx, '/api/v5/public/time 必须在首次 POST /api/v5/trade/order 之前调用');

  // 2. 服务端存在 20s 时钟偏移（低于 30s 不会触发 50102）时，首次写请求提前校时直接一次通过
  const skewedFake = new FakeOkxKoru(Date.UTC(2026, 11, 22, 16, 0, 0));
  skewedFake.serverClockSkewMs = 20_000;
  const skewedClient = createOkxKoruClient({
    fetchImpl: (url, init) => skewedFake.fetch(url, init),
    now: () => skewedFake.clock,
  });
  const skewedPlace = await skewedClient.placeOrder(
    FAKE_OKX_CREDENTIALS,
    {
      instId: OKX_EWY_INST_ID,
      clOrdId: formatOkxKoruClOrdId('aabbccddeeff02', 'mo', 1, 0),
      side: 'buy',
      posMode: 'one-way',
      posSide: 'net',
      ordType: 'post_only',
      px: '118.48',
      sz: '1',
      reduceOnly: false,
    },
    { signal: signal() },
  );
  assert.equal(skewedPlace.kind, 'accepted');
  assert.equal(skewedFake.count('GET /api/v5/public/time'), 1);
  assert.equal(skewedFake.count('POST /api/v5/trade/order'), 1, '主动校时后单次 POST 即应成功');

  // 3. readPendingOrders 单独检出第 7 类 iceberg 冰山策略委托
  fake.foreignAlgos = [];
  fake.addForeignAlgo(OKX_EWY_INST_ID, 'iceberg', '980000000001');
  const pendingIceberg = await client.readPendingOrders(FAKE_OKX_CREDENTIALS, signal());
  assert.equal(pendingIceberg.algos.length, 1);
  assert.equal(pendingIceberg.algos[0]!.ordType, 'iceberg');
  assert.equal(pendingIceberg.algos[0]!.algoId, '980000000001');
});

test('B-P2-5：fetchInstrument 遇 ctVal !== 1 fail-closed 拒接；readOrderFills 强制 billId 严格递减拒绝重复与逆序', async t => {
  // 1. ctVal !== '1'（如 '10'）时 fetchInstrument 必须 fail-closed 拒接，且行情刷新判 fresh=false
  const dir = makeTempDir('tp-okx-koru-ctval-');
  const fake = new FakeOkxKoru(Date.UTC(2026, 11, 22, 16, 0, 0));
  fake.instruments[OKX_EWY_INST_ID] = {
    ...fake.instruments[OKX_EWY_INST_ID],
    ctVal: '10',
  };
  const market = createOkxKoruMarket({
    fetchImpl: (url, init) => fake.fetch(url, init),
    now: () => fake.clock,
  });
  const badLeg = await market.fetchLeg(OKX_EWY_INST_ID, signal());
  assert.equal(badLeg.spec, null, 'ctVal !== 1 时 spec 必须为 null（fail-closed）');
  assert.ok(badLeg.error !== null && badLeg.error.length > 0, 'ctVal !== 1 须返回明确错误说明');

  const engine = createOkxKoruEngine({
    dataDir: dir,
    fetchImpl: (url, init) => fake.fetch(url, init),
    now: () => fake.clock,
    sleep: async (ms) => { fake.clock += ms; },
  });
  t.after(() => { engine.close(); removeTempDir(dir); });
  const mktView = await engine.refreshMarket(signal());
  assert.equal(mktView.market.fresh, false, '合约面值非 1 时市场视图不得判 fresh');
  assert.equal(mktView.market.ewy.spec, null);

  // 2. readOrderFills 强制 billId 严格递减：同页重复 billId、同页逆序（递增）billId、跨页停滞 billId 一律拒绝防死循环
  const fillFake = new FakeOkxKoru(Date.UTC(2026, 11, 22, 16, 0, 0));
  const fillClient = createOkxKoruClient({
    fetchImpl: (url, init) => fillFake.fetch(url, init),
    now: () => fillFake.clock,
  });
  const ordId = '9008880000001';
  const makeFillRow = (tradeId: string, billId: string) => ({
    instType: 'SWAP',
    instId: OKX_EWY_INST_ID,
    tradeId,
    ordId,
    clOrdId: formatOkxKoruClOrdId('11223344556677', 'mo', 1, 0),
    billId,
    fillPx: '118.48',
    fillSz: '1',
    side: 'buy',
    posSide: 'net',
    execType: 'M',
    feeCcy: 'USDT',
    fee: '-0.02',
    ts: String(fillFake.clock),
  });

  // 2a. 同页重复 billId
  fillFake.script('GET /api/v5/trade/fills', () => new Response(
    JSON.stringify({
      code: '0',
      msg: '',
      data: [makeFillRow('7001', '900100'), makeFillRow('7002', '900100')],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  ));
  await assert.rejects(
    () => fillClient.readOrderFills(FAKE_OKX_CREDENTIALS, { instId: OKX_EWY_INST_ID, ordId }, signal()),
    /billId|递减|游标|分页|成交/,
    '同页出现重复 billId 必须 fail-closed 拒接',
  );

  // 2b. 同页逆序（递增）billId
  fillFake.script('GET /api/v5/trade/fills', () => new Response(
    JSON.stringify({
      code: '0',
      msg: '',
      data: [makeFillRow('7003', '900100'), makeFillRow('7004', '900105')],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  ));
  await assert.rejects(
    () => fillClient.readOrderFills(FAKE_OKX_CREDENTIALS, { instId: OKX_EWY_INST_ID, ordId }, signal()),
    /billId|递减|游标|分页|成交/,
    '同页出现逆序（递增）billId 必须 fail-closed 拒接',
  );

  // 2c. 跨页重复/倒退 billId（满页 100 条触发翻页，第 2 页返回与第 1 页末尾相同的 billId 试图制造死循环）
  const page1 = Array.from({ length: 100 }, (_, i) => makeFillRow(String(7100 + i), String(950_000 - i)));
  fillFake.script('GET /api/v5/trade/fills', () => new Response(
    JSON.stringify({ code: '0', msg: '', data: page1 }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  ));
  fillFake.script('GET /api/v5/trade/fills', () => new Response(
    JSON.stringify({ code: '0', msg: '', data: [makeFillRow('7999', String(950_000 - 99))] }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  ));
  await assert.rejects(
    () => fillClient.readOrderFills(FAKE_OKX_CREDENTIALS, { instId: OKX_EWY_INST_ID, ordId }, signal()),
    /billId|递减|游标|分页|成交/,
    '跨页游标未严格递减必须 fail-closed 拒绝死循环',
  );
});
