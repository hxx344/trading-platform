import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { APYX_CONTRACTS } from '../src/apyx/contracts.ts';
import { ApyxExecStore } from '../src/apyx/exec-store.ts';

const vault = '0x' + '55'.repeat(20);
const account = 'binance:mainnet:account-a:standard';
const hash = (id: number) => '0x' + id.toString(16).padStart(64, '0');
const logIndex = 4;

function fillArgs(orderHash: string, id: number, dollars = 2) {
  return {
    orderHash, txHash: hash(id), logIndex, makingAmountRaw: String(BigInt(dollars) * 10n ** 6n),
    takingAmountRaw: String(BigInt(dollars) * 10n ** 18n), feeAmountRaw: String(dollars * 1000),
    blockNumber: id + 100, blockHash: hash(id + 100), confirmations: 2, updatedAt: 1000 + id,
  };
}

function ledger(t: TestContext) {
  const store = new ApyxExecStore(':memory:');
  t.after(() => store.close());
  function addOrder(id: number, binanceAccountKey: string | null = account) {
    const orderHash = hash(id + 1000);
    store.insertKyberOrder({
      orderHash, binanceAccountKey, mode: 'live', walletMode: 'vault', vaultAddress: vault, operatorAddress: null,
      baseAsset: 'apxUSD', side: 'buy', tierIndex: id, positionId: null, owner: vault,
      makerAsset: APYX_CONTRACTS.usdc, takerAsset: APYX_CONTRACTS.apxUsd, makingAmountRaw: '100000000',
      takingAmountRaw: String(100n * 10n ** 18n), filledMakingRaw: '0', filledTakingRaw: '0', accountedTakingRaw: '0',
      feeBps: 10, feeConfig: '0', salt: String(id), predicateHex: '0x', orderJson: '{}', limitPriceUsd: 1,
      anchorCrAtCreate: 1, entryVaultRate: null, discountPct: null, expiredAt: 10_000,
      protocolNonce: '0', status: 'open', createdAt: 1000, updatedAt: 1000, cancelRequestedAt: null, error: null,
    });
    return orderHash;
  }
  function add(orderHash: string, id: number, dollars: number, positionId?: string) {
    return store.accumulateKyberDustAndMaybeOpenPosition({
      ...fillArgs(orderHash, id, dollars), openPosition: positionId ? { positionId, provisional: true, hedgeRatio: 1 } : undefined,
    })!;
  }
  const fill = (id: number) => store.getKyberFillEvent(hash(id), logIndex)!;
  const promote = (id: number) => assert.ok(store.promoteKyberProvisionalFill(hash(id), logIndex, 2000));
  const revert = (id: number) => assert.ok(store.revertKyberProvisionalReorg({ txHash: hash(id), logIndex, reason: 'reorg', updatedAt: 2000 }));
  return { store, addOrder, add, fill, promote, revert };
}

