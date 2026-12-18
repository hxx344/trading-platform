import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_WICK_CONFIG, normalizeWickConfig } from '../../src/cex-wick/types.ts';
import { insecurePage } from '../src/page-transport.ts';
import { parseRoute } from '../src/route-parse.ts';
import {
  buildHistoryPath,
  buildRecordingSamplePath,
  canOperateWick,
  canStartLive,
  cexWickHref,
  draftFromConfig,
  filterUniverseEntries,
  hasActiveWickEngine,
  initialSetupForm,
  liveStartConfirmText,
  parseRecordingSample,
  parseSymbolListText,
  validateDraft,
  validateSetupForm,
  venueHealthLabel,
  venueHealthTone,
} from '../src/cex-wick/cex-wick-form.ts';

test('录制最近样本按表校验场所和合约，逐笔及盘口缺任一条件都不能提交', () => {
  for (const table of ['books', 'trades']) {
    for (const [venue, symbol] of [['all', ''], ['all', 'WIFUSDT'], ['gate', '  '], ['bitget', ''], ['unknown', 'WIFUSDT']]) {
      assert.equal(buildRecordingSamplePath({ table, venue, symbol }).ok, false);
    }
    for (const venue of ['gate', 'bitget', 'binance']) {
      const result = buildRecordingSamplePath({ table, venue, symbol: ' 1000pepeUsdt ' });
      if (table === 'trades' && venue === 'binance') assert.equal(result.ok, false);
      else assert.deepEqual(result, {
        ok: true,
        path: `/api/cex-wick/recording/export?table=${table}&latest=1&limit=50&venue=${venue}&symbol=1000PEPEUSDT`,
      });
    }
  }
});

test('录制样本拒绝回滚服务器给出的正序页，包括没有下一页的短结果', () => {
  const page = { table: 'events', items: [{ id: 1 }, { id: 2 }], nextAfter: null, hasMore: false };
  assert.throws(() => parseRecordingSample(page, 'events'), /刷新页面/);
  const sample = { ...page, latest: true, items: page.items.slice().reverse() };
  assert.throws(() => parseRecordingSample({ ...sample, nextAfter: '2' }, 'events'), /刷新页面/);
  assert.throws(() => parseRecordingSample(sample, 'scans'), /格式异常/);
  assert.equal(parseRecordingSample(sample, 'events'), sample);
});

test('录制事件与扫描可按场所或合约独立筛选，只允许接针场所和 1–24 位字母数字', () => {
  for (const table of ['events', 'scans']) {
    const base = `/api/cex-wick/recording/export?table=${table}&latest=1&limit=50`;
    for (const [venue, symbol, suffix] of [
      ['all', ' ', ''], ['all', ' x ', '&symbol=X'], ['gate', '', '&venue=gate'],
      ['bitget', 'a'.repeat(24), '&venue=bitget&symbol=' + 'A'.repeat(24)],
    ]) {
      assert.deepEqual(buildRecordingSamplePath({ table, venue, symbol }), { ok: true, path: base + suffix });
    }
    assert.equal(buildRecordingSamplePath({ table, venue: 'binance', symbol: 'WIFUSDT' }).ok, false);
    for (const symbol of ['x'.repeat(25), 'WIF.USDT', 'WIF_USDT', 'WIF-USDT', 'WIF USDT']) {
      assert.equal(buildRecordingSamplePath({ table, venue: 'gate', symbol }).ok, false);
    }
  }
});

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

test('validateDraft 与 validateSetupForm 拒绝新增档位参数越界与缺失 Binance 独立凭据', () => {
  const badTrades = draftFromConfig(DEFAULT_WICK_CONFIG);
  badTrades.venues.gate.minTrades24h = '-5';
  assert.equal(validateDraft(badTrades).ok, false);

  const badSlip = draftFromConfig(DEFAULT_WICK_CONFIG);
  badSlip.venues.bitget.tierAMaxSlip5kBps = '0';
  assert.equal(validateDraft(badSlip).ok, false);

  const badDelay = draftFromConfig(DEFAULT_WICK_CONFIG);
  badDelay.shadowHedgeDelayMs = '-1';
  assert.equal(validateDraft(badDelay).ok, false);

  const empty = initialSetupForm({
    stage: 'none',
    managed: false,
    gate: { configured: false, source: null, accountName: null, accountId: null },
    bitget: { configured: false, source: null, accountName: null, accountId: null },
    platformBitgetAvailable: false,
    platformBitgetAccountId: null,
    binanceSource: null,
    binanceAccountId: null,
    binanceAccountMode: null,
    oilBinanceAvailable: false,
    oilBinanceAccountId: null,
    oilBinanceAccountMode: null,
    storedFileOnDisk: false,
    confirmToken: null,
    canManage: true,
    manageBlockedReasons: [],
    engineHalted: false,
    error: null,
    updatedAt: null,
  });
  empty.gateEnabled = true;
  empty.gateApiKey = 'gk';
  empty.gateApiSecret = 'gs';
  empty.binanceSource = 'dedicated';
  empty.binanceAccountId = '';
  const missBn = validateSetupForm(empty, { ...empty, confirmToken: null, storedFileOnDisk: false, gate: { configured: false, source: null, accountName: null, accountId: null }, bitget: { configured: false, source: null, accountName: null, accountId: null }, stage: 'none', managed: false, platformBitgetAvailable: false, platformBitgetAccountId: null, binanceSource: null, binanceAccountId: null, binanceAccountMode: null, oilBinanceAvailable: false, oilBinanceAccountId: null, oilBinanceAccountMode: null, canManage: true, manageBlockedReasons: [], engineHalted: false, error: null, updatedAt: null });
  assert.equal(missBn.ok, false);
  assert.equal(insecurePage({ protocol: 'http:', hostname: '192.168.1.50' }), true);
  assert.equal(insecurePage({ protocol: 'http:', hostname: '127.0.0.1' }), false);
});

