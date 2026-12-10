import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_WICK_CONFIG, normalizeWickConfig } from '../../src/cex-wick/types.ts';
import {
  buildHistoryPath,
  canOperateWick,
  cexWickHref,
  draftFromConfig,
  filterUniverseEntries,
  hasActiveWickEngine,
  initialSetupForm,
  liveStartConfirmText,
  parseSymbolListText,
  validateDraft,
  validateSetupForm,
} from '../src/cex-wick-form.ts';

test('draftFromConfig 与 validateDraft 与服务端 normalizeWickConfig 1:1 往返对齐', () => {
  const draft = draftFromConfig(DEFAULT_WICK_CONFIG);
  const res = validateDraft(draft);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.deepEqual(normalizeWickConfig(res.config), normalizeWickConfig(DEFAULT_WICK_CONFIG));
  assert.equal(res.config.shadowHedgeDelayMs, 75);
  assert.equal(res.config.venues.gate.makerFeeRate, 0.0002);
  assert.equal(res.config.venues.gate.takerFeeRate, 0.0005);
  assert.equal(res.config.venues.bitget.takerFeeRate, 0.0006);
});

test('validateDraft 拒绝越界参数、负平仓档与逼近撤单倒挂', () => {
  const badShrink = draftFromConfig(DEFAULT_WICK_CONFIG);
  badShrink.shrinkTriggerBps = '75';
  const r1 = validateDraft(badShrink);
  assert.equal(r1.ok, false);
  if (!r1.ok) assert.match(r1.error, /逆向逼近撤单阈值/);

  const badBitget = draftFromConfig(DEFAULT_WICK_CONFIG);
  badBitget.venues.bitget.takerFeeRatePct = '-0.1';
  const r2 = validateDraft(badBitget);
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.match(r2.error, /Bitget Taker 费率/);

  const zeroTierC = draftFromConfig(DEFAULT_WICK_CONFIG);
  zeroTierC.venues.gate.tierCNotionalUsd = '0';
  const r3 = validateDraft(zeroTierC);
  assert.equal(r3.ok, true);

  const zeroTierA = draftFromConfig(DEFAULT_WICK_CONFIG);
  zeroTierA.venues.gate.tierANotionalUsd = '0';
  assert.equal(validateDraft(zeroTierA).ok, false);

  const badHedge = draftFromConfig(DEFAULT_WICK_CONFIG);
  badHedge.hedgeSlip1Bps = '100';
  badHedge.hedgeSlip2Bps = '50';
  assert.equal(validateDraft(badHedge).ok, false);
});

test('validateSetupForm 覆盖 Gate+Bitget 平台复用、仅 Bitget 独立账户与更换确认标识', () => {
  const setupEmpty = {
    stage: 'none',
    managed: false,
    gate: { configured: false, source: null, accountName: null, accountId: null },
    bitget: { configured: false, source: null, accountName: null, accountId: null },
    platformBitgetAvailable: true,
    platformBitgetAccountId: '***8899',
    binanceSource: null,
    binanceAccountId: null,
    binanceAccountMode: null,
    oilBinanceAvailable: true,
    oilBinanceAccountId: '***1234',
    oilBinanceAccountMode: 'portfolio-margin',
    storedFileOnDisk: false,
    confirmToken: null,
    canManage: true,
    manageBlockedReasons: [],
    engineHalted: false,
    error: null,
    updatedAt: null,
  };

  const form = initialSetupForm(setupEmpty);
  form.gateApiKey = 'gate-key-1';
  form.gateApiSecret = 'gate-sec-1';
  const okBoth = validateSetupForm(form, setupEmpty);
  assert.equal(okBoth.ok, true);
  if (okBoth.ok) {
    assert.deepEqual(okBoth.payload, {
      gate: { source: 'dedicated', accountName: 'gate-wick', apiKey: 'gate-key-1', apiSecret: 'gate-sec-1' },
      bitget: { source: 'platform', accountName: 'bitget-wick' },
      binanceSource: 'oil',
    });
  }

  const noneForm = { ...form, gateEnabled: false, bitgetEnabled: false };
  const errNone = validateSetupForm(noneForm, setupEmpty);
  assert.equal(errNone.ok, false);

  const setupExisting = {
    ...setupEmpty,
    stage: 'ready',
    gate: { configured: true, source: 'dedicated', accountName: 'g1', accountId: '***6001' },
    confirmToken: 'cfg-deadbeef12345678',
  };
  const bgOnlyForm = initialSetupForm(setupExisting);
  bgOnlyForm.gateEnabled = false;
  bgOnlyForm.bitgetEnabled = true;
  bgOnlyForm.bitgetSource = 'dedicated';
  bgOnlyForm.bitgetApiKey = 'bg-k';
  bgOnlyForm.bitgetApiSecret = 'bg-s';
  bgOnlyForm.bitgetPassphrase = 'bg-p';
  bgOnlyForm.binanceSource = 'dedicated';
  bgOnlyForm.binanceAccountId = 'bn-sub-2';
  bgOnlyForm.binanceApiKey = 'bn-k';
  bgOnlyForm.binanceApiSecret = 'bn-s';
  const okReplace = validateSetupForm(bgOnlyForm, setupExisting);
  assert.equal(okReplace.ok, true);
  if (okReplace.ok) {
    assert.equal(okReplace.payload.gate, null);
    assert.equal(okReplace.payload.bitget?.source, 'dedicated');
    assert.equal(okReplace.payload.confirm, 'cfg-deadbeef12345678');
  }
});

test('路由、历史查询、选币筛选与实盘确认文案', () => {
  assert.equal(cexWickHref('overview'), '#/cex-wick');
  assert.equal(cexWickHref('history'), '#/cex-wick/history');
  assert.equal(buildHistoryPath({ mode: 'shadow', venue: 'bitget', limit: 30 }), '/api/cex-wick/history?mode=shadow&venue=bitget&limit=30');
  assert.deepEqual(parseSymbolListText('wif, BONKUSDT; wif', '白名单'), ['WIFUSDT', 'BONKUSDT']);

  assert.equal(canOperateWick({ status: 'stopped', thread: { running: true, ready: true, restarting: false, degradedReason: null, loopDelayMs: null } }).ok, true);
  assert.equal(canOperateWick({ status: 'halted' }).ok, false);
  assert.equal(hasActiveWickEngine({ setup: {} }), false);

  const entries = [
    { venue: 'gate', venueKey: 'gate:WIFUSDT', symbol: 'WIFUSDT', baseAsset: 'WIF' },
    { venue: 'bitget', venueKey: 'bitget:BONKUSDT', symbol: 'BONKUSDT', baseAsset: 'BONK' },
  ];
  assert.equal(filterUniverseEntries(entries, 'bitget', '').length, 1);
  assert.equal(filterUniverseEntries(entries, 'all', 'wif')[0].symbol, 'WIFUSDT');

  const confirm = liveStartConfirmText({
    config: DEFAULT_WICK_CONFIG,
    venues: { gate: { configured: true }, bitget: { configured: false } },
    account: { binanceSource: 'oil', binanceAccountIdMasked: '***1234' },
  });
  assert.match(confirm, /Gate/);
  assert.doesNotMatch(confirm, /Bitget/);
});
