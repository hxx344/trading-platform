// Lighter 同 L1 1..4 子账户分片（160 tx/min）、litLease/advanced 档位与 LIT 租金缓冲感知、
// Inventory-Skewed Double-Maker 被动内移配平 + 超时有界 IOC + 双道反马丁硬帽单测与 R3 失败路径测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  decodeDexKeysFile,
  encodeDexKeys,
  guardedAccounts,
  lighterAccountIndicesOf,
  parseDexAccounts,
  takeDexKeys,
  DEX_KEYS_ENV,
} from '../src/dex/keys.ts';
import {
  accountHashOf,
  createLiveKeysStore,
  effectiveEntropyKey,
  lighterKeyAccountIndices,
  LiveKeysError,
  LIVE_KEYS_FILE,
  parseLiveKeys,
} from '../src/varlighter/livekeys.ts';
import {
  createLighterPrivateShardPool,
  LighterPrivateStream,
} from '../src/varlighter/lighter-private.ts';
import {
  createShardedLighterTrader,
  LIGHTER_RATE_WINDOW_MS,
  LIGHTER_STANDARD_TX_PER_MIN,
  LIGHTER_POST_ONLY_EXPIRY_MS,
  ORDER_EXPIRY_MS,
  type LighterOrderSigner,
  type VenueOrder,
  type VenueTrader,
} from '../src/varlighter/orders.ts';
import {
  DEFAULT_LIGHTER_FEE_TIERS,
  fetchLighterAccountTierStatus,
  LIGHTER_LIT_STAKING_POOL_INDEX,
  recognizeLighterAccountTier,
  summarizeLighterTierDisplay,
} from '../src/varlighter/lighter-tier.ts';
import { fetchLighterAccountWithTier } from '../src/varlighter/accounts.ts';
import {
  computeInventorySkewBps,
  createDoubleMakerEngine,
  DOUBLE_MAKER_CLIENT_ID_MAX,
  DOUBLE_MAKER_CLIENT_ID_MIN,
  DoubleMakerConfigError,
  evaluateDoubleMakerRiskCaps,
  parseDoubleMakerConfig,
  type DoubleMakerOrderIntent,
  type DoubleMakerPairSpec,
  type DoubleMakerPersistedState,
} from '../src/varlighter/double-maker.ts';
import { LIVE_CLIENT_ID_MAX, createLiveTrader } from '../src/varlighter/live.ts';
import { SCALP_CLIENT_ID_BASE, SCALP_CLIENT_ID_MAX, SCALP_LIVE_ACTIVE_KEY } from '../src/varlighter/scalp-live.ts';
import { BENCH_CLIENT_ID_BASE, BENCH_CLIENT_ID_MAX } from '../src/varlighter/order-bench.ts';
import { DEFAULT_MAKER_CONFIG, MAKER_CLIENT_ID_MAX, MAKER_CLIENT_ID_MIN, MAKER_CONFIG_KEY, MAKER_LIVE_STATE_KEY } from '../src/varlighter/maker-types.ts';
import { VarLighterError } from '../src/varlighter/errors.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { createVarLighterEngine } from '../src/varlighter/engine.ts';
import type { FetchLike, SocketLike } from '../src/varlighter/feeds.ts';
import type { MarketSpec } from '../src/varlighter/model.ts';

const FAKE_LT_PRIV = 'ab'.repeat(40);
const FAKE_HL_PRIV = '11'.repeat(32);
const FAKE_HL_ADDR = '0x00000000000000000000000000000000000000aB';
const FAKE_HL_SUB = '0x00000000000000000000000000000000000000cD';
const MAX_ACC = 2 ** 48 - 2;

const LT_MARKET: MarketSpec = {
  venue: 'lighter',
  symbol: 'NEAR',
  name: 'NEAR',
  id: 7,
  mark: 5.0,
  index: 5.0,
  fundingHourly: 0,
  sizeDecimals: 2,
  priceDecimals: 3,
  minBase: 0.1,
  minQuote: 1,
  takerFeeBps: 0,
};

const HL_MARKET: MarketSpec = {
  venue: 'xyz',
  symbol: 'NEAR',
  name: 'NEAR',
  id: 3,
  coin: 'xyz:NEAR',
  mark: 5.0,
  index: 5.0,
  fundingHourly: 0,
  sizeDecimals: 2,
  priceDecimals: 3,
  minBase: 0.1,
  minQuote: 1,
  takerFeeBps: 0.864,
};

const jsonResp = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('策略 3B (1)：dex/keys 与 livekeys 向后兼容 1..4 accountIndices 去重校验、可选 hl 地址、L211 私钥拦截与 L207 文件吊销', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'strat4-keys-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. TP_DEX_KEYS 编解码：1..4 分片去重并保持顺序，支持 2^48 - 2 顶界与可选 hl 主盘地址
  const shards = [40671, MAX_ACC, 40671, MAX_ACC - 1, MAX_ACC - 2];
  const encoded = encodeDexKeys({
    lighter: { accountIndex: 40671, accountIndices: shards },
    hl: { address: FAKE_HL_ADDR },
  });
  const decoded = decodeDexKeysFile(encoded);
  assert.deepEqual(decoded, {
    lighter: { accountIndex: 40671, accountIndices: [40671, MAX_ACC, MAX_ACC - 1, MAX_ACC - 2] },
    hl: { address: FAKE_HL_ADDR.toLowerCase() },
  });
  assert.deepEqual(lighterAccountIndicesOf(decoded.lighter!), [40671, MAX_ACC, MAX_ACC - 1, MAX_ACC - 2]);
  assert.deepEqual(lighterAccountIndicesOf({ accountIndex: 999 }), [999]);

  // L211 边界：拒绝超 4 个不同分片、空数组、负数、超 2^48-2、未知字段或夹带 privateKey
  for (const bad of [
    { version: 1, lighter: { accountIndices: [] } },
    { version: 1, lighter: { accountIndices: [1, 2, 3, 4, 5] } },
    { version: 1, lighter: { accountIndex: 1, accountIndices: [2, 3, 4, 5] } },
    { version: 1, lighter: { accountIndices: [-1] } },
    { version: 1, lighter: { accountIndices: [MAX_ACC + 1] } },
    { version: 1, lighter: { accountIndices: [1.5] } },
    { version: 1, lighter: { accountIndices: [1], privateKey: FAKE_LT_PRIV } },
    { version: 1, hl: { address: FAKE_HL_ADDR, privateKey: FAKE_HL_PRIV } },
    { version: 1, hl: { address: '0x1234' } },
    { version: 1, unknownVenue: { address: FAKE_HL_ADDR } },
  ]) {
    assert.throws(() => parseDexAccounts(bad), `应当拒绝非法配置: ${JSON.stringify(bad)}`);
  }

  // L207：TP_DEX_KEYS 文件被删除或被篡改后立即停止返回内存中的旧账户
  const envFile = path.join(dir, 'dex-keys.env');
  writeFileSync(envFile, encoded);
  const taken = takeDexKeys({ [DEX_KEYS_ENV]: encoded.trim().slice(DEX_KEYS_ENV.length + 1) });
  const source = guardedAccounts(taken, envFile);
  assert.equal(source().problem, null);
  assert.deepEqual(source().accounts.lighter?.accountIndices?.length, 4);
  rmSync(envFile);
  assert.deepEqual(source().accounts, {});
  assert.match(source().problem ?? '', /已删除/);

  // 2. live-keys.json：支持 1..4 正整数分片与可选 hl（含 master 子账户），拒绝 0 号分片、主钱包私钥与未知字段
  const store = createLiveKeysStore(dir);
  store.set('lighter', {
    accountIndices: ['1001', 1002, 1001, MAX_ACC, 1004],
    apiKeyIndex: 6,
    privateKey: FAKE_LT_PRIV,
  });
  store.setHl!({
    address: FAKE_HL_SUB,
    master: FAKE_HL_ADDR,
    privateKey: FAKE_HL_PRIV,
  });
  const read1 = store.read();
  assert.equal(read1.problem, null);
  assert.deepEqual(lighterKeyAccountIndices(read1.keys.lighter!), [1001, 1002, MAX_ACC, 1004]);
  assert.equal(read1.keys.lighter!.accountIndex, 1001);
  assert.equal(effectiveEntropyKey('hl', read1.keys)?.address, FAKE_HL_SUB.toLowerCase());
  assert.equal(effectiveEntropyKey('hl', read1.keys)?.master, FAKE_HL_ADDR.toLowerCase());
  assert.equal(store.view().lighter, true);
  assert.equal(store.view().hl, true);
  assert.ok(!JSON.stringify(store.view()).includes('1001') && !JSON.stringify(store.accounts()).includes(FAKE_LT_PRIV.slice(0, 12)));
  assert.ok(accountHashOf('hl', store.accounts()));
  assert.notEqual(
    accountHashOf('lighter', { lighter: { accountIndex: 1001 } }),
    accountHashOf('lighter', store.accounts()),
    '多分片指纹须与单账户区分',
  );

  for (const badLive of [
    { version: 1, lighter: { accountIndices: [0, 1001], apiKeyIndex: 5, privateKey: FAKE_LT_PRIV } },
    { version: 1, lighter: { accountIndices: [1, 2, 3, 4, 5], apiKeyIndex: 5, privateKey: FAKE_LT_PRIV } },
    { version: 1, lighter: { accountIndices: [1], apiKeyIndex: 5, privateKey: FAKE_LT_PRIV, extra: 1 } },
  ]) {
    assert.throws(() => parseLiveKeys(badLive), LiveKeysError);
  }

  // L207：删除 live-keys.json 立即吊销全部内存缓存凭据
  rmSync(path.join(dir, LIVE_KEYS_FILE));
  assert.deepEqual(store.read(), { keys: {}, problem: null });
  assert.equal(store.view().lighter, false);
  assert.equal(store.view().hl, undefined);
});

test('策略 3B (2)：4 子号 160 tx/min 令牌桶轮转、分片独立 serial Nonce 零队头阻塞、原 accountIndex 严格查撤路由与 L084 撤单豁免', async () => {
  const SHARDS = [1001, 1002, 1003, 1004] as const;
  let clock = 1_800_000_000_000;
  let mono = 10_000;

  const sendCountByShard = new Map<number, number>();
  const queryShardByClientId = new Map<number, number[]>();
  const cancelShardByClientId = new Map<number, number>();
  const orderBookByShard = new Map<number, Map<number, { status: string; filled: number; orig: number; oid: number; isAsk: boolean }>>();
  for (const acc of SHARDS) orderBookByShard.set(acc, new Map());

  const persistedBindings = new Map<number, number>();
  let failNextBind = false;
  let gate1001Nonce: Promise<void> | null = null;

  const makeSigner = (accountIndex: number): Promise<LighterOrderSigner> => Promise.resolve({
    createAuthToken: d => `tok:${d}:${accountIndex}`,
    signCreateOrder: input => ({
      txType: 14,
      txInfo: JSON.stringify({
        AccountIndex: accountIndex,
        ClientOrderIndex: input.clientOrderIndex,
        MarketIndex: input.marketIndex,
        BaseAmount: input.baseAmount,
        Price: input.price,
        IsAsk: input.isAsk ? 1 : 0,
        Type: input.orderType,
        TimeInForce: input.timeInForce,
        Nonce: input.nonce,
      }),
      txHash: '0x' + 'aa'.repeat(40),
    }),
    signCancelOrder: cancel => ({
      txType: 15,
      txInfo: JSON.stringify({
        AccountIndex: accountIndex,
        MarketIndex: cancel.marketIndex,
        Index: cancel.orderIndex,
        Nonce: cancel.nonce,
      }),
      txHash: '0x' + 'bb'.repeat(40),
    }),
  });

  const fetchImpl: FetchLike = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/nextNonce')) {
      const acc = Number(u.searchParams.get('account_index'));
      if (acc === 1001 && gate1001Nonce) await gate1001Nonce;
      return jsonResp({ code: 200, nonce: 100 });
    }
    if (u.pathname.endsWith('/sendTx')) {
      const form = new URLSearchParams(String(init?.body ?? ''));
      const txType = Number(form.get('tx_type'));
      const info = JSON.parse(form.get('tx_info') ?? '{}') as Record<string, number>;
      const acc = info.AccountIndex!;
      if (txType === 14) {
        sendCountByShard.set(acc, (sendCountByShard.get(acc) ?? 0) + 1);
        const cid = info.ClientOrderIndex!;
        const isPostOnly = info.Type === 0 && info.TimeInForce === 2;
        orderBookByShard.get(acc)!.set(cid, {
          status: isPostOnly ? 'open' : 'filled',
          filled: isPostOnly ? 0 : info.BaseAmount! / 100,
          orig: info.BaseAmount! / 100,
          oid: 900_000 + cid,
          isAsk: info.IsAsk === 1,
        });
      } else if (txType === 15) {
        const oidOrCid = info.Index!;
        for (const [cid, rec] of orderBookByShard.get(acc)!.entries()) {
          if (rec.oid === oidOrCid || cid === oidOrCid) {
            rec.status = 'canceled-by-user';
            cancelShardByClientId.set(cid, acc);
          }
        }
      }
      return jsonResp({ code: 200, tx_hash: '0x123' });
    }
    if (u.pathname.endsWith('/accountOrders')) {
      const acc = Number(u.searchParams.get('account_index'));
      const cid = Number(u.searchParams.get('client_order_indexes'));
      const log = queryShardByClientId.get(cid) ?? [];
      log.push(acc);
      queryShardByClientId.set(cid, log);
      const rec = orderBookByShard.get(acc)?.get(cid);
      if (!rec) return jsonResp({ code: 200, orders: [] });
      return jsonResp({
        code: 200,
        orders: [{
          order_index: rec.oid,
          client_order_index: cid,
          owner_account_index: acc,
          market_index: LT_MARKET.id,
          is_ask: rec.isAsk,
          initial_base_amount: String(rec.orig),
          filled_base_amount: String(rec.filled),
          filled_quote_amount: String(rec.filled * 5.0),
          status: rec.status,
        }],
      });
    }
    return jsonResp({}, 404);
  };

  const trader = createShardedLighterTrader({
    venue: 'lighter',
    key: { accountIndex: 1001, accountIndices: [...SHARDS], apiKeyIndex: 5, privateKey: FAKE_LT_PRIV },
    fetchImpl,
    now: () => clock,
    monoNow: () => mono,
    signerForAccount: makeSigner,
    pause: async () => {},
    onBindOrderAccount: (cid, acc) => {
      if (failNextBind) throw new Error('SQLite 写入满，拒绝落盘');
      persistedBindings.set(cid, acc);
    },
    resolveOrderAccount: cid => persistedBindings.get(cid) ?? null,
  });

  const sigFor = () => new AbortController().signal;
  const makeOrder = (clientId: number, extra: Partial<VenueOrder> = {}): VenueOrder => ({
    market: LT_MARKET,
    side: 'buy',
    qty: 1.5,
    limit: 5.0,
    reduceOnly: false,
    clientId,
    verifyIdentity: true,
    ...extra,
  });

  // 1) L095：落盘绑定失败时不发出请求，且退还令牌桶配额
  failNextBind = true;
  const bindFailed = await trader.place(makeOrder(1), sigFor);
  assert.ok(bindFailed.kind === 'done' && bindFailed.notSent === true);
  assert.equal(sendCountByShard.size, 0);
  assert.equal(trader.shardStats().every(s => s.usedInWindow === 0), true);
  failNextBind = false;

  // 2) 分片独立 serial Nonce 队列：卡住 1001 的 nextNonce 时，其余 3 个分片并发下单立即完成无队头阻塞
  let release1001!: () => void;
  gate1001Nonce = new Promise<void>(r => { release1001 = r; });
  const slow1001 = trader.place(makeOrder(10), sigFor);
  await new Promise(r => setImmediate(r));
  const fastParallel = await Promise.all([
    trader.place(makeOrder(11), sigFor),
    trader.place(makeOrder(12), sigFor),
    trader.place(makeOrder(13), sigFor),
  ]);
  for (const res of fastParallel) {
    assert.equal(res.kind, 'done');
    if (res.kind === 'done') assert.equal(res.filledQty, 1.5);
  }
  assert.deepEqual(
    [trader.boundAccountOf(11), trader.boundAccountOf(12), trader.boundAccountOf(13)],
    [1002, 1003, 1004],
  );
  release1001();
  gate1001Nonce = null;
  const done1001 = await slow1001;
  assert.equal(done1001.kind, 'done');
  assert.equal(trader.boundAccountOf(10), 1001);

  // 3) 4 子号 × 40 tx/min = 160 tx/min 满额吞吐（前面已发 4 笔，再发 156 笔其中 4 笔为 Post-Only 挂单，合计 160 笔全部成功）
  const restingClientIds: number[] = [];
  for (let i = 0; i < 4; i++) {
    const cid = 100 + i;
    restingClientIds.push(cid);
    const po = await trader.placePostOnly(makeOrder(cid), sigFor);
    assert.equal(po.kind, 'resting');
  }
  for (let i = 0; i < 152; i++) {
    const cid = 200 + i;
    const out = await trader.place(makeOrder(cid), sigFor);
    assert.ok(out.kind === 'done' && !out.notSent, `第 ${i + 9} 笔应通过 160 tx/min 分片池`);
  }
  for (const acc of SHARDS) {
    assert.equal(sendCountByShard.get(acc), LIGHTER_STANDARD_TX_PER_MIN, `分片 ${acc} 恰好打满 40 tx`);
  }

  // 第 161 笔开仓单在同分钟内被本地令牌桶精准拦截，不向交易所多发请求
  const over161 = await trader.place(makeOrder(999), sigFor);
  assert.ok(over161.kind === 'done' && over161.notSent === true);
  assert.match(over161.note, /配额已满/);
  const overPo = await trader.placePostOnly(makeOrder(998), sigFor);
  assert.ok(overPo.kind === 'rejected' && overPo.rateLimited === true && overPo.notSent === true);

  // 4) L084 + L039/L212：即便 160/min 开仓桶已满，撤单仍放行且严格路由回各自绑定的原 accountIndex！
  for (const cid of restingClientIds) {
    const expectedAcc = persistedBindings.get(cid)!;
    const inspected = await trader.queryOrderStatus(makeOrder(cid), sigFor);
    assert.ok(inspected.kind === 'order' && inspected.working === true);
    const canceled = await trader.cancelByCloid({ market: LT_MARKET, clientId: cid }, sigFor);
    assert.equal(canceled.kind, 'canceled');
    assert.equal(cancelShardByClientId.get(cid), expectedAcc, `订单 #${cid} 撤单必须精确路由回原分片 ${expectedAcc}`);
    assert.ok(queryShardByClientId.get(cid)!.every(a => a === expectedAcc), `订单 #${cid} 查单绝不串到其他分片`);
  }

  // 5) 模拟重启后新建连接器实例：凭 resolveOrderAccount 仍路由回原分片；未绑定/跨分片冲突严格 fail-closed 返回 unknown
  const restartedTrader = createShardedLighterTrader({
    venue: 'lighter',
    key: { accountIndex: 1001, accountIndices: [...SHARDS], apiKeyIndex: 5, privateKey: FAKE_LT_PRIV },
    fetchImpl,
    now: () => clock,
    monoNow: () => mono,
    signerForAccount: makeSigner,
    pause: async () => {},
    resolveOrderAccount: cid => persistedBindings.get(cid) ?? null,
  });
  const resolvedAfterRestart = await restartedTrader.resolve(makeOrder(12), clock, sigFor);
  assert.ok(resolvedAfterRestart.kind === 'done' && resolvedAfterRestart.filledQty === 1.5);

  const wrongShardCancel = await restartedTrader.cancelByCloid({ market: LT_MARKET, clientId: 12, accountIndex: 1001 }, sigFor);
  assert.equal(wrongShardCancel.kind, 'unknown', '传入与原绑定冲突的 accountIndex 时严禁盲撤');
  const unboundCancel = await restartedTrader.cancelByCloid({ market: LT_MARKET, clientId: 777_777 }, sigFor);
  assert.equal(unboundCancel.kind, 'unknown', '多分片下未绑定自编号严禁猜分片盲撤');

  // 6) 推进单调时钟 +60s 后，4 分片 160 tx/min 令牌桶恢复满额
  mono += LIGHTER_RATE_WINDOW_MS;
  assert.equal(trader.shardStats().reduce((s, item) => s + (item.availableInWindow ?? 0), 0), 160);
  const resumed = await trader.place(makeOrder(1000), sigFor);
  assert.ok(resumed.kind === 'done' && resumed.filledQty === 1.5);

  // 6.5) 防串号：仅注入单一主账户 signer（未提供按分片签名的 signerForAccount）时，只启用主分片且不施加 160 分片限频
  const singleSignerTrader = createShardedLighterTrader({
    venue: 'lighter',
    key: { accountIndex: 1001, accountIndices: [...SHARDS], apiKeyIndex: 5, privateKey: FAKE_LT_PRIV },
    fetchImpl,
    now: () => clock,
    monoNow: () => mono,
    signer: () => makeSigner(1001),
    pause: async () => {},
    txPerMinutePerShard: null,
  });
  assert.deepEqual(singleSignerTrader.accountIndices, [1001]);

  // 7) LighterPrivateStreamPool 多分片私有流聚合状态脱敏校验
  const sockets: SocketLike[] = [];
  const pool = createLighterPrivateShardPool({
    venue: 'lighter',
    accountIndices: SHARDS,
    connect: () => {
      const sock: SocketLike = { readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() { sock.readyState = 3; } };
      sockets.push(sock);
      return sock;
    },
    signerForAccount: acc => () => makeSigner(acc),
    now: () => clock,
    monoNow: () => mono,
  });
  pool.start();
  for (let i = 0; i < SHARDS.length; i++) {
    sockets[i]!.onopen?.({} as never);
    await new Promise(r => setImmediate(r));
    sockets[i]!.onmessage?.({ data: JSON.stringify({ type: 'subscribed/account_all_orders', channel: `account_all_orders/${SHARDS[i]}`, orders: {} }) });
  }
  const poolStatus = pool.status();
  assert.equal(poolStatus.shardCount, 4);
  assert.equal(poolStatus.subscribedShards, 4);
  assert.equal(poolStatus.subscribed, true);
  for (const acc of SHARDS) assert.equal(JSON.stringify(poolStatus).includes(String(acc)), false, '聚合状态不暴露子账户编号');
  pool.close();
});

