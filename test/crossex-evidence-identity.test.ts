import assert from 'node:assert/strict';
import { test } from 'node:test';
import { candidateAliases, classify, orderUid, type EvidenceRow } from '../src/crossex/client.ts';
import { sameOrderContract } from '../src/crossex/order-contract.ts';
import {
  isGenericBalanceHedgeText, isGenericFirstOfBatch, isGenericHedgeText,
  isGenericReduceText, isGenericRollbackText, koruBalanceKind, koruFokBatch,
} from '../src/crossex/order-identity.ts';
import {
  iocBatch, isGenericChildOrder, isGenericFirstText, isGenericLimitIoc, isJobFok, makerBatch,
  type EvidenceWatch, type Intent,
} from '../src/crossex/types.ts';

const batch = '12345678-1234-1234-1234-123456789abc';
const suffix = '123456789abcdef0';
const ioc = `cx-i-${batch}-${suffix}`;
const rollback = `cx-br-${batch}-${suffix}`;
const manual = 'cx-br-' + batch;
const first = 'cx-m-' + batch;
const intent = (text: string): Intent => ({
  text, venue: 'GATE', symbol: 'GATE_FUTURE_BTC_USDT', side: 'BUY',
  price: '100', qty: '2', tif: 'IOC', reduceOnly: true,
});

test('CrossEx 自动回退与手动平衡共用只减准入，但都不是可缩量的对冲原号', () => {
  assert.ok(isGenericFirstOfBatch(first, batch));
  assert.equal(isGenericFirstOfBatch(first, batch + '0'), false);
  assert.ok(isGenericHedgeText(ioc, batch));
  assert.equal(isGenericHedgeText(ioc, batch + '0'), false);
  assert.ok(isGenericReduceText(manual));
  assert.ok(isGenericReduceText(rollback));
  assert.equal(isGenericReduceText(rollback + '0'), false);
  assert.equal(isGenericHedgeText(manual), false);
  assert.equal(isGenericHedgeText(rollback), false);
  assert.equal(isGenericRollbackText(manual), false);
  assert.ok(isGenericRollbackText(rollback, batch));
  assert.ok(isGenericBalanceHedgeText('cx-bh-' + batch));
  assert.equal(isGenericBalanceHedgeText('cx-bh-' + batch + '-' + suffix), false);
});

test('KORU 旧 FOK 原号必须带完整批号，旧平衡单保留方向，省略合约仅兼容旧场所', () => {
  assert.equal(koruFokBatch('koru-f-' + batch), batch);
  assert.equal(koruFokBatch('koru-f-legacy'), undefined);
  assert.equal(koruFokBatch('cx-f-' + batch), undefined);
  assert.equal(koruBalanceKind('koru-br-legacy'), 'reduce');
  assert.equal(koruBalanceKind('koru-bh-legacy'), 'hedge');
  assert.equal(koruBalanceKind(manual), undefined);
  const legacy = { venue: 'GATE' } as const;
  assert.ok(sameOrderContract(legacy, { ...legacy, symbol: 'GATE_FUTURE_KORU_USDT' }));
  assert.equal(sameOrderContract(legacy, intent(first)), false);
  assert.throws(() => sameOrderContract({ venue: 'BYBIT' }, { venue: 'BYBIT' }), /缺少合约代码/);
});

test('CrossEx 原号区分手动平衡与同批只减，旧对冲前缀不能代替完整 IOC 身份', () => {
  for (const text of [ioc, rollback, 'cx-h-' + batch + '-legacy']) {
    assert.ok(isGenericChildOrder(text, batch));
    assert.equal(isGenericChildOrder(text, batch.slice(0, -1)), false);
  }
  for (const text of [manual, rollback.slice(0, -1), rollback + '1', 'cx-bh-' + batch, 'koru-i-' + batch + '-' + suffix]) {
    assert.equal(isGenericChildOrder(text), false);
  }
  assert.ok(isGenericChildOrder('cx-i-legacy'));
  assert.equal(isGenericLimitIoc(intent('cx-i-legacy')), false);
  assert.equal(isGenericLimitIoc(intent(rollback)), false);
  assert.ok(isGenericLimitIoc(intent(ioc)));
  assert.ok(isGenericLimitIoc({ ...intent(ioc), orderType: 'LIMIT' }));
  assert.equal(isGenericLimitIoc({ ...intent(ioc), orderType: 'MARKET', price: '' }), false);
});

test('CrossEx 不完整挂单号保留核对范围，禁止降为 FOK，旧双 FOK 仍可缺时效', () => {
  for (const prefix of ['cx', 'koru']) {
    assert.deepEqual(makerBatch(`${prefix}-r-${batch}`, 'RPI'), { mode: 'rpi', id: batch, prefix });
    assert.equal(makerBatch(`${prefix}-r-${batch}`, 'POC'), undefined);
    assert.equal(iocBatch(`${prefix}-i-${batch}-${suffix}`), batch);
    for (const kind of ['m', 'r', 'i']) {
      const text = `${prefix}-${kind}-bad`;
      assert.equal(isJobFok(undefined, { text }), false);
      assert.equal(makerBatch(text, 'POC'), undefined);
    }
  }
  assert.ok(isGenericFirstText('cx-m-bad'));
  assert.ok(isJobFok(undefined, { text: 'legacy' }));
  assert.equal(isJobFok('maker', { text: 'legacy' }), false);
  assert.equal(isJobFok('fok', { text: 'cx-reb-unknown' }), false);
  assert.equal(isJobFok('fok', { text: 'legacy', orderType: 'MARKET' }), false);
});

test('CrossEx 原号定向历史要求通用批次 UID，手动平衡与 KORU 保留各自的来源约束', () => {
  for (const text of [first, ioc, rollback, 'cx-f-old', 'cx-h-old']) {
    assert.equal(orderUid({}, '123', intent(text), 'history'), 'invalid');
    assert.equal(orderUid({ user_id: ' ' }, '123', intent(text)), 'invalid');
    assert.equal(orderUid({ user_id: '124' }, '123', intent(text)), 'other');
    assert.equal(orderUid({}, '123', intent(text)), 'ok');
  }
  for (const text of [manual, 'koru-m-' + batch, 'unknown']) {
    assert.equal(orderUid({}, '123', intent(text), 'history'), 'ok');
    assert.equal(orderUid({}, '123', intent(text), 'detail'), 'invalid');
  }
});

test('CrossEx 非定向同号要区分其他合约与身份不明。原客户号和定向查单始终保留冲突', () => {
  const other = { symbol: 'GATE_FUTURE_ETH_USDT', exchange_type: 'GATE' };
  for (const text of [first, ioc, rollback]) {
    const watch: EvidenceWatch = { uid: '123', intent: intent(text), orderId: '77', record() {} };
    const lines = (fields: EvidenceRow['row']) => [{ row: { order_id: '77', user_id: '123', ...fields }, trade: false }];
    assert.deepEqual(classify(watch, lines(other)).seen, []);
    assert.deepEqual(candidateAliases({ ...watch, orderId: null }, lines(other)), []);
    for (const key of ['text', 'client_order_id']) {
      assert.ok(classify(watch, lines({ ...other, [key]: text })).seen[0]?.identityConflict);
    }
    assert.ok(classify(watch, lines(other), 'detail').seen[0]?.identityConflict);
    for (const ambiguous of [{ symbol: '?' }, { ...other, exchange_type: 'BINANCE' }, { ...other, business_type: 'SPOT' }]) {
      assert.equal(classify(watch, lines(ambiguous)).conflict, text === first);
    }
  }
});
