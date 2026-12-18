import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_ORDER_BENCH_FORM,
  benchMethodLabel,
  formatSignedBenchMs,
  isFreshBenchMarket,
  orderBenchConfirmText,
  previewProbeOrder,
  validateOrderBenchForm,
} from '../src/varlighter/varlighter-order-bench-form.ts';

const MARKET = {
  symbol: 'NVDA',
  id: 2,
  sizeDecimals: 2,
  priceDecimals: 2,
  minBase: 0.01,
  minQuote: 10,
  bid: 182.1,
  ask: 182.2,
  quoteAgeMs: 1_000,
};

const ENTROPY_VENUE = {
  venue: 'entropy',
  name: 'Entropy',
  hasKey: true,
  venueProblem: null,
  accountMode: 'default',
  accountModeLabel: '手动分账（default）',
  privateWsSubscribed: null,
  entropyWsReady: true,
  markets: [MARKET],
};

const LIGHTER_VENUE = {
  ...ENTROPY_VENUE,
  venue: 'lighter',
  name: 'Lighter 主网',
  accountMode: null,
  accountModeLabel: null,
  privateWsSubscribed: true,
  entropyWsReady: null,
};

test('order-bench 表单校验：far_ioc 保持原请求体，Entropy far_alo_cancel 校验驻留范围与非 Entropy 拒绝', () => {
  const iocRes = validateOrderBenchForm(
    { ...DEFAULT_ORDER_BENCH_FORM, venue: 'entropy', symbol: 'NVDA', probeType: 'far_ioc' },
    ENTROPY_VENUE,
    null,
    false,
  );
  assert.equal(iocRes.ok, true);
  if (iocRes.ok) {
    assert.equal(iocRes.body.probeType, undefined);
    assert.equal(iocRes.body.cancelDelayMs, undefined);
    assert.match(orderBenchConfirmText(ENTROPY_VENUE.name, MARKET, iocRes.body, iocRes.preview), /远价 Buy IOC/);
  }

  const aloRes = validateOrderBenchForm(
    { ...DEFAULT_ORDER_BENCH_FORM, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel', cancelDelayMs: '450', note: '校准' },
    ENTROPY_VENUE,
    null,
    false,
  );
  assert.equal(aloRes.ok, true);
  if (aloRes.ok) {
    assert.equal(aloRes.body.probeType, 'far_alo_cancel');
    assert.equal(aloRes.body.cancelDelayMs, 450);
    const confirm = orderBenchConfirmText(ENTROPY_VENUE.name, MARKET, aloRes.body, aloRes.preview);
    assert.match(confirm, /远价 Buy ALO（Post-Only）挂单/);
    assert.match(confirm, /驻留 450 ms/);
  }

  const badVenue = validateOrderBenchForm(
    { ...DEFAULT_ORDER_BENCH_FORM, venue: 'lighter', symbol: 'NVDA', probeType: 'far_alo_cancel', cancelDelayMs: '300' },
    LIGHTER_VENUE,
    null,
    false,
  );
  assert.equal(badVenue.ok, false);
  if (!badVenue.ok) assert.match(badVenue.error, /仅支持 Entropy/);

  const badDelay = validateOrderBenchForm(
    { ...DEFAULT_ORDER_BENCH_FORM, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel', cancelDelayMs: '50' },
    ENTROPY_VENUE,
    null,
    false,
  );
  assert.equal(badDelay.ok, false);
  if (!badDelay.ok) assert.match(badDelay.error, /100 到 3000/);
});

test('order-bench 格式化辅助：模式短标签与带符号链上延时', () => {
  assert.equal(benchMethodLabel('far_ioc'), '远价 IOC');
  assert.equal(benchMethodLabel('far_alo_cancel'), '远价 ALO 挂撤');
  assert.equal(benchMethodLabel(undefined), '远价 IOC');
  assert.equal(formatSignedBenchMs(214.4), '214 ms');
  assert.equal(formatSignedBenchMs(-18.6), '-19 ms');
  assert.equal(formatSignedBenchMs(null), '—');
});

test('P1-10：order-bench 表单在非 ready 或快照自然老化（extraAgeMs）时 fail-closed 拦截启动', () => {
  const form = { ...DEFAULT_ORDER_BENCH_FORM, venue: 'entropy', symbol: 'NVDA', probeType: 'far_ioc' };

  // 1) liveReady=false（离线/刷新失败/加载中）一律拒绝启动
  const notReady = validateOrderBenchForm(form, ENTROPY_VENUE, null, false, 0, false);
  assert.equal(notReady.ok, false);
  if (!notReady.ok) assert.match(notReady.error, /未就绪或已离线/);

  // 2) 快照停留超过 15s 阈值（quoteAgeMs=1_000 + extraAgeMs=14_500 > 15_000）：preview / freshness / validate 均拦截
  assert.equal(isFreshBenchMarket(MARKET, 14_000), true);
  assert.equal(isFreshBenchMarket(MARKET, 14_001), false);
  assert.equal(isFreshBenchMarket(MARKET, Infinity), false);
  assert.equal(isFreshBenchMarket(MARKET, Number.NaN), false);

  const stalePreview = previewProbeOrder('entropy', MARKET, 300, 14_500);
  assert.equal(stalePreview.ok, false);
  const nanPreview = previewProbeOrder('entropy', MARKET, 300, Number.NaN);
  assert.equal(nanPreview.ok, false);

  const staleValidate = validateOrderBenchForm(form, ENTROPY_VENUE, null, false, 14_500, true);
  assert.equal(staleValidate.ok, false);
  if (!staleValidate.ok) assert.match(staleValidate.error, /报价已过期/);
});
