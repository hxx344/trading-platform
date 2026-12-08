import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Wallet } from 'ethers';
import { APYX_CONTRACTS, APYX_HEDGE_SYMBOL } from '../src/apyx/contracts.ts';
import { packCowOrderUid } from '../src/apyx/cow-eip712.ts';
import { ApyxExecStore } from '../src/apyx/exec-store.ts';
import {
  DEFAULT_APYX_EXEC_CONFIG,
  evaluateStrcFundingGate,
  hedgeAccountKey,
  type ApyxPositionRecord,
} from '../src/apyx/exec-types.ts';
import {
  APYX_FINAL_UNWIND_DEFAULT_MAX_SPREAD_BPS,
  APYX_FINAL_UNWIND_HARD_MAX_SPREAD_BPS,
  ApyxStrcHedger,
} from '../src/apyx/hedger.ts';
import {
  computeSafeCloseShortCap,
  createApyxL205Coordinator,
  type ApyxL205ParticipantLedger,
} from '../src/apyx/l205-coordinator.ts';
import { settleArchivedHedge } from '../src/apyx/settle-archived-hedge.ts';
import type { OrderReport, VenueConnector } from '../src/connector.ts';
import type {
  AccountBinding,
  AccountSnapshot,
  OpenOrder,
} from '../src/contracts.ts';
import { isZero } from '../src/decimal.ts';
import {
  makeL205FakeBinance as makeFakeBinance,
  numericBlockHash as fakeBlockHash,
  type FakeL205BinanceState as FakeBinanceState,
} from './helpers/apyx-fixtures.ts';

const TEST_PK = '0x1111111111111111111111111111111111111111111111111111111111111111';
const TEST_ADDR = new Wallet(TEST_PK).address.toLowerCase();

const BINANCE_BINDING: AccountBinding = {
  venue: 'binance',
  environment: 'mainnet',
  accountId: '99887766',
  accountMode: 'standard',
  credentialVersion: 1,
};
const TEST_BINANCE_KEY = hedgeAccountKey(BINANCE_BINDING)!;

function makeOrderUid(seedByte: string, validTo: number): string {
  const digest = Buffer.from(seedByte.repeat(32), 'hex');
  return packCowOrderUid(digest, TEST_ADDR, validTo);
}

function seedVerifiedLivePosition(
  store: ApyxExecStore,
  params: {
    id: string;
    seedByte: string;
    now: number;
    status: ApyxPositionRecord['status'];
    targetStrcQty: string;
    hedgedStrcQty: string;
    unwoundStrcQty?: string;
    apxQtyRaw?: string;
    entryUsdcRaw?: string;
    attentionReason?: string | null;
    binanceAccountKey?: string | null;
  },
): ApyxPositionRecord {
  const apxQtyRaw = params.apxQtyRaw ?? (1_250n * 10n ** 18n).toString();
  const entryUsdcRaw = params.entryUsdcRaw ?? (1_125n * 10n ** 6n).toString();
  const pos: ApyxPositionRecord = {
    id: params.id,
    mode: 'live',
    walletMode: 'eoa',
    vaultAddress: null,
    tradingAddress: TEST_ADDR,
    binanceAccountKey: params.binanceAccountKey === undefined ? TEST_BINANCE_KEY : params.binanceAccountKey,
    status: params.status,
    apxQtyRaw,
    apxSoldRaw: '0',
    entryUsdcRaw,
    exitUsdcRaw: '0',
    entryAvgPriceUsd: 0.9,
    exitAvgPriceUsd: null,
    anchorCrAtEntry: 0.99,
    hedgeRatio: 0.8,
    targetStrcQty: params.targetStrcQty,
    hedgedStrcQty: params.hedgedStrcQty,
    unwoundStrcQty: params.unwoundStrcQty ?? '0',
    hedgeAvgPrice: isZero(params.hedgedStrcQty) ? null : '100',
    unwindAvgPrice: null,
    hedgeFeeUsd: 0,
    realizedPnlUsd: null,
    openedAt: params.now - 10_000,
    closedAt: params.status === 'closed' ? params.now - 1_000 : null,
    updatedAt: params.now - 5_000,
    attentionReason: params.attentionReason ?? null,
  };
  store.insertPosition(pos);

  const validTo = Math.floor(params.now / 1000) + 120;
  const uid = makeOrderUid(params.seedByte, validTo);
  store.insertCowOrder({
    orderUid: uid,
    mode: 'live',
    side: 'buy_apx',
    tierIndex: 0,
    positionId: pos.id,
    binanceAccountKey: pos.binanceAccountKey,
    owner: TEST_ADDR,
    sellToken: APYX_CONTRACTS.usdc.toLowerCase(),
    buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
    sellAmountRaw: entryUsdcRaw,
    buyAmountRaw: apxQtyRaw,
    executedSellRaw: entryUsdcRaw,
    executedBuyRaw: apxQtyRaw,
    accountedApxRaw: apxQtyRaw,
    limitPriceUsd: 0.9,
    anchorCrAtCreate: 0.99,
    discountPct: 8,
    validTo,
    status: 'filled',
    createdAt: params.now - 10_000,
    updatedAt: params.now - 10_000,
    cancelRequestedAt: null,
    error: null,
  });
  store.confirmCowArchive(
    store.getCowOrder(uid)!,
    'filled',
    { hash: fakeBlockHash(25_000_000), anchorHash: fakeBlockHash(25_000_000) },
    params.now - 10_000,
  );
  return pos;
}

function makeLedger(ownNetShort: string, overrides: Partial<ApyxL205ParticipantLedger> = {}): ApyxL205ParticipantLedger {
  return {
    hasUnknownBinding: false,
    hasAttention: false,
    ownNetShort,
    ledgerError: null,
    unsettledOrders: [],
    inFlightCount: 0,
    activeOnAccount: !isZero(ownNetShort),
    ...overrides,
  };
}

function makeAccountSnap(
  shortQty: string,
  opts: { longQty?: string; openOrders?: OpenOrder[]; receivedAt?: number } = {},
): AccountSnapshot {
  const positions: AccountSnapshot['positions'] = [];
  if (!isZero(shortQty)) {
    positions.push({ symbol: APYX_HEDGE_SYMBOL, side: 'short', quantity: shortQty });
  }
  if (opts.longQty && !isZero(opts.longQty)) {
    positions.push({ symbol: APYX_HEDGE_SYMBOL, side: 'long', quantity: opts.longQty });
  }
  return {
    venue: 'binance',
    accountId: BINANCE_BINDING.accountId,
    positionModes: { [APYX_HEDGE_SYMBOL]: 'hedge' },
    positions,
    openOrders: opts.openOrders ?? [],
    receivedAt: opts.receivedAt ?? 1_800_000_000_000,
  };
}