test('策略 4A：Lighter standard (300ms) vs litLease/advanced_7 (0.28/1.96bp @ 140ms)、LIT 租金缓冲告警、接口超时降级与多分片 L093 完整度保护', async () => {
  const T0 = Date.parse('2026-12-25T12:00:00Z');

  // 1) standard 零费率轨（0/0 bps @ 300ms，4 分片 = 160 tx/min）
  const stdTier = recognizeLighterAccountTier({
    accountRaw: {
      code: 200,
      accounts: [{ account_index: 717961, fee_tier: 'standard', assets: [], shares: [], positions: [] }],
    },
    accountIndex: 717961,
    shardCount: 4,
    now: T0,
  });
  assert.equal(stdTier.track, 'standard');
  assert.equal(stdTier.unlockSource, 'standard');
  assert.deepEqual([stdTier.makerFeeBps, stdTier.takerFeeBps, stdTier.takerLatencyMs], [0, 0, 300]);
  assert.equal(stdTier.effectiveShardedTxPerMin, 160);

  // 2) LT #415333 实证范式：advanced_7 经 litLease 零质押解锁（0.28/1.96 bps @ 140ms，0 质押份额，1,806.68 LIT 现货缓冲充足）
  const leaseHealthy = recognizeLighterAccountTier({
    accountRaw: {
      code: 200,
      accounts: [{
        account_index: 415333,
        fee_tier: 'advanced_7',
        lit_lease: {
          active: true,
          tier: 'advanced_7',
          leased_lit: 500_000,
          duration_days: 360,
          annual_rate_pct: 10,
          expires_at: T0 + 30 * 86_400_000,
        },
        assets: [{ symbol: 'LIT', balance: '1806.68', locked_balance: '0' }],
        shares: [],
        positions: [],
      }],
    },
    accountIndex: 415333,
    now: T0,
  });
  assert.equal(leaseHealthy.tierName, 'advanced_7');
  assert.equal(leaseHealthy.track, 'advanced');
  assert.equal(leaseHealthy.unlockSource, 'lit_lease');
  assert.deepEqual([leaseHealthy.makerFeeBps, leaseHealthy.takerFeeBps, leaseHealthy.takerLatencyMs, leaseHealthy.sendTxRateLimit], [0.28, 1.96, 140, 72_000]);
  assert.equal(leaseHealthy.zeroStakeBetaFree, true);
  assert.equal(leaseHealthy.lease.active, true);
  assert.equal(leaseHealthy.lease.bufferLow, false);
  assert.ok((leaseHealthy.lease.estimatedBufferDays ?? 0) > 12);
  assert.ok(leaseHealthy.alerts.some(a => a.code === 'lit_lease_zero_beta'));

  // 3) litLease 生效但 LIT 现货租金缓冲不足 & 即将到期 -> 触发醒目错误/警告提醒（并覆盖前端 VarLighterAccounts 卡片模型）
  const leaseLowBuffer = recognizeLighterAccountTier({
    accountRaw: {
      code: 200,
      accounts: [{
        account_index: 415333,
        fee_tier: 'advanced_7',
        lit_lease: {
          active: true,
          leased_lit: 500_000,
          annual_rate_pct: 18,
          expires_at: T0 + 12 * 3_600_000,
        },
        assets: [{ symbol: 'LIT', balance: '150', locked_balance: '20' }],
        shares: [],
        positions: [],
      }],
    },
    accountIndex: 415333,
    now: T0,
  });
  assert.equal(leaseLowBuffer.lease.bufferCritical, true);
  assert.equal(leaseLowBuffer.lease.expiringSoon, true);
  assert.ok(leaseLowBuffer.alerts.some(a => a.code === 'lit_lease_buffer_critical' && a.tone === 'bad'));
  assert.ok(leaseLowBuffer.alerts.some(a => a.code === 'lit_lease_expiring'));

  const cardSummary = summarizeLighterTierDisplay(leaseLowBuffer);
  assert.equal(cardSummary.badgeTone, 'bad');
  assert.match(cardSummary.feeLatencyText, /0\.28 \/ 1\.96 bps · 140ms/);
  assert.match(cardSummary.betaGuidanceText, /零质押 litLease/);

  // 4) LT #11927 自质押 469,796 LIT 未对冲告警 vs 1:1 空单对冲通过
  const selfStakedUnhedged = recognizeLighterAccountTier({
    accountRaw: {
      code: 200,
      accounts: [{
        account_index: 11927,
        shares: [{ public_pool_index: LIGHTER_LIT_STAKING_POOL_INDEX, principal_amount: '469796' }],
        assets: [],
        positions: [],
      }],
    },
    accountIndex: 11927,
    now: T0,
  });
  assert.equal(selfStakedUnhedged.unlockSource, 'self_staked');
  assert.equal(selfStakedUnhedged.tierName, 'advanced_6');
  assert.equal(selfStakedUnhedged.zeroStakeBetaFree, false);
  assert.ok(selfStakedUnhedged.alerts.some(a => a.code === 'self_stake_beta_unhedged'));

  const selfStakedHedged = recognizeLighterAccountTier({
    accountRaw: {
      code: 200,
      accounts: [{
        account_index: 132107,
        shares: [{ public_pool_index: LIGHTER_LIT_STAKING_POOL_INDEX, principal_amount: '500000' }],
        assets: [],
        positions: [{ symbol: 'LIT', sign: -1, position: '500000', position_value: '1000000' }],
      }],
    },
    accountIndex: 132107,
    now: T0,
  });
  assert.equal(selfStakedHedged.tierName, 'advanced_7');
  assert.ok(selfStakedHedged.alerts.some(a => a.code === 'self_stake_hedged'));

  // 5) R3 失败路径：/feeTiers 超时挂起 + /leaseOptions HTTP 500 优雅降级，不拖死账户读取且脱敏不露账号
  const degradedFetch: FetchLike = async (url, init) => {
    if (url.includes('/feeTiers')) {
      return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('feeTiers timeout for 415333')));
      });
    }
    if (url.includes('/leaseOptions')) return jsonResp({ message: 'internal error' }, 500);
    return jsonResp({
      code: 200,
      accounts: [{
        account_index: 415333,
        maker_fee_ticks: 28,
        taker_fee_ticks: 196,
        assets: [{ symbol: 'LIT', balance: '2000', locked_balance: '0' }],
        shares: [],
        positions: [],
      }],
    });
  };
  const degradedStatus = await fetchLighterAccountTierStatus({
    fetchImpl: degradedFetch,
    venue: 'lighter',
    accountIndex: 415333,
    timeoutMs: 120,
    now: () => T0,
  });
  assert.equal(degradedStatus.tierName, DEFAULT_LIGHTER_FEE_TIERS.find(t => t.name === 'advanced_7')!.name);
  assert.deepEqual(degradedStatus.degradedEndpoints, ['feeTiers', 'leaseOptions']);
  assert.equal((degradedStatus.degradedReason ?? '').includes('415333'), false, '降级报错文本必须脱敏账户编号');

  // 6) R3 失败路径（L093）：多分片合并读取时任一分片 500 必须显式报错拒绝，绝不把残缺分片静默当成完整净值
  const partialShardFetch: FetchLike = async url => {
    if (url.includes('value=1002')) return jsonResp({}, 500);
    const idx = Number(new URL(url).searchParams.get('value') ?? '1001');
    return jsonResp({
      code: 200,
      accounts: [{ account_index: idx, collateral: '500', available_balance: '400', positions: [], assets: [] }],
    });
  };
  await assert.rejects(
    fetchLighterAccountWithTier(
      partialShardFetch,
      new AbortController().signal,
      'lighter',
      { lighter: { accountIndex: 1001, accountIndices: [1001, 1002] } },
    ),
    /读取不完整/,
  );
});

test('策略 4B (1)：Double-Maker 双边挂单 -> 单腿成交后保留价按净库存偏置内移被动配平 -> maxUnhedgedSec 超时先撤单核清再降级有界 IOC', async () => {
  let clock = 1_800_000_000_000;
  const PAIR: DoubleMakerPairSpec = {
    pairKey: 'xyz:NEAR|lighter:NEAR',
    symbol: 'NEAR',
    hlVenue: 'xyz',
    lighterVenue: 'lighter',
    hlMarket: HL_MARKET,
    lighterMarket: LT_MARKET,
    hlMakerFeeBps: -0.05,
    lighterMakerFeeBps: 0.28,
  };

  type SimOrder = {
    order: VenueOrder;
    kind: 'alo' | 'ioc';
    working: boolean;
    terminalCanceled: boolean;
    filledQty: number;
    avgPrice: number | null;
    status: string;
  };
  const hlOrders = new Map<number, SimOrder>();
  const ltOrders = new Map<number, SimOrder>();
  let ltIocCalls = 0;

  const makeMockTrader = (book: Map<number, SimOrder>, onIoc?: (order: VenueOrder) => void): VenueTrader => ({
    async placeAlo(order) {
      book.set(order.clientId, {
        order,
        kind: 'alo',
        working: true,
        terminalCanceled: false,
        filledQty: 0,
        avgPrice: null,
        status: 'open',
      });
      return { kind: 'resting', oid: 10_000 + order.clientId, note: '已挂入簿', sendAt: clock, ackAt: clock };
    },
    async cancelByCloid(order) {
      const rec = book.get(order.clientId);
      if (!rec) return { kind: 'unknown', reason: '查无此单' };
      rec.working = false;
      rec.terminalCanceled = true;
      rec.status = 'canceled';
      return { kind: 'canceled', note: '已撤单', sendAt: clock, ackAt: clock };
    },
    async queryOrderStatus(order) {
      const rec = book.get(order.clientId);
      if (!rec) return { kind: 'absent', reason: '查无此单' };
      return {
        kind: 'order',
        status: rec.status,
        working: rec.working,
        terminalCanceled: rec.terminalCanceled,
        filledQty: rec.filledQty,
        origQty: rec.order.qty,
        oid: 10_000 + order.clientId,
        placeChainAt: clock,
        statusChainAt: clock,
        note: rec.status,
      };
    },
    async place(order) {
      onIoc?.(order);
      book.set(order.clientId, {
        order,
        kind: 'ioc',
        working: false,
        terminalCanceled: false,
        filledQty: order.qty,
        avgPrice: order.limit,
        status: 'filled',
      });
      return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: 'IOC 已成交' };
    },
    async resolve(order) {
      const rec = book.get(order.clientId);
      if (!rec) return { kind: 'absent', reason: '查无此单' };
      if (rec.working) return { kind: 'unknown', reason: '在簿', active: true };
      return { kind: 'done', filledQty: rec.filledQty, avgPrice: rec.avgPrice, note: rec.status };
    },
  });

  let savedSnapshot: DoubleMakerPersistedState | null = null;
  const engine = createDoubleMakerEngine({
    config: {
      minEdgeBps: 3.0,
      clipNotionalUsd: 150,
      baseSkewBps: 2.0,
      skewSlopeBps: 3.0,
      minSkewBps: 1.5,
      maxSkewBps: 8.0,
      requoteDriftBps: 0.5,
      maxUnhedgedSec: 15,
      iocSlippageBps: 20,
      maxSingleCoinEquityRatio: 0.03,
      maxPotentialLeverage: 1.25,
    },
    hlTrader: makeMockTrader(hlOrders),
    lighterTrader: makeMockTrader(ltOrders, () => { ltIocCalls++; }),
    persistence: {
      load: () => savedSnapshot,
      save: s => { savedSnapshot = s; },
    },
    now: () => clock,
  });

  const makeCtx = () => ({
    equityUsd: 20_000, // 3% 单币硬帽 = $600 > 双腿挂单合计 ~$300
    quotes: {
      [PAIR.pairKey]: {
        hl: { bid: 5.010, ask: 5.015, at: clock },
        lighter: { bid: 4.985, ask: 4.995, at: clock },
      },
    },
  });

  // Step 1：空闲态同时挂出双边被动单（HL Sell Alo + Lighter Buy Post-Only）
  const st1 = await engine.stepPair(PAIR, makeCtx());
  assert.equal(st1.phase, 'quoting_dual');
  assert.equal(st1.orders.length, 2);
  const hlOpen1 = st1.orders.find(o => o.leg === 'hl')!;
  const ltOpen1 = st1.orders.find(o => o.leg === 'lighter')!;
  assert.equal(hlOpen1.side, 'sell');
  assert.equal(ltOpen1.side, 'buy');
  assert.ok(hlOpen1.limit >= 5.011 && ltOpen1.limit <= 4.994);

  // Step 2：HL 卖单率先成交！验证引擎绝不立刻发 Taker IOC，而是撤销旧买单并将 Lighter 被动买单保留价向盘口内移（提高买价）
  const hlSim1 = hlOrders.get(hlOpen1.clientId)!;
  hlSim1.working = false;
  hlSim1.filledQty = hlOpen1.qty;
  hlSim1.avgPrice = hlOpen1.limit;
  hlSim1.status = 'filled';

  clock += 2_000; // 仅过 2s（< maxUnhedgedSec = 15s）
  const st2 = await engine.stepPair(PAIR, makeCtx());
  assert.equal(ltIocCalls, 0, '未超 maxUnhedgedSec 时严禁立刻吃高价 Taker IOC');
  assert.equal(st2.phase, 'passive_rebalance');
  assert.ok(st2.lastSkewBps >= 2.0 && st2.lastSkewBps <= 8.0, `内移库存偏置应处于 [2, 8] bps，实际 ${st2.lastSkewBps}`);
  const ltRebalanceOrder = st2.orders.find(o => o.leg === 'lighter' && o.status === 'resting')!;
  assert.ok(ltRebalanceOrder, '对侧已挂出内移保留价被动配平单');
  assert.equal(ltRebalanceOrder.purpose, 'passive_rebalance');
  assert.ok(ltRebalanceOrder.limit > ltOpen1.limit, `保留价必须向盘口内移提高买价：新 ${ltRebalanceOrder.limit} > 旧 ${ltOpen1.limit}`);
  assert.ok(ltRebalanceOrder.limit <= 4.994, '内移后仍严格 < bestAsk (4.995) 保持 Post-Only');

  // Step 3：对侧内移被动单成交配平 -> 零 Taker 完成整轮套利闭环！
  const ltSimReb = ltOrders.get(ltRebalanceOrder.clientId)!;
  ltSimReb.working = false;
  ltSimReb.filledQty = ltRebalanceOrder.qty;
  ltSimReb.avgPrice = ltRebalanceOrder.limit;
  ltSimReb.status = 'filled';

  clock += 2_950; // 4.95s 被动配平（对照 ptas2 实盘 NEAR 4.95s 双 Maker 配平）
  const st3 = await engine.stepPair(PAIR, makeCtx());
  assert.equal(st3.phase, 'idle');
  assert.equal(st3.completedCycles, 1);
  assert.equal(ltIocCalls, 0);

  // Step 4：开启第二轮，模拟一腿成交后对侧仅部分成交 10 枚，且持续满 15s (maxUnhedgedSec) 超时 -> 自动撤余单并仅对剩余差额发有界 IOC！
  clock += 1_000;
  const st4 = await engine.stepPair(PAIR, makeCtx());
  assert.equal(st4.phase, 'quoting_dual');
  const activeRound2 = st4.orders.filter(o => o.status === 'resting');
  const hlOpen2 = activeRound2.find(o => o.leg === 'hl')!;
  const hlSim2 = hlOrders.get(hlOpen2.clientId)!;
  hlSim2.working = false;
  hlSim2.filledQty = hlOpen2.qty; // 例如 29.98 枚
  hlSim2.avgPrice = hlOpen2.limit;
  hlSim2.status = 'filled';

  clock += 1_000;
  const st5 = await engine.stepPair(PAIR, makeCtx());
  assert.equal(st5.phase, 'passive_rebalance');
  const ltReb2 = st5.orders.find(o => o.leg === 'lighter' && o.status === 'resting')!;
  // 模拟撤单前该被动配平单已部分成交 10 枚（L212 防重复对冲核验！）
  const ltSimReb2 = ltOrders.get(ltReb2.clientId)!;
  ltSimReb2.filledQty = 10;

  clock += 15_500; // 累计未配平 16.5s > maxUnhedgedSec (15s)
  let lastIocOrder: VenueOrder | null = null;
  ltIocCalls = 0;
  const origPlace = engine;
  assert.ok(origPlace);
  // 拦截核验 IOC 数量与保护限价
  const prevLtOrderCount = ltOrders.size;
  const st6 = await engine.stepPair(PAIR, makeCtx());
  assert.equal(ltIocCalls, 1, '超时后必须触发恰好 1 笔有界 IOC 兜底配平');
  assert.equal(ltOrders.size, prevLtOrderCount + 1);
  for (const rec of ltOrders.values()) {
    if (rec.kind === 'ioc') lastIocOrder = rec.order;
  }
  assert.ok(lastIocOrder);
  const expectedRemaining = Number((hlOpen2.qty - 10).toFixed(2));
  assert.equal(lastIocOrder!.qty, expectedRemaining, 'L212：IOC 只能补发扣除撤前部成后的精确差额，绝不双倍对冲');
  const maxAllowedIocAsk = Number((4.995 * (1 + 20 / 10_000)).toFixed(3)) + 0.001;
  assert.ok(lastIocOrder!.limit <= maxAllowedIocAsk, 'IOC 限价严格受 iocSlippageBps 保护界限约束');
  assert.equal(st6.phase, 'idle');
  assert.equal(st6.completedCycles, 2);
});