test('免 API 观察模式与模拟盘的场馆健康态及实盘启动门禁', () => {
  const baseVenue = {
    venue: 'gate',
    configured: true,
    enabled: true,
    liveReady: false,
    wsOutageGuarded: false,
    marginGuarded: false,
    pausedReason: null,
    streamHealthy: true,
    publicFeedHealth: { connected: true },
    privateStreamHealth: { connected: false },
  };
  assert.equal(venueHealthTone(baseVenue, 'shadow', 'stopped'), 'muted');
  assert.equal(venueHealthLabel(baseVenue, 'shadow', 'stopped'), '观察待启动');
  assert.equal(venueHealthTone(baseVenue, 'shadow', 'shadow'), 'ok');
  assert.equal(venueHealthLabel(baseVenue, 'shadow', 'shadow'), '公开行情正常');
  assert.equal(
    venueHealthTone({ ...baseVenue, publicFeedHealth: { connected: false } }, 'shadow', 'shadow'),
    'warn',
  );
  assert.equal(
    venueHealthLabel({ ...baseVenue, publicFeedHealth: { connected: false } }, 'shadow', 'shadow'),
    '公开流重连中',
  );
  assert.equal(
    venueHealthLabel({ ...baseVenue, publicFeedHealth: { connected: false, subscribedCount: 0 } }, 'shadow', 'shadow'),
    '无候选标的',
  );
  assert.equal(
    venueHealthTone({ ...baseVenue, publicFeedHealth: { connected: false, subscribedCount: 0 } }, 'shadow', 'shadow', '合约名无效'),
    'err',
  );
  assert.equal(
    venueHealthLabel({ ...baseVenue, publicFeedHealth: { connected: false, subscribedCount: 0 } }, 'shadow', 'shadow', '合约名无效'),
    '选币异常',
  );
  // stopped 与 enabled: false 优先级高于 venueError
  assert.equal(
    venueHealthTone({ ...baseVenue, publicFeedHealth: { connected: false, subscribedCount: 0 } }, 'shadow', 'stopped', '合约名无效'),
    'muted',
  );
  assert.equal(
    venueHealthLabel({ ...baseVenue, publicFeedHealth: { connected: false, subscribedCount: 0 } }, 'shadow', 'stopped', '合约名无效'),
    '观察待启动',
  );
  assert.equal(
    venueHealthTone({ ...baseVenue, enabled: false, publicFeedHealth: { connected: false, subscribedCount: 0 } }, 'shadow', 'shadow', '合约名无效'),
    'muted',
  );
  assert.equal(
    venueHealthLabel({ ...baseVenue, enabled: false, publicFeedHealth: { connected: false, subscribedCount: 0 } }, 'shadow', 'shadow', '合约名无效'),
    '已开关关闭',
  );

  assert.deepEqual(parseRoute('#/cex-wick'), { page: 'cex-wick', tab: 'overview' });
  assert.deepEqual(parseRoute('#/cex-wick/'), { page: 'cex-wick', tab: 'overview' });
  assert.deepEqual(parseRoute('#/cex-wick/settings'), { page: 'cex-wick', tab: 'settings' });
  assert.deepEqual(parseRoute('#/cex-wick/unknown'), { page: 'overview' });

  const liveVenue = { ...baseVenue, liveReady: true };
  assert.equal(venueHealthTone(liveVenue, 'shadow', 'shadow'), 'ok');
  assert.equal(venueHealthTone(liveVenue, 'live', 'running'), 'warn');
  assert.equal(venueHealthLabel(liveVenue, 'live', 'running'), '私有推流未连接');
  assert.equal(
    venueHealthTone({ ...liveVenue, streamHealthy: true, privateStreamHealth: { connected: true }, publicFeedHealth: { connected: false, subscribedCount: 0 } }, 'live', 'running'),
    'warn',
  );
  assert.equal(
    venueHealthLabel({ ...liveVenue, streamHealthy: true, privateStreamHealth: { connected: true }, publicFeedHealth: { connected: false, subscribedCount: 0 } }, 'live', 'running'),
    '无候选标的',
  );
  assert.equal(venueHealthTone({ ...liveVenue, privateStreamHealth: { connected: true } }, 'live', 'running'), 'ok');

  assert.equal(canStartLive({ observeOnly: true, setup: { liveReady: false } }), false);
  assert.equal(canStartLive({ observeOnly: false, setup: { liveReady: false } }), false);
  assert.equal(canStartLive({ observeOnly: false, setup: { liveReady: true } }), true);
});
