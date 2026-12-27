import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PREVIEW_EXPIRED_TITLE,
  needsPerLegInputs,
  previewConfirmState,
  previewCountdown,
  summarizeDualLegAccountStrip,
} from '../src/dual-leg/dual-leg-form-shared.ts';

test('P1-3：previewCountdown 1 秒倒计时、<=5s 琥珀告警态与到期后按钮禁用/原号未决豁免', () => {
  const expiresAt = 1_800_000_030_000;
  assert.deepEqual(previewCountdown(expiresAt, 1_800_000_018_200), {
    expired: false,
    remainSec: 12,
    urgent: false,
    text: '剩余 12s',
  });
  assert.deepEqual(previewCountdown(expiresAt, 1_800_000_025_000), {
    expired: false,
    remainSec: 5,
    urgent: true,
    text: '剩余 5s',
  });
  assert.deepEqual(previewCountdown(expiresAt, 1_800_000_029_900), {
    expired: false,
    remainSec: 1,
    urgent: true,
    text: '剩余 1s',
  });
  assert.deepEqual(previewCountdown(expiresAt, expiresAt), {
    expired: true,
    remainSec: 0,
    urgent: true,
    text: '已过期',
  });
  assert.deepEqual(previewCountdown(expiresAt, expiresAt + 3_000), {
    expired: true,
    remainSec: 0,
    urgent: true,
    text: '已过期',
  });

  assert.deepEqual(previewConfirmState({ busy: false, expired: false, unknown: false }), {
    disabled: false,
    title: undefined,
  });
  assert.deepEqual(previewConfirmState({ busy: false, expired: true, unknown: false }), {
    disabled: true,
    title: PREVIEW_EXPIRED_TITLE,
  });
  // 原号未决重核态（unknown）下，即使预览已过有效期仍须允许点击原按钮核对原请求编号
  assert.deepEqual(previewConfirmState({ busy: false, expired: true, unknown: true }), {
    disabled: false,
    title: undefined,
  });
  assert.deepEqual(previewConfirmState({ busy: true, expired: false, unknown: false }), {
    disabled: true,
    title: undefined,
  });
});

test('P2-4：needsPerLegInputs 在按数量平仓或任一腿本地追价时启用 .per-leg 四列布局', () => {
  assert.equal(needsPerLegInputs({ hasQuantity: false, leadOrderType: 'market', hedgeOrderType: 'market' }), false);
  assert.equal(needsPerLegInputs({ hasQuantity: false, leadOrderType: 'chase', hedgeOrderType: 'market' }), false);
  assert.equal(needsPerLegInputs({ hasQuantity: true, leadOrderType: 'market', hedgeOrderType: 'market' }), true);
  assert.equal(needsPerLegInputs({ hasQuantity: false, leadOrderType: 'local-chase', hedgeOrderType: 'market' }), true);
  assert.equal(needsPerLegInputs({ hasQuantity: false, leadOrderType: 'market', hedgeOrderType: 'local-chase' }), true);
});

test('P2-4：summarizeDualLegAccountStrip 只读现有字段，缺省字段诚实展示 —', () => {
  const modes = { standard: '普通 U 本位', unified: '统一账户' };
  const hynixLike = summarizeDualLegAccountStrip({
    accounts: [
      { venue: 'binance', accountMode: 'standard', accountId: '***1234' },
      { venue: 'bybit', accountMode: 'unified', accountId: '***5678' },
    ],
    positionAccounts: [
      { venue: 'binance', openOrders: 1 },
      { venue: 'bybit', openOrders: 2 },
    ],
    accountModeLabels: modes,
  });
  assert.equal(hynixLike.accountsText, 'Binance（普通 U 本位） · Bybit（统一账户）');
  assert.equal(hynixLike.marginEquityText, '—');
  assert.deepEqual(hynixLike.unrealizedPnl, { text: '—', tone: null });
  assert.deepEqual(hynixLike.fundingPnl, { text: '—', tone: null });
  assert.equal(hynixLike.openOrdersText, '3 笔');

  const oilWithPnl = summarizeDualLegAccountStrip({
    accounts: [{ venue: 'binance', accountMode: 'standard', accountId: '***1234' }],
    positionAccounts: [{ venue: 'binance', openOrders: 0, availableMargin: '4200.5', equity: '6500' }],
    pnl: { unrealizedPnl: '128.345', fundingPnl: '-12.5' },
    accountModeLabels: modes,
  });
  assert.equal(oilWithPnl.marginEquityText, 'Binance 4,200.50 / 6,500.00 USDT');
  assert.deepEqual(oilWithPnl.unrealizedPnl, { text: '+128.345 USDT', tone: 'positive' });
  assert.deepEqual(oilWithPnl.fundingPnl, { text: '-12.50 USDT', tone: 'negative' });
  assert.equal(oilWithPnl.openOrdersText, '0 笔');

  const empty = summarizeDualLegAccountStrip({
    accounts: [],
    positionAccounts: [],
    accountModeLabels: modes,
  });
  assert.equal(empty.accountsText, '未配置');
  assert.equal(empty.marginEquityText, '—');
  assert.equal(empty.openOrdersText, '—');
});