test('策略 4B (2) R3 失败路径：撤单查无待核保护（禁盲发 IOC）、L091 查单后新鲜账户核验归档、L095 落盘失败零发单与 L084 本地否决上限', async () => {
  let clock = 1_800_000_000_000;
  const PAIR: DoubleMakerPairSpec = {
    pairKey: 'xyz:NEAR|lighter:NEAR',
    symbol: 'NEAR',
    hlVenue: 'xyz',
    lighterVenue: 'lighter',
    hlMarket: HL_MARKET,
    lighterMarket: LT_MARKET,
  };

  let ltQueryMode: 'open' | 'absent' | 'canceled' = 'open';
  let absentAfterCancel = false;
  let ltIocSent = 0;
  let hlFilled = false;

  const hlTrader: VenueTrader = {
    async placeAlo(order) {
      return { kind: 'resting', oid: order.clientId, note: 'resting', sendAt: clock, ackAt: clock };
    },
    async cancelByCloid() {
      return { kind: 'canceled', note: 'ok', sendAt: clock, ackAt: clock };
    },
    async queryOrderStatus(order) {
      return {
        kind: 'order',
        status: hlFilled ? 'filled' : 'open',
        working: !hlFilled,
        terminalCanceled: false,
        filledQty: hlFilled ? order.qty : 0,
        origQty: order.qty,
        oid: order.clientId,
        placeChainAt: clock,
        statusChainAt: clock,
        note: hlFilled ? 'filled' : 'open',
      };
    },
    async place(order) {
      return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: 'ok' };
    },
    async resolve(order) {
      return { kind: 'done', filledQty: hlFilled ? order.qty : 0, avgPrice: order.limit, note: 'ok' };
    },
  };

  let forceIocNotSent = false;
  const ltTrader: VenueTrader = {
    async placeAlo(order) {
      return { kind: 'resting', oid: order.clientId, note: 'resting', sendAt: clock, ackAt: clock };
    },
    async cancelByCloid() {
      // 模拟撤单请求返回已提交或 canceled，但紧接着查单却返回 absent（撤单查无！）
      if (absentAfterCancel) ltQueryMode = 'absent';
      return { kind: 'canceled', note: 'submitted', sendAt: clock, ackAt: clock };
    },
    async queryOrderStatus(order) {
      if (ltQueryMode === 'absent') return { kind: 'absent', reason: '交易所暂查无此单' };
      if (ltQueryMode === 'canceled') {
        return {
          kind: 'order', status: 'canceled', working: false, terminalCanceled: true,
          filledQty: 0, origQty: order.qty, oid: order.clientId, placeChainAt: clock, statusChainAt: clock, note: 'canceled',
        };
      }
      return {
        kind: 'order', status: 'open', working: true, terminalCanceled: false,
        filledQty: 0, origQty: order.qty, oid: order.clientId, placeChainAt: clock, statusChainAt: clock, note: 'open',
      };
    },
    async place(order) {
      if (forceIocNotSent) {
        return { kind: 'done', filledQty: 0, avgPrice: null, note: '没有发出：本地模拟拒发', notSent: true };
      }
      ltIocSent++;
      return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: 'IOC ok' };
    },
    async resolve() {
      return { kind: 'absent', reason: 'absent' };
    },
  };

  let diskFail = false;
  let stateSnap: DoubleMakerPersistedState | null = null;
  let freshAccountFetchedAtOffset = -500; // 模拟早于查单完成时刻的旧快照（L091 应拒绝采信！）

  const engine = createDoubleMakerEngine({
    config: {
      minEdgeBps: 2.0,
      clipNotionalUsd: 100,
      maxUnhedgedSec: 15,
      reconcileIntervalMs: 1_000,
      maxReduceLocalRejects: 3,
      maxSingleCoinEquityRatio: 0.03,
      maxPotentialLeverage: 1.25,
    },
    hlTrader,
    lighterTrader: ltTrader,
    persistence: {
      load: () => stateSnap,
      save: s => {
        if (diskFail) throw new Error('ENOSPC: 磁盘已满');
        stateSnap = s;
      },
    },
    readFreshAccountAfterQuery: async (_leg, _ord: DoubleMakerOrderIntent) => ({
      fetchedAt: clock + freshAccountFetchedAtOffset,
      hasOpenOrderForClientId: false,
      hasFillForClientId: false,
      positionSize: 0,
    }),
    now: () => clock,
  });

  const ctx = () => ({
    equityUsd: 20_000,
    quotes: {
      [PAIR.pairKey]: {
        hl: { bid: 5.010, ask: 5.015, at: clock },
        lighter: { bid: 4.985, ask: 4.995, at: clock },
      },
    },
  });

  // 1) L095：发单前持久化写盘抛错，必须中止且零网络发单
  diskFail = true;
  await assert.rejects(() => engine.stepPair(PAIR, ctx()), /ENOSPC/);
  diskFail = false;

  // 正常挂出双边单（落盘失败那次已回滚内存意图，不留幽灵 sending 委托），随后 HL 成交并登记未配平敏口
  const dual = await engine.stepPair(PAIR, ctx());
  assert.equal(dual.orders.length, 2, 'L095：落盘失败的意图已回滚，只留本次双边两笔');
  hlFilled = true;
  clock += 1_000;
  await engine.stepPair(PAIR, ctx());
  // 推进 16s 超时：先撤对侧被动单，撤单后按原号复查却查无此单
  absentAfterCancel = true;
  clock += 16_000;

  const pending1 = await engine.stepPair(PAIR, ctx());
  assert.equal(pending1.phase, 'pending_reconcile', '撤单后查无此单必须挂起进入 pending_reconcile 待核，不得盲目当成已撤');
  assert.equal(ltIocSent, 0, '待核期间严禁盲发 IOC 兜底单防双倍对冲');

  // 2) L039 + L091：过 11 分钟仍在 24 小时签名期限内，先提醒人工；期限过后累计 >=3 次查无，若账户快照时间早于查单时刻（offset < 0），仍禁止解除未知态！
  clock += 2_000;
  await engine.stepPair(PAIR, ctx());
  clock += ORDER_EXPIRY_MS.lighter + 5_000;
  assert.equal((await engine.stepPair(PAIR, ctx())).phase, 'attention');
  engine.acknowledgeAttention(PAIR.pairKey);
  clock += LIGHTER_POST_ONLY_EXPIRY_MS;
  const stillPendingStaleAccount = await engine.stepPair(PAIR, ctx());
  assert.equal(stillPendingStaleAccount.phase, 'pending_reconcile', 'L091：早于最后一次查单的旧账户快照不得用于解除未知单');
  assert.equal(ltIocSent, 0);

  // 3) 当查单后读取的新鲜账户快照（fetchedAt >= queryDoneAt）证实无在簿单且零仓无痕后，安全解除未知单并进入 IOC 配平；
  //    同时验证 L084：IOC 连续 3 次本地 notSent 达到 maxReduceLocalRejects 上限后立即转 attention 人工核对，不无限死循环！
  freshAccountFetchedAtOffset = +10;
  forceIocNotSent = true;
  clock += 11_000;
  await engine.stepPair(PAIR, ctx()); // 归档过期查无单
  clock += 500;
  await engine.stepPair(PAIR, ctx()); // notSent #1
  clock += 500;
  await engine.stepPair(PAIR, ctx()); // notSent #2
  clock += 500;
  const escalated = await engine.stepPair(PAIR, ctx()); // notSent #3 -> attention!
  assert.equal(escalated.phase, 'attention', 'L084：减险 IOC 本地未发出达到独立上限后必须转 attention');
  assert.match(escalated.attentionReason ?? '', /L084/);

  // 人工确认释放 attention 后恢复正常 IOC 配平
  forceIocNotSent = false;
  engine.acknowledgeAttention(PAIR.pairKey);
  clock += 500;
  const recovered = await engine.stepPair(PAIR, ctx());
  assert.equal(ltIocSent, 1);
  assert.equal(recovered.phase, 'idle');
});

test('策略 4B (3)：单币净值硬帽（2%..5%）与「实仓 + 未成交挂单 <= 1.25x」反马丁硬帽拦截，以及 reduceOnly 平仓豁免（L084）', async () => {
  // 1) 参数边界强制校验：单币上限拒绝 <2% 或 >5%，总潜在杠杆拒绝 >1.25x（彻底封死 35x-99x 马丁格尔配置）
  assert.throws(() => parseDoubleMakerConfig({ maxSingleCoinEquityRatio: 0.015 }), DoubleMakerConfigError);
  assert.throws(() => parseDoubleMakerConfig({ maxSingleCoinEquityRatio: 0.06 }), DoubleMakerConfigError);
  assert.throws(() => parseDoubleMakerConfig({ maxPotentialLeverage: 1.30 }), DoubleMakerConfigError);
  assert.throws(() => parseDoubleMakerConfig({ maxPotentialLeverage: 35 }), DoubleMakerConfigError);
  assert.equal(parseDoubleMakerConfig({ maxSingleCoinEquityRatio: 0.02 }).maxSingleCoinEquityRatio, 0.02);
  assert.equal(parseDoubleMakerConfig({ maxSingleCoinEquityRatio: 0.05 }).maxSingleCoinEquityRatio, 0.05);
  assert.equal(computeInventorySkewBps(0, 300, parseDoubleMakerConfig()), 0);

  // 2) 单币 <= 3% 硬帽拦截：$10,000 净值（3% = $300），NEAR 已有 $180 实仓 + $80 挂单 = $260，拟新开 $100（合计 $360 = 3.6% > 3%）被拦截
  const coinBlocked = evaluateDoubleMakerRiskCaps({
    equityUsd: 10_000,
    symbol: 'xyz:NEAR',
    proposedNotionalUsd: 100,
    reduceOnly: false,
    livePositions: [{ symbol: 'NEAR', notionalUsd: 180 }],
    restingOpenOrders: [{ symbol: 'io:NEAR', notionalUsd: 80 }],
    config: { maxSingleCoinEquityRatio: 0.03, maxPotentialLeverage: 1.25 },
  });
  assert.equal(coinBlocked.allowed, false);
  assert.equal(coinBlocked.rejectCode, 'single_coin_equity_cap_exceeded');

  // 3) 实仓 + 全部未成交挂单总潜在杠杆 <= 1.25x 反马丁硬帽拦截：
  //    $10,000 净值，实仓仅 $2,000（0.20x），但盘口埋有 $10,400 未成交限价买单梯队（合计 1.24x），再加 $200 新挂单（1.26x > 1.25x）立即拦截！
  const martingaleBlocked = evaluateDoubleMakerRiskCaps({
    equityUsd: 10_000,
    symbol: 'NVDA',
    proposedNotionalUsd: 200,
    reduceOnly: false,
    livePositions: [{ symbol: 'BTC', notionalUsd: 2_000 }],
    restingOpenOrders: [{ symbol: 'BTC', notionalUsd: 5_400 }, { symbol: 'ETH', notionalUsd: 5_000 }],
    config: { maxSingleCoinEquityRatio: 0.05, maxPotentialLeverage: 1.25 },
  });
  assert.equal(martingaleBlocked.allowed, false);
  assert.equal(martingaleBlocked.rejectCode, 'max_potential_leverage_exceeded');
  assert.ok((martingaleBlocked.projectedPotentialLeverage ?? 0) > 1.25);

  // 4) L084 reduceOnly 豁免：即便账户因行情波动已处于 1.60x 总潜在杠杆且单币达 8%（双双超限），reduceOnly 平仓单依然 100% 放行！
  const reduceExempt = evaluateDoubleMakerRiskCaps({
    equityUsd: 10_000,
    symbol: 'NEAR',
    proposedNotionalUsd: 400,
    reduceOnly: true,
    livePositions: [{ symbol: 'NEAR', notionalUsd: 800 }, { symbol: 'BTC', notionalUsd: 9_200 }],
    restingOpenOrders: [{ symbol: 'ETH', notionalUsd: 6_000 }],
    config: { maxSingleCoinEquityRatio: 0.03, maxPotentialLeverage: 1.25 },
  });
  assert.equal(reduceExempt.allowed, true);
  assert.equal(reduceExempt.reduceOnlyExempt, true);

  // 5) 引擎端到端验证：1.50x 超限状态下普通开仓双 Maker 0 发单，而 closeOnly (reduceOnly: true) 双边被动平仓单正常挂入簿！
  let hlSent: VenueOrder[] = [];
  let ltSent: VenueOrder[] = [];
  const recTrader = (arr: VenueOrder[]): VenueTrader => ({
    async placeAlo(o) { arr.push(o); return { kind: 'resting', oid: o.clientId, note: 'resting' }; },
    async cancelByCloid() { return { kind: 'canceled', note: 'canceled' }; },
    async queryOrderStatus(o) {
      return { kind: 'order', status: 'open', working: true, terminalCanceled: false, filledQty: 0, origQty: o.qty, oid: o.clientId, placeChainAt: 1, statusChainAt: 1, note: 'open' };
    },
    async place(o) { arr.push(o); return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'done' }; },
    async resolve(o) { return { kind: 'done', filledQty: 0, avgPrice: o.limit, note: 'done' }; },
  });

  const clock = 1_800_000_000_000;
  const engine = createDoubleMakerEngine({
    config: { clipNotionalUsd: 200, maxSingleCoinEquityRatio: 0.03, maxPotentialLeverage: 1.25 },
    hlTrader: recTrader(hlSent),
    lighterTrader: recTrader(ltSent),
    now: () => clock,
  });

  const overloadedCtx = {
    equityUsd: 10_000,
    externalLivePositions: [{ symbol: 'BTC', notionalUsd: 9_000 }, { symbol: 'NEAR', notionalUsd: 500 }],
    externalRestingOrders: [{ symbol: 'ETH', notionalUsd: 5_500 }], // 合计 $15,000 / $10,000 = 1.50x > 1.25x
    quotes: {
      'xyz:NEAR|lighter:NEAR': {
        hl: { bid: 5.010, ask: 5.015, at: clock },
        lighter: { bid: 4.985, ask: 4.995, at: clock },
      },
      'close:NEAR': {
        hl: { bid: 5.010, ask: 5.015, at: clock - 30_000 }, // 甚至故意给过期 30s 的盘口，验证 L084 平仓豁免报价新鲜度门禁！
        lighter: { bid: 4.985, ask: 4.995, at: clock - 30_000 },
      },
    },
  };

  const openAttempt = await engine.stepPair({
    pairKey: 'xyz:NEAR|lighter:NEAR',
    symbol: 'NEAR',
    hlMarket: HL_MARKET,
    lighterMarket: LT_MARKET,
  }, overloadedCtx);
  assert.equal(hlSent.length, 0);
  assert.equal(ltSent.length, 0);
  assert.equal(openAttempt.lastRiskBlock?.rejectCode, 'max_potential_leverage_exceeded');

  const closeAttempt = await engine.stepPair({
    pairKey: 'close:NEAR',
    symbol: 'NEAR',
    hlMarket: HL_MARKET,
    lighterMarket: LT_MARKET,
    closeOnly: true,
    existingHlPositionSize: -50, // HL 持空 -50 -> reduceOnly 买平
    existingLighterPositionSize: +50, // Lighter 持多 +50 -> reduceOnly 卖平
  }, overloadedCtx);
  assert.equal(closeAttempt.phase, 'quoting_dual');
  assert.equal(hlSent.length, 1);
  assert.equal(ltSent.length, 1);
  assert.deepEqual([hlSent[0]!.side, hlSent[0]!.reduceOnly], ['buy', true]);
  assert.deepEqual([ltSent[0]!.side, ltSent[0]!.reduceOnly], ['sell', true]);
});