test('Kyber 合仓按入账顺序归集当前桶的已最终及待确认碎单，最后一笔确认后才晋升整仓', t => {
  const { store, addOrder, add, fill, promote } = ledger(t);
  const a = addOrder(1), b = addOrder(2);
  add(a, 90, 2);
  add(a, 91, 4);
  store.clearKyberDust('apxUSD', vault, 1100);
  add(b, 10, 2);
  promote(10);
  promote(91);
  add(a, 8, 3);
  const { position: pos, dust } = add(b, 6, 4, 'merged');
  assert.ok(pos);
  assert.equal(pos.apxQtyRaw, String(9n * 10n ** 18n));
  assert.equal(pos.entryUsdcRaw, '9000000');
  assert.equal(dust.accumulatedUsdcRaw, '0');
  assert.deepEqual([90, 91, 10, 8, 6].map(id => fill(id).positionId), [null, null, pos.id, pos.id, pos.id]);
  assert.deepEqual([10, 8, 6].map(id => fill(id).state), ['finalized', 'dust_accumulated', 'provisional_hedging']);

  store.updatePosition({ ...pos, status: 'provisional_hedged' });
  promote(6);
  assert.equal(store.getPosition(pos.id)?.status, 'provisional_hedged');
  assert.equal(store.positionFillState(pos), 'pending');
  assert.equal(store.hasProvisionalBuyFill(pos), true);
  assert.equal(store.hasActiveProvisionalOrderForPosition(pos.id), true);
  assert.equal(store.hasProvisionalReorgUnwind(pos), false);
  promote(8);
  assert.equal(store.getPosition(pos.id)?.status, 'hedged');
  assert.equal(store.positionFillState(pos), 'verified');
  assert.equal(store.hasProvisionalBuyFill(pos), false);
  assert.equal(store.hasActiveProvisionalOrderForPosition(pos.id), false);

  store.insertCowOrder({
    orderUid: 'sell', mode: 'live', walletMode: 'vault', vaultAddress: vault, owner: vault, binanceAccountKey: account,
    positionId: pos.id, side: 'sell_apx', tierIndex: null, sellToken: APYX_CONTRACTS.apxUsd, buyToken: APYX_CONTRACTS.usdc,
    sellAmountRaw: pos.apxQtyRaw, buyAmountRaw: pos.entryUsdcRaw, executedSellRaw: '0', executedBuyRaw: '0',
    accountedApxRaw: '0', limitPriceUsd: 1, anchorCrAtCreate: 1, discountPct: null, validTo: 6000,
    status: 'open', createdAt: 2000, updatedAt: 2000, cancelRequestedAt: null, error: null,
  });
  assert.ok(store.claimProvisionalSellFill({ orderUid: 'sell', executedSellRaw: pos.apxQtyRaw,
    executedBuyRaw: pos.entryUsdcRaw, blockNumber: 200, blockHash: hash(200), updatedAt: 2100 }));
  assert.equal(store.positionFillState(pos), 'pending');
  assert.equal(store.hasVerifiedBuyWithProvisionalSell(pos), true);
  assert.equal(store.hasActiveProvisionalOrderForPosition(pos.id), true);
});

for (const first of ['finalized', 'reorg_reverted'] as const) {
  test(`Kyber 合仓首笔 ${first}，整仓撤回必须等到每一笔均已重组`, t => {
    const { store, addOrder, add, promote, revert } = ledger(t);
    const order = addOrder(1);
    add(order, 10, 2);
    const pos = add(order, 11, 4, 'batch').position!;
    if (first === 'finalized') promote(10);
    else revert(10);
    assert.equal(store.hasProvisionalReorgUnwind(pos), false);
    assert.equal(store.hasActiveProvisionalOrderForPosition(pos.id), true);
    assert.equal(store.hasProvisionalBuyFill(pos), first === 'finalized');
    revert(11);
    assert.equal(store.positionFillState(pos), 'missing');
    assert.equal(store.hasProvisionalBuyFill(pos), false);
    assert.equal(store.hasActiveProvisionalOrderForPosition(pos.id), false);
    assert.equal(store.hasProvisionalReorgUnwind(pos), first === 'reorg_reverted');
  });
}

for (const foreign of ['binance:mainnet:account-b:standard', null]) {
  test(`Kyber 桶内有${foreign ? '其他' : '未绑定'}账户的碎单时保留余额，旧笔重组不影响新桶`, t => {
    const { store, addOrder, add, fill, revert } = ledger(t);
    const a = addOrder(1), b = addOrder(2, foreign);
    add(a, 90, 2);
    store.clearKyberDust('apxUSD', vault, 1200);
    add(b, 10, 2);
    const blocked = add(a, 11, 4, 'blocked');
    assert.equal(blocked.position, null);
    assert.equal(blocked.dust.accumulatedUsdcRaw, '6000000');
    assert.deepEqual([90, 10, 11].map(id => fill(id).positionId), [null, null, null]);
    revert(90);
    assert.equal(store.getKyberDust('apxUSD', vault)?.accumulatedUsdcRaw, '6000000');
    revert(10);
    const remaining = store.getKyberDust('apxUSD', vault)!;
    assert.deepEqual([remaining.accumulatedQtyRaw, remaining.accumulatedUsdcRaw, remaining.accumulatedFeeRaw],
      [String(4n * 10n ** 18n), '4000000', '4000']);
    const pos = add(a, 12, 2, 'next').position!;
    assert.equal(pos.entryUsdcRaw, '6000000');
    assert.deepEqual([90, 10, 11, 12].map(id => fill(id).positionId), [null, null, pos.id, pos.id]);
  });
}