test('[P0 #1] 统一平空上限 computeSafeCloseShortCap 与共享 L205 协调器在 ADL/外部减仓后绝不侵占兄弟引擎与他仓空仓', async () => {
  // 1) 纯公式矩阵：CoW 10 + Loop 10, remote 12 -> 两侧上限均为 2
  const adlLoop = computeSafeCloseShortCap({
    remoteShort: '12',
    totalOwnNetShort: '20',
    selfEngineNetShort: '10',
  });
  assert.equal(adlLoop.otherOwnNetShort, '10');
  assert.equal(adlLoop.remoteAvailableAfterOthers, '2');
  assert.equal(adlLoop.maxCloseableShort, '2');

  // 2) 严重 ADL：CoW 10 + Loop 10, remote 8 -> 两侧上限均为 0
  const severeAdl = computeSafeCloseShortCap({
    remoteShort: '8',
    totalOwnNetShort: '20',
    selfEngineNetShort: '10',
  });
  assert.equal(severeAdl.otherOwnNetShort, '10');
  assert.equal(severeAdl.remoteAvailableAfterOthers, '0');
  assert.equal(severeAdl.maxCloseableShort, '0');

  // 3) 非对称 ADL：CoW 2 + Loop 10, remote 6 -> Loop 上限 4（保留 CoW 的 2），CoW 上限 0（保留 Loop 的 10）
  const asymLoop = computeSafeCloseShortCap({
    remoteShort: '6',
    totalOwnNetShort: '12',
    selfEngineNetShort: '10',
  });
  assert.equal(asymLoop.maxCloseableShort, '4');
  assert.equal(asymLoop.otherOwnNetShort, '2');
  const asymCow = computeSafeCloseShortCap({
    remoteShort: '6',
    totalOwnNetShort: '12',
    selfEngineNetShort: '2',
  });
  assert.equal(asymCow.maxCloseableShort, '0');
  assert.equal(asymCow.otherOwnNetShort, '10');

  // 4) 同引擎多仓 + 兄弟引擎叠加：CoW PosA=4 + CoW PosB=6 + Loop=10 (total=20), remote=18 -> 平 PosA 上限 2（保留 PosB=6 + Loop=10）
  const multiPos = computeSafeCloseShortCap({
    remoteShort: '18',
    totalOwnNetShort: '20',
    selfEngineNetShort: '10',
    targetPositionNetShort: '4',
  });
  assert.equal(multiPos.selfClaimedNetShort, '4');
  assert.equal(multiPos.otherOwnNetShort, '16');
  assert.equal(multiPos.maxCloseableShort, '2');

  // 5) 外部额外空仓：CoW 10 + Loop 10 + 外部 5 (remote=25) -> 各自平空上限仍被自身归属 10 钳制，绝不误平外部空仓
  const extCap = computeSafeCloseShortCap({
    remoteShort: '25',
    totalOwnNetShort: '20',
    selfEngineNetShort: '10',
  });
  assert.equal(extCap.remoteAvailableAfterOthers, '15');
  assert.equal(extCap.maxCloseableShort, '10');

  // 6) 超额 targetPositionNetShort 宣称不得超过本引擎自身账本，防侵占兄弟引擎
  const overClaim = computeSafeCloseShortCap({
    remoteShort: '15',
    totalOwnNetShort: '20',
    selfEngineNetShort: '10',
    targetPositionNetShort: '18',
  });
  assert.equal(overClaim.selfClaimedNetShort, '10');
  assert.equal(overClaim.otherOwnNetShort, '10');
  assert.equal(overClaim.maxCloseableShort, '5');

  // 7) 协调器 evaluateAccountSnapshot 与 computeCloseShortCap 给出完全一致的权威上限
  const coord = createApyxL205Coordinator({ allowConcurrentSameAccount: true });
  coord.registerParticipant({
    engineId: 'cow',
    accountKey: () => TEST_BINANCE_KEY,
    readLedger: () => makeLedger('10'),
    isExternallyBusy: () => true,
  });
  coord.registerParticipant({
    engineId: 'flash_loop',
    accountKey: () => TEST_BINANCE_KEY,
    readLedger: () => makeLedger('10'),
    isExternallyBusy: () => true,
  });

  const snap12 = makeAccountSnap('12');
  // 开仓模式严格阻断 ADL
  const openCheck = coord.evaluateAccountSnapshot({
    engineId: 'flash_loop',
    accountKey: TEST_BINANCE_KEY,
    snapshot: snap12,
    allowAdlForUnwind: false,
  });
  assert.equal(openCheck.status, 'blocked');
  assert.equal(openCheck.driftKind, 'adl_deficit');
  assert.equal(openCheck.maxCloseableRemoteShort, '2');
  assert.equal(openCheck.otherOwnNetShort, '10');

  // 减险平空模式放行且 Loop 与 CoW 上限统一为 2
  const loopUnwindCheck = coord.evaluateAccountSnapshot({
    engineId: 'flash_loop',
    accountKey: TEST_BINANCE_KEY,
    snapshot: snap12,
    allowAdlForUnwind: true,
    targetPositionNetShort: '10',
  });
  assert.equal(loopUnwindCheck.status, 'ok');
  assert.equal(loopUnwindCheck.driftKind, 'adl_deficit');
  assert.equal(loopUnwindCheck.adlDeficit, '8');
  assert.equal(loopUnwindCheck.otherOwnNetShort, '10');
  assert.equal(loopUnwindCheck.maxCloseableRemoteShort, '2');

  const cowUnwindCheck = coord.evaluateAccountSnapshot({
    engineId: 'cow',
    accountKey: TEST_BINANCE_KEY,
    snapshot: snap12,
    allowAdlForUnwind: true,
    targetPositionNetShort: '10',
  });
  assert.equal(cowUnwindCheck.status, 'ok');
  assert.equal(cowUnwindCheck.maxCloseableRemoteShort, '2');
  assert.equal(cowUnwindCheck.otherOwnNetShort, '10');

  const directCap = coord.computeCloseShortCap({
    engineId: 'flash_loop',
    accountKey: TEST_BINANCE_KEY,
    remoteShort: '12',
    targetPositionNetShort: '10',
  });
  assert.equal(directCap.maxCloseableShort, '2');
  assert.equal(directCap.totalOwnNetShort, '20');
  assert.equal(directCap.otherOwnNetShort, '10');

  // 8) 端到端 ApyxStrcHedger.unwindShort：CoW=10 + Loop=10, remote=12 -> CoW 仅平 2，保留 Loop 的 10；remote=8 -> 拒绝发单并转 attention
  const dir = mkdtempSync(join(tmpdir(), 'apyx-l205-adl-cap-'));
  const store = ApyxExecStore.openInDir(dir);
  const now = 1_800_000_000_000;
  try {
    const alerts: string[] = [];
    const halts: string[] = [];
    const bnState: FakeBinanceState = { now: () => now, bid: '99.95', ask: '100.05', shortQty: '12' };
    const bn = makeFakeBinance(bnState);
    const shared = createApyxL205Coordinator({ allowConcurrentSameAccount: true });
    shared.registerParticipant({
      engineId: 'flash_loop',
      accountKey: () => TEST_BINANCE_KEY,
      readLedger: () => makeLedger('10'),
      isExternallyBusy: () => true,
    });
    const hedger = new ApyxStrcHedger({
      store,
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      l205Coordinator: shared,
      now: () => now,
      sleep: async () => {},
      onAlert: (_c, t) => alerts.push(t),
      onHaltNeeded: r => halts.push(r),
      log: () => {},
    });
    shared.registerParticipant({
      engineId: 'cow',
      accountKey: () => TEST_BINANCE_KEY,
      readLedger: k => hedger.readLocalSubLedger(k),
      isExternallyBusy: () => true,
    });

    const pos = seedVerifiedLivePosition(store, {
      id: 'pos-cow-10',
      seedByte: 'a1',
      now,
      status: 'hedged',
      targetStrcQty: '10',
      hedgedStrcQty: '10',
    });

    const res = await hedger.unwindShort(pos.id, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal, { manualClose: true });
    assert.equal(res.ok, true);
    assert.equal(res.adlDetected, true);
    assert.equal(res.adlDeficit, '8');
    assert.equal(res.filledQty, '2', 'CoW 仅可平 12 - 10 = 2，绝不可侵占 Loop 的 10');
    assert.equal(bnState.shortQty, '10', 'Binance 账户必须完整保留 Loop 的 10 空仓');
    assert.ok(alerts.some(t => t.includes('ADL')));

    // 远端再被 ADL 降至 8（<= Loop 的 10）-> 继续平仓必须拒绝发单并转 attention + halt
    bnState.shortQty = '8';
    const placedBefore = bn.placed.length;
    const resBlocked = await hedger.unwindShort(pos.id, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal, { manualClose: true });
    assert.equal(resBlocked.ok, false);
    assert.equal(bn.placed.length, placedBefore, '远端剩余空仓 <= otherOwnNetShort 时严禁发单');
    assert.match(resBlocked.attentionReason ?? '', /保留给其他活跃仓位/);
    assert.equal(store.getPosition(pos.id)?.status, 'attention');
    assert.ok(halts.length >= 1);

    // 边界：ADL 剩余可平量 > 0 但低于 minQty（10.004 - 10 = 0.004 < 0.01）-> 绝不可静默返回 ok:true
    store.updatePosition({ ...store.getPosition(pos.id)!, status: 'hedged', attentionReason: null });
    bnState.shortQty = '10.004';
    const placedBeforeDust = bn.placed.length;
    const resDust = await hedger.unwindShort(pos.id, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal, { manualClose: true });
    assert.equal(resDust.ok, false, 'ADL 残余低于 minQty 且零成交时必须转 attention 不可静默 ok:true');
    assert.equal(bn.placed.length, placedBeforeDust);
    assert.equal(store.getPosition(pos.id)?.status, 'attention');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('共享 STRC 平空须给其他仓保留空单，未归属挂单核清后按实际可用量减仓', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-l205-ext-unwind-'));
  const store = ApyxExecStore.openInDir(dir);
  const now = 1_800_000_000_000;
  try {
    const unattributedOrder: OpenOrder = {
      clientOrderId: 'manual-ext-order-1',
      remoteId: 'ext-rm-1',
      symbol: APYX_HEDGE_SYMBOL,
    };
    const bnState: FakeBinanceState = {
      now: () => now,
      bid: '99.95',
      ask: '100.05',
      // CoW 3.9 + Loop 5 + 外部手动空仓 4 = 12.9
      shortQty: '12.9',
      openOrders: [unattributedOrder],
    };
    const bn = makeFakeBinance(bnState);
    const alerts: string[] = [];
    const shared = createApyxL205Coordinator({ allowConcurrentSameAccount: true });
    let loopShort = '5';
    let loopUnsettled: ApyxL205ParticipantLedger['unsettledOrders'] = [];
    shared.registerParticipant({
      engineId: 'flash_loop',
      accountKey: () => TEST_BINANCE_KEY,
      readLedger: () => makeLedger(loopShort, { unsettledOrders: loopUnsettled }),
      isExternallyBusy: () => true,
    });
    const hedger = new ApyxStrcHedger({
      store,
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      l205Coordinator: shared,
      now: () => now,
      sleep: async () => {},
      onAlert: (_c, t) => alerts.push(t),
      log: () => {},
    });
    shared.registerParticipant({
      engineId: 'cow',
      accountKey: () => TEST_BINANCE_KEY,
      readLedger: k => hedger.readLocalSubLedger(k),
      isExternallyBusy: () => true,
    });

    // 1) 开仓（hedgePosition）遇到外部空仓 + 非归属挂单必须严格阻断（fail-closed）
    const openPos = seedVerifiedLivePosition(store, {
      id: 'pos-open-blocked',
      seedByte: 'b1',
      now,
      status: 'hedging',
      targetStrcQty: '3.9',
      hedgedStrcQty: '0',
    });
    const openRes = await hedger.hedgePosition(openPos.id, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal);
    assert.equal(openRes.ok, false, '开空路径遇到非归属挂单/外部空仓必须 fail-closed 阻断');
    assert.equal(bn.placed.length, 0);
    // 清理 openPos 为 closed，避免干扰后续平仓测试账本
    store.updatePosition({ ...store.getPosition(openPos.id)!, status: 'closed', closedAt: now });

    // 订单快照只含 ID，未知买单随时可先成交，不能用当前空仓余额代替它的剩余数量。
    const unwindPos = seedVerifiedLivePosition(store, {
      id: 'pos-unwind-ext',
      seedByte: 'b2',
      now,
      status: 'hedged',
      targetStrcQty: '3.9',
      hedgedStrcQty: '3.9',
    });
    const signal = new AbortController().signal;
    const held = await hedger.unwindShort(unwindPos.id, DEFAULT_APYX_EXEC_CONFIG, signal, { manualClose: true });
    assert.equal(held.ok, false);
    assert.match(held.attentionReason ?? '', /保留其他仓位的 5 STRC/);
    assert.equal(bn.placed.length, 0);
    assert.equal(bnState.shortQty, '12.9');
    bnState.openOrders = [];
    const unwindRes = await hedger.unwindShort(unwindPos.id, DEFAULT_APYX_EXEC_CONFIG, signal, { manualClose: true });
    assert.equal(unwindRes.ok, true);
    assert.equal(unwindRes.filledQty, '3.9');
    assert.equal(bnState.shortQty, '9', '必须保留 Loop 的 5 与外部空仓 4 共 9，绝不误平');
    assert.ok(alerts.some(t => t.includes('减险平空告警')));

    // 未知条件单可以在 ADL 后继续吃掉剩余额度。它最终先平了 2，余下 10 必须全归循环贷。
    store.updatePosition({ ...store.getPosition(unwindPos.id)!, status: 'closed', closedAt: now });
    loopShort = '10';
    bnState.shortQty = '12';
    bnState.openOrders = [{ symbol: APYX_HEDGE_SYMBOL, clientOrderId: null, remoteId: 'algo-201' }];
    const comboPos = seedVerifiedLivePosition(store, {
      id: 'pos-combo-adl-order',
      seedByte: 'b3',
      now,
      status: 'hedged',
      targetStrcQty: '10',
      hedgedStrcQty: '10',
    });
    const beforeCombo = bn.placed.length;
    const comboRes = await hedger.unwindShort(comboPos.id, DEFAULT_APYX_EXEC_CONFIG, signal, { manualClose: true });
    assert.equal(comboRes.ok, false);
    assert.equal(bn.placed.length, beforeCombo);
    bnState.shortQty = '10';
    bnState.openOrders = [];
    const exhausted = await hedger.unwindShort(comboPos.id, DEFAULT_APYX_EXEC_CONFIG, signal, { manualClose: true });
    assert.equal(exhausted.ok, false);
    assert.equal(bn.placed.length, beforeCombo);
    assert.equal(bnState.shortQty, '10');

    // 4) 安全边界：外部多头（external_long）与兄弟引擎未结委托仍严格阻断平空
    store.updatePosition({ ...store.getPosition(comboPos.id)!, status: 'closed', closedAt: now });
    const guardPos = seedVerifiedLivePosition(store, {
      id: 'pos-guard-checks',
      seedByte: 'b4',
      now,
      status: 'hedged',
      targetStrcQty: '3.9',
      hedgedStrcQty: '3.9',
    });
    bnState.shortQty = '13.9';
    bnState.longQty = '1';
    const placedBeforeLong = bn.placed.length;
    const longBlocked = await hedger.unwindShort(guardPos.id, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal, { manualClose: true });
    assert.equal(longBlocked.ok, false, '外部多头必须保持零容忍阻断');
    assert.equal(bn.placed.length, placedBeforeLong);
    assert.match(longBlocked.attentionReason ?? '', /多头/);

    bnState.longQty = '0';
    store.updatePosition({ ...store.getPosition(guardPos.id)!, status: 'hedged', attentionReason: null });
    loopUnsettled = [{ clientOrderId: 'fl-inflight-1', remoteId: 'rm-fl-1' }];
    const peerBlocked = await hedger.unwindShort(guardPos.id, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal, { manualClose: true });
    assert.equal(peerBlocked.ok, false, '兄弟引擎存在未核清在途委托时净仓归属未定，必须阻断');
    assert.equal(bn.placed.length, placedBeforeLong);
    const noImpact = shared.evaluateAccountSnapshot({ engineId: 'cow', accountKey: TEST_BINANCE_KEY,
      snapshot: makeAccountSnap('13.9'), excludeClientOrderId: 'fl-inflight-1', blockOnPeerUnsettled: true });
    assert.equal(noImpact.status, 'blocked', '本仓查无核验只能排除它自己的原委托');
    assert.match(noImpact.reason ?? '', /fl-inflight-1/);
    loopUnsettled = [];

    // 5) 无 coordinator 独立兜底路径同样满足：外部空仓 + 非归属挂单阻断开仓、放行减险平空并严守本仓上限
    store.updatePosition({ ...store.getPosition(guardPos.id)!, status: 'closed', closedAt: now });
    const standalonePos = seedVerifiedLivePosition(store, {
      id: 'pos-standalone-ext',
      seedByte: 'b5',
      now,
      status: 'hedged',
      targetStrcQty: '3.9',
      hedgedStrcQty: '3.9',
    });
    bnState.shortQty = '8.9'; // 本仓 3.9 + 外部 5
    bnState.openOrders = [unattributedOrder];
    const standaloneHedger = new ApyxStrcHedger({
      store,
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      now: () => now,
      sleep: async () => {},
      onAlert: (_c, t) => alerts.push(t),
      log: () => {},
    });
    const standaloneRes = await standaloneHedger.unwindShort(
      standalonePos.id,
      DEFAULT_APYX_EXEC_CONFIG,
      new AbortController().signal,
      { manualClose: true },
    );
    assert.equal(standaloneRes.ok, true);
    assert.equal(standaloneRes.filledQty, '3.9');
    assert.equal(bnState.shortQty, '5', '独立兜底路径同样须仅平本仓 3.9，保留外部 5 空仓');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('原账户快照返回前兄弟执行库下线，恢复账本后才释放其占用，新代次不受旧清理影响', async () => {
  for (const sharedAccount of [true, false]) {
    const activeBinding = sharedAccount ? BINANCE_BINDING : { ...BINANCE_BINDING, accountId: '99887767' };
    const activeKey = hedgeAccountKey(activeBinding)!;
    const coord = createApyxL205Coordinator();
    const cow = {
      engineId: 'cow' as const, accountKey: () => TEST_BINANCE_KEY,
      readLedger: (key: string) => makeLedger(key === TEST_BINANCE_KEY ? '4' : '0'),
      isExternallyBusy: () => true,
    };
    const closeOld = coord.registerParticipant(cow);
    coord.registerParticipant({ engineId: 'flash_loop', accountKey: () => activeKey,
      readLedger: key => makeLedger(key === activeKey ? '5' : '0'), isExternallyBusy: () => true });
    const snapshot = { ...makeAccountSnap(sharedAccount ? '7' : '5'), accountId: activeBinding.accountId };
    let resolveAccount!: (snapshot: AccountSnapshot) => void;
    const received = new Promise<AccountSnapshot>(resolve => { resolveAccount = resolve; });
    const binance = makeFakeBinance({ now: Date.now, ask: '100.05', bid: '99.95', shortQty: '5', openOrders: [] });
    binance.connector.account = () => received;
    const checked = coord.verifyAccount({ engineId: 'flash_loop', binance: binance.connector,
      binding: activeBinding, signal: new AbortController().signal, targetPositionNetShort: '5', allowAdlForUnwind: true });
    closeOld();
    resolveAccount(snapshot);
    const result = await checked;
    assert.equal(result.status, sharedAccount ? 'blocked' : 'ok');
    assert.equal(result.maxCloseableRemoteShort, sharedAccount ? '0' : '5');
    assert.equal(coord.computeCloseShortCap({ engineId: 'flash_loop', accountKey: activeKey,
      remoteShort: sharedAccount ? '7' : '5', targetPositionNetShort: '5' }).maxCloseableShort, sharedAccount ? '0' : '5');
    coord.registerParticipant({ ...cow });
    const claim = coord.beginActivation('cow', TEST_BINANCE_KEY);
    assert.ok(claim.ok);
    closeOld();
    assert.equal(coord.commitActivation('cow', TEST_BINANCE_KEY, claim.token).ok, true);
    const restored = coord.evaluateAccountSnapshot({ engineId: 'flash_loop', accountKey: activeKey, snapshot,
      targetPositionNetShort: '5', allowAdlForUnwind: true });
    assert.equal(restored.status, 'ok');
    assert.equal(restored.maxCloseableRemoteShort, sharedAccount ? '3' : '5');
  }
});

test('共享账户仅在另一引擎快照出现过的 STRC 原号也能保留，账户身份不符时忽略', async () => {
  const coord = createApyxL205Coordinator();
  const seen: string[][] = [];
  coord.registerParticipant({
    engineId: 'cow', accountKey: () => TEST_BINANCE_KEY, isExternallyBusy: () => false,
    readLedger: () => makeLedger('0', { unsettledOrders: [{ clientOrderId: 'cow-open', remoteId: null }] }),
    rememberHedgeRemoteId: (...ids) => { seen.push(ids); },
  });
  const orders = [
    { symbol: APYX_HEDGE_SYMBOL, clientOrderId: 'cow-open', remoteId: 'remote-45' },
    { symbol: APYX_HEDGE_SYMBOL, clientOrderId: null, remoteId: 'anonymous' },
    { symbol: 'BTCUSDT', clientOrderId: 'unrelated', remoteId: 'remote-91' },
  ];
  const snapshot = makeAccountSnap('0', { openOrders: orders });
  const { connector } = makeFakeBinance({ now: Date.now, bid: '100', ask: '101', shortQty: '0', openOrders: [] });
  const checked = () => coord.verifyAccount({ engineId: 'flash_loop', binance: connector,
    binding: BINANCE_BINDING, signal: new AbortController().signal });
  connector.account = async () => ({ ...snapshot, accountId: 'wrong-account' });
  assert.equal((await checked()).status, 'blocked');
  assert.deepEqual(seen, []);
  connector.account = async () => snapshot;
  assert.equal((await checked()).status, 'blocked');
  assert.deepEqual(seen, [[TEST_BINANCE_KEY, 'cow-open', 'remote-45']]);
});

test('解绑后的历史 STRC 仓位在账本下线期间仍对外保留合约占用', () => {
  const coord = createApyxL205Coordinator();
  const unregister = coord.registerParticipant({
    engineId: 'cow', accountKey: () => null, isExternallyBusy: () => true,
    readLedger: key => makeLedger(key === TEST_BINANCE_KEY ? '2' : '0'),
  });
  assert.ok(coord.busySymbols().has(APYX_HEDGE_SYMBOL));
  unregister();
  assert.ok(coord.busySymbols().has(APYX_HEDGE_SYMBOL));
  coord.registerParticipant({
    engineId: 'cow', accountKey: () => null, isExternallyBusy: () => false, readLedger: () => makeLedger('0'),
  });
  assert.equal(coord.busySymbols().size, 0);
});

test('[P2 #3] 减险第 5 轮市价平空点差保护收紧：超应急上限拒发市价单并告警升级 attention，硬顶不可突破 1000 bps', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-r5-spread-'));
  const store = ApyxExecStore.openInDir(dir);
  const now = 1_800_000_000_000;
  try {
    // 1) 600 bps 点差在显式收紧 hedgeMaxSpreadBps=120（对应第 5 轮应急上限 500 bps）时必须拒绝市价单并转 attention + halt + alert
    const alerts1: string[] = [];
    const halts1: string[] = [];
    const bnState1: FakeBinanceState = {
      now: () => now,
      bid: '97.00',
      ask: '103.00', // (6 / 100) * 10000 = 600 bps >= 500 bps
      shortQty: '3.90',
      rejectLimitOrders: true,
    };
    const bn1 = makeFakeBinance(bnState1);
    const hedger1 = new ApyxStrcHedger({
      store,
      binance: bn1.connector,
      binanceBinding: BINANCE_BINDING,
      now: () => now,
      sleep: async () => {},
      onAlert: (_c, t) => alerts1.push(t),
      onHaltNeeded: r => halts1.push(r),
      log: () => {},
    });
    const pos1 = seedVerifiedLivePosition(store, {
      id: 'pos-spread-600',
      seedByte: 'c1',
      now,
      status: 'hedged',
      targetStrcQty: '3.90',
      hedgedStrcQty: '3.90',
    });
    const res1 = await hedger1.unwindShort(
      pos1.id,
      { ...DEFAULT_APYX_EXEC_CONFIG, hedgeMaxSpreadBps: 120 },
      new AbortController().signal,
      { manualClose: true },
    );
    assert.equal(res1.ok, false, '600 bps 点差超过显式配置生成的 500 bps 第 5 轮应急上限时必须拒绝市价平空');
    assert.equal(res1.filledQty, '0');
    assert.equal(bn1.placed.filter(o => o.type === 'market').length, 0, '严禁发出任何市价单');
    assert.equal(bn1.placed.length, 3, '仅允许前 3 轮受限价保护的 LIMIT_IOC 尝试');
    assert.match(res1.attentionReason ?? '', /应急上限 500 bps/);
    assert.equal(store.getPosition(pos1.id)?.status, 'attention');
    assert.equal(halts1.length, 1);
    assert.ok(alerts1.some(t => t.includes('应急上限 500 bps')));
    assert.equal(APYX_FINAL_UNWIND_DEFAULT_MAX_SPREAD_BPS, 500);
    assert.equal(APYX_FINAL_UNWIND_HARD_MAX_SPREAD_BPS, 1_000);

    // 2) 传入夸张的 finalUnwindMaxSpreadBps=5000 亦被硬顶钳制到 1000 bps -> 1200 bps 点差仍被拒绝
    store.updatePosition({ ...store.getPosition(pos1.id)!, status: 'closed', closedAt: now });
    const bnState2: FakeBinanceState = {
      now: () => now,
      bid: '94.00',
      ask: '106.00', // 1200 bps >= 1000 bps 硬顶
      shortQty: '3.90',
      rejectLimitOrders: true,
    };
    const bn2 = makeFakeBinance(bnState2);
    const hedger2 = new ApyxStrcHedger({
      store,
      binance: bn2.connector,
      binanceBinding: BINANCE_BINDING,
      finalUnwindMaxSpreadBps: 5_000,
      now: () => now,
      sleep: async () => {},
      log: () => {},
    });
    const pos2 = seedVerifiedLivePosition(store, {
      id: 'pos-spread-hardcap',
      seedByte: 'c2',
      now,
      status: 'hedged',
      targetStrcQty: '3.90',
      hedgedStrcQty: '3.90',
    });
    const res2 = await hedger2.unwindShort(pos2.id, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal, { manualClose: true });
    assert.equal(res2.ok, false, '即便注入 5000 bps 覆盖参数，硬顶 1000 bps 仍必须拦截 1200 bps 极端点差');
    assert.equal(bn2.placed.filter(o => o.type === 'market').length, 0);
    assert.match(res2.attentionReason ?? '', /应急上限 1000 bps/);

    // 3) 默认配置 hedgeMaxSpreadBps=250 -> 600 bps 点差落在 [500, 1000) 保护带内 -> 第 4 轮跳过、第 5 轮放行市价平清并发出宽点差应急告警
    store.updatePosition({ ...store.getPosition(pos2.id)!, status: 'closed', closedAt: now });
    const alerts3: string[] = [];
    const bnState3: FakeBinanceState = {
      now: () => now,
      bid: '97.00',
      ask: '103.00', // 600 bps，位于新默认常规上限 500 bps 与硬上限 1000 bps 之间
      shortQty: '3.90',
      rejectLimitOrders: true,
    };
    const bn3 = makeFakeBinance(bnState3);
    const hedger3 = new ApyxStrcHedger({
      store,
      binance: bn3.connector,
      binanceBinding: BINANCE_BINDING,
      now: () => now,
      sleep: async () => {},
      onAlert: (_c, t) => alerts3.push(t),
      log: () => {},
    });
    const pos3 = seedVerifiedLivePosition(store, {
      id: 'pos-spread-600-default',
      seedByte: 'c3',
      now,
      status: 'hedged',
      targetStrcQty: '3.90',
      hedgedStrcQty: '3.90',
    });
    const res3 = await hedger3.unwindShort(pos3.id, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal, { manualClose: true });
    assert.equal(res3.ok, true);
    assert.equal(res3.filledQty, '3.9');
    assert.equal(bn3.placed.filter(o => o.type === 'market').length, 1);
    assert.ok(alerts3.some(t => t.includes('宽点差应急平空')), '第 5 轮宽点差放行必须发出明确告警');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[P2 #4] 缺失资金费率、STRC 样本或实时定价锚时开仓门禁严格 fail-closed，且绝不误阻减险平空', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-funding-failclosed-'));
  const store = ApyxExecStore.openInDir(dir);
  const now = 1_800_000_000_000;
  try {
    // 1) 未提供 getFundingAnnualized -> fail-closed
    const hedgerNoCb = new ApyxStrcHedger({ store, now: () => now, sleep: async () => {}, log: () => {} });
    const rNoCb = hedgerNoCb.checkFundingGate();
    assert.equal(rNoCb.ok, false);
    assert.equal(rNoCb.fundingAnnualized, null);
    assert.match(rNoCb.reason ?? '', /fail-closed/);

    // 2) getFundingAnnualized 返回 null / NaN / |f|>200% -> 全部 fail-closed；-45% 落在 200% 对称阈值内正常放行
    let fundingVal: number | null = null;
    let strcSample: { fresh: boolean; price: number | null } | null = { fresh: true, price: 99.5 };
    let liveAnchor: number | null = 0.99;

    const bnState: FakeBinanceState = { now: () => now, bid: '99.95', ask: '100.05', shortQty: '3.90' };
    const bn = makeFakeBinance(bnState);
    const hedger = new ApyxStrcHedger({
      store,
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      getFundingAnnualized: () => fundingVal,
      getStrcSample: () => strcSample,
      getLiveAnchorCr: () => liveAnchor,
      now: () => now,
      sleep: async () => {},
      log: () => {},
    });

    assert.equal(hedger.checkFundingGate().ok, false, 'funding=null 必须 fail-closed');
    fundingVal = Number.NaN;
    assert.equal(hedger.checkFundingGate().ok, false, 'funding=NaN 必须 fail-closed');
    fundingVal = -0.45;
    assert.equal(hedger.checkFundingGate().ok, true, '-45% 在 <= 200% 新阈值内应正常放行');
    fundingVal = -2.15;
    const negRes = hedger.checkFundingGate();
    assert.equal(negRes.ok, false, '负费率 < -200%（绝对值 > 200%）必须阻断');
    assert.match(negRes.reason ?? '', /绝对值过大/);
    fundingVal = 2.15;
    assert.equal(hedger.checkFundingGate().ok, false, '正费率 > +200%（绝对值 > 200%）同样必须对称阻断');

    // 2b) 双所较小绝对值门禁 min(|f_binance|, |f_hyperliquid|) <= 2.0，单所退化与陈旧 fail-closed
    const passByHl = hedger.checkFundingGate({
      venues: [
        { venue: 'binance', fundingAnnualized: -2.6, fundingUpdatedAt: now - 5_000, updatedAt: now - 5_000 },
        { venue: 'hyperliquid', fundingAnnualized: -0.28, fundingUpdatedAt: now - 5_000, updatedAt: now - 5_000 },
      ],
    });
    assert.equal(passByHl.ok, true, 'Binance -260% 但 Hyperliquid -28% 时 min <= 200% 应放行');
    assert.equal(passByHl.fundingAnnualized, -0.28);

    const passByBinance = hedger.checkFundingGate({
      venues: [
        { venue: 'binance', fundingAnnualized: 0.12, fundingUpdatedAt: now - 5_000, updatedAt: now - 5_000 },
        { venue: 'hyperliquid', fundingAnnualized: -2.9, fundingUpdatedAt: now - 5_000, updatedAt: now - 5_000 },
      ],
    });
    assert.equal(passByBinance.ok, true, 'Hyperliquid -290% 但 Binance +12% 时 min <= 200% 应放行');
    assert.equal(passByBinance.fundingAnnualized, 0.12);

    const bothExtreme = evaluateStrcFundingGate({
      venues: [
        { venue: 'binance', fundingAnnualized: -2.4, fundingUpdatedAt: now, updatedAt: now },
        { venue: 'hyperliquid', fundingAnnualized: 2.2, fundingUpdatedAt: now, updatedAt: now },
      ],
      nowMs: now,
    });
    assert.equal(bothExtreme.ok, false, '双所绝对值均 > 200% 必须阻断');
    assert.equal(bothExtreme.absFundingAnnualized, 2.2);

    // Hyperliquid 缺失或陈旧时退化为仅检验 Binance
    const singleDegradedBlock = evaluateStrcFundingGate({
      venues: [
        { venue: 'binance', fundingAnnualized: -2.3, fundingUpdatedAt: now - 1_000, updatedAt: now - 1_000 },
        { venue: 'hyperliquid', fundingAnnualized: -0.1, fundingUpdatedAt: now - 400_000, updatedAt: now - 400_000 },
      ],
      nowMs: now,
    });
    assert.equal(singleDegradedBlock.ok, false, 'Hyperliquid 陈旧且 Binance 超 200% 时单所退化必须阻断');
    assert.deepEqual(singleDegradedBlock.usedVenues, ['binance']);

    const bothMissing = evaluateStrcFundingGate({
      venues: [
        { venue: 'lighter', fundingAnnualized: -0.05, fundingUpdatedAt: now, updatedAt: now },
      ],
      nowMs: now,
    });
    assert.equal(bothMissing.ok, false, 'Binance 与 Hyperliquid 双所皆缺失时必须 fail-closed');

    // 3) funding 正常，但 STRC 样本缺失/陈旧/价格无效 -> fail-closed
    fundingVal = 0.05;
    strcSample = null;
    assert.equal(hedger.checkFundingGate().ok, false, 'STRC 样本缺失必须 fail-closed');
    strcSample = { fresh: false, price: 99.5 };
    assert.equal(hedger.checkFundingGate().ok, false, 'STRC 样本陈旧必须 fail-closed');
    strcSample = { fresh: true, price: null };
    assert.equal(hedger.checkFundingGate().ok, false, 'STRC 价格为 null 必须 fail-closed');
    strcSample = { fresh: true, price: 0 };
    assert.equal(hedger.checkFundingGate().ok, false, 'STRC 价格 <= 0 必须 fail-closed');

    // 4) STRC 样本恢复，但实时锚缺失/无效 -> fail-closed
    strcSample = { fresh: true, price: 99.5 };
    liveAnchor = null;
    assert.equal(hedger.checkFundingGate().ok, false, '实时锚为 null 必须 fail-closed');
    liveAnchor = 0;
    assert.equal(hedger.checkFundingGate().ok, false, '实时锚 <= 0 必须 fail-closed');

    // 5) 三项齐全有效 -> 通过
    liveAnchor = 0.99;
    const passRes = hedger.checkFundingGate();
    assert.equal(passRes.ok, true);
    assert.equal(passRes.fundingAnnualized, 0.05);
    assert.equal(passRes.reason, null);

    // 6) context 传参覆盖同样 fail-closed
    assert.equal(hedger.checkFundingGate({ fundingAnnualized: null }).ok, false);
    assert.equal(hedger.checkFundingGate({ strcSampleFresh: false }).ok, false);
    assert.equal(hedger.checkFundingGate({ liveAnchorCr: null }).ok, false);

    // 7) checkTierHedgeable 缺少有效锚或 STRC 参考价时 fail-closed（不抛 RangeError 也不放行）
    const rules = await hedger.readRules(new AbortController().signal);
    const badAnchor = hedger.checkTierHedgeable({
      amountUsdc: 500, limitPriceUsd: 0.9, anchorCr: Number.NaN, hedgeRatio: 0.8, strcRefPrice: '100', rules,
    });
    assert.equal(badAnchor.ok, false);
    const badStrc = hedger.checkTierHedgeable({
      amountUsdc: 500, limitPriceUsd: 0.9, anchorCr: 0.99, hedgeRatio: 0.8, strcRefPrice: '', rules,
    });
    assert.equal(badStrc.ok, false);

    // 8) 即使 funding / STRC 样本 / liveAnchor 全部缺失，减险平空 unwindShort 绝不受影响！
    fundingVal = null;
    strcSample = null;
    liveAnchor = null;
    assert.equal(hedger.checkFundingGate().ok, false);
    const pos = seedVerifiedLivePosition(store, {
      id: 'pos-unwind-missing-feed',
      seedByte: 'd1',
      now,
      status: 'hedged',
      targetStrcQty: '3.90',
      hedgedStrcQty: '3.90',
    });
    const unwindRes = await hedger.unwindShort(pos.id, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal, { manualClose: true });
    assert.equal(unwindRes.ok, true, '缺失资金费率/STRC样本/实时锚绝不得阻塞减险平空');
    assert.equal(unwindRes.filledQty, '3.9');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[P2 #5] settle-archived-hedge 支持结清 LIMIT_GTX 归档委托并严校 timeInForce/限价一致性', () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-settle-gtx-'));
  const store = ApyxExecStore.openInDir(dir);
  const now = Date.now() - 10_000;
  try {
    const pos = seedVerifiedLivePosition(store, {
      id: 'pos-archived-gtx',
      seedByte: 'e1',
      now,
      status: 'closed',
      targetStrcQty: '5',
      hedgedStrcQty: '5',
      unwoundStrcQty: '0',
      attentionReason: '人工核实归档：已凭流水核清',
    });

    // 插入三笔 LIMIT_GTX 未结平空委托（全成、部分成交+previousFill、POST_ONLY EXPIRED 零成）及一笔 LIMIT_IOC 对照
    store.insertHedge({
      clientOrderId: 'apx-u0-gtx-fill',
      binanceAccountKey: TEST_BINANCE_KEY,
      positionId: pos.id,
      mode: 'live',
      role: 'unwind',
      attempt: 0,
      symbol: APYX_HEDGE_SYMBOL,
      side: 'buy',
      positionSide: 'short',
      reduceOnly: true,
      orderType: 'LIMIT_GTX',
      limitPrice: '100',
      qty: '2',
      filledQty: '0',
      avgPrice: null,
      feeUsd: null,
      status: 'unknown',
      remoteId: '900001',
      sentAt: now - 10_000,
      ackAt: null,
      error: 'GTX Maker 挂单等待中',
    });
    store.insertHedge({
      clientOrderId: 'apx-u0-gtx-exp',
      binanceAccountKey: TEST_BINANCE_KEY,
      positionId: pos.id,
      mode: 'live',
      role: 'unwind',
      attempt: 0,
      symbol: APYX_HEDGE_SYMBOL,
      side: 'buy',
      positionSide: 'short',
      reduceOnly: true,
      orderType: 'LIMIT_GTX',
      limitPrice: '99.5',
      qty: '1',
      filledQty: '0',
      avgPrice: null,
      feeUsd: null,
      status: 'inflight',
      remoteId: null,
      sentAt: now - 10_000,
      ackAt: null,
      error: null,
    });
    store.insertHedge({
      clientOrderId: 'apx-u0-gtx-partial',
      binanceAccountKey: TEST_BINANCE_KEY,
      positionId: pos.id,
      mode: 'live',
      role: 'unwind',
      attempt: 0,
      symbol: APYX_HEDGE_SYMBOL,
      side: 'buy',
      positionSide: 'short',
      reduceOnly: true,
      orderType: 'LIMIT_GTX',
      limitPrice: '100',
      qty: '2',
      filledQty: '0',
      avgPrice: null,
      feeUsd: null,
      status: 'unknown',
      remoteId: '900004',
      sentAt: now - 10_000,
      ackAt: null,
      error: 'GTX Maker 撤单查证超时',
    });
    store.saveHedgeAndAccruePosition({
      ...store.getHedge('apx-u0-gtx-partial')!,
      filledQty: '0.5',
      avgPrice: '99.5',
      feeUsd: 0.025,
    }, now - 8_000);
    store.insertHedge({
      clientOrderId: 'apx-u1-ioc-check',
      binanceAccountKey: TEST_BINANCE_KEY,
      positionId: pos.id,
      mode: 'live',
      role: 'unwind',
      attempt: 1,
      symbol: APYX_HEDGE_SYMBOL,
      side: 'buy',
      positionSide: 'short',
      reduceOnly: true,
      orderType: 'LIMIT_IOC',
      limitPrice: '100',
      qty: '1',
      filledQty: '0',
      avgPrice: null,
      feeUsd: null,
      status: 'unknown',
      remoteId: '900003',
      sentAt: now - 10_000,
      ackAt: null,
      error: null,
    });

    const mkPayload = (order: Record<string, unknown>, previousFill?: { executedQty: string; cumQuote: string }) => Buffer.from(JSON.stringify({
      uid: BINANCE_BINDING.accountId,
      environment: 'mainnet',
      accountMode: 'standard',
      order,
      ...(previousFill ? { previousFill } : {}),
    }));

    const baseGtxFill = {
      clientOrderId: 'apx-u0-gtx-fill',
      orderId: '900001',
      symbol: APYX_HEDGE_SYMBOL,
      side: 'BUY',
      positionSide: 'SHORT',
      type: 'LIMIT',
      timeInForce: 'GTX',
      price: '100.00',
      origQty: '2',
      executedQty: '2',
      avgPrice: '99.80',
      cumQuote: '199.6',
      status: 'FILLED',
      time: now - 10_000,
      updateTime: now - 5_000,
    };

    // 1) LIMIT_GTX 委托拒绝非 GTX / 非 LIMIT / 限价不符的回执
    for (const bad of [
      { timeInForce: 'IOC' },
      { timeInForce: 'GTC' },
      { type: 'MARKET' },
      { price: '100.50' },
    ]) {
      assert.throws(
        () => settleArchivedHedge(store, mkPayload({ ...baseGtxFill, ...bad })),
        /原始委托类型、限价或有效方式与本地发送记录不符/,
      );
    }

    // 2) 合法 LIMIT_GTX 终态回执成功结清并幂等
    settleArchivedHedge(store, mkPayload(baseGtxFill));
    settleArchivedHedge(store, mkPayload(baseGtxFill)); // 幂等重放
    assert.equal(store.getHedge('apx-u0-gtx-fill')?.status, 'filled');
    assert.equal(store.getHedge('apx-u0-gtx-fill')?.filledQty, '2');
    assert.equal(store.getPosition(pos.id)?.unwoundStrcQty, '2.5');

    // 3) LIMIT_GTX 部分成交后撤单终态（CANCELED + previousFill）精确补齐新增成交量与均价
    settleArchivedHedge(store, mkPayload({
      clientOrderId: 'apx-u0-gtx-partial',
      orderId: '900004',
      symbol: APYX_HEDGE_SYMBOL,
      side: 'BUY',
      positionSide: 'SHORT',
      type: 'LIMIT',
      timeInForce: 'GTX',
      price: '100',
      origQty: '2',
      executedQty: '1.5',
      avgPrice: '99.7',
      cumQuote: '149.55',
      status: 'CANCELED',
      time: now - 10_000,
      updateTime: now - 4_000,
    }, { executedQty: '0.5', cumQuote: '49.75' }));
    assert.equal(store.getHedge('apx-u0-gtx-partial')?.status, 'partial');
    assert.equal(store.getHedge('apx-u0-gtx-partial')?.filledQty, '1.5');
    assert.equal(store.getPosition(pos.id)?.unwoundStrcQty, '3.5');

    // 4) LIMIT_GTX 被交易所 Post-Only 拒单（EXPIRED，0 成交）也可干净结清
    settleArchivedHedge(store, mkPayload({
      clientOrderId: 'apx-u0-gtx-exp',
      orderId: '900002',
      symbol: APYX_HEDGE_SYMBOL,
      side: 'BUY',
      positionSide: 'SHORT',
      type: 'LIMIT',
      timeInForce: 'GTX',
      price: '99.50',
      origQty: '1',
      executedQty: '0',
      avgPrice: '0',
      cumQuote: '0',
      status: 'EXPIRED',
      time: now - 10_000,
      updateTime: now - 8_000,
    }));
    assert.equal(store.getHedge('apx-u0-gtx-exp')?.status, 'canceled');
    assert.equal(store.getPosition(pos.id)?.unwoundStrcQty, '3.5');

    // 5) LIMIT_IOC 委托不得误接受 GTX 回执（防放宽回归）
    assert.throws(
      () => settleArchivedHedge(store, mkPayload({
        clientOrderId: 'apx-u1-ioc-check',
        orderId: '900003',
        symbol: APYX_HEDGE_SYMBOL,
        side: 'BUY',
        positionSide: 'SHORT',
        type: 'LIMIT',
        timeInForce: 'GTX',
        price: '100',
        origQty: '1',
        executedQty: '0',
        avgPrice: '0',
        cumQuote: '0',
        status: 'CANCELED',
        time: now - 10_000,
        updateTime: now - 8_000,
      })),
      /原始委托类型、限价或有效方式与本地发送记录不符/,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('轨道 A 回归 [P1-9 / P2-1 / P2-2 / P2-5 / P2-6]：1 ULP 均价重算、GTX 中止尽责撤单、冷启动补等 validityMs、保证金缺字段拒单与 L205 复合键/hasPendingActivation', async () => {
  // 1) P2-6 + 跨轨道契约：L205Coordinator inFlightByEngine 按 accountKey+engineId 隔离 + hasPendingActivation()
  {
    const coord = createApyxL205Coordinator({ allowConcurrentSameAccount: true });
    assert.equal(coord.hasPendingActivation(), false);
    const act = coord.beginActivation('cow', 'acc-A');
    assert.equal(act.ok, true);
    assert.equal(coord.hasPendingActivation(), true, 'beginActivation 后 hasPendingActivation 须返回 true');
    const committed = coord.commitActivation('cow', 'acc-A', act.token!);
    assert.equal(committed.ok, true);
    assert.equal(coord.hasPendingActivation(), false, 'commitActivation 后 hasPendingActivation 须返回 false');
    coord.releaseActivation('cow', act.token!);

    const act2 = coord.beginActivation('flash_loop', 'acc-A');
    assert.equal(act2.ok, true);
    assert.equal(coord.hasPendingActivation(), true);
    coord.releaseActivation('flash_loop', act2.token!);
    assert.equal(coord.hasPendingActivation(), false, 'releaseActivation 后 hasPendingActivation 须返回 false');

    // 跨账户并发 enqueueHedge：cow 在 acc-B 在途，flash_loop 在 acc-A 在途，查询 acc-A 排除 cow 时绝不可误扣 cow 在 acc-B 的计数
    let releaseA!: () => void;
    let releaseB!: () => void;
    let enteredA!: () => void;
    let enteredB!: () => void;
    const waitA = new Promise<void>(r => { enteredA = r; });
    const waitB = new Promise<void>(r => { enteredB = r; });
    const pA = coord.enqueueHedge('acc-A', 'flash_loop', async () => {
      enteredA();
      await new Promise<void>(r => { releaseA = r; });
    });
    const pB = coord.enqueueHedge('acc-B', 'cow', async () => {
      enteredB();
      await new Promise<void>(r => { releaseB = r; });
    });
    await Promise.all([waitA, waitB]);
    assert.equal(coord.accountInFlightCount('acc-A', 'cow'), 1, 'acc-A 排除 cow 时仍须准确计入 flash_loop 的 1 笔在途任务');
    assert.equal(coord.accountInFlightCount('acc-B', 'cow'), 0, 'acc-B 排除 cow 时应为 0');
    releaseA();
    releaseB();
    await Promise.all([pA, pB]);
  }

  // 2) P1-9：saveHedgeAndAccruePosition 消除 1 ULP avgPrice 舍入倒挂死锁（保留明显异常冲突拦截）
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-p1-9-ulp-'));
    const store = new ApyxExecStore(join(dir, 'apyx-exec.sqlite'));
    const now = 1_800_000_000_000;
    try {
      const pos: ApyxPositionRecord = {
        id: 'pos-ulp-1', binanceAccountKey: TEST_BINANCE_KEY, mode: 'live', walletMode: 'eoa', vaultAddress: null,
        tradingAddress: TEST_ADDR, status: 'hedging', apxQtyRaw: (1500n * 10n ** 18n).toString(), apxSoldRaw: '0',
        entryUsdcRaw: '1425000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.95, exitAvgPriceUsd: null,
        anchorCrAtEntry: 0.99, hedgeRatio: 1.0, targetStrcQty: '1500.002', hedgedStrcQty: '0', unwoundStrcQty: '0',
        hedgeAvgPrice: null, unwindAvgPrice: null, hedgeFeeUsd: 0, realizedPnlUsd: null,
        openedAt: now, closedAt: null, updatedAt: now, attentionReason: null,
      };
      store.insertPosition(pos);
      // 首次成交 1500 @ 100.0001（4 位小数四舍五入进位）
      store.saveHedgeAndAccruePosition({
        clientOrderId: 'apx-ulp-h1', binanceAccountKey: TEST_BINANCE_KEY, positionId: pos.id, mode: 'live',
        role: 'hedge', attempt: 1, symbol: APYX_HEDGE_SYMBOL, side: 'sell', positionSide: 'short', reduceOnly: false,
        orderType: 'LIMIT_IOC', limitPrice: '99.5', qty: '1500.002', filledQty: '1500', avgPrice: '100.0001',
        feeUsd: 50, status: 'unknown', remoteId: 'r-ulp-1', sentAt: now, ackAt: now, error: null,
      }, now);
      // 增量成交 +0.001，累计 avgPrice 末位舍入回落 1 ULP 至 100.0000（-0.05 <= 半 ULP 上界 ~0.15）
      const res = store.saveHedgeAndAccruePosition({
        clientOrderId: 'apx-ulp-h1', binanceAccountKey: TEST_BINANCE_KEY, positionId: pos.id, mode: 'live',
        role: 'hedge', attempt: 1, symbol: APYX_HEDGE_SYMBOL, side: 'sell', positionSide: 'short', reduceOnly: false,
        orderType: 'LIMIT_IOC', limitPrice: '99.5', qty: '1500.002', filledQty: '1500.001', avgPrice: '100.0000',
        feeUsd: 50.01, status: 'unknown', remoteId: 'r-ulp-1', sentAt: now, ackAt: now + 100, error: null,
      }, now + 100);
      assert.equal(res.deltaQty, '0.001');
      const updatedPos = store.getPosition(pos.id)!;
      assert.equal(updatedPos.hedgedStrcQty, '1500.001');
      assert.equal(updatedPos.hedgeAvgPrice, '100', '4 位小数半 ULP 内舍入倒挂应按同方向有效 apyx_hedges 平滑重算加权均价');

      // R3 收紧验证：已去尾零整数价或 $0.01 回落（-14.90 USD > 半 ULP 容差 ~0.15 USD）不得放行
      assert.throws(() => store.saveHedgeAndAccruePosition({
        clientOrderId: 'apx-ulp-h1', binanceAccountKey: TEST_BINANCE_KEY, positionId: pos.id, mode: 'live',
        role: 'hedge', attempt: 1, symbol: APYX_HEDGE_SYMBOL, side: 'sell', positionSide: 'short', reduceOnly: false,
        orderType: 'LIMIT_IOC', limitPrice: '99.5', qty: '1500.002', filledQty: '1500.002', avgPrice: '99.99',
        feeUsd: 50.02, status: 'filled', remoteId: 'r-ulp-1', sentAt: now, ackAt: now + 150, error: null,
      }, now + 150), /累计成交额冲突/);

      // 明显非舍入的严重数据损坏（均价从 100 骤跌到 10）仍须抛出冲突异常
      assert.throws(() => store.saveHedgeAndAccruePosition({
        clientOrderId: 'apx-ulp-h1', binanceAccountKey: TEST_BINANCE_KEY, positionId: pos.id, mode: 'live',
        role: 'hedge', attempt: 1, symbol: APYX_HEDGE_SYMBOL, side: 'sell', positionSide: 'short', reduceOnly: false,
        orderType: 'LIMIT_IOC', limitPrice: '99.5', qty: '1500.002', filledQty: '1500.002', avgPrice: '10.00',
        feeUsd: 50.02, status: 'filled', remoteId: 'r-ulp-1', sentAt: now, ackAt: now + 200, error: null,
      }, now + 200), /累计成交额冲突/);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 3) P2-5（前半）：checkOpenMarginPreflight 对缺少 available / maintMargin / equity 字段 fail-closed 拒单；无 accountBalance 方法兼容跳过
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-p2-5-margin-'));
    const store = new ApyxExecStore(join(dir, 'apyx-exec.sqlite'));
    let now = 1_800_000_000_000;
    try {
      const base = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1', shortQty: '0' });
      // 无 accountBalance 方法时兼容跳过
      const hedgerNoMethod = new ApyxStrcHedger({ store, binance: base.connector, binanceBinding: BINANCE_BINDING, now: () => now, sleep: async () => {} });
      assert.equal((await hedgerNoMethod.checkOpenMarginPreflight(1000, new AbortController().signal)).ok, true);

      let mockBal: Record<string, unknown> = { venue: 'binance', accountId: BINANCE_BINDING.accountId, currency: 'USDT', equity: '10000', available: null, maintMargin: '100', usdt: null, receivedAt: now };
      const connWithBal: VenueConnector = {
        ...base.connector,
        async accountBalance() { return mockBal as never; },
      };
      const hedger = new ApyxStrcHedger({ store, binance: connWithBal, binanceBinding: BINANCE_BINDING, now: () => now, sleep: async () => {} });
      const missAvail = await hedger.checkOpenMarginPreflight(1000, new AbortController().signal);
      assert.equal(missAvail.ok, false, '缺少 available 须保守返回 ok=false');
      assert.match(missAvail.reason ?? '', /available/);

      mockBal = { venue: 'binance', accountId: BINANCE_BINDING.accountId, currency: 'USDT', equity: '10000', available: '5000', maintMargin: null, usdt: null, receivedAt: now };
      const missMaint = await hedger.checkOpenMarginPreflight(1000, new AbortController().signal);
      assert.equal(missMaint.ok, false, '缺少 maintMargin 须保守返回 ok=false');
      assert.match(missMaint.reason ?? '', /maintMargin/);

      mockBal = { venue: 'binance', accountId: BINANCE_BINDING.accountId, currency: 'USDT', equity: '', available: '5000', maintMargin: '100', usdt: null, receivedAt: now };
      const missEquity = await hedger.checkOpenMarginPreflight(1000, new AbortController().signal);
      assert.equal(missEquity.ok, false, '缺少 equity/marginBalance 须保守返回 ok=false');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 4) P2-1：GTX 挂单落盘后遇 signal.aborted 用独立 3s AbortController 尽责撤单并按结果落盘终态或 unknown
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-p2-1-gtx-abort-'));
    const store = new ApyxExecStore(join(dir, 'apyx-exec.sqlite'));
    const now = 1_800_000_000_000;
    try {
      const buyUid = makeOrderUid('55', Math.floor(now / 1000) + 120);
      const pos: ApyxPositionRecord = {
        id: 'pos-gtx-abort', binanceAccountKey: TEST_BINANCE_KEY, mode: 'live', walletMode: 'eoa', vaultAddress: null,
        tradingAddress: TEST_ADDR, status: 'unwinding', apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: (500n * 10n ** 18n).toString(),
        entryUsdcRaw: '475000000', exitUsdcRaw: '495000000', entryAvgPriceUsd: 0.95, exitAvgPriceUsd: 0.99,
        anchorCrAtEntry: 0.99, hedgeRatio: 1.0, targetStrcQty: '5', hedgedStrcQty: '5', unwoundStrcQty: '0',
        hedgeAvgPrice: '100', unwindAvgPrice: null, hedgeFeeUsd: 0.2, realizedPnlUsd: null,
        openedAt: now, closedAt: null, updatedAt: now, attentionReason: null,
      };
      store.insertPosition(pos);
      store.insertCowOrder({
        orderUid: buyUid, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: pos.id, owner: TEST_ADDR,
        binanceAccountKey: TEST_BINANCE_KEY, sellToken: APYX_CONTRACTS.usdc, buyToken: APYX_CONTRACTS.apxUsd,
        sellAmountRaw: '475000000', buyAmountRaw: (500n * 10n ** 18n).toString(),
        executedSellRaw: '475000000', executedBuyRaw: (500n * 10n ** 18n).toString(), accountedApxRaw: (500n * 10n ** 18n).toString(),
        limitPriceUsd: 0.95, anchorCrAtCreate: 0.99, discountPct: 4, validTo: Math.floor(now / 1000) + 120,
        status: 'filled', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
        walletMode: 'eoa', vaultAddress: null, signingScheme: 'eip712', operatorAddress: TEST_ADDR, vaultEpoch: null,
      });
      store.confirmCowArchive(store.getCowOrder(buyUid)!, 'filled', { hash: fakeBlockHash(10), anchorHash: fakeBlockHash(10) }, now);
      const sellUid = makeOrderUid('56', Math.floor(now / 1000) + 120);
      store.insertCowOrder({
        orderUid: sellUid, mode: 'live', side: 'sell_apx', tierIndex: null, positionId: pos.id, owner: TEST_ADDR,
        binanceAccountKey: TEST_BINANCE_KEY, sellToken: APYX_CONTRACTS.apxUsd, buyToken: APYX_CONTRACTS.usdc,
        sellAmountRaw: (500n * 10n ** 18n).toString(), buyAmountRaw: '495000000',
        executedSellRaw: (500n * 10n ** 18n).toString(), executedBuyRaw: '495000000', accountedApxRaw: (500n * 10n ** 18n).toString(),
        limitPriceUsd: 0.99, anchorCrAtCreate: 0.99, discountPct: null, validTo: Math.floor(now / 1000) + 120,
        status: 'filled', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
        walletMode: 'eoa', vaultAddress: null, signingScheme: 'eip712', operatorAddress: TEST_ADDR, vaultEpoch: null,
      });
      store.confirmCowArchive(store.getCowOrder(sellUid)!, 'filled', { hash: fakeBlockHash(11), anchorHash: fakeBlockHash(11) }, now);

      const base = makeFakeBinance({ now: () => now, bid: '100.00', ask: '100.10', shortQty: '5' });
      const abortCtrl = new AbortController();
      let cancelCalledWithFreshSignal = false;
      let cancelShouldFail = false;
      const customConn: VenueConnector = {
        ...base.connector,
        async place(binding, req, opts) {
          opts?.beforeSend?.();
          abortCtrl.abort(new DOMException('shutdown', 'AbortError'));
          throw new DOMException('aborted during place', 'AbortError');
        },
        async cancel(_binding, req, opts): Promise<OrderReport> {
          if (opts?.signal && !opts.signal.aborted) cancelCalledWithFreshSignal = true;
          if (cancelShouldFail) throw new Error('network error');
          return {
            clientOrderId: req.clientOrderId, remoteId: 'gtx-c-1', symbol: req.symbol,
            side: req.side, quantity: req.quantity,
            status: 'canceled', terminal: true, filledQuantity: '0', averagePrice: null, updatedAt: now,
          };
        },
      };
      const hedger = new ApyxStrcHedger({ store, binance: customConn, binanceBinding: BINANCE_BINDING, now: () => now, sleep: async () => {} });
      const res1 = await hedger.unwindShort(pos.id, DEFAULT_APYX_EXEC_CONFIG, abortCtrl.signal, { preferMaker: true });
      assert.equal(res1.ok, false);
      assert.equal(cancelCalledWithFreshSignal, true, 'GTX 下单后遇 abort 必须用未中止的独立信号尽责撤单');
      const hedges1 = store.listHedgesByPosition(pos.id);
      assert.equal(hedges1.length, 1);
      assert.equal(hedges1[0]!.status, 'canceled', '尽责撤单返回终态后应落盘 canceled');

      // 撤单本身网络失败时，应落盘 unknown 待后续恢复核对
      cancelShouldFail = true;
      const abortCtrl2 = new AbortController();
      const res2 = await hedger.unwindShort(pos.id, DEFAULT_APYX_EXEC_CONFIG, abortCtrl2.signal, { preferMaker: true });
      assert.equal(res2.ok, false);
      const hedges2 = store.listHedgesByPosition(pos.id);
      assert.equal(hedges2.length, 2);
      assert.equal(hedges2[1]!.status, 'unknown', '尽责撤单失败时应落盘 unknown');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 5) P2-2：reconcileUnknownHedge 冷启动退避（原总和 9.5s < requestValidityMs=12s）自动补等至 validityMs + 500ms 并结清为 rejected
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-p2-2-validity-'));
    const store = new ApyxExecStore(join(dir, 'apyx-exec.sqlite'));
    let now = 1_800_000_000_000;
    try {
      const pos: ApyxPositionRecord = {
        id: 'pos-boot-val', binanceAccountKey: TEST_BINANCE_KEY, mode: 'live', walletMode: 'eoa', vaultAddress: null,
        tradingAddress: TEST_ADDR, status: 'hedging', apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
        entryUsdcRaw: '475000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.95, exitAvgPriceUsd: null,
        anchorCrAtEntry: 0.99, hedgeRatio: 1.0, targetStrcQty: '5', hedgedStrcQty: '0', unwoundStrcQty: '0',
        hedgeAvgPrice: null, unwindAvgPrice: null, hedgeFeeUsd: 0, realizedPnlUsd: null,
        openedAt: now, closedAt: null, updatedAt: now, attentionReason: null,
      };
      store.insertPosition(pos);
      store.insertHedge({
        clientOrderId: 'apx-boot-unk-1', binanceAccountKey: TEST_BINANCE_KEY, positionId: pos.id, mode: 'live',
        role: 'hedge', attempt: 1, symbol: APYX_HEDGE_SYMBOL, side: 'sell', positionSide: 'short', reduceOnly: false,
        orderType: 'LIMIT_IOC', limitPrice: '99.5', qty: '5', filledQty: '0', avgPrice: null, feeUsd: null,
        status: 'unknown', remoteId: null, sentAt: now, ackAt: null, error: 'timeout',
      });
      const base = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1', shortQty: '0' });
      let queryCalls = 0;
      const customConn: VenueConnector = {
        ...base.connector,
        capabilities: { ...base.connector.capabilities, requestValidityMs: 12_000 },
        async query() {
          queryCalls++;
          return null;
        },
      };
      const sleptMs: number[] = [];
      const hedger = new ApyxStrcHedger({
        store, binance: customConn, binanceBinding: BINANCE_BINDING,
        now: () => now,
        sleep: async ms => { sleptMs.push(ms); now += ms; },
      });
      const report = await hedger.recoverUnsettledHedges(new AbortController().signal, pos.id);
      assert.equal(report.checked, 1);
      assert.equal(report.settled, 1, '冷启动补等至 validityMs + 500ms 后应成功核清未创建单');
      assert.equal(store.getHedge('apx-boot-unk-1')?.status, 'rejected');
      assert.ok(queryCalls >= 5, '原 4 轮退避仅 9.5s < 12s，必须补等后再查 1 次');
      assert.ok(sleptMs.reduce((a, b) => a + b, 0) >= 12_500, '总等待须覆盖 validityMs + 500ms');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('审计 P3：对冲核查路径（reconcileUnknownHedge）、GTX 挂单与 escalateAttention 落库失败立即停机并发数据库写失败告警', async () => {
  const scenarios = ['uncreated', 'non_terminal', 'gtx_cancel_terminal', 'terminal'] as const;

  // 1) reconcileUnknownHedge 全部 4 处落库失败均立即停机+告警，且绝不作为读失败继续多轮重试
  for (const sc of scenarios) {
    const dir = mkdtempSync(join(tmpdir(), `apyx-hedger-dbfail-${sc}-`));
    const store = new ApyxExecStore(join(dir, 'apyx-exec.sqlite'));
    let now = 1_800_000_000_000;
    try {
      const pos = seedVerifiedLivePosition(store, {
        id: `pos-${sc}`,
        seedByte: '44',
        now,
        status: 'hedging',
        targetStrcQty: '5',
        hedgedStrcQty: '0',
      });
      const cid = `apx-dbfail-${sc}`;
      store.insertHedge({
        clientOrderId: cid,
        binanceAccountKey: TEST_BINANCE_KEY,
        positionId: pos.id,
        mode: 'live',
        role: 'hedge',
        attempt: 1,
        symbol: APYX_HEDGE_SYMBOL,
        side: 'sell',
        positionSide: 'short',
        reduceOnly: false,
        orderType: sc === 'gtx_cancel_terminal' ? 'LIMIT_GTX' : 'LIMIT_IOC',
        limitPrice: '99.5',
        qty: '5',
        filledQty: '0',
        avgPrice: null,
        feeUsd: null,
        status: 'unknown',
        remoteId: sc === 'uncreated' ? null : 'rem-1',
        sentAt: now - 20_000, // 超过 requestValidityMs
        ackAt: null,
        error: 'timeout',
      });

      const base = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1', shortQty: '0' });
      let queryCalls = 0;
      const customConn: VenueConnector = {
        ...base.connector,
        async query(_binding, req) {
          queryCalls++;
          if (sc === 'uncreated') return null;
          if (sc === 'non_terminal' || sc === 'gtx_cancel_terminal') {
            return {
              clientOrderId: req.clientOrderId,
              remoteId: 'rem-1',
              symbol: req.symbol,
              side: req.side,
              quantity: req.quantity,
              status: 'new',
              terminal: false,
              filledQuantity: '0',
              averagePrice: null,
              updatedAt: now,
            };
          }
          return {
            clientOrderId: req.clientOrderId,
            remoteId: 'rem-1',
            symbol: req.symbol,
            side: req.side,
            quantity: req.quantity,
            status: 'filled',
            terminal: true,
            filledQuantity: '5',
            averagePrice: '100.0',
            updatedAt: now,
          };
        },
        async cancel(_binding, req) {
          return {
            clientOrderId: req.clientOrderId,
            remoteId: 'rem-1',
            symbol: req.symbol,
            side: req.side,
            quantity: req.quantity,
            status: 'canceled',
            terminal: true,
            filledQuantity: '0',
            averagePrice: null,
            updatedAt: now,
          };
        },
      };

      let saveCalls = 0;
      const origSaveAndAccrue = store.saveHedgeAndAccruePosition.bind(store);
      if (sc === 'uncreated') {
        store.rejectUncreatedHedge = () => { throw new Error('SQLITE_FULL: disk full'); };
      } else if (sc === 'non_terminal' || sc === 'terminal') {
        store.saveHedgeAndAccruePosition = () => { throw new Error('SQLITE_IOERR: disk write failed'); };
      } else if (sc === 'gtx_cancel_terminal') {
        store.saveHedgeAndAccruePosition = (rec, ts) => {
          saveCalls++;
          if (saveCalls === 1) return origSaveAndAccrue(rec, ts);
          throw new Error('SQLITE_IOERR: gtx cancel write failed');
        };
      }

      const halts: string[] = [];
      const alerts: Array<{ topic: string; text: string }> = [];
      const hedger = new ApyxStrcHedger({
        store,
        binance: customConn,
        binanceBinding: BINANCE_BINDING,
        now: () => now,
        sleep: async ms => { now += ms; },
        onHaltNeeded: reason => { halts.push(reason); },
        onAlert: (topic, text) => { alerts.push({ topic, text }); },
      });

      const report = await hedger.recoverUnsettledHedges(new AbortController().signal, pos.id);
      assert.equal(report.settled, 0, `${sc} 落库失败不得记为已结清`);
      assert.ok(halts.length >= 1, `${sc} 落库失败必须立即触发 onHaltNeeded`);
      assert.ok(alerts.some(a => a.topic === 'apyx-fault' && a.text.includes('【Apyx 数据库写失败】')), `${sc} 必须发出数据库写失败告警`);
      if (sc === 'uncreated') {
        assert.equal(queryCalls, 2, 'uncreated 路径满足连续 2 次查无落库失败后应立刻终止轮询');
      } else {
        assert.equal(queryCalls, 1, `${sc} 落库失败后应立刻中断核查循环，不得退化为读失败继续重试`);
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 2) GTX 挂单回报落库失败时尽责撤单后再停机告警，且 escalateAttention 落库抛错不向外泄未捕获异常
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-hedger-gtx-dbfail-'));
    const store = new ApyxExecStore(join(dir, 'apyx-exec.sqlite'));
    let now = 1_800_000_000_000;
    try {
      const pos: ApyxPositionRecord = {
        id: 'pos-gtx-dbfail', binanceAccountKey: TEST_BINANCE_KEY, mode: 'live', walletMode: 'eoa', vaultAddress: null,
        tradingAddress: TEST_ADDR, status: 'unwinding', apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: (500n * 10n ** 18n).toString(),
        entryUsdcRaw: '475000000', exitUsdcRaw: '495000000', entryAvgPriceUsd: 0.95, exitAvgPriceUsd: 0.99,
        anchorCrAtEntry: 0.99, hedgeRatio: 1.0, targetStrcQty: '5', hedgedStrcQty: '5', unwoundStrcQty: '0',
        hedgeAvgPrice: '100', unwindAvgPrice: null, hedgeFeeUsd: 0.2, realizedPnlUsd: null,
        openedAt: now, closedAt: null, updatedAt: now, attentionReason: null,
      };
      store.insertPosition(pos);
      const buyUid = makeOrderUid('55', Math.floor(now / 1000) + 120);
      store.insertCowOrder({
        orderUid: buyUid, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: pos.id,
        owner: TEST_ADDR, binanceAccountKey: TEST_BINANCE_KEY, sellToken: APYX_CONTRACTS.usdc, buyToken: APYX_CONTRACTS.apxUsd,
        sellAmountRaw: '475000000', buyAmountRaw: (500n * 10n ** 18n).toString(),
        executedSellRaw: '475000000', executedBuyRaw: (500n * 10n ** 18n).toString(), accountedApxRaw: (500n * 10n ** 18n).toString(),
        limitPriceUsd: 0.95, anchorCrAtCreate: 0.99, discountPct: 4, validTo: Math.floor(now / 1000) + 120,
        status: 'filled', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
        walletMode: 'eoa', vaultAddress: null, signingScheme: 'eip712', operatorAddress: TEST_ADDR, vaultEpoch: null,
      });
      store.confirmCowArchive(store.getCowOrder(buyUid)!, 'filled', { hash: fakeBlockHash(20), anchorHash: fakeBlockHash(20) }, now);
      const sellUid = makeOrderUid('56', Math.floor(now / 1000) + 120);
      store.insertCowOrder({
        orderUid: sellUid, mode: 'live', side: 'sell_apx', tierIndex: null, positionId: pos.id,
        owner: TEST_ADDR, binanceAccountKey: TEST_BINANCE_KEY, sellToken: APYX_CONTRACTS.apxUsd, buyToken: APYX_CONTRACTS.usdc,
        sellAmountRaw: (500n * 10n ** 18n).toString(), buyAmountRaw: '495000000',
        executedSellRaw: (500n * 10n ** 18n).toString(), executedBuyRaw: '495000000', accountedApxRaw: (500n * 10n ** 18n).toString(),
        limitPriceUsd: 0.99, anchorCrAtCreate: 0.99, discountPct: null, validTo: Math.floor(now / 1000) + 120,
        status: 'filled', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
        walletMode: 'eoa', vaultAddress: null, signingScheme: 'eip712', operatorAddress: TEST_ADDR, vaultEpoch: null,
      });
      store.confirmCowArchive(store.getCowOrder(sellUid)!, 'filled', { hash: fakeBlockHash(21), anchorHash: fakeBlockHash(21) }, now);

      const base = makeFakeBinance({ now: () => now, bid: '100.00', ask: '100.10', shortQty: '5' });
      let cancelCalled = false;
      const customConn: VenueConnector = {
        ...base.connector,
        async place(_binding, req, opts) {
          opts?.beforeSend?.();
          return {
            clientOrderId: req.clientOrderId,
            remoteId: 'gtx-db-1',
            symbol: req.symbol,
            side: req.side,
            quantity: req.quantity,
            status: 'new',
            terminal: false,
            filledQuantity: '0',
            averagePrice: null,
            updatedAt: now,
          };
        },
        async cancel(_binding, req) {
          cancelCalled = true;
          return {
            clientOrderId: req.clientOrderId,
            remoteId: 'gtx-db-1',
            symbol: req.symbol,
            side: req.side,
            quantity: req.quantity,
            status: 'canceled',
            terminal: true,
            filledQuantity: '0',
            averagePrice: null,
            updatedAt: now,
          };
        },
      };

      const origTx = store.tx.bind(store);
      let txFailArmed = false;
      store.saveHedgeAndAccruePosition = () => {
        txFailArmed = true;
        throw new Error('SQLITE_READONLY: readonly db');
      };
      store.tx = <T>(fn: () => T): T => {
        if (txFailArmed) throw new Error('SQLITE_READONLY: tx failed');
        return origTx(fn);
      };

      const halts: string[] = [];
      const alerts: Array<{ topic: string; text: string }> = [];
      const hedger = new ApyxStrcHedger({
        store,
        binance: customConn,
        binanceBinding: BINANCE_BINDING,
        now: () => now,
        sleep: async ms => { now += ms; },
        onHaltNeeded: reason => { halts.push(reason); },
        onAlert: (topic, text) => { alerts.push({ topic, text }); },
      });

      const res = await hedger.unwindShort(pos.id, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal, { preferMaker: true });
      assert.equal(res.ok, false);
      assert.equal(cancelCalled, true, '静置 GTX 挂单回报落库失败时须尽责撤单避免孤儿挂单裸奔');
      assert.ok(halts.length >= 1, '落库失败须触发停机信号');
      assert.ok(alerts.some(a => a.text.includes('【Apyx 数据库写失败】')));

      // 再直接验证 escalateAttention 内部 store.tx 抛错时也不向外抛未捕获异常且仍告警停机
      const haltsBeforeEsc = halts.length;
      const alertsBeforeEsc = alerts.length;
      assert.doesNotThrow(() => {
        (hedger as unknown as { escalateAttention(id: string, reason: string): void }).escalateAttention(pos.id, 'db-throw-escalation');
      });
      assert.ok(halts.length > haltsBeforeEsc, 'escalateAttention 写库失败仍须通知停机');
      assert.ok(alerts.slice(alertsBeforeEsc).some(a => a.text.includes('【Apyx 数据库写失败】')), 'escalateAttention 写库失败须告警数据库写失败');

      // 3) R3 回归 [A-P2-1]：reconcileUnknownHedge 查到非终态 LIMIT_GTX 挂单且写库失败 -> 尽责撤单 + 立即停机告警；runLeg 更新 targetStrcQty 写库失败同样停机告警不裸抛
      let reconcileGtxCancelCalled = false;
      const gtxUnknownHedgeId = 'apx-gtx-reconcile-dbfail';
      const origSaveRec = store.saveHedgeAndAccruePosition;
      const origUpdatePos = store.updatePosition.bind(store);
      const origStoreTx = store.tx;
      store.tx = origTx;
      const posRec: ApyxPositionRecord = {
        ...pos,
        id: 'pos-gtx-reconcile-dbfail',
        status: 'unwinding',
      };
      store.insertPosition(posRec);
      store.insertHedge({
        clientOrderId: gtxUnknownHedgeId,
        binanceAccountKey: TEST_BINANCE_KEY,
        positionId: posRec.id,
        mode: 'live',
        role: 'unwind',
        attempt: 1,
        symbol: 'STRCUSDT',
        side: 'buy',
        positionSide: 'short',
        reduceOnly: true,
        orderType: 'LIMIT_GTX',
        limitPrice: '100.00',
        qty: '5',
        filledQty: '0',
        avgPrice: null,
        feeUsd: 0,
        status: 'unknown',
        remoteId: null,
        sentAt: now - 15_000,
        ackAt: null,
        error: 'gtx timeout',
      });
      store.saveHedgeAndAccruePosition = origSaveRec;
      store.tx = origStoreTx;
      const gtxReconcileConn: VenueConnector = {
        ...base.connector,
        async query(_binding, req) {
          return {
            clientOrderId: req.clientOrderId,
            remoteId: 'gtx-rec-rem-1',
            symbol: req.symbol,
            side: req.side,
            quantity: req.quantity,
            status: 'new',
            terminal: false,
            filledQuantity: '0',
            averagePrice: null,
            updatedAt: now,
          };
        },
        async cancel(_binding, req, opts) {
          if (opts?.remoteId === 'gtx-rec-rem-1') reconcileGtxCancelCalled = true;
          return {
            clientOrderId: req.clientOrderId,
            remoteId: 'gtx-rec-rem-1',
            symbol: req.symbol,
            side: req.side,
            quantity: req.quantity,
            status: 'canceled',
            terminal: true,
            filledQuantity: '0',
            averagePrice: null,
            updatedAt: now,
          };
        },
      };
      const hedgerRec = new ApyxStrcHedger({
        store,
        binance: gtxReconcileConn,
        binanceBinding: BINANCE_BINDING,
        now: () => now,
        sleep: async ms => { now += ms; },
        onHaltNeeded: reason => { halts.push(reason); },
        onAlert: (topic, text) => { alerts.push({ topic, text }); },
      });
      const haltsBeforeRec = halts.length;
      const alertsBeforeRec = alerts.length;
      const recRes = await hedgerRec.recoverUnsettledHedges(new AbortController().signal, posRec.id);
      assert.equal(recRes.settled, 0);
      assert.equal(reconcileGtxCancelCalled, true, 'reconcileUnknownHedge 查到非终态 LIMIT_GTX 写库失败须尽责撤单防盘口裸挂');
      assert.ok(halts.length > haltsBeforeRec, 'reconcileUnknownHedge 落库失败须触发停机');
      assert.ok(alerts.slice(alertsBeforeRec).some(a => a.text.includes('【Apyx 数据库写失败】')));

      // runLeg updatePosition(targetStrcQty) 写库失败 -> 停机告警且返回 ok=false，不裸抛异常
      store.tx = origTx;
      const openPos: ApyxPositionRecord = {
        ...pos,
        id: 'pos-target-upd-dbfail',
        status: 'hedging',
        targetStrcQty: '0',
        hedgedStrcQty: '0',
      };
      store.insertPosition(openPos);
      store.updatePosition = () => { throw new Error('SQLITE_FULL: updatePosition targetStrcQty failed'); };
      const haltsBeforeUpd = halts.length;
      const alertsBeforeUpd = alerts.length;
      const updRes = await hedgerRec.hedgePosition(openPos.id, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal);
      store.updatePosition = origUpdatePos;
      assert.equal(updRes.ok, false, 'updatePosition 写库失败须返回 ok=false 而不是向外抛未捕获异常');
      assert.ok(halts.length > haltsBeforeUpd, 'updatePosition 写库失败须触发停机');
      assert.ok(alerts.slice(alertsBeforeUpd).some(a => a.text.includes('【Apyx 数据库写失败】')));
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