test('R3 Track-A [P0-1] & [P0-2] & [P1-2]：五执行器 clientId 号段严格无重叠、多分片开平仓同子号归属、本地限频桶豁免 reduceOnly 与 doubleMaker 互斥/休市守卫', async t => {
  // 1) [P0-2] 验证全仓五大执行器 48-bit clientId 区间严格单调不重叠且 <= 2^48 - 2
  assert.ok(LIVE_CLIENT_ID_MAX < SCALP_CLIENT_ID_BASE, 'live < scalp-live');
  assert.ok(SCALP_CLIENT_ID_MAX < BENCH_CLIENT_ID_BASE + 1, 'scalp-live < order-bench');
  assert.ok(BENCH_CLIENT_ID_MAX < MAKER_CLIENT_ID_MIN, 'order-bench < maker-engine');
  assert.ok(MAKER_CLIENT_ID_MAX < DOUBLE_MAKER_CLIENT_ID_MIN, 'maker-engine < double-maker');
  assert.equal(DOUBLE_MAKER_CLIENT_ID_MAX, 2 ** 48 - 2);

  // 2) [P0-1] Lighter 双分片 [101, 102]：令牌桶打满后开仓单被拒，但 reduceOnly: true 紧急减险单 100% 豁免放行（L084）！
  let clock = 1_800_000_000_000;
  const sentAccounts: Array<{ clientId: number; accountIndex: number; reduceOnly: boolean; side: string; qty: number }> = [];
  const sharedBindings = new Map<number, number>();
  const shardedTrader = createShardedLighterTrader({
    venue: 'lighter',
    key: { accountIndex: 101, accountIndices: [101, 102], apiKeyIndex: 4, privateKey: FAKE_LT_PRIV },
    txPerMinutePerShard: 1, // 每分片每分钟仅 1 枚开仓令牌，方便立即打满
    now: () => clock,
    monoNow: () => clock,
    onBindOrderAccount: (cid, acc) => {
      const prev = sharedBindings.get(cid);
      if (prev !== undefined && prev !== acc) throw new Error('clientId 串号冲突');
      sharedBindings.set(cid, acc);
    },
    resolveOrderAccount: cid => sharedBindings.get(cid) ?? null,
    signerForAccount: async accountIndex => ({
      signCreateOrder: input => {
        sentAccounts.push({
          clientId: input.clientOrderIndex,
          accountIndex,
          reduceOnly: input.reduceOnly,
          side: input.isAsk ? 'sell' : 'buy',
          qty: input.baseAmount,
        });
        return {
          txType: 14,
          txInfo: JSON.stringify({ AccountIndex: accountIndex, ClientOrderIndex: input.clientOrderIndex }),
          txHash: '0x' + 'aa'.repeat(40),
        };
      },
      createAuthToken: () => `tok-${accountIndex}`,
    }),
    fetchImpl: async (url) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/nextNonce')) return Response.json({ code: 200, nonce: 1 });
      if (u.pathname.endsWith('/sendTx')) return Response.json({ code: 200, tx_hash: '0xabc' });
      if (u.pathname.endsWith('/accountOrders')) {
        const cid = Number(u.searchParams.get('client_order_indexes'));
        const rec = sentAccounts.find(r => r.clientId === cid);
        return Response.json({
          code: 200,
          orders: rec ? [{
            order_index: cid,
            client_order_index: cid,
            market_index: LT_MARKET.id,
            is_ask: rec.side === 'sell',
            initial_base_amount: String(rec.qty / 10 ** (LT_MARKET.sizeDecimals ?? 2)),
            filled_base_amount: String(rec.qty / 10 ** (LT_MARKET.sizeDecimals ?? 2)),
            remaining_base_amount: '0',
            executed_quote_amount: String((rec.qty / 10 ** (LT_MARKET.sizeDecimals ?? 2)) * 5),
            status: 'filled',
            timestamp: Math.floor(clock / 1000),
          }] : [],
        });
      }
      return Response.json({ code: 200 });
    },
    wsWaitMs: 0,
    pause: async () => {},
  });

  // 先发 2 笔开仓单打满 101 与 102 两个分片的本地 1 tx/min 限额桶
  const open1 = await shardedTrader.place({ market: LT_MARKET, side: 'buy', qty: 10, limit: 5.05, reduceOnly: false, clientId: 1001 }, () => new AbortController().signal);
  const open2 = await shardedTrader.place({ market: LT_MARKET, side: 'buy', qty: 10, limit: 5.05, reduceOnly: false, clientId: 1002 }, () => new AbortController().signal);
  assert.equal(open1.kind === 'done' && open1.filledQty === 10, true);
  assert.equal(open2.kind === 'done' && open2.filledQty === 10, true);
  assert.deepEqual(sentAccounts.map(s => s.accountIndex), [101, 102]);

  // 第 3 笔非 reduceOnly 开仓单：桶满被本地拦截 notSent: true
  const openBlocked = await shardedTrader.place({ market: LT_MARKET, side: 'buy', qty: 10, limit: 5.05, reduceOnly: false, clientId: 1003 }, () => new AbortController().signal);
  assert.equal(openBlocked.kind === 'done' && openBlocked.notSent === true, true, '桶满必须拦截普通开仓单');

  // 同一毫秒在满桶分片 101 上发送 reduceOnly: true 紧急减险单 -> 必须豁免令牌桶成功发出！
  const urgentReduce = await shardedTrader.place({ market: LT_MARKET, side: 'sell', qty: 10, limit: 4.95, reduceOnly: true, clientId: 1004, accountIndex: 101 }, () => new AbortController().signal);
  assert.equal(urgentReduce.kind === 'done' && !urgentReduce.notSent && urgentReduce.filledQty === 10, true, 'L084：reduceOnly 紧急减险必须豁免本地分片限频桶');
  assert.equal(sentAccounts.at(-1)?.accountIndex, 101);

  // 3) [P0-1] & [P0-2] Double-Maker 与 live.ts 共享同一绑定表：
  //    Double-Maker 在分片 101 建多仓（rrCursor 已指向空仓分片 102），随后反向挂单与 closeOnly reduceOnly 必须 100% 定向路由回分片 101！
  clock += 65_000;
  const dmLtOrders: Array<{ clientId: number; accountIndex: number; side: string; reduceOnly: boolean; qty: number }> = [];
  let rrSim = 0;
  const dmShards = [101, 102];
  const dmLtBound = new Map<number, number>();
  const mockShardedLtForDm: VenueTrader & { boundAccountOf(cid: number): number | null } = {
    boundAccountOf: cid => dmLtBound.get(cid) ?? null,
    async placeAlo(o) {
      if (sharedBindings.has(o.clientId) && o.accountIndex !== undefined && sharedBindings.get(o.clientId) !== o.accountIndex) {
        throw new Error('跨模块 clientId 撞车');
      }
      const chosen = o.accountIndex ?? dmShards[rrSim++ % dmShards.length]!;
      dmLtBound.set(o.clientId, chosen);
      sharedBindings.set(o.clientId, chosen);
      dmLtOrders.push({ clientId: o.clientId, accountIndex: chosen, side: o.side, reduceOnly: o.reduceOnly, qty: o.qty });
      return { kind: 'filled', filledQty: o.qty, avgPrice: o.limit, oid: o.clientId, note: 'filled' };
    },
    async cancelByCloid() { return { kind: 'canceled', note: 'ok' }; },
    async queryOrderStatus(o) {
      return { kind: 'order', status: 'filled', working: false, terminalCanceled: false, filledQty: o.qty, origQty: o.qty, oid: o.clientId, placeChainAt: clock, statusChainAt: clock, note: 'filled' };
    },
    async place(o) {
      const chosen = o.accountIndex ?? dmShards[rrSim++ % dmShards.length]!;
      dmLtBound.set(o.clientId, chosen);
      sharedBindings.set(o.clientId, chosen);
      dmLtOrders.push({ clientId: o.clientId, accountIndex: chosen, side: o.side, reduceOnly: o.reduceOnly, qty: o.qty });
      return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'done' };
    },
    async resolve(o) { return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'done' }; },
  };
  const mockHlForDm: VenueTrader = {
    async placeAlo(o) { return { kind: 'filled', filledQty: o.qty, avgPrice: o.limit, oid: o.clientId, note: 'filled' }; },
    async cancelByCloid() { return { kind: 'canceled', note: 'ok' }; },
    async queryOrderStatus(o) {
      return { kind: 'order', status: 'filled', working: false, terminalCanceled: false, filledQty: o.qty, origQty: o.qty, oid: o.clientId, placeChainAt: clock, statusChainAt: clock, note: 'filled' };
    },
    async place(o) { return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'done' }; },
    async resolve(o) { return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'done' }; },
  };
  const dmEngine = createDoubleMakerEngine({
    config: { clipNotionalUsd: 100, minEdgeBps: 1.0 },
    hlTrader: mockHlForDm,
    lighterTrader: mockShardedLtForDm,
    now: () => clock,
  });
  const dmPair: DoubleMakerPairSpec = {
    pairKey: 'xyz:NEAR|lighter:NEAR',
    symbol: 'NEAR',
    hlVenue: 'xyz',
    lighterVenue: 'lighter',
    hlMarket: HL_MARKET,
    lighterMarket: LT_MARKET,
  };
  // 第一轮开仓：HL 卖 + Lighter 买 -> Lighter 落入分片 101（rrSim 现已移到分片 102！）
  const r1 = await dmEngine.stepPair(dmPair, {
    equityUsd: 20_000,
    quotes: { [dmPair.pairKey]: { hl: { bid: 5.01, ask: 5.015, at: clock }, lighter: { bid: 4.985, ask: 4.995, at: clock } } },
  });
  assert.equal(r1.completedCycles, 1);
  assert.equal(dmLtOrders[0]!.accountIndex, 101);
  assert.ok(dmLtOrders[0]!.clientId >= DOUBLE_MAKER_CLIENT_ID_MIN, 'Double-Maker clientId 必须在专属高号段');
  assert.deepEqual(r1.settledLtByShard, { '101': dmLtOrders[0]!.qty });

  // 第二轮行情反转（HL 便宜、Lighter 贵 -> Lighter 需卖出）：即使非 reduceOnly 也必须路由回持有多仓的分片 101 平旧仓，严禁在 102 开空！
  clock += 1_000;
  const r2 = await dmEngine.stepPair(dmPair, {
    equityUsd: 20_000,
    quotes: { [dmPair.pairKey]: { hl: { bid: 4.985, ask: 4.995, at: clock }, lighter: { bid: 5.01, ask: 5.015, at: clock } } },
  });
  assert.equal(r2.completedCycles, 2);
  assert.equal(dmLtOrders[1]!.side, 'sell');
  assert.equal(dmLtOrders[1]!.accountIndex, 101, '反向配平必须定向路由回原持仓分片 101，零跨子号双边虚胖');

  // 4) [P0-1] live.ts 在分片 101 建仓后（游标已到 102），触发 close 平仓必须携带 accountIndex=101 发 reduceOnly 平仓单！
  const dir = mkdtempSync(path.join(tmpdir(), 'tp-live-shard-'));
  const store = openVarLighterStore(path.join(dir, 'vl.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const keysStore = createLiveKeysStore(dir);
  keysStore.set('lighter', { accountIndex: 101, accountIndices: [101, 102], apiKeyIndex: 4, privateKey: FAKE_LT_PRIV });
  keysStore.set('entropy', { address: FAKE_HL_ADDR, privateKey: `0x${FAKE_HL_PRIV}` });

  const liveLtPlaces: VenueOrder[] = [];
  let liveRr = 0;
  const liveBound = new Map<number, number>();
  const pairInfo = {
    key: 'lighter:NEAR|entropy:NEAR',
    symbol: 'NEAR',
    name: 'NEAR',
    kind: 'crypto' as const,
    ratio: 1,
    identity: 'verified' as const,
    gapBps: 0,
    custom: false,
    note: '',
    a: { venue: 'lighter' as const, symbol: 'NEAR', market: { ...LT_MARKET, venue: 'lighter' as const } },
    b: { venue: 'entropy' as const, symbol: 'NEAR', market: { ...HL_MARKET, venue: 'entropy' as const, coin: 'io:NEAR', growthMode: 'enabled' as const } },
  };
  const emptySnap = { collateral: 5000, available: 5000, equity: 5000, marginUsed: 0, positions: [] };
  const liveTrader = createLiveTrader({
    store,
    keys: keysStore,
    now: () => clock,
    monoNow: () => clock,
    log: () => {},
    signalFor: () => new AbortController().signal,
    pairOf: k => (k === pairInfo.key ? pairInfo : undefined),
    venueProblem: () => null,
    takerFeeBps: () => 0,
    quote: leg => leg.venue === 'lighter'
      ? { bid: 4.98, ask: 4.99, at: clock, changedAt: clock - 1_000 }
      : { bid: 5.02, ask: 5.03, at: clock, changedAt: clock - 1_000 },
    account: () => ({ at: clock, snapshot: emptySnap, error: null }),
    readPositions: async () => emptySnap,
    readAccount: async () => emptySnap,
    trader: venue => venue === 'lighter'
      ? ({
          boundAccountOf: (cid: number) => liveBound.get(cid) ?? null,
          async place(o: VenueOrder) {
            const acc = o.accountIndex ?? dmShards[liveRr++ % dmShards.length]!;
            liveBound.set(o.clientId, acc);
            liveLtPlaces.push({ ...o, accountIndex: acc });
            return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok' };
          },
          async resolve(o: VenueOrder) { return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok' }; },
        } as VenueTrader)
      : ({
          async place(o: VenueOrder) { return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok' }; },
          async resolve(o: VenueOrder) { return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok' }; },
        } as VenueTrader),
  });
  const staged = liveTrader.prepareUpdate({ on: true, pairs: [pairInfo.key], limits: { perTradeUsd: 50, maxOpen: 2, dailyLossUsd: 20, slippageBps: 30 } }, () => true);
  staged.write();
  staged.apply();
  const sample = {
    symbol: pairInfo.key, t: clock, receivedAt: clock, regime: 'rth' as const, ratio: 1, captureKind: 'decision' as const, decisionAt: clock,
    aRxAt: clock, bRxAt: clock, aTkQty: null, bTkQty: null, aTkReceivedAt: null, bTkReceivedAt: null,
    aAt: clock, aMark: 4.985, aIndex: null, aFunding: 0, aBid0: 4.98, aAsk0: 4.99, aBid1k: 4.98, aAsk1k: 4.99, aBid100k: null, aAsk100k: null, aBidRx: 4.98, aAskRx: 4.99, aBidTk: null, aAskTk: null, aTkAt: null,
    bAt: clock - 100, bMark: 5.025, bIndex: 5.025, bFunding: 0, bBid0: 5.02, bAsk0: 5.03, bBid1k: 5.02, bAsk1k: 5.03, bBid100k: null, bAsk100k: null, bBidRx: 5.02, bAskRx: 5.03, bBidTk: null, bAskTk: null, bTkAt: null,
  };
  const commitOpen = liveTrader.prepare(pairInfo, {
    direction: 'a_cheap',
    notionalUsd: 50,
    signalAt: clock,
    strategy: { entrySpread: -80, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0, bFeeBps: 0, estimated: false },
  }, sample);
  assert.equal(typeof commitOpen, 'function');
  if (typeof commitOpen === 'function') commitOpen();
  await liveTrader.idle();
  assert.equal(liveTrader.active().length, 1);
  assert.equal(liveLtPlaces.length, 1);
  assert.equal(liveLtPlaces[0]!.accountIndex, 101);
  assert.equal(liveTrader.active()[0]!.a.accountIndex, 101, 'LiveLeg 必须落盘绑定开仓所在分片 101');

  // 触发平仓：此时 liveRr 已轮转到 102，但平仓单必须显式携带 accountIndex: 101！
  liveTrader.close({ id: liveTrader.active()[0]!.id });
  await liveTrader.idle();
  assert.equal(liveLtPlaces.length, 2);
  assert.equal(liveLtPlaces[1]!.reduceOnly, true);
  assert.equal(liveLtPlaces[1]!.accountIndex, 101, 'live.ts 平仓 reduceOnly 必须路由回原持仓分片 101');

  // 5) [P1-2] ③ engine.doubleMaker.stepPair 校验休市 onlyIsolated <= 3.0x（closeOnly 豁免 L084）
  const dir2 = mkdtempSync(path.join(tmpdir(), 'tp-dm-guard-'));
  const store2 = openVarLighterStore(path.join(dir2, 'vl.sqlite'));
  const keys2 = createLiveKeysStore(dir2);
  keys2.set('lighter', { accountIndex: 101, apiKeyIndex: 4, privateKey: FAKE_LT_PRIV });
  keys2.set('entropy', { address: FAKE_HL_ADDR, privateKey: `0x${FAKE_HL_PRIV}` });
  const sundayClosedTs = Date.parse('2026-12-27T15:00:00Z'); // 周日美股全休市
  const vlEngine = createVarLighterEngine({
    store: store2,
    liveKeys: keys2,
    now: () => sundayClosedTs,
    monoNow: () => sundayClosedTs,
    log: () => {},
    quoter: { quote: async () => ({ bid: 1, ask: 1, t: sundayClosedTs }) } as never,
    traders: () => mockShardedLtForDm,
    fetchImpl: async () => Response.json({ listings: [] }),
  });
  t.after(() => {
    vlEngine.close();
    try { store2.close(); } catch { /* vlEngine.close() 已关库 */ }
    rmSync(dir2, { recursive: true, force: true });
  });
  vlEngine.doubleMaker.updateConfig({ clipNotionalUsd: 4_000 });
  const isoMarket: MarketSpec = { ...HL_MARKET, symbol: 'NVDA', coin: 'xyz:NVDA', onlyIsolated: true };
  // 净值 $1,000 下开 $4,000 (4.0x > 3.0x) 在周日休市被 checkOffHoursIsolatedLeverage 拦截！
  await assert.rejects(
    () => vlEngine.doubleMaker.stepPair(
      { pairKey: 'xyz:NVDA|lighter:NVDA', symbol: 'NVDA', hlVenue: 'xyz', lighterVenue: 'lighter', hlMarket: isoMarket, lighterMarket: { ...LT_MARKET, symbol: 'NVDA' } },
      { equityUsd: 1_000, quotes: { 'xyz:NVDA|lighter:NVDA': { hl: { bid: 140.5, ask: 140.6, at: sundayClosedTs }, lighter: { bid: 139.9, ask: 140.0, at: sundayClosedTs } } } },
    ),
    /逐仓|3/,
  );
  // 已有开仓挂单时，开仓门禁拒绝不能连撤单也停掉
  const strandedKey = 'xyz:NVDA|lighter:NVDA';
  const strandedOrder = (leg: 'hl' | 'lighter', clientId: number): DoubleMakerOrderIntent => ({
    clientId, pairKey: strandedKey, leg, venue: leg === 'hl' ? 'xyz' : 'lighter', symbol: 'NVDA', side: leg === 'hl' ? 'sell' : 'buy',
    qty: 1, limit: 140, reduceOnly: false, purpose: 'dual_open', status: 'resting', filledQty: 0, avgPrice: null, oid: clientId,
    createdAt: sundayClosedTs, sentAt: sundayClosedTs, lastQueryAt: null, absentChecks: 0, note: '',
  });
  const strandedDir = mkdtempSync(path.join(tmpdir(), 'tp-dm-stranded-'));
  const strandedStore = openVarLighterStore(path.join(strandedDir, 'vl.sqlite'));
  strandedStore.setState('doubleMakerConfig', { enabled: false, clipNotionalUsd: 4_000 }, sundayClosedTs);
  strandedStore.setState('doubleMakerState', {
    nextClientId: 0xc000_0000_0010,
    pairs: {
      [strandedKey]: {
        pairKey: strandedKey, symbol: 'NVDA', phase: 'quoting_dual', unhedgedSinceAt: null, lastSkewBps: 0, iocAttempts: 0, reduceLocalRejects: 0,
        attentionReason: null, lastRiskBlock: null, completedCycles: 0, settledHlBase: 0, settledLtBase: 0,
        orders: [strandedOrder('hl', 0xc000_0000_0001), strandedOrder('lighter', 0xc000_0000_0002)],
      },
    },
  } satisfies DoubleMakerPersistedState, sundayClosedTs);
  const strandedKeys = createLiveKeysStore(strandedDir);
  strandedKeys.set('lighter', { accountIndex: 101, apiKeyIndex: 4, privateKey: FAKE_LT_PRIV });
  strandedKeys.set('entropy', { address: FAKE_HL_ADDR, privateKey: `0x${FAKE_HL_PRIV}` });
  const canceled = new Set<number>();
  let strandedSent = 0;
  let strandedClock = sundayClosedTs;
  const strandedEngine = createVarLighterEngine({
    store: strandedStore, liveKeys: strandedKeys, now: () => strandedClock, monoNow: () => strandedClock, log: () => {},
    quoter: { quote: async () => ({ bid: 1, ask: 1, t: strandedClock }) } as never,
    traders: () => ({
      async placeAlo() { strandedSent++; return { kind: 'resting', oid: 1, note: '' }; },
      async place() { strandedSent++; return { kind: 'done', filledQty: 0, avgPrice: null, note: '' }; },
      async cancelByCloid(o: VenueOrder) { canceled.add(o.clientId); return { kind: 'canceled', note: '' }; },
      async queryOrderStatus(o: VenueOrder) {
        const done = canceled.has(o.clientId);
        return { kind: 'order', status: done ? 'canceled' : 'open', working: !done, terminalCanceled: done, filledQty: 0, origQty: o.qty, oid: o.clientId, placeChainAt: null, statusChainAt: null, note: '' };
      },
      async resolve() { return { kind: 'absent', reason: '' }; },
    }) as VenueTrader,
    fetchImpl: async () => Response.json({ listings: [] }),
  });
  t.after(() => {
    strandedEngine.close();
    try { strandedStore.close(); } catch { /* 引擎已关库 */ }
    rmSync(strandedDir, { recursive: true, force: true });
  });
  const stuckKeys = () => strandedEngine.liveAlerts().filter(alert => alert.key.startsWith('dm:stuck:')).length;
  await strandedEngine.doubleMaker.advance();
  assert.equal(stuckKeys(), 0);
  strandedClock += 61_000;
  await strandedEngine.doubleMaker.advance();
  assert.equal(stuckKeys(), 1, '停用后仍推进在途配对，推进不了要告警');
  const stranded = await strandedEngine.doubleMaker.stepPair(
    { pairKey: strandedKey, symbol: 'NVDA', hlVenue: 'xyz', lighterVenue: 'lighter', hlMarket: isoMarket, lighterMarket: { ...LT_MARKET, symbol: 'NVDA' } },
    { equityUsd: 1_000, quotes: { [strandedKey]: { hl: { bid: 140.5, ask: 140.6, at: strandedClock }, lighter: { bid: 139.9, ask: 140.0, at: strandedClock } } } },
  );
  assert.deepEqual([canceled.size, strandedSent], [2, 0], '休市杠杆门禁拦截开仓时照常撤掉在簿开仓单');
  assert.ok(stranded.orders.every(o => o.status === 'canceled'));

  // 同一休市时刻 closeOnly: true 必须豁免休市杠杆拦截（L084）
  const closeIsoRes = await vlEngine.doubleMaker.stepPair(
    {
      pairKey: 'xyz:NVDA|lighter:NVDA',
      symbol: 'NVDA',
      hlVenue: 'xyz',
      lighterVenue: 'lighter',
      hlMarket: isoMarket,
      lighterMarket: { ...LT_MARKET, symbol: 'NVDA' },
      closeOnly: true,
      existingHlPositionSize: -2,
      existingLighterPositionSize: 2,
    },
    { equityUsd: 1_000, quotes: { 'xyz:NVDA|lighter:NVDA': { hl: { bid: 140.5, ask: 140.6, at: sundayClosedTs }, lighter: { bid: 139.9, ask: 140.0, at: sundayClosedTs } } } },
  );
  assert.ok(closeIsoRes.orders.length === 0 || closeIsoRes.completedCycles >= 1);
});

test('R3 二轮复审回归（#49 P0-1 & P0-2）：自结算实仓撞击 3%/1.25x 硬帽、60s 刷新前后跨分片反向配平与 reduceOnly 钳位、xyzUnifiedShared 净值去重及账户过期拒开', async t => {
  let clock = 1_810_000_000_000;
  const pair: DoubleMakerPairSpec = {
    pairKey: 'xyz:NEAR|lighter:NEAR',
    symbol: 'NEAR',
    hlVenue: 'xyz',
    lighterVenue: 'lighter',
    hlMarket: HL_MARKET,
    lighterMarket: LT_MARKET,
  };

  // 1) [#49 P0-1a] 即使调用方未传 externalLivePositions，连续多拍已配平结算并入 settledHlBase/settledLtBase 的实仓也绝不退化为 $0：
  // 净值 $10,000，单币硬帽 3% ($300)，单切片每腿 $100（双腿合计 $200）：第 1 轮成交结算后实仓已达 ~$200，第 2 轮拟再挂 ~$200（合计 ~$400 > $300）必须触发 single_coin_equity_cap_exceeded！
  const capLtOrders: VenueOrder[] = [];
  const capEngine = createDoubleMakerEngine({
    config: { clipNotionalUsd: 100, minEdgeBps: 1.0, maxSingleCoinEquityRatio: 0.03, maxPotentialLeverage: 1.25 },
    hlTrader: {
      async place(o) { return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok' }; },
      async placeAlo(o) { return { kind: 'filled', oid: 1, filledQty: o.qty, avgPrice: o.limit, note: 'filled' }; },
      async cancelByCloid() { return { kind: 'canceled', note: 'canceled' }; },
      async resolve(o) { return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'done' }; },
    },
    lighterTrader: {
      boundAccountOf: () => 101,
      async place(o) { capLtOrders.push(o); return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok' }; },
      async placeAlo(o) { capLtOrders.push(o); return { kind: 'filled', oid: 2, filledQty: o.qty, avgPrice: o.limit, note: 'filled' }; },
      async cancelByCloid() { return { kind: 'canceled', note: 'canceled' }; },
      async resolve(o) { return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'done' }; },
    },
    now: () => clock,
  });
  const quotesOpen = { [pair.pairKey]: { hl: { bid: 5.01, ask: 5.015, at: clock }, lighter: { bid: 4.985, ask: 4.995, at: clock } } };
  const capTick1 = await capEngine.stepPair(pair, { equityUsd: 10_000, quotes: quotesOpen });
  assert.equal(capTick1.completedCycles, 1);
  assert.equal(capLtOrders.length, 1);
  assert.equal(capTick1.orders.length, 0, '首轮双边成交后 st.orders 已归档清空');

  clock += 1_000;
  const quotesOpen2 = { [pair.pairKey]: { hl: { bid: 5.01, ask: 5.015, at: clock }, lighter: { bid: 4.985, ask: 4.995, at: clock } } };
  const capTick2 = await capEngine.stepPair(pair, { equityUsd: 10_000, quotes: quotesOpen2 });
  assert.equal(capLtOrders.length, 1, '已结算实仓 ~$200 + 拟挂 ~$200 > 3% ($300) 硬帽，严禁继续累仓发单');
  assert.equal(capTick2.lastRiskBlock?.rejectCode, 'single_coin_equity_cap_exceeded');
  assert.ok((capTick2.lastRiskBlock?.liveGrossPositionUsd ?? 0) > 190, '已归档实仓必须纳入 liveGrossPositionUsd 下限');

  // 同样验证 1.25x 全户潜在杠杆硬帽：当净值降至 $250（当前自结算实仓 ~$200，拟再挂 ~$200 => 1.6x > 1.25x）时优先触发 max_potential_leverage_exceeded
  const levBlock = await capEngine.stepPair(pair, { equityUsd: 250, quotes: quotesOpen2 });
  assert.equal(levBlock.lastRiskBlock?.rejectCode, 'max_potential_leverage_exceeded');

  // 2) [#49 P0-2] 60s 账户快照刷新前后的跨分片反向配平与 reduceOnly 钳位：
  // 模拟分片 101 建多 +10（$50）、分片 102 建多 +4（$20），且调用方误带滞后快照 existingLighterShardPositions: { 101: 10, 102: 4 }：
  // 第 1 拍反转卖 -10 定向平空分片 101；第 2 拍（60s 刷新前）继续反转卖 -4 必须定向路由到仍持多仓的分片 102，绝不能受滞后快照污染再打进空仓分片 101！
  const p02Shards = [101, 102];
  let p02Cursor = 0;
  const p02Bound = new Map<number, number>();
  const p02LiveHoldings = new Map<number, number>([[101, 0], [102, 0]]);
  const p02History: Array<{ accountIndex: number; side: 'buy' | 'sell'; qty: number; reduceOnly: boolean }> = [];
  const p02Engine = createDoubleMakerEngine({
    config: { clipNotionalUsd: 50, minEdgeBps: 1.0, maxSingleCoinEquityRatio: 0.05 },
    hlTrader: {
      async place(o) { return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok' }; },
      async placeAlo(o) { return { kind: 'filled', oid: 10, filledQty: o.qty, avgPrice: o.limit, note: 'filled' }; },
      async cancelByCloid() { return { kind: 'canceled', note: 'canceled' }; },
      async resolve(o) { return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'done' }; },
    },
    lighterTrader: {
      boundAccountOf: cid => p02Bound.get(cid) ?? null,
      async place(o) {
        const idx = o.accountIndex ?? p02Shards[p02Cursor++ % p02Shards.length]!;
        p02Bound.set(o.clientId, idx);
        const cur = p02LiveHoldings.get(idx) ?? 0;
        if (o.reduceOnly && ((o.side === 'sell' && cur < o.qty - 1e-9) || (o.side === 'buy' && -cur < o.qty - 1e-9))) {
          return { kind: 'done', filledQty: 0, avgPrice: null, note: `分片 ${idx} 实仓 ${cur} 不足以 reduceOnly ${o.qty}`, rejected: true };
        }
        p02LiveHoldings.set(idx, Number((cur + (o.side === 'buy' ? o.qty : -o.qty)).toFixed(4)));
        p02History.push({ accountIndex: idx, side: o.side, qty: o.qty, reduceOnly: o.reduceOnly });
        return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok' };
      },
      async placeAlo(o) {
        const idx = o.accountIndex ?? p02Shards[p02Cursor++ % p02Shards.length]!;
        p02Bound.set(o.clientId, idx);
        const cur = p02LiveHoldings.get(idx) ?? 0;
        if (o.reduceOnly && ((o.side === 'sell' && cur < o.qty - 1e-9) || (o.side === 'buy' && -cur < o.qty - 1e-9))) {
          return { kind: 'rejected', notSent: false, note: `分片 ${idx} 实仓 ${cur} 不足以 reduceOnly ${o.qty}` };
        }
        p02LiveHoldings.set(idx, Number((cur + (o.side === 'buy' ? o.qty : -o.qty)).toFixed(4)));
        p02History.push({ accountIndex: idx, side: o.side, qty: o.qty, reduceOnly: o.reduceOnly });
        return { kind: 'filled', oid: 20, filledQty: o.qty, avgPrice: o.limit, note: 'filled' };
      },
      async cancelByCloid() { return { kind: 'canceled', note: 'canceled' }; },
      async resolve(o) { return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'done' }; },
    },
    now: () => clock,
  });

  // 建多第 1 笔（$50 @ ~5.0 => ~10 NEAR -> 分片 101）
  await p02Engine.stepPair(pair, { equityUsd: 50_000, quotes: { [pair.pairKey]: { hl: { bid: 5.01, ask: 5.015, at: clock }, lighter: { bid: 4.985, ask: 4.995, at: clock } } } });
  // 建多第 2 笔（改单切片 $20 @ ~5.0 => ~4 NEAR -> 轮转分片 102）
  p02Engine.updateConfig({ clipNotionalUsd: 20 });
  clock += 1_000;
  await p02Engine.stepPair(pair, { equityUsd: 50_000, quotes: { [pair.pairKey]: { hl: { bid: 5.01, ask: 5.015, at: clock }, lighter: { bid: 4.985, ask: 4.995, at: clock } } } });
  const qty101 = p02History[0]!.qty;
  const qty102 = p02History[1]!.qty;
  assert.equal(p02History[0]!.accountIndex, 101);
  assert.equal(p02History[1]!.accountIndex, 102);

  // 模拟 60s 内滞后快照仍停留在 { 101: qty101, 102: qty102 }：先反转卖掉 qty101（分片 101 归零），下一拍再卖掉 qty102 必须落入分片 102！
  p02Engine.updateConfig({ clipNotionalUsd: 50 });
  clock += 1_000;
  const stalePair: DoubleMakerPairSpec = { ...pair, existingLighterShardPositions: { 101: qty101, 102: qty102 } };
  await p02Engine.stepPair(stalePair, { equityUsd: 50_000, quotes: { [pair.pairKey]: { hl: { bid: 4.985, ask: 4.995, at: clock }, lighter: { bid: 5.01, ask: 5.015, at: clock } } } });
  assert.equal(p02History[2]!.accountIndex, 101, '首笔反向卖单平分片 101');
  assert.ok(Math.abs(p02LiveHoldings.get(101)!) < 1e-6);

  p02Engine.updateConfig({ clipNotionalUsd: 20 });
  clock += 1_000;
  await p02Engine.stepPair(stalePair, { equityUsd: 50_000, quotes: { [pair.pairKey]: { hl: { bid: 4.985, ask: 4.995, at: clock }, lighter: { bid: 5.01, ask: 5.015, at: clock } } } });
  assert.equal(p02History[3]!.accountIndex, 102, '60s 刷新前第二笔反向卖单必须命中仍持多仓的分片 102，严禁落入已空仓分片 101');
  assert.ok(Math.abs(p02LiveHoldings.get(102)!) < 1e-6);

  // 再验证 closeOnly 分片钳位：重新在分片 101 建 ~4、分片 102 建 ~3，经 engine.doubleMaker.stepPair(closeOnly=true) 且账户快照已刷新为 {101:4, 102:3} 时，绝不双倍叠加成 {101:8, 102:6}，单笔卖平上限严格钳位在分片 101 的实仓 ~4！
  const dir3 = mkdtempSync(path.join(tmpdir(), 'tp-dm-p01-p02-'));
  const store3 = openVarLighterStore(path.join(dir3, 'vl.sqlite'));
  const keys3 = createLiveKeysStore(dir3);
  keys3.set('lighter', { accountIndex: 101, accountIndices: [101, 102], apiKeyIndex: 4, privateKey: FAKE_LT_PRIV });
  keys3.set('rh', { accountIndex: 999, apiKeyIndex: 4, privateKey: FAKE_LT_PRIV });
  keys3.set('entropy', { address: FAKE_HL_ADDR, privateKey: `0x${FAKE_HL_PRIV}` });

  let ltSnapshotAt = clock;
  let ltFail = false;
  const engOrders: Array<{ venue: string; accountIndex?: number; side: 'buy' | 'sell'; qty: number; reduceOnly: boolean }> = [];
  let engRr = 0;
  const engBound = new Map<number, number>();
  const engHoldings = new Map<number, number>([[101, 0], [102, 0]]);

  const hostEngine = createVarLighterEngine({
    store: store3,
    liveKeys: keys3,
    now: () => clock,
    monoNow: () => clock,
    log: () => {},
    quoter: { quote: async () => ({ bid: 1, ask: 1, t: clock }) } as never,
    traders: venue => venue === 'lighter'
      ? ({
          boundAccountOf: (cid: number) => engBound.get(cid) ?? null,
          async place(o: VenueOrder) {
            const idx = o.accountIndex ?? p02Shards[engRr++ % 2]!;
            engBound.set(o.clientId, idx);
            engHoldings.set(idx, Number(((engHoldings.get(idx) ?? 0) + (o.side === 'buy' ? o.qty : -o.qty)).toFixed(4)));
            engOrders.push({ venue, accountIndex: idx, side: o.side, qty: o.qty, reduceOnly: o.reduceOnly });
            return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok' };
          },
          async placeAlo(o: VenueOrder) {
            const idx = o.accountIndex ?? p02Shards[engRr++ % 2]!;
            engBound.set(o.clientId, idx);
            const cur = engHoldings.get(idx) ?? 0;
            if (o.reduceOnly && o.side === 'sell' && cur < o.qty - 1e-9) {
              return { kind: 'rejected', notSent: false, note: `分片 ${idx} 实仓 ${cur} < 请求 reduceOnly ${o.qty}` };
            }
            engHoldings.set(idx, Number((cur + (o.side === 'buy' ? o.qty : -o.qty)).toFixed(4)));
            engOrders.push({ venue, accountIndex: idx, side: o.side, qty: o.qty, reduceOnly: o.reduceOnly });
            return { kind: 'filled', oid: 31, filledQty: o.qty, avgPrice: o.limit, note: 'filled' };
          },
          async cancelByCloid() { return { kind: 'canceled', note: 'canceled' }; },
          async resolve(o: VenueOrder) { return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'done' }; },
        } as VenueTrader)
      : ({
          async place(o: VenueOrder) {
            engOrders.push({ venue, side: o.side, qty: o.qty, reduceOnly: o.reduceOnly });
            return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok' };
          },
          async placeAlo(o: VenueOrder) {
            engOrders.push({ venue, side: o.side, qty: o.qty, reduceOnly: o.reduceOnly });
            return { kind: 'filled', oid: 32, filledQty: o.qty, avgPrice: o.limit, note: 'filled' };
          },
          async cancelByCloid() { return { kind: 'canceled', note: 'canceled' }; },
          async resolve(o: VenueOrder) { return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'done' }; },
        } as VenueTrader),
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.includes('/api/v1/account')) {
        if (ltFail && !u.includes('value=999')) return Response.json({ message: 'upstream 500' }, { status: 500 });
        const idx = Number(new URL(u).searchParams.get('value') ?? '101');
        if (idx === 999) {
          return Response.json({
            code: 200,
            accounts: [{ account_index: 999, collateral: '50000', total_asset_value: '50000', available_balance: '50000', assets: [], shares: [], positions: [] }],
          });
        }
        const held = engHoldings.get(idx) ?? 0;
        return Response.json({
          code: 200,
          accounts: [{
            account_index: idx,
            collateral: '2500',
            total_asset_value: '2500',
            available_balance: '2500',
            assets: [],
            shares: [],
            positions: held !== 0 ? [{ symbol: 'NEAR', sign: held > 0 ? 1 : -1, position: String(Math.abs(held)), position_value: String(Math.abs(held) * 5), avg_entry_price: '5' }] : [],
          }],
        });
      }
      if (u.includes('hyperliquid')) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (body.type === 'userAbstraction') return Response.json('unifiedAccount');
        if (body.type === 'spotClearinghouseState') {
          return Response.json({ balances: [{ coin: 'USDC', token: 0, total: '5000', hold: '0' }] });
        }
        if (body.type === 'clearinghouseState') {
          return Response.json({
            marginSummary: { accountValue: '0', totalMarginUsed: '0' },
            crossMarginSummary: { accountValue: '0', totalMarginUsed: '0' },
            withdrawable: '0',
            assetPositions: [],
          });
        }
      }
      return Response.json({ listings: [], order_book_details: [] });
    },
  });
  t.after(() => {
    hostEngine.close();
    try { store3.close(); } catch { /* hostEngine.close() 已关库 */ }
    rmSync(dir3, { recursive: true, force: true });
  });

  // 触发账户拉取：首次尚未登记 xyz 配对，仅主 entropy 与 lighter/rh 完成首读；按 [#54 P1-1 ①] 未读 xyz 快照前严禁拿 entropy/io 快照顶替放行！
  await hostEngine.refreshAccounts(() => new AbortController().signal);
  const accView = hostEngine.views.accounts();
  assert.ok(accView.venues.some(v => v.venue === 'entropy' && v.equity === 5000));
  assert.ok(accView.venues.some(v => v.venue === 'lighter' && v.equity === 5000));

  hostEngine.doubleMaker.updateConfig({ clipNotionalUsd: 20, minEdgeBps: 1.0, maxSingleCoinEquityRatio: 0.03 });
  const unreadXyzBlock = await hostEngine.doubleMaker.stepPair(pair, {
    equityUsd: 10_000,
    quotes: { [pair.pairKey]: { hl: { bid: 5.01, ask: 5.015, at: clock }, lighter: { bid: 4.985, ask: 4.995, at: clock } } },
  });
  assert.equal(unreadXyzBlock.lastRiskBlock?.rejectCode, 'invalid_equity', '[#54 P1-1 ①] xyz 尚未完成独立快照首读时严禁以 entropy 快照冒充 fresh 放行开仓');

  // 首拍已登记 xyz 配对，此时刷新账户将把 xyz 纳入轮询；分片 101 建多 $20 (~4 NEAR)、分片 102 建多 $15 (~3 NEAR)
  await hostEngine.refreshAccounts(() => new AbortController().signal);
  await hostEngine.doubleMaker.stepPair(pair, {
    equityUsd: 10_000,
    quotes: { [pair.pairKey]: { hl: { bid: 5.01, ask: 5.015, at: clock }, lighter: { bid: 4.985, ask: 4.995, at: clock } } },
  });
  hostEngine.doubleMaker.updateConfig({ clipNotionalUsd: 15 });
  clock += 1_000;
  await hostEngine.doubleMaker.stepPair(pair, {
    equityUsd: 10_000,
    quotes: { [pair.pairKey]: { hl: { bid: 5.01, ask: 5.015, at: clock }, lighter: { bid: 4.985, ask: 4.995, at: clock } } },
  });
  const built101 = engHoldings.get(101)!;
  const built102 = engHoldings.get(102)!;
  assert.ok(built101 > 3.5 && built102 > 2.5);

  // 刷新账户快照使 accountReads.get('lighter').snapshot.lighterShardPositions 同步为 { 101: built101, 102: built102 }
  await hostEngine.refreshAccounts(() => new AbortController().signal);
  ltSnapshotAt = clock;
  assert.ok(ltSnapshotAt > 0);

  // 执行 closeOnly（单切片设为 $30 => ~6 NEAR > built101 ~4 NEAR）：
  // 若与 settledLtByShard 重复相加，会误以为分片 101 有 ~8 NEAR 并发 ~6 NEAR reduceOnly 导致模拟 Lighter 直接拒单！
  // 修复后单笔必须精确钳位到分片 101 实仓 built101（~4 NEAR）并成交！
  hostEngine.doubleMaker.updateConfig({ clipNotionalUsd: 30 });
  clock += 1_000;
  const totalBuilt = built101 + built102;
  const closeStep1 = await hostEngine.doubleMaker.stepPair(
    {
      ...pair,
      closeOnly: true,
      existingHlPositionSize: -totalBuilt,
      existingLighterPositionSize: totalBuilt,
    },
    {
      equityUsd: 10_000,
      quotes: { [pair.pairKey]: { hl: { bid: 4.985, ask: 4.995, at: clock }, lighter: { bid: 5.01, ask: 5.015, at: clock } } },
    },
  );
  const lastLtClose = [...engOrders].reverse().find(o => o.venue === 'lighter' && o.reduceOnly)!;
  assert.ok(lastLtClose, '必须成功发出 Lighter reduceOnly 平仓单');
  assert.equal(lastLtClose.accountIndex, 101);
  assert.ok(Math.abs(lastLtClose.qty - built101) < 1e-6, `单笔 reduceOnly 量 ${lastLtClose.qty} 必须精确钳位到分片 101 实仓 ${built101}（未翻倍为 ${totalBuilt * 2}）`);
  assert.equal(closeStep1.phase, 'idle');

  // [#49 P0-1b] 验证 xyzUnifiedShared 净值去重与无关场所 rh ($50,000) 隔离：
  // 真实可用净值仅应为 HL 统一账户 $5,000 + Lighter $5,000 = $10,000（3% 单币硬帽 = $300）；若错误混入共享 xyz (+$5k) 或 rh (+$50k)，单币硬帽会被放大到 $450 / $1,950！
  // 先清空剩余仓位，再将单切片设为 $170（双腿拟挂 ~$340 > $300，但 < $450）：即使外部误传 equityUsd=100_000，也必须按真实去重净值 $10,000 触发 single_coin_equity_cap_exceeded！
  const closeStep2 = await hostEngine.doubleMaker.stepPair(
    { ...pair, closeOnly: true },
    { equityUsd: 10_000, quotes: { [pair.pairKey]: { hl: { bid: 4.985, ask: 4.995, at: clock }, lighter: { bid: 5.01, ask: 5.015, at: clock } } } },
  );
  assert.equal(closeStep2.phase, 'idle');
  await hostEngine.refreshAccounts(() => new AbortController().signal);
  hostEngine.doubleMaker.updateConfig({ clipNotionalUsd: 170, maxSingleCoinEquityRatio: 0.03 });
  clock += 1_000;
  const dedupBlock = await hostEngine.doubleMaker.stepPair(pair, {
    equityUsd: 100_000,
    quotes: { [pair.pairKey]: { hl: { bid: 5.01, ask: 5.015, at: clock }, lighter: { bid: 4.985, ask: 4.995, at: clock } } },
  });
  assert.equal(dedupBlock.lastRiskBlock?.rejectCode, 'single_coin_equity_cap_exceeded', 'xyzUnifiedShared 与无关 rh 净值必须被严格去重剔除，净值保持 $10,000');

  // 账户快照超过 ACCOUNT_STALE_MS（推进 > 180s）或读取报错时：即使传入 equityUsd=10_000，buildDoubleMakerRiskContext 也必须置净值为 0 阻断新开仓（L093）
  hostEngine.doubleMaker.updateConfig({ clipNotionalUsd: 20 });
  clock += 200_000;
  const staleOpen = await hostEngine.doubleMaker.stepPair(pair, {
    equityUsd: 10_000,
    quotes: { [pair.pairKey]: { hl: { bid: 5.01, ask: 5.015, at: clock }, lighter: { bid: 4.985, ask: 4.995, at: clock } } },
  });
  assert.equal(staleOpen.lastRiskBlock?.rejectCode, 'invalid_equity', '账户快照超过 ACCOUNT_STALE_MS 时严禁放行新开仓');

  ltFail = true;
  await hostEngine.refreshAccounts(() => new AbortController().signal);
  const errOpen = await hostEngine.doubleMaker.stepPair(pair, {
    equityUsd: 10_000,
    quotes: { [pair.pairKey]: { hl: { bid: 5.01, ask: 5.015, at: clock }, lighter: { bid: 4.985, ask: 4.995, at: clock } } },
  });
  assert.equal(errOpen.lastRiskBlock?.rejectCode, 'invalid_equity', '账户快照读取报错（error !== null）时严禁放行新开仓');
});