for (const column of ['accumulated_usdc_raw', 'accumulated_qty_raw'] as const) {
  test(`Kyber 旧桶 ${column} 和成交不符时保留碎单原账`, t => {
    const { store, addOrder, add, fill } = ledger(t);
    const order = addOrder(1);
    add(order, 10, 2);
    store.db.prepare(`UPDATE apyx_kyber_dust_buffer SET ${column} = ?`).run('1');
    const { position, dust } = add(order, 11, 4, 'blocked');
    assert.equal(position, null);
    assert.equal(dust.accumulatedUsdcRaw, column === 'accumulated_usdc_raw' ? '4000001' : '6000000');
    assert.equal(dust.accumulatedQtyRaw, String(column === 'accumulated_qty_raw' ? 4n * 10n ** 18n + 1n : 6n * 10n ** 18n));
    assert.deepEqual([10, 11].map(id => fill(id).positionId), [null, null]);
  });
}

test('Kyber 旧合仓关联缺失或串账户时，单笔最终成交无法授权整仓', t => {
  const { store, addOrder, add, promote } = ledger(t);
  const a = addOrder(1), b = addOrder(2);
  add(a, 10, 2);
  const pos = add(b, 11, 4, 'legacy').position!;
  store.db.prepare('UPDATE apyx_kyber_fill_events SET position_id = NULL WHERE tx_hash = ?').run(hash(10));
  assert.equal(store.hasProvisionalBuyFill(pos), false);
  promote(11);
  assert.equal(store.positionFillState(pos), 'missing');
  assert.equal(store.getPosition(pos.id)?.status, 'provisional_hedging');
  promote(10);
  store.db.prepare('UPDATE apyx_kyber_fill_events SET position_id = ? WHERE tx_hash = ?').run(pos.id, hash(10));
  assert.equal(store.positionFillState(pos), 'verified');
  store.updatePosition({ ...pos, entryUsdcRaw: String(BigInt(pos.entryUsdcRaw) + 1n) });
  assert.equal(store.positionFillState(store.getPosition(pos.id)!), 'missing');
  store.updatePosition({ ...pos, apxQtyRaw: String(BigInt(pos.apxQtyRaw) + 1n) });
  assert.equal(store.positionFillState(store.getPosition(pos.id)!), 'missing');
  store.updatePosition(pos);
  store.db.prepare('UPDATE apyx_kyber_orders SET binance_account_key = ? WHERE order_hash = ?').run('other', a);
  assert.equal(store.positionFillState(pos), 'missing');
  assert.equal(store.hasProvisionalReorgUnwind(pos), false);
});

test('Kyber 单笔成交重入规范块后更新成交主键及持仓来源，复读不再开仓', t => {
  const { store, addOrder } = ledger(t);
  const args = fillArgs(addOrder(1), 10);
  const params = { ...args, hedgeRatio: 1, provisional: true, positionId: 'single' };
  const pos = store.claimKyberFillAndOpenPosition(params)!.position;
  const canonical = { blockNumber: 120, blockHash: hash(120), logIndex: 9 };
  assert.ok(store.promoteKyberProvisionalFill(args.txHash, args.logIndex, 2000, canonical));
  assert.equal(store.getKyberFillEvent(args.txHash, args.logIndex), null);
  const fill = store.getKyberFillEvent(args.txHash, canonical.logIndex)!;
  assert.deepEqual([fill.blockNumber, fill.blockHash, fill.state, fill.positionId], [120, hash(120), 'finalized', pos.id]);
  const after = store.getPosition(pos.id)!;
  assert.deepEqual([after.sourceFillTxHash, after.sourceFillLogIndex, after.status], [args.txHash, 9, 'hedging']);
  assert.equal(store.positionFillState(after), 'verified');
  assert.equal(store.claimKyberFillAndOpenPosition({ ...params, ...canonical, positionId: 'duplicate' }), null);
  assert.equal(store.getKyberOrder(args.orderHash)?.filledMakingRaw, args.makingAmountRaw);
});