test('R3 三轮根因回归（#54 P0-1 / P0-2 / P1-1）：跨组合分区持久化与全局单调 clientId、外部 closeOnly 折叠核销归零防幽灵底仓、统一账户双向对称门禁与 separate 子盘严格隔离', async t => {
  let clock = 1_820_000_000_000;

  // =========================================================================
  // 1) [#54 P0-2] 外部既有仓位 HL=-7, LT=+7 (101:+4, 102:+3) 经 closeOnly: true 全平至 0 后：
  // 锚点必须代数折叠核销（settledHlBase===0, settledLtBase===0, settledLtByShard==={}），风控自结算下限归 $0，
  // 且切回 closeOnly: false 常规开仓（HL 先卖成触发 Lighter 买回配平）时 Lighter 配平买单必须以 reduceOnly===false 成功发出！
  // =========================================================================
  const p02Placed: Array<{ leg: 'hl' | 'lighter'; side: 'buy' | 'sell'; qty: number; reduceOnly: boolean; accountIndex?: number; kind: 'alo' | 'ioc' }> = [];
  let hlFillMode: 'both_fill' | 'hl_only_resting_lt' = 'both_fill';
  const p02Shards = new Map<number, number>([[101, 4], [102, 3]]);
  const p02Bound = new Map<number, number>();
  const p02Dm = createDoubleMakerEngine({
    config: { clipNotionalUsd: 25, minEdgeBps: 1.0, maxSingleCoinEquityRatio: 0.03, maxUnhedgedSec: 10 },
    hlTrader: {
      async place(o) {
        p02Placed.push({ leg: 'hl', side: o.side, qty: o.qty, reduceOnly: o.reduceOnly, kind: 'ioc' });
        return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok' };
      },
      async placeAlo(o) {
        p02Placed.push({ leg: 'hl', side: o.side, qty: o.qty, reduceOnly: o.reduceOnly, kind: 'alo' });
        return { kind: 'filled', oid: 501, filledQty: o.qty, avgPrice: o.limit, note: 'filled' };
      },
      async cancelByCloid() { return { kind: 'canceled', note: 'canceled' }; },
      async resolve(o) { return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'done' }; },
    },
    lighterTrader: {
      boundAccountOf: cid => p02Bound.get(cid) ?? null,
      async place(o) {
        const idx = o.accountIndex ?? 101;
        p02Bound.set(o.clientId, idx);
        const cur = p02Shards.get(idx) ?? 0;
        // 真实 Lighter 规则：空仓分片上任何 reduceOnly 买/卖一律拒单！
        if (o.reduceOnly && ((o.side === 'sell' && cur < o.qty - 1e-9) || (o.side === 'buy' && -cur < o.qty - 1e-9))) {
          return { kind: 'done', filledQty: 0, avgPrice: null, note: `分片 ${idx} 实仓 ${cur} 拒绝幽灵 reduceOnly`, rejected: true };
        }
        p02Shards.set(idx, Number((cur + (o.side === 'buy' ? o.qty : -o.qty)).toFixed(4)));
        p02Placed.push({ leg: 'lighter', side: o.side, qty: o.qty, reduceOnly: o.reduceOnly, accountIndex: idx, kind: 'ioc' });
        return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok' };
      },
      async placeAlo(o) {
        const idx = o.accountIndex ?? 101;
        p02Bound.set(o.clientId, idx);
        const cur = p02Shards.get(idx) ?? 0;
        if (o.reduceOnly && ((o.side === 'sell' && cur < o.qty - 1e-9) || (o.side === 'buy' && -cur < o.qty - 1e-9))) {
          return { kind: 'rejected', notSent: false, note: `分片 ${idx} 实仓 ${cur} 拒绝幽灵 reduceOnly` };
        }
        if (hlFillMode === 'hl_only_resting_lt' && o.reduceOnly === false && p02Placed.filter(x => x.leg === 'lighter' && !x.reduceOnly).length === 0) {
          // 模拟开仓首拍 Lighter 挂单在簿未成交（0 成交），触发下一拍 passive_rebalance / 超时 IOC 配平！
          p02Placed.push({ leg: 'lighter', side: o.side, qty: o.qty, reduceOnly: o.reduceOnly, accountIndex: idx, kind: 'alo' });
          return { kind: 'resting', oid: 601, note: 'resting' };
        }
        p02Shards.set(idx, Number((cur + (o.side === 'buy' ? o.qty : -o.qty)).toFixed(4)));
        p02Placed.push({ leg: 'lighter', side: o.side, qty: o.qty, reduceOnly: o.reduceOnly, accountIndex: idx, kind: 'alo' });
        return { kind: 'filled', oid: 602, filledQty: o.qty, avgPrice: o.limit, note: 'filled' };
      },
      async queryOrderStatus() {
        return { kind: 'order', status: 'canceled', working: false, terminalCanceled: true, filledQty: 0, origQty: 4, oid: 601, placeChainAt: clock, statusChainAt: clock, note: 'canceled' };
      },
      async cancelByCloid() { return { kind: 'canceled', note: 'canceled' }; },
      async resolve() { return { kind: 'done', filledQty: 0, avgPrice: null, note: 'canceled' }; },
    },
    now: () => clock,
  });

  const p02Pair: DoubleMakerPairSpec = {
    pairKey: 'xyz:NEAR|lighter:NEAR',
    symbol: 'NEAR',
    hlVenue: 'xyz',
    lighterVenue: 'lighter',
    hlMarket: HL_MARKET,
    lighterMarket: LT_MARKET,
  };

  // 分两拍 closeOnly 将外部仓位 HL=-7, LT=+7 (101:+4, 102:+3) 全平至 0
  const extCloseSpec: DoubleMakerPairSpec = {
    ...p02Pair,
    closeOnly: true,
    existingHlPositionSize: -7,
    existingLighterPositionSize: 7,
    existingLighterShardPositions: { 101: 4, 102: 3 },
  };
  const c1 = await p02Dm.stepPair(extCloseSpec, {
    equityUsd: 2_000,
    quotes: { [p02Pair.pairKey]: { hl: { bid: 4.985, ask: 4.995, at: clock }, lighter: { bid: 5.01, ask: 5.015, at: clock } } },
  });
  assert.equal(c1.phase, 'idle');
  assert.equal(p02Shards.get(101), 0);
  assert.equal(p02Shards.get(102), 3);

  clock += 1_000;
  const c2 = await p02Dm.stepPair(extCloseSpec, {
    equityUsd: 2_000,
    quotes: { [p02Pair.pairKey]: { hl: { bid: 4.985, ask: 4.995, at: clock }, lighter: { bid: 5.01, ask: 5.015, at: clock } } },
  });
  assert.equal(c2.phase, 'idle');
  assert.equal(p02Shards.get(101), 0);
  assert.equal(p02Shards.get(102), 0);
  assert.equal(c2.settledHlBase, 0, '[#54 P0-2] 外部仓位平清后 settledHlBase 必须折叠归 0，严禁残留 +7');
  assert.equal(c2.settledLtBase, 0, '[#54 P0-2] 外部仓位平清后 settledLtBase 必须折叠归 0，严禁残留 -7');
  assert.deepEqual(c2.settledLtByShard ?? {}, {}, '[#54 P0-2] 外部仓位平清后 settledLtByShard 必须折叠归空');
  assert.equal(c2.closeAnchored, true, '[#60 P0-B] closeOnly: true 期间平清归零后须保持 closeAnchored = true 防后续拍重复重锚');

  // [#60 P0-B ①] 连续第 3、4 拍仍处于 closeOnly: true 且继续携带滞后外部 -7/+7 快照入参：严禁重复发任何平仓单！
  const sentBeforeExtraCloseTicks = p02Placed.length;
  clock += 1_000;
  const c3 = await p02Dm.stepPair(extCloseSpec, {
    equityUsd: 2_000,
    quotes: { [p02Pair.pairKey]: { hl: { bid: 4.985, ask: 4.995, at: clock }, lighter: { bid: 5.01, ask: 5.015, at: clock } } },
  });
  clock += 1_000;
  const c4 = await p02Dm.stepPair(extCloseSpec, {
    equityUsd: 2_000,
    quotes: { [p02Pair.pairKey]: { hl: { bid: 4.985, ask: 4.995, at: clock }, lighter: { bid: 5.01, ask: 5.015, at: clock } } },
  });
  assert.equal(c3.phase, 'idle');
  assert.equal(c4.phase, 'idle');
  assert.equal(c4.closeAnchored, true);
  assert.equal(p02Placed.length, sentBeforeExtraCloseTicks, '[#60 P0-B ①] 平清后继续 closeOnly tick 必须 0 重复发单');

  // 切回 closeOnly: false 常规开仓（净值 $2,000，3% 单币硬帽 = $60；若残留 14*$5=$70 幽灵实仓会直接锁死硬帽！）：
  // 退出 closeOnly 时清除 closeAnchored；令 HL 先卖成、Lighter 首单在簿未成，再推进超时触发 Lighter IOC 买回配平：断言开仓未锁硬帽且 Lighter IOC 配平买单 reduceOnly === false 成交！
  hlFillMode = 'hl_only_resting_lt';
  clock += 1_000;
  const openAfterClose = await p02Dm.stepPair(p02Pair, {
    equityUsd: 2_000,
    quotes: { [p02Pair.pairKey]: { hl: { bid: 5.01, ask: 5.015, at: clock }, lighter: { bid: 4.985, ask: 4.995, at: clock } } },
  });
  assert.equal(openAfterClose.closeAnchored, undefined, '[#60 P0-B ①] 退出 closeOnly 后才清除 closeAnchored 锁存标记');
  assert.equal(openAfterClose.lastRiskBlock, null, '平清后自结算风控下限必须归 $0，不得误锁 3% 硬帽');
  assert.equal(openAfterClose.phase, 'passive_rebalance');

  clock += 12_000; // 超过 maxUnhedgedSec=10s 触发撤单 + Lighter IOC 买回配平
  const rebalanced = await p02Dm.stepPair(p02Pair, {
    equityUsd: 2_000,
    quotes: { [p02Pair.pairKey]: { hl: { bid: 5.01, ask: 5.015, at: clock }, lighter: { bid: 4.985, ask: 4.995, at: clock } } },
  });
  const iocRebalance = p02Placed.find(x => x.leg === 'lighter' && x.kind === 'ioc')!;
  assert.ok(iocRebalance, '必须成功发出 Lighter IOC 买回配平单');
  assert.equal(iocRebalance.reduceOnly, false, '[#54 P0-2] 空仓开仓配平买单严禁错标 reduceOnly: true');
  assert.equal(rebalanced.phase, 'idle', '配平买单成交后安全归档 idle，零 attention 裸奔');

  // =========================================================================
  // 2) [#54 P0-1 & P1-1 ②③] 同进程交替推进 entropy:NVDA|lighter:NVDA 与 xyz:NEAR|lighter:NEAR 多拍：
  // 断言 clientId 严格全局单调零碰撞、持久化状态零互踩回滚、共享在簿挂单仅单计 1 次、统一账户双向对称门禁（xyz 报错拦截 entropy）及 separate 子盘严格隔离！
  // =========================================================================
  const dir4 = mkdtempSync(path.join(tmpdir(), 'tp-dm-partition-'));
  const store4 = openVarLighterStore(path.join(dir4, 'vl.sqlite'));
  const keys4 = createLiveKeysStore(dir4);
  keys4.set('lighter', { accountIndex: 101, apiKeyIndex: 4, privateKey: FAKE_LT_PRIV });
  keys4.set('entropy', { address: FAKE_HL_ADDR, privateKey: `0x${FAKE_HL_PRIV}` });

  let hlMode: 'unifiedAccount' | 'default' = 'unifiedAccount';
  let xyzFail = false;
  let xyzExtPositionUsd = 0;
  let entRestingMode = true; // 让 entropy:NVDA 保持双边 resting 在簿，同时 xyz:NEAR 成交结算，检验跨实例是否互踩与双计！
  const allAllocatedIds: number[] = [];

  const multiEngine = createVarLighterEngine({
    store: store4,
    liveKeys: keys4,
    now: () => clock,
    monoNow: () => clock,
    log: () => {},
    quoter: { quote: async () => ({ bid: 1, ask: 1, t: clock }) } as never,
    traders: venue => ({
      boundAccountOf: () => 101,
      async place(o: VenueOrder) {
        allAllocatedIds.push(o.clientId);
        return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok' };
      },
      async placeAlo(o: VenueOrder) {
        allAllocatedIds.push(o.clientId);
        if (entRestingMode && o.market.symbol === 'NVDA') {
          return { kind: 'resting', oid: o.clientId % 100000, note: 'resting' };
        }
        return { kind: 'filled', oid: o.clientId % 100000, filledQty: o.qty, avgPrice: o.limit, note: 'filled' };
      },
      async queryOrderStatus(o: VenueOrder) {
        if (entRestingMode && o.market.symbol === 'NVDA') {
          return { kind: 'order', status: 'open', working: true, terminalCanceled: false, filledQty: 0, origQty: o.qty, oid: 1, placeChainAt: clock, statusChainAt: clock, note: 'open' };
        }
        return { kind: 'order', status: 'filled', working: false, terminalCanceled: false, filledQty: o.qty, origQty: o.qty, oid: 1, placeChainAt: clock, statusChainAt: clock, note: 'filled' };
      },
      async cancelByCloid() { return { kind: 'canceled', note: 'canceled' }; },
      async resolve(o: VenueOrder) { return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'done' }; },
    } as VenueTrader),
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.includes('/api/v1/account')) {
        return Response.json({
          code: 200,
          accounts: [{ account_index: 101, collateral: '500', total_asset_value: '500', available_balance: '500', assets: [], shares: [], positions: [] }],
        });
      }
      if (u.includes('hyperliquid')) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (body.type === 'userAbstraction') return Response.json(hlMode);
        if (body.type === 'spotClearinghouseState') {
          return Response.json({ balances: [{ coin: 'USDC', token: 0, total: '500', hold: '0' }] });
        }
        if (body.type === 'clearinghouseState') {
          if (body.dex === 'xyz' && xyzFail) {
            return Response.json({ message: 'xyz dex 502' }, { status: 502 });
          }
          const isXyz = body.dex === 'xyz';
          const sepEq = isXyz ? '200' : '500';
          return Response.json({
            marginSummary: { accountValue: hlMode === 'unifiedAccount' ? '0' : sepEq, totalMarginUsed: '0' },
            crossMarginSummary: { accountValue: hlMode === 'unifiedAccount' ? '0' : sepEq, totalMarginUsed: '0' },
            withdrawable: hlMode === 'unifiedAccount' ? '0' : sepEq,
            assetPositions: isXyz && xyzExtPositionUsd > 0
              ? [{ type: 'oneWay', position: { coin: 'xyz:SOL', szi: '10', entryPx: String(xyzExtPositionUsd / 10), positionValue: String(xyzExtPositionUsd), unrealizedPnl: '0' } }]
              : [],
          });
        }
      }
      return Response.json({ listings: [], order_book_details: [] });
    },
  });
  t.after(() => {
    multiEngine.close();
    try { store4.close(); } catch { /* multiEngine.close() 已关库 */ }
    rmSync(dir4, { recursive: true, force: true });
  });

  const entPair: DoubleMakerPairSpec = {
    pairKey: 'entropy:NVDA|lighter:NVDA',
    symbol: 'NVDA',
    hlVenue: 'entropy',
    lighterVenue: 'lighter',
    hlMarket: { ...HL_MARKET, venue: 'entropy', symbol: 'NVDA', coin: 'io:NVDA' },
    lighterMarket: { ...LT_MARKET, symbol: 'NVDA' },
  };
  const xyzNearPair: DoubleMakerPairSpec = {
    pairKey: 'xyz:NEAR|lighter:NEAR',
    symbol: 'NEAR',
    hlVenue: 'xyz',
    lighterVenue: 'lighter',
    hlMarket: HL_MARKET,
    lighterMarket: LT_MARKET,
  };

  // 统一账户总净值 = HL $500 + Lighter $500 = $1,000；设单币硬帽 5% ($50)，总潜在杠杆硬帽 1.25x ($1,250)，单切片 $20（双腿 $40 <= $50）
  multiEngine.doubleMaker.updateConfig({ clipNotionalUsd: 20, minEdgeBps: 1.0, maxSingleCoinEquityRatio: 0.05, maxPotentialLeverage: 1.25 });
  await multiEngine.refreshAccounts(() => new AbortController().signal);

  // Tick A：推进 entropy:NVDA -> 双边 resting 在簿（占用 ~$40，分配 2 个 clientId）
  const nvdaQ = { [entPair.pairKey]: { hl: { bid: 100.2, ask: 100.3, at: clock }, lighter: { bid: 99.7, ask: 99.8, at: clock } } };
  const nearQ = { [xyzNearPair.pairKey]: { hl: { bid: 5.01, ask: 5.015, at: clock }, lighter: { bid: 4.985, ask: 4.995, at: clock } } };
  const entRes1 = await multiEngine.doubleMaker.stepPair(entPair, { equityUsd: 1_000, quotes: nvdaQ });
  assert.equal(entRes1.orders.length, 2);
  assert.equal(entRes1.phase, 'quoting_dual');

  // 先登记并刷新 xyz 快照，再交替推进 xyz:NEAR -> 成交结算归档（分配后续 2 个 clientId）
  await multiEngine.doubleMaker.stepPair(xyzNearPair, { equityUsd: 1_000, quotes: nearQ });
  await multiEngine.refreshAccounts(() => new AbortController().signal);
  clock += 1_000;
  const nearRes1 = await multiEngine.doubleMaker.stepPair(xyzNearPair, {
    equityUsd: 1_000,
    quotes: { [xyzNearPair.pairKey]: { hl: { bid: 5.01, ask: 5.015, at: clock }, lighter: { bid: 4.985, ask: 4.995, at: clock } } },
  });
  assert.equal(nearRes1.completedCycles, 1);

  // 再推进 entropy:NVDA 一拍 -> 再次保存，验证绝不回滚抹掉 xyz:NEAR 的 completedCycles=1 与 settled*Base！
  clock += 1_000;
  await multiEngine.doubleMaker.stepPair(entPair, {
    equityUsd: 1_000,
    quotes: { [entPair.pairKey]: { hl: { bid: 100.2, ask: 100.3, at: clock }, lighter: { bid: 99.7, ask: 99.8, at: clock } } },
  });

  const persistedBoth = multiEngine.views.doubleMaker().state;
  assert.equal(persistedBoth.pairs[entPair.pairKey]?.orders.length, 2, '[#54 P0-1] dm2 保存不得抹除 dm1 在簿挂单');
  assert.equal(persistedBoth.pairs[xyzNearPair.pairKey]?.completedCycles, 1, '[#54 P0-1] dm1 保存不得回滚 dm2 已结算周期');
  assert.equal(allAllocatedIds.length, 4);
  assert.equal(new Set(allAllocatedIds).size, 4, '[#54 P0-1] 跨实例分配的 clientId 必须严格全局唯一零碰撞');
  for (let i = 1; i < allAllocatedIds.length; i++) {
    assert.ok(allAllocatedIds[i]! > allAllocatedIds[i - 1]!, '跨实例 clientId 必须严格单调递增');
  }

  // 验证共享在簿挂单仅单计 1 次（绝不双计）：当前 NVDA 在簿 ~$40 + NEAR 已结算实仓 ~$40 = ~$80（远低于 1.25x = $1,250）；
  // 若将 maxPotentialLeverage 精准卡在 0.105x ($105)：$40 (NVDA 挂单，仅单计 1 次) + $40 (NEAR 实仓) + $20 (拟新挂双腿 $20: clipNotionalUsd=10) = $100 <= $105 必须放行！
  // 若 NVDA 挂单被错误双计成 $80，则 $80 + $40 + $20 = $140 > $105 会被误拦！
  multiEngine.doubleMaker.updateConfig({ clipNotionalUsd: 10, maxPotentialLeverage: 0.108, maxSingleCoinEquityRatio: 0.05 });
  clock += 1_000;
  const singleCountProof = await multiEngine.doubleMaker.stepPair(
    { ...xyzNearPair, pairKey: 'xyz:SOL|lighter:SOL', symbol: 'SOL', hlMarket: { ...HL_MARKET, symbol: 'SOL', coin: 'xyz:SOL' }, lighterMarket: { ...LT_MARKET, symbol: 'SOL' } },
    { equityUsd: 1_000, quotes: { 'xyz:SOL|lighter:SOL': { hl: { bid: 20.04, ask: 20.06, at: clock }, lighter: { bid: 19.94, ask: 19.96, at: clock } } } },
  );
  assert.equal(singleCountProof.lastRiskBlock, null, '[#54 P0-1] 跨实例共享在簿挂单仅单计 1 次，不得双计误拦');

  // [#54 P1-1 ②] 统一账户下当共享的 xyz 快照拉取报错（xyzFail = true）时，hlVenue='entropy' 新开仓同样必须对称拦截（L093）！
  multiEngine.doubleMaker.updateConfig({ clipNotionalUsd: 25, maxPotentialLeverage: 1.25 });
  xyzFail = true;
  await multiEngine.refreshAccounts(() => new AbortController().signal);
  clock += 1_000;
  const symEntPair: DoubleMakerPairSpec = {
    pairKey: 'entropy:AAPL|lighter:AAPL',
    symbol: 'AAPL',
    hlVenue: 'entropy',
    lighterVenue: 'lighter',
    hlMarket: { ...HL_MARKET, venue: 'entropy', symbol: 'AAPL', coin: 'io:AAPL' },
    lighterMarket: { ...LT_MARKET, symbol: 'AAPL' },
  };
  const symmetricBlock = await multiEngine.doubleMaker.stepPair(symEntPair, {
    equityUsd: 1_000,
    quotes: { [symEntPair.pairKey]: { hl: { bid: 200.4, ask: 200.6, at: clock }, lighter: { bid: 199.4, ask: 199.6, at: clock } } },
  });
  assert.equal(symmetricBlock.lastRiskBlock?.rejectCode, 'invalid_equity', '[#54 P1-1 ②] unifiedAccount 下共享 xyz 报错时必须对称阻断 entropy 新开仓');

  // [#54 P1-1 ③] 切换为非 unifiedAccount（hlMode = 'default' 独立子盘保证金），在 xyz 注入 $1,300 外部仓位（> entropy+lighter $1,000 * 1.25x），
  // 验证 entropy+lighter ($500+$500=$1,000) 既不受 xyz 报错阻塞，也不串入独立 xyz 池的 $1,300 仓位！
  hlMode = 'default';
  xyzFail = false;
  xyzExtPositionUsd = 1_300;
  entRestingMode = false;
  await multiEngine.refreshAccounts(() => new AbortController().signal);
  clock += 1_000;
  const separateAllowed = await multiEngine.doubleMaker.stepPair(symEntPair, {
    equityUsd: 1_000,
    quotes: { [symEntPair.pairKey]: { hl: { bid: 200.4, ask: 200.6, at: clock }, lighter: { bid: 199.4, ask: 199.6, at: clock } } },
  });
  assert.equal(separateAllowed.lastRiskBlock, null, '[#54 P1-1 ③] separate 非统一保证金模式下 entropy 不得串入独立 xyz 子盘仓位');
  assert.equal(separateAllowed.completedCycles, 1);
});

test('R3 四轮边界收敛回归（#60 P0-A / P0-B / P1-A / P2-A）：pairKey 权威分区与越界 fail-closed 阻断、自建仓防滞后快照冲销、maker 挂单/实仓单点单计、separate 同钱包 scalp 敞口纳入', async t => {
  let clock = 1_830_000_000_000;

  // =========================================================================
  // 1) [#60 P0-A ③] 分区持久化越界 fail-closed：save 发现 !owns(pk) 立即抛错，发单前原子回滚且 0 笔委托离境（L095）
  // =========================================================================
  let sentOnOutOfBounds = 0;
  const strictPartitionDm = createDoubleMakerEngine({
    config: { clipNotionalUsd: 20, minEdgeBps: 1.0 },
    hlTrader: {
      async place() { sentOnOutOfBounds++; return { kind: 'done', filledQty: 0, avgPrice: null, note: 'nope' }; },
      async placeAlo() { sentOnOutOfBounds++; return { kind: 'resting', oid: 1, note: 'nope' }; },
      async resolve() { return { kind: 'done', filledQty: 0, avgPrice: null, note: 'nope' }; },
    },
    lighterTrader: {
      async place() { sentOnOutOfBounds++; return { kind: 'done', filledQty: 0, avgPrice: null, note: 'nope' }; },
      async placeAlo() { sentOnOutOfBounds++; return { kind: 'resting', oid: 2, note: 'nope' }; },
      async resolve() { return { kind: 'done', filledQty: 0, avgPrice: null, note: 'nope' }; },
    },
    persistence: {
      load: () => null,
      save: st => {
        for (const pk of Object.keys(st.pairs)) {
          if (!pk.startsWith('entropy:')) {
            throw new Error(`双边被动挂单分区持久化越界：${pk} 不属于 entropy|lighter`);
          }
        }
      },
    },
    now: () => clock,
  });
  await assert.rejects(
    () => strictPartitionDm.stepPair(
      {
        pairKey: 'xyz:NEAR|lighter:NEAR',
        symbol: 'NEAR',
        hlMarket: HL_MARKET,
        lighterMarket: LT_MARKET,
      },
      {
        equityUsd: 2_000,
        quotes: { 'xyz:NEAR|lighter:NEAR': { hl: { bid: 5.01, ask: 5.015, at: clock }, lighter: { bid: 4.985, ask: 4.995, at: clock } } },
      },
    ),
    /分区持久化越界/,
  );
  assert.equal(sentOnOutOfBounds, 0, '[#60 P0-A] 分区持久化越界抛错时严禁任何委托离开进程');
  assert.equal(strictPartitionDm.state().nextClientId, DOUBLE_MAKER_CLIENT_ID_MIN, '[#60 P0-A] 落盘失败必须回滚 clientId 与内存意图');

  // =========================================================================
  // 2) [#60 P0-A ①② & P0-B ② & P1-A & P2-A] 集成引擎全链路验证
  // =========================================================================
  const dir5 = mkdtempSync(path.join(tmpdir(), 'tp-dm-fix4-'));
  const store5 = openVarLighterStore(path.join(dir5, 'vl.sqlite'));
  const keys5 = createLiveKeysStore(dir5);
  keys5.set('lighter', { accountIndex: 101, accountIndices: [101, 102], apiKeyIndex: 4, privateKey: FAKE_LT_PRIV });
  keys5.set('entropy', { address: FAKE_HL_ADDR, privateKey: `0x${FAKE_HL_PRIV}` });
  keys5.set('entropy_scalp', { address: FAKE_HL_ADDR, privateKey: `0x${FAKE_HL_PRIV}` });

  // 预置 1 笔 M2 预测挂单实盘在簿委托（无数值 clientId，仅有 cloid/id，$40 名义额，用于验证 [#60 P1-A] orderKey 去重单计）
  const makerCloid = '0x80000000000000000000000000000099';
  store5.setState(MAKER_CONFIG_KEY, { ...DEFAULT_MAKER_CONFIG, mode: 'live' }, clock);
  store5.setState(MAKER_LIVE_STATE_KEY, {
    nextClientId: MAKER_CLIENT_ID_MIN + 1,
    orders: [
      {
        cloid: makerCloid,
        clientId: MAKER_CLIENT_ID_MIN,
        record: {
          id: 'mk-live-ord-1',
          sessionId: 'sess-fix4',
          mode: 'live',
          pairKey: 'lighter:TSLA|entropy:TSLA',
          symbol: 'TSLA',
          side: 'buy',
          role: 'open',
          strictness: 'strict',
          qty: 1,
          filledQty: 0,
          cloid: makerCloid,
          quotePrice: 40,
          predFairE: 40,
          refMicroB: 40,
          refLighterMid: 40,
          queueAheadSz: 0,
          status: 'resting',
          cancelReason: null,
          touched: false,
          simPlaceMs: 0,
          simCancelMs: 0,
          simNotifyMs: 0,
          simHedgeMs: 0,
          createdAt: clock,
          restingAt: clock,
          cancelReqAt: null,
          doneAt: null,
          fillPrice: null,
          hedgeExpectedPx: null,
          hedgePrice: null,
          hedgeAt: null,
          hedgeSlipBps: null,
          cancelTotalMs: null,
          markout1sBps: null,
          markout3sBps: null,
          markout10sBps: null,
          markoutL1sBps: null,
          markoutL3sBps: null,
          markoutL10sBps: null,
          note: 'live resting',
        },
      },
    ],
    positions: [],
    adlIncidents: [],
    processedAdlTids: [],
    processedCounterpartyAdlIds: [],
    settledOrders: [],
    attentionByPair: {},
  }, clock);

  // 预置 1 笔同钱包 entropy_scalp 剥头皮实盘持仓（先设 $0，待 [#60 P2-A] 阶段切至 $1,230 测 separate 同钱包敞口纳入）
  const seedScalpActive = (notionalUsd: number) => {
    const subDir = mkdtempSync(path.join(tmpdir(), 'tp-dm-fix4-scalp-'));
    return { subDir, notionalUsd };
  };
  void seedScalpActive;
  store5.setState(SCALP_LIVE_ACTIVE_KEY, [
    {
      id: 'scalp-pos-1',
      pairKey: 'binance:MSFTUSDT|entropy:MSFT',
      symbol: 'MSFT',
      leadVenue: 'binance',
      entropySymbol: 'MSFT',
      side: 'buy',
      state: 'open',
      openedAt: clock,
      qty: 10,
      entryQuote: 30, // 初始仅 $30，不触发 1.25x 上限
      exitQty: 0,
      exitQuote: 0,
      feesUsd: 0,
      estimated: false,
      plan: { notionalUsd: 30 },
      market: { ...HL_MARKET, venue: 'entropy', symbol: 'MSFT', coin: 'io:MSFT' },
      orders: [],
    },
  ], clock);

  let hlMode5: 'unifiedAccount' | 'default' = 'default';
  let entSnapPosUsd = 40; // entropy 快照持有 $40 NVDA 实仓
  const shardHoldings5 = new Map<number, number>([[101, 0], [102, 0]]);
  let hlNearHolding5 = 0;
  let freezeAccountSnapshotsAsZero = true; // 模拟 60s 账户轮询尚未刷新最新自建仓（快照仍停留在 0）
  const recordedOrders5: Array<{ venue: string; symbol: string; side: string; qty: number; reduceOnly: boolean; accountIndex?: number }> = [];
  const boundShard5 = new Map<number, number>();
  let rr5 = 0;

  const engine5 = createVarLighterEngine({
    store: store5,
    liveKeys: keys5,
    now: () => clock,
    monoNow: () => clock,
    log: () => {},
    quoter: { quote: async () => ({ bid: 1, ask: 1, t: clock }) } as never,
    traders: venue => ({
      boundAccountOf: (cid: number) => boundShard5.get(cid) ?? null,
      async place(o: VenueOrder) {
        const idx = venue === 'lighter' ? (o.accountIndex ?? ([101, 102][rr5++ % 2]!)) : undefined;
        if (idx !== undefined) boundShard5.set(o.clientId, idx);
        recordedOrders5.push({ venue, symbol: o.market.symbol, side: o.side, qty: o.qty, reduceOnly: o.reduceOnly, accountIndex: idx });
        return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok' };
      },
      async placeAlo(o: VenueOrder) {
        if (venue === 'lighter') {
          const idx = o.accountIndex ?? ([101, 102][rr5++ % 2]!);
          boundShard5.set(o.clientId, idx);
          const cur = shardHoldings5.get(idx) ?? 0;
          if (o.reduceOnly && ((o.side === 'sell' && cur < o.qty - 1e-9) || (o.side === 'buy' && -cur < o.qty - 1e-9))) {
            return { kind: 'rejected', notSent: false, note: `分片 ${idx} 空仓拒绝 reduceOnly` };
          }
          shardHoldings5.set(idx, Number((cur + (o.side === 'buy' ? o.qty : -o.qty)).toFixed(4)));
          recordedOrders5.push({ venue, symbol: o.market.symbol, side: o.side, qty: o.qty, reduceOnly: o.reduceOnly, accountIndex: idx });
          return { kind: 'filled', oid: o.clientId % 100000, filledQty: o.qty, avgPrice: o.limit, note: 'filled' };
        }
        if (o.market.symbol === 'NEAR') {
          if (o.reduceOnly && ((o.side === 'sell' && hlNearHolding5 < o.qty - 1e-9) || (o.side === 'buy' && -hlNearHolding5 < o.qty - 1e-9))) {
            return { kind: 'rejected', notSent: false, note: `HL NEAR 实仓 ${hlNearHolding5} 拒绝幽灵 reduceOnly` };
          }
          hlNearHolding5 = Number((hlNearHolding5 + (o.side === 'buy' ? o.qty : -o.qty)).toFixed(4));
        }
        recordedOrders5.push({ venue, symbol: o.market.symbol, side: o.side, qty: o.qty, reduceOnly: o.reduceOnly });
        return { kind: 'filled', oid: o.clientId % 100000, filledQty: o.qty, avgPrice: o.limit, note: 'filled' };
      },
      async queryOrderStatus(o: VenueOrder) {
        return { kind: 'order', status: 'filled', working: false, terminalCanceled: false, filledQty: o.qty, origQty: o.qty, oid: 1, placeChainAt: clock, statusChainAt: clock, note: 'filled' };
      },
      async cancelByCloid() { return { kind: 'canceled', note: 'canceled' }; },
      async resolve(o: VenueOrder) { return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'done' }; },
    } as VenueTrader),
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.includes('/api/v1/account')) {
        const qIdx = Number(new URL(u).searchParams.get('value') ?? '101');
        const posQty = freezeAccountSnapshotsAsZero ? 0 : (shardHoldings5.get(qIdx) ?? 0);
        return Response.json({
          code: 200,
          accounts: [{
            account_index: qIdx,
            collateral: qIdx === 101 ? '500' : '0',
            total_asset_value: qIdx === 101 ? '500' : '0',
            available_balance: qIdx === 101 ? '500' : '0',
            assets: [],
            shares: [],
            positions: Math.abs(posQty) > 1e-9
              ? [{ market_id: 7, symbol: 'NEAR', initial_margin_fraction: '20', open_order_count: 0, pending_order_count: 0, position_tied_order_count: 0, sign: posQty > 0 ? 1 : -1, position: String(Math.abs(posQty)), avg_entry_price: '5', position_value: String(Math.abs(posQty) * 5), unrealized_pnl: '0', realized_pnl: '0', liquidation_price: '0', margin_mode: 0, allocated_margin: '0' }]
              : [],
          }],
        });
      }
      if (u.includes('hyperliquid')) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (body.type === 'userAbstraction') return Response.json(hlMode5);
        if (body.type === 'spotClearinghouseState') {
          return Response.json({ balances: [{ coin: 'USDC', token: 0, total: '500', hold: '0' }] });
        }
        if (body.type === 'clearinghouseState') {
          const isXyz = body.dex === 'xyz';
          const assetPositions = [];
          if (!isXyz && entSnapPosUsd > 0) {
            assetPositions.push({ type: 'oneWay', position: { coin: 'io:NVDA', szi: '1', entryPx: String(entSnapPosUsd), positionValue: String(entSnapPosUsd), unrealizedPnl: '0' } });
          }
          if (isXyz && !freezeAccountSnapshotsAsZero && Math.abs(hlNearHolding5) > 1e-9) {
            assetPositions.push({ type: 'oneWay', position: { coin: 'xyz:NEAR', szi: String(hlNearHolding5), entryPx: '5', positionValue: String(Math.abs(hlNearHolding5) * 5), unrealizedPnl: '0' } });
          }
          const eqStr = isXyz ? '1500' : '500';
          return Response.json({
            marginSummary: { accountValue: eqStr, totalMarginUsed: '0' },
            crossMarginSummary: { accountValue: eqStr, totalMarginUsed: '0' },
            withdrawable: eqStr,
            assetPositions,
          });
        }
      }
      return Response.json({ listings: [], order_book_details: [] });
    },
  });
  t.after(() => {
    engine5.close();
    try { store5.close(); } catch { /* engine5.close() 已关库 */ }
    rmSync(dir5, { recursive: true, force: true });
  });

  // [#60 P0-A ②] pairKey 非法或与显式 hlVenue/lighterVenue 矛盾时必须直接 400 invalid_params 拒绝
  await assert.rejects(
    () => engine5.doubleMaker.stepPair(
      { pairKey: 'invalid-pair-key', symbol: 'NEAR', hlMarket: HL_MARKET, lighterMarket: LT_MARKET },
      { equityUsd: 1_000, quotes: {} },
    ),
    (err: unknown) => err instanceof VarLighterError && err.status === 400 && err.code === 'invalid_params',
  );
  await assert.rejects(
    () => engine5.doubleMaker.stepPair(
      { pairKey: 'xyz:NEAR|lighter:NEAR', symbol: 'NEAR', hlVenue: 'entropy', lighterVenue: 'lighter', hlMarket: HL_MARKET, lighterMarket: LT_MARKET },
      { equityUsd: 1_000, quotes: {} },
    ),
    (err: unknown) => err instanceof VarLighterError && err.status === 400 && err.code === 'invalid_params',
  );

  // [#60 P0-A ①] 省略 hlVenue / lighterVenue 调用 'xyz:NEAR|lighter:NEAR'：
  // 必须从 pairKey 推导 xyz + lighter 路由到正确分区，先触发 xyz 首读注册，刷新后正常落库并激活跨执行器占用锁！
  engine5.doubleMaker.updateConfig({ clipNotionalUsd: 20, minEdgeBps: 1.0, maxSingleCoinEquityRatio: 0.05, maxPotentialLeverage: 1.25 });
  await engine5.refreshAccounts(() => new AbortController().signal);
  const nearOmittedSpec: DoubleMakerPairSpec = {
    pairKey: 'xyz:NEAR|lighter:NEAR',
    symbol: 'NEAR',
    hlMarket: HL_MARKET,
    lighterMarket: LT_MARKET,
  };
  await engine5.doubleMaker.stepPair(nearOmittedSpec, {
    equityUsd: 2_000,
    quotes: { [nearOmittedSpec.pairKey]: { hl: { bid: 5.01, ask: 5.015, at: clock }, lighter: { bid: 4.985, ask: 4.995, at: clock } } },
  });
  await engine5.refreshAccounts(() => new AbortController().signal); // 此时快照仍冻结为 0 持仓（freezeAccountSnapshotsAsZero = true）

  // 连续两拍开仓在分片 101 (+4 NEAR) 与分片 102 (+3 NEAR) 自建共 +7 NEAR ($70 <= $2,000 * 5% = $100)，HL 自建 -7 NEAR
  clock += 1_000;
  const open1 = await engine5.doubleMaker.stepPair(nearOmittedSpec, {
    equityUsd: 2_000,
    quotes: { [nearOmittedSpec.pairKey]: { hl: { bid: 5.01, ask: 5.015, at: clock }, lighter: { bid: 4.985, ask: 4.995, at: clock } } },
  });
  assert.equal(open1.hlVenue, 'xyz', '[#60 P0-A ①] 省略 hlVenue 时必须从 pairKey 精确推导为 xyz');
  assert.equal(open1.completedCycles, 1);
  assert.ok(engine5.views.doubleMaker().state.pairs[nearOmittedSpec.pairKey], '[#60 P0-A ①] xyz|lighter 分区状态必须真实持久化落库，绝不静默丢弃');
  assert.throws(
    () => engine5.views.liveKeysRemove({ venue: 'lighter' }),
    (err: unknown) => err instanceof VarLighterError && err.status === 409 && err.code === 'busy',
    '[#60 P0-A ①] 省略 hlVenue 落库后必须立即激活 doubleMakerActiveOccupancies 占用锁（L205）',
  );
  assert.throws(
    () => engine5.views.liveKeysRemove({ venue: 'entropy' }),
    (err: unknown) => err instanceof VarLighterError && err.status === 409 && err.code === 'busy',
    '[#60 P0-A ①] xyz 复用主 entropy 凭据时占用锁必须同步保护 entropy 凭据槽',
  );

  engine5.doubleMaker.updateConfig({ clipNotionalUsd: 15 });
  clock += 1_000;
  const open2 = await engine5.doubleMaker.stepPair(nearOmittedSpec, {
    equityUsd: 2_000,
    quotes: { [nearOmittedSpec.pairKey]: { hl: { bid: 5.01, ask: 5.015, at: clock }, lighter: { bid: 4.985, ask: 4.995, at: clock } } },
  });
  assert.equal(open2.completedCycles, 2);
  const built101Fix4 = shardHoldings5.get(101)!;
  const built102Fix4 = shardHoldings5.get(102)!;
  assert.ok(built101Fix4 > 3.5 && built102Fix4 > 2.5);
  assert.equal(hlNearHolding5, Number((-(built101Fix4 + built102Fix4)).toFixed(4)));

  // [#60 P0-B ②] 60s 账户轮询尚未刷新（accountReads 快照仍停留在开仓前的 0 持仓）时直接进入 closeOnly: true：
  // 严禁拿成交前的旧 0 快照冲销自建账本！必须按本地已知 settled* 与分片归属将 101 与 102 真实平清至 0！
  engine5.doubleMaker.updateConfig({ clipNotionalUsd: 30 });
  clock += 1_000;
  const selfClose1 = await engine5.doubleMaker.stepPair(
    { ...nearOmittedSpec, closeOnly: true },
    { equityUsd: 2_000, quotes: { [nearOmittedSpec.pairKey]: { hl: { bid: 4.985, ask: 4.995, at: clock }, lighter: { bid: 5.01, ask: 5.015, at: clock } } } },
  );
  assert.equal(selfClose1.phase, 'idle');
  assert.equal(shardHoldings5.get(101), 0, '[#60 P0-B ②] 自建仓在滞后 0 快照下必须先平清分片 101 的实仓');
  assert.equal(shardHoldings5.get(102), built102Fix4);

  clock += 1_000;
  const selfClose2 = await engine5.doubleMaker.stepPair(
    { ...nearOmittedSpec, closeOnly: true },
    { equityUsd: 2_000, quotes: { [nearOmittedSpec.pairKey]: { hl: { bid: 4.985, ask: 4.995, at: clock }, lighter: { bid: 5.01, ask: 5.015, at: clock } } } },
  );
  assert.equal(selfClose2.phase, 'idle');
  assert.equal(hlNearHolding5, 0, '[#60 P0-B ②] 自建 HL NEAR 必须完整平清归 0');
  assert.equal(shardHoldings5.get(102), 0, '[#60 P0-B ②] 自建分片 102 的实仓必须完整平清归 0');
  assert.equal(selfClose2.settledHlBase, 0);
  assert.equal(selfClose2.settledLtBase, 0);
  assert.equal(selfClose2.closeAnchored, true);

  // 平清后再跑一拍 closeOnly: true -> 幂等 0 发单！
  const ordersAfterSelfClose = recordedOrders5.length;
  clock += 1_000;
  await engine5.doubleMaker.stepPair(
    { ...nearOmittedSpec, closeOnly: true },
    { equityUsd: 2_000, quotes: { [nearOmittedSpec.pairKey]: { hl: { bid: 4.985, ask: 4.995, at: clock }, lighter: { bid: 5.01, ask: 5.015, at: clock } } } },
  );
  assert.equal(recordedOrders5.length, ordersAfterSelfClose, '[#60 P0-B] 自建仓平清后继续 closeOnly tick 严禁重复发单');

  // 再测自建仓在交易所外部已被手动全部平空、且 refreshAccounts 已在成交后刷新出 0 持仓（byShard = {} 空分片映射）的场景：
  // 先退出 closeOnly 自建 1 拍仓位，随后外部清零并推进时钟 refreshAccounts，再进入 closeOnly: true 必须注入 {} 空分片映射直接折叠归零、0 幽灵发单！
  engine5.doubleMaker.updateConfig({ clipNotionalUsd: 20 });
  clock += 1_000;
  const reopen1 = await engine5.doubleMaker.stepPair(nearOmittedSpec, {
    equityUsd: 2_000,
    quotes: { [nearOmittedSpec.pairKey]: { hl: { bid: 5.01, ask: 5.015, at: clock }, lighter: { bid: 4.985, ask: 4.995, at: clock } } },
  });
  assert.equal(reopen1.closeAnchored, undefined);
  assert.ok(Math.abs(reopen1.settledLtBase) > 3.5);
  hlNearHolding5 = 0;
  shardHoldings5.set(101, 0);
  shardHoldings5.set(102, 0);
  freezeAccountSnapshotsAsZero = false;
  clock += 1_000;
  await engine5.refreshAccounts(() => new AbortController().signal); // 成交后新鲜快照确认双腿与全分片均已 0 持仓（byShard = {}）
  const ordersBeforeExtFlat = recordedOrders5.length;
  clock += 1_000;
  const extFlatClose = await engine5.doubleMaker.stepPair(
    { ...nearOmittedSpec, closeOnly: true },
    { equityUsd: 2_000, quotes: { [nearOmittedSpec.pairKey]: { hl: { bid: 4.985, ask: 4.995, at: clock }, lighter: { bid: 5.01, ask: 5.015, at: clock } } } },
  );
  assert.equal(recordedOrders5.length, ordersBeforeExtFlat, '[#60 P0-B] 成交后新鲜快照确认外部已平空（byShard={}）时严禁发幽灵 reduceOnly 单');
  assert.equal(extFlatClose.settledHlBase, 0);
  assert.equal(extFlatClose.settledLtBase, 0);
  assert.deepEqual(extFlatClose.settledLtByShard ?? {}, {});
  assert.equal(extFlatClose.closeAnchored, true);

  // =========================================================================
  // 3) [#60 P1-A] makerEngine 活跃无 clientId 挂单 ($40) + 账户实仓 ($40 NVDA) + scalp ($30 MSFT) 单计防双计验证：
  // 当前 entropy+lighter 净值 = $500 + $500 = $1,000；真实已占用敞口 = $40 (NVDA 实仓) + $30 (MSFT scalp) + $40 (TSLA maker 挂单) = $110。
  // 设 clipNotionalUsd = 15（双腿拟新挂 ~$30），总潜在敞口 = $110 + $30 = $140 (0.14x)：
  // 将 maxPotentialLeverage 卡在 0.15x ($150)：即便调用方同时重复传入同一份 NVDA 实仓与 maker orderKey 挂单，去重后仍为 $140 <= $150 必须放行！
  // （若实仓或 maker 挂单任一被双计，敞口将达 $180 或 $220 > $150 被误拦！）
  // =========================================================================
  engine5.doubleMaker.updateConfig({ clipNotionalUsd: 15, maxPotentialLeverage: 0.15, maxSingleCoinEquityRatio: 0.05 });
  clock += 1_000;
  const aaplEntSpec: DoubleMakerPairSpec = {
    pairKey: 'entropy:AAPL|lighter:AAPL',
    symbol: 'AAPL',
    hlMarket: { ...HL_MARKET, venue: 'entropy', symbol: 'AAPL', coin: 'io:AAPL', sizeDecimals: 2, minBase: 0.01 },
    lighterMarket: { ...LT_MARKET, symbol: 'AAPL', sizeDecimals: 2, minBase: 0.01 },
  };
  const dedupSingleCountRes = await engine5.doubleMaker.stepPair(aaplEntSpec, {
    equityUsd: 1_000,
    externalLivePositions: [{ venue: 'entropy', symbol: 'io:NVDA', notionalUsd: 40 }],
    externalRestingOrders: [{ venue: 'entropy', symbol: 'TSLA', notionalUsd: 40, orderKey: `maker:entropy:${makerCloid}` }],
    quotes: { [aaplEntSpec.pairKey]: { hl: { bid: 200.4, ask: 200.6, at: clock }, lighter: { bid: 199.4, ask: 199.6, at: clock } } },
  });
  assert.equal(dedupSingleCountRes.lastRiskBlock, null, '[#60 P1-A] maker 在簿挂单与账户实仓必须严格单计 1 次，零双计误拦');

  // =========================================================================
  // 4) [#60 P2-A] 非 unifiedAccount（hlMode = 'default' separate 模式）下，同钱包地址 entropy_scalp 剥头皮实时持仓 ($1,230)
  // 必须计入 hlVenue='entropy' 的 1.25x ($1,250) 风险上限分子（拦截 entropy 新开仓），同时不污染独立 xyz 子盘！
  // =========================================================================
  const dir6 = mkdtempSync(path.join(tmpdir(), 'tp-dm-fix4-scalp-sep-'));
  const store6 = openVarLighterStore(path.join(dir6, 'vl.sqlite'));
  const keys6 = createLiveKeysStore(dir6);
  keys6.set('lighter', { accountIndex: 101, apiKeyIndex: 4, privateKey: FAKE_LT_PRIV });
  keys6.set('entropy', { address: FAKE_HL_ADDR, privateKey: `0x${FAKE_HL_PRIV}` });
  keys6.set('entropy_scalp', { address: FAKE_HL_ADDR, privateKey: `0x${FAKE_HL_PRIV}` });
  store6.setState(SCALP_LIVE_ACTIVE_KEY, [
    {
      id: 'scalp-big-1',
      pairKey: 'binance:MSFTUSDT|entropy:MSFT',
      symbol: 'MSFT',
      leadVenue: 'binance',
      entropySymbol: 'MSFT',
      side: 'buy',
      state: 'open',
      openedAt: clock,
      qty: 10,
      entryQuote: 1_230, // 同钱包 io 剥头皮实时持仓 $1,230（快照尚未刷新）
      exitQty: 0,
      exitQuote: 0,
      feesUsd: 0,
      estimated: false,
      plan: { notionalUsd: 1_230 },
      market: { ...HL_MARKET, venue: 'entropy', symbol: 'MSFT', coin: 'io:MSFT' },
      orders: [],
    },
  ], clock);

  const engine6 = createVarLighterEngine({
    store: store6,
    liveKeys: keys6,
    now: () => clock,
    monoNow: () => clock,
    log: () => {},
    quoter: { quote: async () => ({ bid: 1, ask: 1, t: clock }) } as never,
    traders: () => ({
      async place(o: VenueOrder) { return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok' }; },
      async placeAlo(o: VenueOrder) { return { kind: 'filled', oid: 1, filledQty: o.qty, avgPrice: o.limit, note: 'filled' }; },
      async resolve(o: VenueOrder) { return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'done' }; },
    } as VenueTrader),
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.includes('/api/v1/account')) {
        return Response.json({
          code: 200,
          accounts: [{ account_index: 101, collateral: '500', total_asset_value: '500', available_balance: '500', assets: [], shares: [], positions: [] }],
        });
      }
      if (u.includes('hyperliquid')) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (body.type === 'userAbstraction') return Response.json('default'); // 非 unifiedAccount (separate 模式)
        if (body.type === 'spotClearinghouseState') return Response.json({ balances: [] });
        if (body.type === 'clearinghouseState') {
          return Response.json({
            marginSummary: { accountValue: '500', totalMarginUsed: '0' },
            crossMarginSummary: { accountValue: '500', totalMarginUsed: '0' },
            withdrawable: '500',
            assetPositions: [],
          });
        }
      }
      return Response.json({ listings: [], order_book_details: [] });
    },
  });
  t.after(() => {
    engine6.close();
    try { store6.close(); } catch { /* engine6.close() 已关库 */ }
    rmSync(dir6, { recursive: true, force: true });
  });

  engine6.doubleMaker.updateConfig({ clipNotionalUsd: 20, minEdgeBps: 1.0, maxSingleCoinEquityRatio: 0.05, maxPotentialLeverage: 1.25 });
  await engine6.refreshAccounts(() => new AbortController().signal);
  // entropy ($500) + lighter ($500) = $1,000，1.25x 上限 = $1,250；同钱包 io 剥头皮持仓 $1,230 + 拟新挂 ~$40 = $1,270 > $1,250 -> 必须拦截！
  const sepScalpBlocked = await engine6.doubleMaker.stepPair(aaplEntSpec, {
    equityUsd: 1_000,
    quotes: { [aaplEntSpec.pairKey]: { hl: { bid: 200.4, ask: 200.6, at: clock }, lighter: { bid: 199.4, ask: 199.6, at: clock } } },
  });
  assert.equal(
    sepScalpBlocked.lastRiskBlock?.rejectCode,
    'max_potential_leverage_exceeded',
    '[#60 P2-A] separate 模式下同钱包 entropy_scalp 的 io 实时持仓必须纳入 entropy 1.25x 风险上限分子',
  );

  // 同时验证 separate 模式下独立 xyz 子盘不受 entropy_scalp ($1,230) 污染：
  await engine6.doubleMaker.stepPair(nearOmittedSpec, {
    equityUsd: 1_000,
    quotes: { [nearOmittedSpec.pairKey]: { hl: { bid: 5.01, ask: 5.015, at: clock }, lighter: { bid: 4.985, ask: 4.995, at: clock } } },
  });
  await engine6.refreshAccounts(() => new AbortController().signal);
  clock += 1_000;
  const sepXyzUnpolluted = await engine6.doubleMaker.stepPair(nearOmittedSpec, {
    equityUsd: 1_000,
    quotes: { [nearOmittedSpec.pairKey]: { hl: { bid: 5.01, ask: 5.015, at: clock }, lighter: { bid: 4.985, ask: 4.995, at: clock } } },
  });
  assert.equal(sepXyzUnpolluted.lastRiskBlock, null, '[#60 P2-A] separate 模式下独立 xyz 子盘不被 entropy_scalp 串入');
  assert.equal(sepXyzUnpolluted.completedCycles, 1);
});
