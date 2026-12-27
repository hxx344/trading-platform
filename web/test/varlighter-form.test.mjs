// DEX 价差页（原 Var/Lighter 价差页）不依赖 DOM 的部分（web/src/varlighter/varlighter-form.ts）：表单到请求、组合与手动配对、总览排序与信号、实盘表单。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readSymbolParams, readGlobalParams, DEFAULT_SYMBOL, DEFAULT_GLOBAL } from '../../src/varlighter/strategy.ts';
import { readRecordSettings } from '../../src/varlighter/recorder.ts';
import { pairKey, parsePairKey } from '../../src/varlighter/model.ts';
import { readCustomPair } from '../../src/varlighter/engine.ts';
import { DEFAULT_LIVE_EXEC, DEFAULT_LIVE_SETTINGS, LIVE_EXEC_RANGES as SERVER_EXEC_RANGES, LIVE_LIMIT_RANGES as SERVER_LIMIT_RANGES, readLiveExecSettings, readLiveSettings } from '../../src/varlighter/live.ts';
import {
  EMPTY_PAIR_FORM, bps, bytesPerDay, COMBO_OPTIONS, comboLabel, customPairKey, customPairRequest, directionLabel, directionShort, globalBaseFields, globalFields, globalForm, globalRequest,
  parseState, directionSides, entryProgress, isLegacyUnlinked, isVarPair, overviewRowMatchesEnabled, pairLabel, pairModeBody, pairModeConfirmOptions, pairStrategyMode, partitionLivePairs, rebateAudit,
  settingsBody, signal, sortRows, toggleConfirmed, usd, varLighterHref, VARLIGHTER_TABS, reasonLabel, formatRatePct, liveExecFields, liveExecForm,
  parseLiveExec, tradeTelemetrySummary, RECORD_VENUE_OPTIONS, RECORD_SYMBOLS_MAX, recordCandidates, recordSymbolInput, recordSymbolLegs, recordingStatus, recordingToggleBody, baselineMissing,
  breakdownRows, buildLiveResumePayload, canManualClosePosition, firstLegMissRate, firstLegMissed, firstLegSent, followServerForm, gateNote, groupLivePositions, hasLiveKeyForVenue, liveCandidateStatus, liveLimitsForm, liveOutcomes,
  liveSwitchForm, msText, netCloseBody, orderTelemetryStats, outcomeCounts, outcomeText, parseLiveLimits, positionMarkCells, quantile, rangeFieldErrors, sameLiveForm, summarizeLivePositionMetric, tradedPositions, untradedPositions,
  BRAKE_EXEC_KEYS, CORE_EXEC_KEYS, LIVE_EXEC_FIELDS, LIVE_EXEC_RANGES, LIVE_LIMIT_FIELDS, LIVE_LIMIT_RANGES,
  refRecordingConnection, formatDbBytes,
  ACCOUNTS_VIEW_PATH, accountHealthBadge, duplicateAccountNote, equityChartPoints, formatCurrencyAmount, parseAccountsView, signedCurrencyAmount, summaryCoverage, venueEquityEmpty, venuePnlChart,
  OVERVIEW_PAGE_SIZE, isPinnedOverviewRow, paginateOverviewRows,
} from '../src/varlighter/varlighter-form.ts';
import { computeProbeOrder, readOrderBenchRequest } from '../../src/varlighter/order-bench.ts';
import {
  DEFAULT_ORDER_BENCH_FORM, benchClassificationBadge, benchStatusBadge, defaultBenchSymbol, entropyAccountModeBadge, entropyAccountModeShort,
  formatBenchMs, formatBenchStats, orderBenchConfirmText, orderBenchRunConfirmed, parseOrderBenchView, previewProbeOrder, validateOrderBenchForm,
} from '../src/varlighter/varlighter-order-bench-form.ts';
import { parseRoute } from '../src/route-parse.ts';
import { historyPath, overviewSeries, parsePairHistory } from '../src/varlighter/overview-series.ts';

test('总览只接受所选配对和窗口的历史，十五分钟视图按服务时间截取并保留缺测', () => {
  const pair = {
    key: 'xyz:NVDA|entropy:NVDA@2', ratio: 2,
    a: { venue: 'xyz', symbol: 'NVDA' }, b: { venue: 'entropy', symbol: 'NVDA' },
  };
  const to = Date.UTC(2026, 11, 13, 13), from = to - 3_600_000;
  const points = [
    { t: from, mid: 45, median: 50 },
    { t: to - 900_000, mid: 0, median: null },
    { t: to - 120_000, mid: -2, median: -3, gapBefore: true },
    { t: to, mid: 3.5, median: 1 },
  ];
  const response = { ...pair, from, to, hours: 1, points, samples: 9 };
  const query = new URL(historyPath(pair.key, 1), 'https://localhost').searchParams;
  assert.equal(query.get('symbol'), pair.key);
  const series = overviewSeries(parsePairHistory(response, pair, 1), 15);
  assert.deepEqual(series.domain, [to - 900_000, to]);
  assert.deepEqual(series.rows.map(p => p.mid), [0, null, -2, 3.5]);
  assert.deepEqual(series.hoverRows.map(p => p.median), [null, -3, 1]);
  assert.deepEqual([series.min, series.max, series.aggregated, series.hasGap], [-3, 3.5, true, true]);
  assert.equal(overviewSeries({ ...response, points: points.slice(0, 1) }, 15).last, undefined);
  for (const patch of [{ key: 'xyz:NVDA|entropy:NVDA' }, { b: pair.a }, { ratio: 1 }, { hours: 4 }, { from: from + 1 }]) {
    assert.throws(() => parsePairHistory({ ...response, ...patch }, pair, 1), /不匹配/);
  }
  for (const patch of [{ t: to + 1 }, { t: from }, { mid: null }, { median: Infinity }]) {
    assert.throws(() => parsePairHistory({ ...response, points: [...points.slice(0, -1), { ...points[3], ...patch }] }, pair, 1), /样本格式异常/);
  }
});

test('参考腿连接仅取本次工作线程的报告，未知、掉线、待匹配和恢复可区分；库大小按 IEC 单位', () => {
  const ref = { pairs: 1, matched: 1, symbols: 1, connected: true, error: null, written: 19, dropped: 0, reportedAt: 130_000 };
  const connection = (view, fresh = true, enabled = true) => refRecordingConnection(view, fresh, 130_000, 60_000, enabled).text;
  assert.equal(connection(ref, true, false), '已关闭');
  assert.equal(connection(undefined, true, false), '已关闭');
  assert.equal(connection(undefined), '未收到工作线程报告');
  assert.equal(connection({ ...ref, pairs: 0, connected: false }), '等待配对');
  assert.equal(connection({ ...ref, connected: false, error: '目录取不到' }), '行情未连接');
  assert.equal(connection(ref, false), '连接待更新');
  assert.equal(connection({ ...ref, connected: undefined }), '连接状态未上报');
  assert.equal(connection({ ...ref, written: 0, matched: 0 }), '行情已连接');
  assert.equal(connection({ ...ref, reportedAt: 10_000 }), '参考腿报告已过期');
  assert.equal(connection({ ...ref, reportedAt: undefined }), '上次报告已连接');
  assert.equal(formatDbBytes(undefined, 'iec'), '—');
  assert.equal(formatDbBytes(0, 'iec'), '0 B');
  assert.equal(formatDbBytes(384 * 1024, 'iec'), '384 KiB');
  assert.equal(formatDbBytes(2.5 * 1024 ** 2, 'iec'), '2.5 MiB');
  assert.equal(formatDbBytes(20 * 1024 ** 3, 'iec'), '20 GiB');
});

test('录制启用、等待首批、丢弃后的恢复、存储保护与上次快照分别显示', () => {
  const now = 130_000, storage = { checkedAt: now, full: false, error: null };
  const record = { on: true, full: false, error: null, legs: 2, written: 7, signals: 1, dropped: 0, pending: 3, lastWriteAt: 1234, storage, policy: { maintenanceMs: 60_000 } };
  const status = patch => recordingStatus({ ...record, ...patch }, true, now).text;
  assert.equal(status({}), '已启用');
  assert.equal(status({ on: false }), '未启用');
  assert.equal(status({ legs: 0, lastWriteAt: null }), '已启用 · 等待配对');
  assert.equal(status({ written: 0, signals: 0, lastWriteAt: null }), '已启用 · 等待首次写入');
  assert.equal(status({ error: '录制线程退出', dropped: 3, pending: 0 }), '录制异常');
  assert.equal(status({ error: null, dropped: 3, pending: 0 }), '已启用', '累计丢弃在恢复后仍可非零');
  assert.equal(status({ on: false, error: '录制库打不开' }), '未能启动');
  assert.equal(status({ storage: { ...storage, full: true } }), '存储保护已停写', '无需新的双腿批次');
  assert.equal(status({ full: true }), '已启用', '独立维护已经恢复，旧批次仍为停写');
  assert.equal(status({ storage: undefined, full: true }), '上次批次回报停写');
  assert.equal(status({ storage: null, full: true, lastWriteAt: null }), '已启用 · 等待首次写入', '新线程没有测量前不借旧批次判定');
  assert.equal(status({ storage: { ...storage, full: true, checkedAt: 10_000 } }), '维护读数待更新');
  assert.equal(status({ storage: { ...storage, checkedAt: now + 1 } }), '维护读数待更新');
  const failed = { ...record, storage: { ...storage, full: true, error: '维护失败' } };
  assert.equal(recordingStatus(failed, true, now).text, '上次存储维护失败');
  assert.equal(recordingStatus(failed, true, now + 86_400_000).text, '上次存储维护失败');
  assert.equal(recordingStatus(record, false, now).text, '状态待更新');
  assert.equal(recordingStatus({ on: true }, true, now).text, '状态未上报');
  const allOn = { enabled: true, venues: { var: true, lighter: true, rh: true, entropy: true, xyz: true, binance: true, arcus: true } };
  assert.equal(recordingStatus({ ...record, on: false, settings: { ...allOn, enabled: false } }, true, now).text, '已关闭');
  assert.deepEqual(recordingStatus({ ...record, on: true, settings: { ...allOn, enabled: false } }, true, now), { text: '正在停写', tone: 'warn' });
  assert.deepEqual(recordingStatus({ ...record, legs: 0, lastWriteAt: null, settings: { enabled: true, venues: { var: false, lighter: false, rh: false, entropy: false, xyz: false, binance: true, arcus: false } } }, true, now), { text: '已启用 · 仅录参考腿', tone: 'info' });
  assert.deepEqual(recordingStatus({ ...record, legs: 0, lastWriteAt: null, settings: { enabled: true, venues: { var: false, lighter: false, rh: false, entropy: false, xyz: false, binance: false, arcus: true } } }, true, now), { text: '已启用 · 仅录参考腿', tone: 'info' });
  assert.deepEqual(recordingStatus({ ...record, legs: 0, lastWriteAt: null, settings: { enabled: true, venues: { var: false, lighter: false, rh: false, entropy: false, xyz: false, binance: false, arcus: false } } }, true, now), { text: '已启用 · 全部场所已关', tone: 'warn' });
  assert.equal(RECORD_VENUE_OPTIONS.length, 7);
  assert.deepEqual(recordingToggleBody({ enabled: false }), { enabled: false });
  assert.deepEqual(recordingToggleBody({ venue: { id: 'arcus', on: false } }), { venues: { arcus: false } });
  // 按币种录制（第 50 节）
  assert.deepEqual(recordingToggleBody({ symbol: { id: 'BTC', on: true } }), { symbols: { BTC: true } });
  assert.deepEqual(readRecordSettings(recordingToggleBody({ symbol: { id: 'BTC', on: false } }), { ...allOn, symbols: ['BTC', 'ETH'] }).symbols, ['ETH']);
  assert.equal(status({ legs: 0, lastWriteAt: null, settings: { ...allOn, symbols: [] } }), '已启用 · 未选币种');
  assert.equal(status({ legs: 0, lastWriteAt: null, settings: { ...allOn, symbols: ['DOGE'] } }), '已启用 · 名单币种暂无可录场所');
  assert.deepEqual(recordSymbolInput(' kPEPE ', ['BTC']), { ok: true, symbol: 'kPEPE' });
  for (const [raw, listed] of [['', []], ['a b', []], ['BTC', ['BTC']], ['X'.repeat(25), []], ['NEW', Array.from({ length: RECORD_SYMBOLS_MAX }, (_, index) => `S${index}`)]]) assert.equal(recordSymbolInput(raw, listed).ok, false);
  assert.deepEqual(recordCandidates([{ a: { symbol: 'SOL' }, b: { symbol: 'SOL' } }, { a: { symbol: 'BTC' }, b: { symbol: 'ETH' } }], ['BTC']), ['ETH', 'SOL']);
  assert.deepEqual(recordSymbolLegs({ symbol: 'BTC', legs: [{ venue: 'var', mode: 'poll' }, { venue: 'rh', mode: 'tick' }, { venue: 'lighter', mode: 'stats' }, { venue: 'xyz', mode: 'idle' }, { venue: 'entropy', mode: 'off' }] }), [
    { text: 'Var 60 秒轮询', tone: 'info' }, { text: 'RH 逐笔', tone: 'info' }, { text: '主网 全市场行情（滞后数秒）', tone: 'warn' }, { text: 'XYZ 行情未连接', tone: '' }, { text: 'Entropy 场所已关', tone: '' }]);
  assert.deepEqual(recordSymbolLegs({ symbol: 'DOGE', legs: [] }), [{ text: '没有场所上架或目录未取到', tone: 'warn' }]);
});

test('global form keeps paused, the four optional fees, and validates the integer fields', () => {
  const form = globalForm({ ...DEFAULT_GLOBAL, paused: true, entropyFeeBps: 2.5 });
  assert.equal(form.lighterFeeBps, '', '未填的手续费是空串');
  assert.equal(form.entropyFeeBps, '2.5');
  const parsed = globalRequest(form);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value, { ...DEFAULT_GLOBAL, paused: true, entropyFeeBps: 2.5 });
  assert.deepEqual(readGlobalParams(parsed.value), parsed.value);
  assert.equal(globalRequest({ ...form, entropyFeeBps: '' }).value.entropyFeeBps, null, '清空即按目录费率');
  assert.equal(globalRequest({ ...form, windowHours: '24.5' }).error, '基线窗口须为整数');
  assert.equal(globalRequest({ ...form, windowHours: '721' }).error, '基线窗口须在 1 到 720 之间');
});

test('settings and backtest bodies carry exactly what the server reads', () => {
  const key = 'var:AAPL|rh:AAPL', params = { ...DEFAULT_SYMBOL, enabled: true };
  assert.deepEqual(settingsBody({ revision: 7 }, { symbol: { symbol: key, params } }), { revision: 7, symbols: { [key]: params } });
  assert.deepEqual(settingsBody({ revision: 2 }, { confirmed: ['var:SPCX|rh:SPCX', 'var:ANT|rh:ANT', 'var:SPCX|rh:SPCX'] }), { revision: 2, confirmed: ['var:ANT|rh:ANT', 'var:SPCX|rh:SPCX'] });
  assert.deepEqual(settingsBody({ revision: 3 }, { combos: ['lighter|entropy', 'var|rh', 'lighter|entropy'] }), { revision: 3, combos: ['var|rh', 'lighter|entropy'] }, '组合按固定顺序、去重');
  const pair = { a: { venue: 'rh', symbol: 'ETH' }, b: { venue: 'lighter', symbol: 'ETH' }, ratio: 1, kind: 'crypto', note: '' };
  assert.deepEqual(settingsBody({ revision: 4 }, { pairs: [pair] }), { revision: 4, pairs: [pair] });
  assert.deepEqual(toggleConfirmed(['var:ANT|rh:ANT'], 'var:ANT|lighter:ANT', true), ['var:ANT|lighter:ANT', 'var:ANT|rh:ANT']);
  assert.deepEqual(toggleConfirmed(['var:ANT|rh:ANT', 'var:SPCX|rh:SPCX'], 'var:ANT|rh:ANT', false), ['var:SPCX|rh:SPCX']);

  // 统一配对模式请求与前端模式识别纯函数
  const NVDA = 'lighter:NVDA|entropy:NVDA', saved = { revision: 5, auto: ['var:ANT|rh:ANT'] };
  assert.deepEqual(pairModeBody(NVDA, 'adaptive', { confirmSpec: true, revision: 5 }), { symbol: NVDA, mode: 'adaptive', confirmSpec: true, revision: 5 });
  assert.deepEqual(pairModeBody(NVDA, 'off'), { symbol: NVDA, mode: 'off' });
  assert.equal(pairStrategyMode({ enabled: false, arb: true }), 'adaptive');
  assert.equal(pairStrategyMode({ enabled: true, arb: false }), 'normal');
  assert.equal(pairStrategyMode({ enabled: false, arb: false }), 'off');
  assert.equal(isVarPair({ a: { venue: 'var' }, b: { venue: 'rh' } }), true);
  assert.equal(isVarPair({ a: { venue: 'xyz' }, b: { venue: 'entropy' } }), false);
  assert.equal(overviewRowMatchesEnabled({ enabled: false, arb: true, position: null }), true);
  assert.equal(overviewRowMatchesEnabled({ enabled: false, arb: false, position: null }), false);
  assert.equal(isLegacyUnlinked({ key: NVDA, a: { venue: 'lighter' }, b: { venue: 'entropy' }, enabled: true, arb: false }, []), true);
  assert.equal(isLegacyUnlinked({ key: 'var:AAPL|rh:AAPL', a: { venue: 'var' }, b: { venue: 'rh' }, enabled: true, arb: false }, []), false);
  assert.equal(pairModeConfirmOptions({ label: 'NVDA', targetMode: 'off', currentMode: 'adaptive', varPair: false, identity: 'verified', eligible: true, liveOn: true, wasInLive: true }), null);
  assert.equal(pairModeConfirmOptions({ label: 'NVDA', targetMode: 'adaptive', currentMode: 'off', varPair: false, identity: 'verified', eligible: true, liveOn: false, wasInLive: false }), null);
  const specOnlyConfirm = pairModeConfirmOptions({ label: 'AAPL', targetMode: 'adaptive', currentMode: 'off', varPair: false, identity: 'review', eligible: false, liveOn: false, wasInLive: false });
  assert.equal(specOnlyConfirm?.confirmSpec, true);
  assert.equal(specOnlyConfirm?.tone, 'default');
  const bothConfirm = pairModeConfirmOptions({ label: 'AAPL', targetMode: 'adaptive', currentMode: 'off', varPair: false, identity: 'review', eligible: false, liveOn: true, wasInLive: false });
  assert.equal(bothConfirm?.confirmSpec, true);
  assert.equal(bothConfirm?.tone, 'danger');
  const liveSwitchConfirm = pairModeConfirmOptions({ label: 'NVDA', targetMode: 'normal', currentMode: 'adaptive', varPair: false, identity: 'verified', eligible: true, liveOn: true, wasInLive: true });
  assert.equal(liveSwitchConfirm?.confirmSpec, false);
  assert.equal(liveSwitchConfirm?.tone, 'danger');
});

test('custom pair form: same key as the server, rejects what the server rejects', () => {
  const form = { ...EMPTY_PAIR_FORM, aVenue: 'rh', aSymbol: ' ETH ', bVenue: 'lighter', bSymbol: 'ETH', ratio: '0.50', kind: 'crypto', note: ' 预览 ' };
  const parsed = customPairRequest(form, []);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value, { a: { venue: 'rh', symbol: 'ETH' }, b: { venue: 'lighter', symbol: 'ETH' }, ratio: 0.5, kind: 'crypto', note: '预览' });
  assert.equal(customPairKey(parsed.value), 'rh:ETH|lighter:ETH@0.5');
  // 页面算出的键与服务端 pairKey 一致，服务端 readCustomPair 接受页面发的配对。
  assert.equal(customPairKey(parsed.value), pairKey(parsed.value.a, parsed.value.b, parsed.value.ratio));
  assert.deepEqual(readCustomPair(parsed.value), parsed.value);
  assert.equal(customPairKey({ ...parsed.value, ratio: 1 }), 'rh:ETH|lighter:ETH', '乘数 1 不写');
  assert.ok(parsePairKey(customPairKey({ ...parsed.value, ratio: 1 / 3 })), '循环小数按 10 位有效数字写，服务端认得');
  // 很小的乘数：10 位有效数字会超过键允许的 10 位小数，再限到小数 10 位，页面与服务端的键都能解析。
  const tiny = customPairRequest({ ...form, ratio: '0.000001234567891' }, []);
  assert.ok(tiny.ok);
  assert.equal(customPairKey(tiny.value), 'rh:ETH|lighter:ETH@0.0000012346');
  assert.deepEqual(parsePairKey(customPairKey(tiny.value))?.ratio, tiny.value.ratio);
  assert.equal(pairKey(readCustomPair(tiny.value).a, readCustomPair(tiny.value).b, readCustomPair(tiny.value).ratio), customPairKey(tiny.value));
  const cases = [
    [{ bVenue: 'rh' }, '两条腿须在不同场所'],
    [{ aSymbol: 'E TH' }, '代码须为 1–24 位字母、数字或 . _ -'],
    [{ ratio: '' }, '乘数须为 0.000001 到 1000000 之间的数'],
    [{ ratio: '0' }, '乘数须为 0.000001 到 1000000 之间的数'],
    [{ ratio: '1e7' }, '乘数须为 0.000001 到 1000000 之间的数'],
    [{ note: 'x'.repeat(81) }, '备注须为 80 字以内'],
  ];
  for (const [patch, error] of cases) assert.equal(customPairRequest({ ...form, ...patch }, []).error, error, JSON.stringify(patch));
  assert.equal(customPairRequest(form, ['rh:ETH|lighter:ETH@0.5']).error, 'rh:ETH|lighter:ETH@0.5 已在配对里');
});

const row = (symbol, extra = {}) => ({ key: `var:${symbol}|rh:${symbol}`, a: { venue: 'var' }, b: { venue: 'rh' }, custom: false, symbol, name: symbol, kind: 'equity', mid: null, z: null, rich: null, cheap: null, entryBps: 10, cost: null, samples24h: 0, ...extra });

test('总览从生效方向计算信号、进度和排序，旧应答取同一份参数，过期信号不排在机会里', () => {
  const now = 1_000_000, patch = { sampleAt: now, rich: 25, cheap: 4 };
  const old = row('A', patch), current = row('B', { ...patch, rich: 12, cheap: 30, directions: ['a_rich'] });
  const stale = row('C', { ...patch, rich: 90, sampleAt: now - 300_001, gate: { reached: true } });
  const empty = row('D', { ...patch, directions: [] }), defaults = row('E', { ...patch, rich: 11, cheap: 29 });
  const view = parseState({ rows: [old, current, stale, empty, defaults], settings: { symbols: {
    [old.key]: { directions: ['a_cheap'] }, [current.key]: { directions: ['a_cheap'] },
  } }, sources: {} });
  const [a, b, c, d, e] = view.rows;
  assert.deepEqual(signal(a), { direction: 'a_cheap', deviation: 4, entry: 10, gap: -6 });
  assert.equal(entryProgress(a).reached, false, '只有禁止方向过线');
  assert.equal(signal({ ...b, rich: 3 }).gap, -7, '只允许卖 A 时忽略已过线的买 A');
  assert.equal(signal(b).direction, 'a_rich');
  assert.equal(signal(e).direction, 'a_rich', '旧默认双向同时过线时跟随后端的优先次序');
  assert.equal(signal(d), null);
  assert.equal(gateNote(c, now), null);
  assert.deepEqual(sortRows(view.rows, 'gap', true, now).map(r => r.symbol), ['B', 'E', 'A', 'C', 'D']);

  // 自适应非对称入场阈值与 arbReady: false 不算开仓机会
  const asym = row('ASYM', { arb: true, arbReady: true, rich: 14, cheap: 15, entryBpsRich: 12, entryBpsCheap: 18, entryBps: 12, sampleAt: now });
  assert.deepEqual(signal(asym), { direction: 'a_rich', deviation: 14, entry: 12, gap: 2 });
  assert.equal(entryProgress(asym)?.reached, true);
  assert.equal(signal({ ...asym, arbReady: false }), null, '未就绪自适应配对不计入开仓机会');
  assert.equal(entryProgress({ ...asym, arbReady: false }), null);
});

test('signal picks the side nearer to entry; sorting keeps rows without data last; combo filter', () => {
  assert.equal(signal(row('A')), null);
  assert.deepEqual(signal(row('A', { rich: 12, cheap: -20 })), { direction: 'a_rich', deviation: 12, entry: 10, gap: 2 });
  assert.deepEqual(signal(row('A', { rich: -20, cheap: 4 })), { direction: 'a_cheap', deviation: 4, entry: 10, gap: -6 });
  assert.deepEqual(signal(row('A', { rich: null, cheap: 4 })), { direction: 'a_cheap', deviation: 4, entry: 10, gap: -6 });
  const rows = [row('C', { rich: 5, z: -3 }), row('A'), row('B', { rich: 15, z: 1 }), row('D', { cheap: 30, z: 0.5 })];
  assert.deepEqual(sortRows(rows, 'gap', true).map(item => item.symbol), ['D', 'B', 'C', 'A']);
  assert.deepEqual(sortRows(rows, 'gap', false).map(item => item.symbol), ['C', 'B', 'D', 'A'], '升序时没数据的仍在最后');
  assert.deepEqual(sortRows(rows, 'z', true).map(item => item.symbol), ['C', 'B', 'D', 'A'], '按偏离绝对值');
  assert.deepEqual(sortRows(rows, 'symbol', false).map(item => item.symbol), ['A', 'B', 'C', 'D']);
  // 同一代码在几个组合里：按配对键稳定排序；组合筛选只含该组合的自动配对，手动配对单列。
  const many = [
    row('A'), row('A', { key: 'var:A|lighter:A', b: { venue: 'lighter' } }),
    row('A', { key: 'rh:A|lighter:A', a: { venue: 'rh' }, b: { venue: 'lighter' }, custom: true }),
  ];
  assert.deepEqual(sortRows(many, 'symbol', false).map(item => item.key), ['rh:A|lighter:A', 'var:A|lighter:A', 'var:A|rh:A']);
});

test('readouts, labels and addresses', () => {
  assert.equal(bps(3.14159), '+3.1');
  assert.equal(bps(-2), '-2.0');
  assert.equal(bps(null), '—');
  assert.equal(usd(-1234.5), '−$1,234.50');
  assert.equal(comboLabel('lighter|entropy'), 'Lighter ↔ Entropy');
  assert.equal(directionLabel('a_rich', 'var', 'entropy'), '卖 Var · 买 Entropy');
  assert.equal(directionLabel('a_cheap', null, null), '买 A · 卖 B');
  assert.equal(directionShort('a_cheap', 'rh'), '买 RH');
  assert.equal(varLighterHref('overview'), '#/varlighter');
  assert.deepEqual(pairLabel('var:1000PEPE|lighter:1000PEPE'), { symbol: '1000PEPE', a: 'var', b: 'lighter', short: 'Var↔主网', ratio: 1 });
  assert.deepEqual(pairLabel('lighter:SOL|rh:ETH@0.05'), { symbol: 'SOL / ETH ×0.05', a: 'lighter', b: 'rh', short: '主网↔RH', ratio: 0.05 });
  assert.deepEqual(pairLabel('AAPL'), { symbol: 'AAPL', a: null, b: null, short: '', ratio: 1 });
  assert.equal(bytesPerDay(1e6, 0, 3_600_000), '24 MB/天');
  assert.equal(bytesPerDay(1e8, 0, 3_600_000), '2.40 GB/天');
  assert.equal(bytesPerDay(1e6, null, 3_600_000), '—');
  for (const tab of ['overview', 'ready', 'settings', 'arb', 'maker', 'order-bench', 'accounts']) assert.equal(parseRoute(varLighterHref(tab)).tab, tab);
  assert.deepEqual(parseRoute('#/varlighter/paper'), { page: 'varlighter', tab: 'overview' }, 'v0.112.0 去掉模拟盘页签，旧地址回到总览');
  assert.deepEqual([reasonLabel('stop'), reasonLabel('not_filled'), reasonLabel('rolling_unwind'), reasonLabel('margin_guardian'), reasonLabel('nope'), reasonLabel(null)], ['止损', '未开成', '反向滚动减仓', '保证金减仓', 'nope', '—']);
  assert.equal(COMBO_OPTIONS.includes('rh|xyz'), true);
  assert.match(comboLabel('rh|xyz'), /Lighter RH.*XYZ/);
  for (const old of ['#/varlighter/detail/var:AAPL|rh:AAPL', '#/varlighter/detail', '#/varlighter/scalp', '#/varlighter/lead', '#/varlighter/<x>']) assert.deepEqual(parseRoute(old), { page: 'varlighter', tab: 'overview' }, `v0.237.0 去掉的子页回到总览：${old}`);
  assert.deepEqual(parseRoute('#/varlighter?tab=arb'), { page: 'varlighter', tab: 'arb' });
  assert.deepEqual(parseRoute('#/varlighter?tab=maker'), { page: 'varlighter', tab: 'maker' }, 'v0.238.0 恢复预测挂单与下单测速页签');
});

test('overview simple view: entry progress, sell and buy venues, stored mode', () => {
  assert.equal(entryProgress({ rich: null, cheap: null, entryBps: 10 }), null);
  assert.deepEqual(entryProgress({ rich: 4, cheap: -20, entryBps: 10 }), { direction: 'a_rich', deviation: 4, entry: 10, ratio: 0.4, short: 6, reached: false });
  assert.deepEqual(entryProgress({ rich: -30, cheap: 25, entryBps: 10 }), { direction: 'a_cheap', deviation: 25, entry: 10, ratio: 1, short: 0, reached: true });
  const reverse = entryProgress({ rich: -3, cheap: -8, entryBps: 10 });
  assert.equal(reverse.ratio, 0, '两个方向都在反向时进度条为空');
  assert.equal(reverse.short, 13);
  assert.deepEqual(directionSides('a_rich', 'var', 'rh'), { sell: 'var', buy: 'rh' });
  assert.deepEqual(directionSides('a_cheap', 'lighter', 'entropy'), { sell: 'entropy', buy: 'lighter' });
});

test('cost sorting prefers totalCost and rebateAudit calculates real fee rates', () => {
  const items = [
    row('A', { cost: 8, totalCost: 8.4 }),
    row('B', { cost: 5, totalCost: 9.0 }),
    row('C', { cost: 7, totalCost: undefined }),
    row('D', { cost: null, totalCost: null }),
  ];
  assert.deepEqual(sortRows(items, 'cost', false).map(item => item.symbol), ['C', 'A', 'B', 'D']);

  const res = rebateAudit({
    notionalUsd: 10_000, usdcFeeUsd: 0.864, assumedFeeBps: 0.2, weightedHypePriceUsd: 80,
    payoutHype: 0.00864, payoutHypePrice: 80,
  });
  assert.ok(res);
  assert.ok(Math.abs(res.rebateUsdAtPayout - 0.6912) < 1e-9);
  assert.ok(Math.abs(res.rebatePctOfTotalFee - 80) < 1e-9);
  assert.ok(Math.abs(res.rebatePctOfEntropyHalf - 160) < 1e-9);
  assert.ok(Math.abs(res.realOneWayBps - 0.1728) < 1e-9);
  assert.ok(Math.abs(res.realRoundTripBps - 0.3456) < 1e-9);
  assert.ok(Math.abs(res.deltaOneWayBps - (-0.0272)) < 1e-9);

  assert.equal(rebateAudit({ notionalUsd: 100, usdcFeeUsd: 0.01, assumedFeeBps: 0.2, weightedHypePriceUsd: 60 }), null);
  const directUsd = rebateAudit({ notionalUsd: 10_000, usdcFeeUsd: 0.864, assumedFeeBps: null, weightedHypePriceUsd: null, payoutUsd: 0.6912 });
  assert.ok(directUsd && Math.abs(directUsd.realOneWayBps - 0.1728) < 1e-9 && directUsd.deltaOneWayBps === null);
  const full130 = rebateAudit({ notionalUsd: 10_000, usdcFeeUsd: 0.864, assumedFeeBps: -0.2592, weightedHypePriceUsd: 80, payoutUsd: 1.1232 });
  assert.ok(full130);
  assert.ok(Math.abs(full130.rebatePctOfTotalFee - 130) < 1e-9);
  assert.ok(Math.abs(full130.rebatePctOfEntropyHalf - 260) < 1e-9);
  assert.ok(Math.abs(full130.realOneWayBps - (-0.2592)) < 1e-9);
  assert.ok(Math.abs(full130.realRoundTripBps - (-0.5184)) < 1e-9);
  assert.ok(Math.abs(full130.deltaOneWayBps - 0) < 1e-9);
});

test('live exec form round-trips with server readLiveExecSettings and formats trade telemetry', () => {
  const form = liveExecForm(DEFAULT_LIVE_EXEC);
  const parsed = parseLiveExec(form);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value, DEFAULT_LIVE_EXEC);
  assert.deepEqual(readLiveExecSettings(parsed.value), DEFAULT_LIVE_EXEC);
  assert.equal(parseLiveExec({ ...form, openLegASlippageBps: '31' }).ok, false);
  assert.equal(parseLiveExec({ ...form, confirmMs: '1.5' }).ok, false);
  assert.equal(parseLiveExec({ ...form, notFilledCooldownSec: '4' }).ok, false);
  assert.equal(parseLiveExec({ ...form, maxLeverage: '0.5' }).ok, false);
  assert.equal(parseLiveExec({ ...form, maxLeverage: '5.5' }).ok, false);
  assert.equal(parseLiveExec({ ...form, maxLeverage: '' }).ok, false);
  assert.equal(parseLiveExec({ ...form, hedgeWaitSec: '31' }).ok, false);
  assert.equal(parseLiveExec({ ...form, hedgeRetryMs: '199' }).ok, false);
  assert.equal(parseLiveExec({ ...form, hedgeRetryMs: '500.5' }).ok, false);
  assert.equal(parseLiveExec({ ...form, revertMinNetBps: '-101' }).ok, false);
  assert.deepEqual(parseLiveExec({ ...form, firstLeg: 'a', hedgeWaitSec: '0', revertMinNetBps: '-100' }), { ok: true, value: { ...DEFAULT_LIVE_EXEC, firstLeg: 'a', hedgeWaitSec: 0, revertMinNetBps: -100 } });
  assert.deepEqual(parseLiveExec({ ...form, revertMinNetBps: '-0.5' }), { ok: true, value: { ...DEFAULT_LIVE_EXEC, revertMinNetBps: -0.5 } });
  assert.deepEqual(parseLiveExec({ ...form, revertMinNetBps: '\u22125' }), { ok: true, value: { ...DEFAULT_LIVE_EXEC, revertMinNetBps: -5 } }, '全角减号按负号读');
  assert.equal(parseLiveExec({ ...form, revertMinNetBps: '-' }).ok, false);
  const execCases = [{ hedgeWaitSec: '31' }, { hedgeRetryMs: '199' }, { hedgeRetryMs: '500.5' }, { hedgeAbortBps: '0' }, { hedgeEdgeBps: '101' }, { revertMinNetBps: '-101' },
    { hedgeQuietMs: '300.5' }, { openQuoteMaxAgeMs: '60001' }, { openSignalMaxLagMs: '15001' }, { volatilityPauseBps: '1001' }, { volatilityPauseSec: '0' }, { missPauseCount: '2.5' }, { missPauseSec: '0' }, { momentumBlockBps: '101' }, { stopConfirmMs: '5001' }, { stopConfirmMs: '-1' }];
  for (const patch of execCases) {
    assert.equal(parseLiveExec({ ...form, ...patch }).ok, false, JSON.stringify(patch));
    assert.throws(() => readLiveExecSettings({ ...DEFAULT_LIVE_EXEC, ...Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, Number(value)])) }), undefined, `服务端同样拒绝 ${JSON.stringify(patch)}`);
  }
  for (const [key, value] of Object.entries({ confirmMs: 0.5, notFilledCooldownSec: 5.5, hedgeRetryMs: 500.5, hedgeQuietMs: 300.5, openQuoteMaxAgeMs: 15000.5, openSignalMaxLagMs: 2000.5, volatilityPauseSec: 300.5, missPauseCount: 2.5, missPauseSec: 300.5, stopConfirmMs: 1000.5 })) {
    assert.equal(parseLiveExec({ ...form, [key]: String(value) }).ok, false, `页面拒绝整数参数的小数 ${key}`);
    assert.throws(() => readLiveExecSettings({ ...DEFAULT_LIVE_EXEC, [key]: value }), undefined, `服务端同样拒绝 ${key}`);
  }
  for (const [key, value] of Object.entries({ volatilityPauseBps: 100.5, momentumBlockBps: 0.5 })) {
    assert.deepEqual(parseLiveExec({ ...form, [key]: String(value) }), { ok: true, value: { ...DEFAULT_LIVE_EXEC, [key]: value } });
    assert.equal(readLiveExecSettings({ ...DEFAULT_LIVE_EXEC, [key]: value })[key], value, '非整数参数允许合法小数');
  }
  assert.throws(() => readLiveExecSettings({ ...DEFAULT_LIVE_EXEC, firstLeg: 'b' }), undefined, '服务端拒绝不认识的先发腿');
  // 独立锁定本批 8 键；直接回滚目标 v0.118 有旧 6 键、没有这 8 键。
  assert.deepEqual(BRAKE_EXEC_KEYS, ['hedgeQuietMs', 'openQuoteMaxAgeMs', 'openSignalMaxLagMs', 'volatilityPauseBps', 'volatilityPauseSec', 'missPauseCount', 'missPauseSec', 'momentumBlockBps']);
  assert.deepEqual(liveExecFields(DEFAULT_LIVE_EXEC).filter(field => !BRAKE_EXEC_KEYS.includes(field.key)).map(field => field.key),
    ['openLegASlippageBps', 'confirmMs', 'notFilledCooldownSec', 'maxLeverage', 'hedgeWaitSec', 'hedgeRetryMs', 'hedgeAbortBps', 'hedgeEdgeBps', 'revertMinNetBps', 'stopConfirmMs']);
  // v0.132 有 v0.118 与 v0.119 的键、没有止损确认：页面不显示也不提交它。
  const v132Exec = Object.fromEntries(Object.entries(DEFAULT_LIVE_EXEC).filter(([key]) => key !== 'stopConfirmMs'));
  assert.equal(liveExecFields(v132Exec).some(field => field.key === 'stopConfirmMs'), false);
  assert.deepEqual(parseLiveExec(liveExecForm(v132Exec), liveExecFields(v132Exec)), { ok: true, value: v132Exec }, 'v0.132 字段集合原样提交，不夹带止损确认');
  assert.deepEqual(parseLiveExec({ ...form, stopConfirmMs: '0' }), { ok: true, value: { ...DEFAULT_LIVE_EXEC, stopConfirmMs: 0 } });
  const v118Exec = Object.fromEntries(Object.entries(DEFAULT_LIVE_EXEC).filter(([key]) => !BRAKE_EXEC_KEYS.includes(key) && key !== 'stopConfirmMs'));
  assert.deepEqual(parseLiveExec(liveExecForm(v118Exec), liveExecFields(v118Exec)), { ok: true, value: v118Exec }, 'v0.118 字段集合原样提交，不夹带新键');
  // 比 v0.118 更旧的服务连旧 6 键也没有。
  const oldExec = Object.fromEntries(Object.entries(DEFAULT_LIVE_EXEC).filter(([key]) => !BRAKE_EXEC_KEYS.includes(key) && !['firstLeg', 'hedgeWaitSec', 'hedgeRetryMs', 'hedgeAbortBps', 'hedgeEdgeBps', 'revertMinNetBps', 'stopConfirmMs'].includes(key)));
  assert.deepEqual(liveExecFields(oldExec).map(field => field.key), ['openLegASlippageBps', 'confirmMs', 'notFilledCooldownSec', 'maxLeverage']);
  assert.equal(liveExecFields(DEFAULT_LIVE_EXEC).length, LIVE_EXEC_FIELDS.length);
  assert.deepEqual(parseLiveExec(liveExecForm(oldExec), liveExecFields(oldExec)), { ok: true, value: oldExec });
  assert.deepEqual(parseLiveExec({ ...form, maxLeverage: '2.5' }), { ok: true, value: { ...DEFAULT_LIVE_EXEC, maxLeverage: 2.5 } });
  assert.deepEqual(parseLiveExec({ ...form, maxLeverage: '5' }), { ok: true, value: { ...DEFAULT_LIVE_EXEC, maxLeverage: 5 } });
  assert.equal(tradeTelemetrySummary({}), null);
  assert.equal(tradeTelemetrySummary({
    orders: [{ role: 'openA', leg: 'a', venue: 'lighter', side: 'sell', clientId: 1, qty: 1, filledQty: 1, expectedPrice: 100, limitPrice: 99.98, avgPrice: 99.99, slippageBps: 1, signalAt: 1000, sentAt: 1010, ackAt: 1050, confirmAt: 1190, confirmSource: 'ws', status: '已成交' }],
  }), 'WS · 180 ms · 第一腿滑点 +1.0 bps（共 1 笔单）');
  assert.equal(tradeTelemetrySummary({
    orders: [{ role: 'openA', leg: 'a', venue: 'lighter', side: 'sell', clientId: 1, qty: 1, filledQty: 1, expectedPrice: 100, limitPrice: 99.98, avgPrice: null, slippageBps: 280, signalAt: 1000, sentAt: 1010, ackAt: 1050, confirmAt: 1190, confirmSource: 'account', status: '已成交' }],
  }), '对账 · 180 ms（共 1 笔单）', '成交均价是估算时不把限价算出的滑点当成实际滑点');
});

test('overview gate note: why an enabled pair without a position has not opened', () => {
  const now = 1_000_000_000;
  assert.equal(gateNote({}, now), null, '旧服务没有 gate');
  assert.equal(gateNote({ gate: null }, now), null, '有持仓或未启用');
  const gate = { blocker: null, reached: false, deviation: 3, expectedNetBps: null, last: null };
  assert.equal(gateNote({ gate }, now), null, '没到入场线、没被挡、也没有最近一次：保持现状');
  assert.deepEqual(gateNote({ gate: { ...gate, blocker: '实盘关闭' } }, now), { tone: 'warn', text: '未开仓：实盘关闭', title: '未开仓：实盘关闭' });
  assert.deepEqual(gateNote({ gate: { ...gate, blocker: '可用余额不足', reached: true, deviation: 12 } }, now), { tone: 'bad', text: '未开仓：可用余额不足', title: '已到入场线，未开仓：可用余额不足' }, '到了入场线却被挡：更醒目');
  assert.deepEqual(gateNote({ gate: { ...gate, reached: true, expectedNetBps: 4.25 } }, now), { tone: 'ok', text: '已到入场线，预期净利 +4.3 基点，等待确认或下单', title: '已到入场线，预期净利 +4.3 基点，等待确认或下单' });
  assert.equal(gateNote({ gate: { ...gate, reached: true } }, now).text, '已到入场线，等待确认或下单', '缺预期净利时不写');
  const last = { at: now - 180_000, reason: '实时价差已缩窄' };
  assert.deepEqual(gateNote({ gate: { ...gate, last } }, now), { tone: 'dim', text: '最近一次没开成：3 分钟前，实时价差已缩窄', title: '最近一次没开成：3 分钟前，实时价差已缩窄' }, '只有最近一次时单独显示');
  assert.deepEqual(gateNote({ gate: { ...gate, blocker: '冷却中', last: { at: now - 30_000, reason: '单腿' } } }, now), { tone: 'warn', text: '未开仓：冷却中', title: '未开仓：冷却中\n最近一次没开成：30 秒前，单腿' }, '有挡住原因时最近一次放进悬停提示');
  // 策略本来就会等的、用户自己的设置（attention 为 false）：不用警示色，也不计入到线被挡。
  assert.deepEqual(gateNote({ gate: { ...gate, blocker: '冷却中', attention: false, reached: true } }, now), { tone: 'dim', text: '未开仓：冷却中', title: '已到入场线，未开仓：冷却中' });
  assert.equal(gateNote({ gate: { ...gate, blocker: '实盘总开关未开', attention: false } }, now).tone, 'dim');
  assert.equal(gateNote({ gate: { ...gate, blocker: 'Lighter 账户读数不够新', attention: true, reached: true } }, now).tone, 'bad');
  assert.equal(gateNote({ gate: { ...gate, blocker: 'Lighter 账户读数不够新', attention: true } }, now).tone, 'warn');
  assert.equal(baselineMissing({ baselineWarming: true }, true), '基线预热中');
  assert.equal(baselineMissing({}, true), '平时水平统计中');
  assert.equal(baselineMissing({ baselineWarming: false }, false), '样本不足');
});

test('live limit and exec ranges match the server and reject what it rejects', () => {
  assert.deepEqual(LIVE_LIMIT_RANGES, SERVER_LIMIT_RANGES);
  assert.deepEqual(LIVE_EXEC_RANGES, SERVER_EXEC_RANGES);
  for (const field of LIVE_LIMIT_FIELDS) assert.deepEqual([field.min, field.max], [...SERVER_LIMIT_RANGES[field.key]], field.key);
  for (const field of LIVE_EXEC_FIELDS) assert.deepEqual([field.min, field.max], [...SERVER_EXEC_RANGES[field.key]], field.key);
  const form = liveLimitsForm(DEFAULT_LIVE_SETTINGS.limits);
  const parsed = parseLiveLimits(form);
  assert.ok(parsed.ok);
  assert.deepEqual(readLiveSettings({ on: false, pairs: [], limits: parsed.value }, () => true).limits, DEFAULT_LIVE_SETTINGS.limits, '服务端接受页面生成的限额');
  const cases = [
    [{ perTradeUsd: '9' }, '单笔名义（美元）须在 10 到 100000 之间'],
    [{ maxOpen: '31' }, '同时持仓（笔）须在 1 到 30 之间'],
    [{ maxOpen: '1.5' }, '同时持仓（笔）须为整数'],
    [{ dailyLossUsd: '' }, '当日亏损上限（美元）须填数字'],
    [{ slippageBps: '301' }, '第二腿与平仓限价保护（基点）须在 1 到 300 之间'],
  ];
  for (const [patch, error] of cases) {
    assert.deepEqual(parseLiveLimits({ ...form, ...patch }), { ok: false, error });
    assert.throws(() => readLiveSettings({ on: false, pairs: [], limits: { ...DEFAULT_LIVE_SETTINGS.limits, ...Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, value === '' ? null : Number(value)])) } }, () => true), undefined, `服务端同样拒绝 ${JSON.stringify(patch)}`);
  }
  assert.deepEqual(parseLiveLimits({ ...form, dailyLossUsd: ' 5e\u22120 ' }), { ok: true, value: { ...DEFAULT_LIVE_SETTINGS.limits, dailyLossUsd: 5 } }, '校验与取值用同一种写法：全角减号当负号');
  assert.deepEqual(rangeFieldErrors(LIVE_LIMIT_FIELDS, form), {});
  assert.deepEqual(rangeFieldErrors(LIVE_LIMIT_FIELDS, { ...form, maxOpen: '0', slippageBps: 'abc' }), { maxOpen: '须为 1 到 30 的整数', slippageBps: '须为 1 到 300 之间的数' });
  assert.deepEqual(rangeFieldErrors(LIVE_EXEC_FIELDS, { ...liveExecForm(DEFAULT_LIVE_EXEC), confirmMs: '10001' }), { confirmMs: '须为 0 到 10000 的整数' });
});

test('live switch form follows the server only while the user has no unsaved edits (L089)', () => {
  const settings = { on: false, pairs: ['b', 'a'], limits: DEFAULT_LIVE_SETTINGS.limits };
  const base = liveSwitchForm(settings, DEFAULT_LIVE_EXEC);
  const next = liveSwitchForm({ ...settings, limits: { ...settings.limits, maxOpen: 3 } }, DEFAULT_LIVE_EXEC);
  assert.ok(sameLiveForm({ ...base, limits: { ...base.limits, perTradeUsd: '100.0' } }, base), '同一个数的不同写法相同');
  assert.equal(followServerForm(base, base, next), true, '没改过：跟随服务器');
  const edited = { ...base, limits: { ...base.limits, dailyLossUsd: '50' } };
  assert.equal(followServerForm(edited, base, next), false, '有未保存的修改：保留编辑');
  assert.equal(followServerForm(edited, base, base), false, '迟到的旧读数也不冲掉编辑');
  const submitted = { ...base, exec: { ...base.exec, maxLeverage: '2' } };
  const afterSave = liveSwitchForm(settings, { ...DEFAULT_LIVE_EXEC, maxLeverage: 2 });
  assert.equal(followServerForm(submitted, base, afterSave), true, '保存成功：表单与新值一致，跟随');
  assert.equal(followServerForm({ ...submitted, exec: { ...submitted.exec, confirmMs: '50' } }, base, afterSave), false, '保存期间接着改的保留');
  assert.equal(followServerForm({ ...base, exec: { ...base.exec, autoSizeByBalance: false } }, base, next), false, '勾选框也算修改');
  const otherLeg = { ...base, exec: { ...base.exec, firstLeg: 'a' } };
  assert.equal(sameLiveForm(otherLeg, base), false, '先发腿也算修改');
  assert.equal(followServerForm(otherLeg, base, next), false);
  const v118Exec = Object.fromEntries(Object.entries(DEFAULT_LIVE_EXEC).filter(([key]) => !BRAKE_EXEC_KEYS.includes(key) && key !== 'stopConfirmMs'));
  const v118 = liveSwitchForm(settings, v118Exec);
  assert.equal(sameLiveForm(base, v118), false, '字段集合变化不是同一份表单');
  assert.equal(followServerForm(v118, v118, base), true, '旧字段集合没有未保存修改时跟随新服务');
  assert.equal(followServerForm(base, base, v118), true, '新字段集合没有未保存修改时也跟随旧服务');
  const editedNewField = { ...base, exec: { ...base.exec, hedgeQuietMs: '400' } };
  assert.equal(followServerForm(editedNewField, base, v118), false, '服务切到旧字段集合也不冲掉新字段的未保存修改');

  const partitioned = partitionLivePairs([
    { key: 'xyz:NVDA|entropy:NVDA', symbol: 'NVDA', a: { venue: 'xyz' }, b: { venue: 'entropy' }, enabled: true, arb: true },
    { key: 'lighter:NVDA|entropy:NVDA', symbol: 'NVDA', a: { venue: 'lighter' }, b: { venue: 'entropy' }, enabled: true },
    { key: 'xyz:AAPL|entropy:AAPL', symbol: 'AAPL', a: { venue: 'xyz' }, b: { venue: 'entropy' }, enabled: false },
  ], ['xyz:NVDA|entropy:NVDA', 'xyz:AAPL|entropy:AAPL', 'var:OLD|rh:OLD']);
  assert.deepEqual(partitioned.active.map(item => [item.key, item.mode]), [['xyz:NVDA|entropy:NVDA', 'adaptive']]);
  assert.deepEqual(partitioned.legacyUnlinked.map(item => [item.key, item.mode]), [['lighter:NVDA|entropy:NVDA', 'normal']]);
  assert.deepEqual(partitioned.legacyOrphanKeys, ['xyz:AAPL|entropy:AAPL', 'var:OLD|rh:OLD']);
});

test('live candidate status keeps manual pause, automatic brake, missing keys and disabled strategy composable', () => {
  assert.equal(liveCandidateStatus({ enabled: true }), '普通策略运行中');
  assert.equal(liveCandidateStatus({ enabled: true, arb: true }), '自适应套利运行中');
  assert.equal(liveCandidateStatus({ enabled: false, brake: '自动暂停至 12:00：波幅' }), '自动暂停至 12:00：波幅；策略未启用，不会开仓');
  assert.equal(liveCandidateStatus({ enabled: true, missing: '缺凭据：Lighter' }), '缺凭据：Lighter', '旧服务没有 brakes 时仍显示缺凭据');
  assert.equal(liveCandidateStatus({ enabled: false, paused: '连续两次单腿', brake: '自动暂停至 12:00：漏单', missing: '缺凭据：Entropy' }),
    '手动暂停：连续两次单腿；自动暂停至 12:00：漏单；缺凭据：Entropy；策略未启用，不会开仓');
});

const order = (role, extra = {}) => ({ role, leg: role.endsWith('B') ? 'b' : 'a', venue: 'lighter', side: 'buy', clientId: 1, qty: 1, filledQty: 1, expectedPrice: 100, limitPrice: 100, avgPrice: 100, slippageBps: 1, signalAt: 900, sentAt: 1000, ackAt: 1050, confirmAt: 1200, confirmSource: 'ws', status: '已成交', ...extra });
test('order telemetry stats by role: counts, fill rate, slippage and latency quantiles, confirm sources', () => {
  assert.deepEqual(orderTelemetryStats([]), { positions: 0, orders: 0, roles: [] });
  assert.deepEqual(orderTelemetryStats([{}, { orders: [] }]), { positions: 0, orders: 0, roles: [] });
  const nulls = orderTelemetryStats([{ orders: [order('openA', { slippageBps: null, filledQty: 0 }), order('openA', { slippageBps: null, signalAt: null })] }]).roles[0];
  assert.equal(nulls.slipMean, null);
  assert.equal(nulls.slipP50, null);
  assert.equal(nulls.slipSamples, 0);
  assert.equal(nulls.fillRate, 0.5);
  assert.equal(nulls.signalP50, 100, 'signalAt 为 null 的不计');
  const single = orderTelemetryStats([{ orders: [order('closeB', { slippageBps: 2.5, confirmAt: 1300 })] }]).roles[0];
  assert.deepEqual([single.slipMean, single.slipP50, single.slipP90, single.confirmP50, single.confirmP90], [2.5, 2.5, 2.5, 300, 300], '单个样本的分位数就是它本身');
  const stats = orderTelemetryStats([
    { orders: [order('openA', { slippageBps: 1 }), order('openB', { slippageBps: -1, confirmSource: 'sync' }), order('closeA', { confirmSource: 'rest' }), order('closeB')] },
    { orders: [order('openA', { slippageBps: 3, confirmSource: 'rest', confirmAt: 1400 }), order('openB', { filledQty: 0, slippageBps: null }), order('flatten', { confirmSource: 'account' })] },
    { orders: [order('openA', { slippageBps: 5, confirmSource: 'account', confirmAt: 1600 })] },
  ]);
  assert.equal(stats.positions, 3);
  assert.equal(stats.orders, 8);
  assert.deepEqual(stats.roles.map(item => [item.role, item.label, item.orders]), [['openA', '开仓第一腿', 3], ['openB', '开仓第二腿', 2], ['closeA', '平仓 A 腿', 1], ['closeB', '平仓 B 腿', 1], ['flatten', '回补', 1]]);
  const openA = stats.roles[0];
  assert.deepEqual([openA.slipMean, openA.slipP50, openA.slipP90], [3, 3, 4.6]);
  assert.deepEqual([openA.confirmP50, openA.confirmP90], [400, 560]);
  assert.deepEqual(openA.sources.map(item => item.label), ['WS', 'REST', '对账']);
  for (const role of stats.roles) assert.ok(Math.abs(role.sources.reduce((sum, item) => sum + item.share, 0) - 1) < 1e-9, `${role.role} 来源占比合计 100%`);
  assert.equal(stats.roles[1].fillRate, 0.5);
  // 成交均价缺失（按账户持仓核对出来的成交）时服务端按限价算滑点，那是上限不是实际滑点：不计入。
  const estimated = orderTelemetryStats([{ orders: [order('flatten', { slippageBps: 2 }), order('flatten', { slippageBps: 280, avgPrice: null, confirmSource: 'account' })] }]).roles[0];
  assert.deepEqual([estimated.orders, estimated.filled, estimated.slipSamples, estimated.slipMean, estimated.slipP90], [2, 2, 1, 2, 2]);
  assert.equal(quantile([1, 3], 0.5), 2);
  assert.ok(Math.abs(quantile([1, 3], 0.9) - 2.8) < 1e-9);
  assert.equal(quantile([], 0.5), null);
  assert.equal(quantile([4, 1, 3, 2], 0.5), 2.5);
  assert.equal(msText(null), '—');
  assert.equal(msText(180.4), '180 ms');
  assert.equal(msText(2_340), '2.3 s');
});

const leg = (qty) => ({ venue: 'lighter', symbol: 'X', side: 'buy', qty, entryQuote: qty * 10, exitQty: qty, exitQuote: qty * 10, feesUsd: 0, estimated: false });
const closed = (id, closedAt, qtyA, qtyB, closeReason, singleLeg = false, extra = {}) => ({ id, symbol: 'lighter:X|entropy:X', a: leg(qtyA), b: leg(qtyB), closedAt, updatedAt: closedAt, closeReason, singleLeg, ...extra });
test('live trades: only filled positions are listed, outcomes are counted with the server rules', () => {
  const day = 86_400_000, now = 10 * day + 3_600_000;
  // nf2 的第一腿发出去没成交，nf1 是发单前就放弃的。
  const trades = [closed('nf2', now - 100, 0, 0, 'not_filled', false, { note: 'Lighter 第一腿没有成交，放弃' }), closed('nf1', now - 200, 0, 0, 'not_filled', false, { note: '开仓意图已过期，没有下单' }),
    closed('t2', now - 300, 1, 0, 'single_leg', true), closed('o1', now - 400, 0, 0, 'manual'), closed('t1', 9 * day + 5, 1, 1, 'revert')];
  const more = [closed('t0', 8 * day, 1, 1, 'stop'), closed('t1', 9 * day + 5, 1, 1, 'revert')];
  assert.deepEqual(tradedPositions({ trades, tradedMore: more }).map(item => item.id), ['t2', 't1', 't0'], '有成交的去重、新的在前');
  assert.deepEqual(tradedPositions({ trades }).map(item => item.id), ['t2', 't1'], '旧服务没有 tradedMore');
  assert.equal(tradedPositions({ trades, tradedMore: more }, 2).length, 2);
  assert.deepEqual(untradedPositions(trades).map(item => item.id), ['nf2', 'nf1', 'o1']);
  assert.deepEqual(outcomeCounts(trades), { traded: 2, notFilled: 2, other: 1, singleLeg: 1, unsent: 1 });
  const abnormal = closed('b-only', now, 0, 1, 'manual');
  assert.deepEqual(outcomeCounts([abnormal]), { traded: 1, notFilled: 0, other: 0, singleLeg: 0, unsent: 0 }, '只有 B 腿有量（先发 B 腿、A 腿没对冲上）也算有成交，与服务端汇总一致');
  assert.equal(tradedPositions({ trades: [abnormal] }).length, 1);
  assert.equal(firstLegSent(trades[0]), true);
  assert.equal(firstLegSent(trades[1]), false);
  assert.equal(firstLegSent({ note: '此刻的卖一已越过限价', orders: [{ role: 'openA' }] }), true, '逐单记录里有开仓 A 腿就是发出去过');
  assert.equal(firstLegSent({ note: '', orders: [] }), false);
  const fallback = liveOutcomes({ trades, now });
  assert.deepEqual(fallback, { today: { traded: 1, notFilled: 2, other: 1, singleLeg: 1, unsent: 1 }, total: { traded: 2, notFilled: 2, other: 1, singleLeg: 1, unsent: 1 }, recent: 5 }, '没有 outcomes 时用最近的 trades 估，今天按 UTC 日');
  // 旧服务的计数没有 unsent：第一腿没成交的全部按发出去算。
  const server = { today: { traded: 0, notFilled: 1, other: 0, singleLeg: 0 }, total: { traded: 30, notFilled: 10, other: 2, singleLeg: 3 } };
  assert.deepEqual(liveOutcomes({ trades, now, outcomes: server }), { ...server, recent: null });
  assert.equal(outcomeText(server.total), '有成交 30 · 第一腿未成交 10 · 其他未成交 2 · 单腿 3');
  assert.equal(firstLegMissRate(server.total), 0.25);
  assert.equal(firstLegMissRate({ traded: 0, notFilled: 0, other: 4, singleLeg: 0 }), null);
  // 发单前就放弃的不算第一腿未成交，也不进未成交率的分母。
  const counted = { ...server.total, unsent: 4 };
  assert.equal(firstLegMissed(counted), 6);
  assert.equal(outcomeText(counted), '有成交 30 · 第一腿未成交 6 · 发单前放弃 4 · 其他未成交 2 · 单腿 3');
  assert.equal(firstLegMissRate(counted), 6 / 36);
  assert.equal(firstLegMissRate({ traded: 0, notFilled: 3, other: 0, singleLeg: 0, unsent: 3 }), null, '一笔第一腿都没发出去过');
});

test('live position mark cells and breakdown rows degrade to dashes', () => {
  const none = positionMarkCells(undefined, 125 * 60_000);
  assert.deepEqual([none.pnl, none.entry, none.exit, none.stop, none.hold], ['—', '—', '—', '—', '2 小时 5 分']);
  const mark = { at: 1, pnlBps: 3.2, netUsd: 0.05, estimated: true, signalSpread: 12, entrySpread: 10.5, entryBaseline: 1, baseline: 1.5, deviation: 4, exitBps: 1, stopBps: 20, maxHoldMinutes: 120 };
  const cells = positionMarkCells(mark, 30 * 60_000 + 5_000);
  assert.deepEqual([cells.pnl, cells.pnlFoot, cells.pnlTone], ['+3.2', '净 +$0.05 · 估', 'up']);
  assert.deepEqual([cells.entry, cells.entryFoot], ['10.5', '信号 12.0 · 差 -1.5']);
  assert.deepEqual([cells.exit, cells.exitFoot], ['4.0 / 1.0', '还差 3.0']);
  assert.deepEqual([cells.stop, cells.stopFoot, cells.stopWarn], ['还差 23.2', '止损线 -20.0', false]);
  assert.deepEqual([cells.hold, cells.holdFoot], ['30 / 120 分钟', '还剩 90 分钟']);
  const empty = positionMarkCells({ ...mark, pnlBps: null, netUsd: null, estimated: null, signalSpread: null, entrySpread: null, deviation: null }, 200 * 60_000);
  assert.deepEqual([empty.pnl, empty.pnlFoot, empty.entry, empty.entryFoot, empty.exit, empty.exitFoot, empty.stop, empty.holdFoot], ['—', '', '—', '', '— / 1.0', '缺样本或基线', '—', '已到最长持有']);
  assert.equal(positionMarkCells({ ...mark, pnlBps: -16 }, 0).stopWarn, true, '离止损不到四分之一时警示');
  assert.equal(positionMarkCells({ ...mark, deviation: 0.5 }, 0).exitFoot, '已到出场线');
  // 入场价差比信号好还是差随方向相反：A 偏贵时卖 A，成交价差比信号小是差；A 偏便宜时买 A，成交价差比信号小是好。
  assert.equal(positionMarkCells(mark, 0, { direction: 'a_rich', state: 'open' }).entryFoot, '信号 12.0 · 比信号差 1.5');
  assert.equal(positionMarkCells(mark, 0, { direction: 'a_cheap', state: 'open' }).entryFoot, '信号 12.0 · 比信号好 1.5');
  assert.equal(positionMarkCells({ ...mark, entrySpread: 12.01 }, 0, { direction: 'a_rich', state: 'open' }).entryFoot, '信号 12.0 · 与信号一致');
  // 出场线可以是负数：偏离要降到它及以下才回归平仓。
  assert.equal(positionMarkCells({ ...mark, exitBps: -2, deviation: 1 }, 0).exitFoot, '还差 3.0');
  assert.equal(positionMarkCells({ ...mark, exitBps: -2, deviation: -2 }, 0).exitFoot, '已到出场线');
  assert.equal(positionMarkCells({ ...mark, deviation: null }, 0, { direction: 'a_rich', state: 'closing' }).exitFoot, '不在持有中，不估值');
  assert.equal(positionMarkCells({ ...mark, deviation: null }, 0, { direction: 'a_rich', state: 'open' }).exitFoot, '缺样本或基线');
  // 浮盈的颜色跟大字（不含成本的基点）走；净额在小字里。
  assert.equal(positionMarkCells({ ...mark, pnlBps: 3, netUsd: -0.02 }, 0).pnlTone, 'up');
  // 浮亏越过止损线：还差写成负数并警示。
  const past = positionMarkCells({ ...mark, pnlBps: -21 }, 0);
  assert.deepEqual([past.stop, past.stopWarn], ['还差 -1.0', true]);
  // 出场线随演化/持有变化时，悬停提示应附带原始与当前出场线对照；缺失或未变化时不拼接（兼容旧服务端）。
  assert.equal(cells.exitTitle.startsWith('出场线'), false);
  const decayed = positionMarkCells({ ...mark, exitBps: 2.8, baseExitBps: -1.5 }, 0);
  assert.equal(decayed.exitTitle.startsWith('出场线 -1.5 → 2.8（随演化/持有收紧） · '), true);
  assert.equal(positionMarkCells({ ...mark, exitBps: 1, baseExitBps: 1.01 }, 0).exitTitle.startsWith('出场线'), false);
  // 纯双轨持仓标记：不显示止损倒计时与最长持有上限
  const dualCells = positionMarkCells({ ...mark, dualRail: true }, 45 * 60_000, { direction: 'a_rich', state: 'open' });
  assert.deepEqual([dualCells.exit, dualCells.exitFoot, dualCells.stop, dualCells.stopFoot, dualCells.stopWarn, dualCells.hold, dualCells.holdFoot],
    ['—', '纯双轨（对侧平仓）', '—', '无止损', false, '45 分钟', '无超时限制']);
  assert.deepEqual(breakdownRows(undefined, 'pair'), []);
  assert.deepEqual(breakdownRows([{ key: 'lighter:NVDA|entropy:NVDA', trades: 4, wins: 3, netUsd: 1.2 }], 'pair'), [{ key: 'lighter:NVDA|entropy:NVDA', label: 'NVDA', sub: '主网↔Entropy', trades: 4, winRate: 0.75, netUsd: 1.2 }]);
  assert.equal(breakdownRows([{ key: 'not_a_reason', trades: 0, wins: 0, netUsd: 0 }], 'reason')[0].winRate, null);
  assert.equal(breakdownRows([{ key: 'stop', trades: 1, wins: 0, netUsd: -1 }], 'reason')[0].label, '止损');
  assert.equal(breakdownRows([{ key: '2026-01-02', trades: 1, wins: 1, netUsd: 1 }], 'day')[0].label, '2026-01-02');
});

test('实盘持仓合并净仓位、剩余量加权均价、载体隔离与顶部指标口径', () => {
  const now = 1_700_000_000_000;
  const mkPos = (id, extra = {}) => ({
    id,
    symbol: 'xyz:NVDA|entropy:NVDA',
    direction: 'a_cheap',
    ratio: 1,
    state: 'open',
    step: 'settle',
    openMode: 'parallel_ioc',
    openedAt: now - 600_000,
    updatedAt: now - 600_000,
    closedAt: null,
    a: { venue: 'xyz', symbol: 'xyz:NVDA', side: 'buy', qty: 2, entryQuote: 200, exitQty: 0, exitQuote: 0, feesUsd: 0.02, estimated: false },
    b: { venue: 'entropy', symbol: 'io:NVDA', side: 'sell', qty: 2, entryQuote: 200.4, exitQty: 0, exitQuote: 0, feesUsd: 0.01, estimated: false },
    plan: { qty: 2, limit: 100 },
    pending: null,
    tries: 0,
    retryAt: 0,
    closeReason: null,
    singleLeg: false,
    netUsd: null,
    note: '',
    strategy: { notionalUsd: 200, entrySpread: 20, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true },
    ...extra,
  });

  // 同标的同向 2 片（第 2 片已部分减仓一半，剩余 1 股 @ 104；第 1 片剩余 2 股 @ 100 → 剩余量加权均价应为 (2*100 + 1*104)/3 = 101.333...）
  const s1 = mkPos('s1', { openedAt: now - 1_800_000 });
  const s2 = mkPos('s2', {
    openedAt: now - 600_000,
    a: { venue: 'xyz', symbol: 'xyz:NVDA', side: 'buy', qty: 2, entryQuote: 208, exitQty: 1, exitQuote: 105, feesUsd: 0.02, estimated: true },
    b: { venue: 'entropy', symbol: 'io:NVDA', side: 'sell', qty: 2, entryQuote: 208.8, exitQty: 1, exitQuote: 105, feesUsd: 0.01, estimated: false },
  });
  // 同标的反向 1 片（不应与 a_cheap 混并）
  const opp = mkPos('opp', { direction: 'a_rich', openedAt: now - 300_000 });
  // 载体单（应独立渲染，绝不计入切片累加，且阻塞同标的平净仓）
  const carrier = mkPos('c1', {
    state: 'opening',
    direction: 'a_rich',
    l2NetExec: { mode: 'cross_unwind', closeReason: 'manual', targets: [{ id: 's1', remA: 2, remB: 2, oldNotionalUsd: 200 }], oldTotalA: 2, oldTotalB: 2, oldTotalNotionalUsd: 200, oldDirection: 'a_cheap', phase: 'executing' },
  });
  // 另一标的混合 stuck + open
  const aaplOpen = mkPos('a1', { symbol: 'xyz:AAPL|entropy:AAPL', openedAt: now - 900_000 });
  const aaplStuck = mkPos('a2', { symbol: 'xyz:AAPL|entropy:AAPL', state: 'stuck', openedAt: now - 1_200_000, note: '平不掉' });

  const marks = {
    s1: { at: now, pnlBps: 10, netUsd: 0.2, estimated: false, signalSpread: 18, entrySpread: 20, entryBaseline: 0, baseline: 0, deviation: 5, exitBps: 1, stopBps: 20, maxHoldMinutes: 120, dualRail: true },
    s2: { at: now, pnlBps: 4, netUsd: 0.04, estimated: true, signalSpread: 22, entrySpread: 20, entryBaseline: 0, baseline: 0, deviation: 5, exitBps: 1, stopBps: 20, maxHoldMinutes: 120, dualRail: true },
    a1: { at: now, pnlBps: -16, netUsd: -0.32, estimated: false, signalSpread: 10, entrySpread: 10, entryBaseline: 0, baseline: 0, deviation: 2, exitBps: 1, stopBps: 20, maxHoldMinutes: 60 },
    a2: { at: now, pnlBps: null, netUsd: null, estimated: false, signalSpread: 10, entrySpread: 10, entryBaseline: 0, baseline: 0, deviation: null, exitBps: 1, stopBps: 20, maxHoldMinutes: 60 },
  };

  const rows = groupLivePositions([s2, carrier, s1, opp, aaplOpen, aaplStuck], marks, now);
  assert.equal(rows[0].kind, 'carrier', '同标的载体单独立渲染并置顶于该标的组前');
  const nvdaCheap = rows.find(item => item.kind === 'group' && item.key === 'xyz:NVDA|entropy:NVDA|a_cheap');
  assert.ok(nvdaCheap);
  assert.deepEqual(nvdaCheap.slices.map(item => item.id), ['s1', 's2'], '组内切片按 openedAt 升序');
  assert.equal(nvdaCheap.aLeg.remQty, 3, '不计入载体单，只合非载体剩余量');
  assert.ok(Math.abs(nvdaCheap.aLeg.avgPrice - (200 + 104) / 3) < 1e-6, '按剩余量加权均价');
  assert.equal(nvdaCheap.aLeg.estimated, true);
  assert.ok(Math.abs(nvdaCheap.estNetUsd - 0.24) < 1e-9);
  assert.equal(nvdaCheap.cells.exitFoot, '纯双轨（对侧平仓）');
  assert.equal(nvdaCheap.cells.hold, '30 分钟');
  assert.equal(nvdaCheap.cells.holdFoot, '无超时限制');
  assert.equal(nvdaCheap.closeBlockedByCarrierOrPending, true, '存在同标的载体单时阻断重复平净仓');

  const nvdaRich = rows.find(item => item.kind === 'group' && item.key === 'xyz:NVDA|entropy:NVDA|a_rich');
  assert.equal(nvdaRich.slices.length, 1, '反向单切片独立成组不混并');

  const aaplGroup = rows.find(item => item.kind === 'group' && item.symbol === 'xyz:AAPL|entropy:AAPL');
  assert.equal(aaplGroup.hasStuck, true);
  assert.deepEqual(aaplGroup.closeableIds, ['a1'], '仅包含可平切片，排除 stuck');
  assert.equal(aaplGroup.closeableQtyA, 2);
  assert.equal(aaplGroup.cells.stopWarn, true, '非纯双轨保留最紧止损告警');
  assert.equal(aaplGroup.closeBlockedByCarrierOrPending, false);

  // 顶部指标卡口径：剔除载体单后 2 个标的共 5 片
  const metricMulti = summarizeLivePositionMetric([s1, s2, opp, carrier, aaplOpen, aaplStuck], 2, '$300');
  assert.equal(metricMulti.value, '2 / 2 标的');
  assert.equal(metricMulti.foot, '1 笔协调执行中 · 单笔 ≤ $300');
  const metricSingle = summarizeLivePositionMetric([s1, aaplOpen], 2, '$300');
  assert.equal(metricSingle.value, '2 / 2 笔');
  assert.equal(metricSingle.foot, '单笔 ≤ $300');

  // 请求体排序与去重
  assert.deepEqual(netCloseBody('xyz:NVDA|entropy:NVDA', 'a_cheap', ['s2', 's1', 's2']), {
    symbol: 'xyz:NVDA|entropy:NVDA',
    direction: 'a_cheap',
    ids: ['s1', 's2'],
  });
});

test('下单测速只有同号回执和状态视图中的同号运行才能一起确认', () => {
  const receipt = { runId: 'ob-original', status: 'running' };
  const other = { id: 'ob-other' }, original = { id: receipt.runId };
  assert.equal(orderBenchRunConfirmed({ active: null, history: [] }, receipt), false);
  assert.equal(orderBenchRunConfirmed({ active: other, history: [other] }, receipt), false);
  assert.equal(orderBenchRunConfirmed({ active: original, history: [] }, { ...receipt, status: null }), false);
  assert.equal(orderBenchRunConfirmed({ active: original, history: [] }, receipt), true);
  assert.equal(orderBenchRunConfirmed({ active: other, history: [original] }, receipt), true);
});

test('order-bench tab helpers: route, preview matches server, validation, mode badges and formatting', () => {
  assert.deepEqual(parseRoute('#/varlighter/order-bench'), { page: 'varlighter', tab: 'order-bench' });
  assert.equal(varLighterHref('order-bench'), '#/varlighter/order-bench');

  const entropyVenue = {
    venue: 'entropy',
    name: 'Entropy',
    hasKey: true,
    venueProblem: null,
    accountMode: 'unifiedAccount',
    accountModeLabel: '统一账户（unifiedAccount）',
    privateWsSubscribed: null,
    markets: [
      { symbol: 'AAPL', id: 0, sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, bid: 228.1, ask: 228.2, quoteAgeMs: 2_000 },
      { symbol: 'NVDA', id: 2, sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, bid: 182.1, ask: 182.2, quoteAgeMs: 1_500 },
      { symbol: 'BTC', id: 9, sizeDecimals: 3, priceDecimals: 1, minBase: 0.001, minQuote: 10, bid: 98_500, ask: 98_510, quoteAgeMs: 1_000 },
      { symbol: 'STALE', id: 5, sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, bid: 50, ask: 50.1, quoteAgeMs: 20_000 },
    ],
  };
  assert.equal(defaultBenchSymbol(entropyVenue), 'NVDA');

  const nvda = entropyVenue.markets[1];
  const fePreview = previewProbeOrder('entropy', nvda, '300');
  const beSpec = computeProbeOrder(
    'entropy',
    { venue: 'entropy', symbol: 'NVDA', name: 'NVDA', id: 2, coin: 'io:NVDA', mark: 182.15, index: null, fundingHourly: null, sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, takerFeeBps: 0 },
    { bid: nvda.bid, ask: nvda.ask, at: 10_000 - nvda.quoteAgeMs },
    300,
    10_000,
  );
  assert.ok(fePreview.ok);
  assert.equal(fePreview.limit, beSpec.limit);
  assert.equal(fePreview.qty, beSpec.qty);
  assert.ok(Math.abs(fePreview.notionalUsd - beSpec.notionalUsd) < 1e-9);

  assert.match(previewProbeOrder('entropy', entropyVenue.markets[2], '300').reason, /30 安全上限/);
  assert.match(previewProbeOrder('entropy', entropyVenue.markets[3], '300').reason, /已过期/);

  const valid = validateOrderBenchForm({ ...DEFAULT_ORDER_BENCH_FORM, symbol: 'NVDA', note: '切手动分账对照' }, entropyVenue, null, false);
  assert.ok(valid.ok);
  assert.equal(valid.body.confirmed, true);
  assert.deepEqual(readOrderBenchRequest(valid.body), {
    venue: 'entropy',
    symbol: 'NVDA',
    probeType: 'far_ioc',
    count: 5,
    intervalMs: 1500,
    offsetBps: 300,
    note: '切手动分账对照',
  });
  const confirm = orderBenchConfirmText('Entropy', nvda, valid.body, valid.preview);
  assert.match(confirm, /Entropy（NVDA）.*5 笔.*上限 \$30/);

  assert.equal(validateOrderBenchForm({ ...DEFAULT_ORDER_BENCH_FORM, symbol: 'NVDA', count: '11' }, entropyVenue, null, false).ok, false);
  assert.equal(validateOrderBenchForm({ ...DEFAULT_ORDER_BENCH_FORM, symbol: 'NVDA' }, entropyVenue, null, true).ok, false);
  assert.equal(validateOrderBenchForm({ ...DEFAULT_ORDER_BENCH_FORM, symbol: 'NVDA' }, { ...entropyVenue, hasKey: false }, null, false).ok, false);

  assert.deepEqual(entropyAccountModeBadge('unifiedAccount'), { tone: 'warn', label: '统一账户（unifiedAccount）' });
  assert.deepEqual(entropyAccountModeBadge('disabled'), { tone: 'ok', label: '手动分账（disabled）' });
  assert.deepEqual(entropyAccountModeBadge('default'), { tone: 'ok', label: '手动分账（default）' });
  assert.equal(entropyAccountModeShort('unifiedAccount'), '统一账户');
  assert.equal(entropyAccountModeShort('disabled'), '手动分账');
  assert.equal(entropyAccountModeShort(null), '待探测');
  assert.equal(benchClassificationBadge('ok').tone, 'ok');
  assert.equal(benchStatusBadge('aborted').tone, 'bad');
  assert.equal(formatBenchMs(125.6), '126 ms');
  assert.equal(formatBenchMs(null), '—');
  assert.equal(formatBenchStats({ n: 3, min: 100, p50: 120, p90: 150, max: 160, mean: 126 }), 'P50 120 / P90 150 ms（100–160）');

  const lighterEth = { symbol: 'ETH', id: 0, sizeDecimals: 4, priceDecimals: 3, minBase: 0.002, minQuote: 5, bid: 3123.456, ask: 3124.0, quoteAgeMs: 1_000 };
  const feLt = previewProbeOrder('lighter', lighterEth, '250');
  const beLt = computeProbeOrder(
    'lighter',
    { venue: 'lighter', symbol: 'ETH', name: 'ETH', id: 0, mark: 3123.7, index: null, fundingHourly: null, sizeDecimals: 4, priceDecimals: 3, minBase: 0.002, minQuote: 5, takerFeeBps: 0 },
    { bid: lighterEth.bid, ask: lighterEth.ask, at: 10_000 - lighterEth.quoteAgeMs },
    250,
    10_000,
  );
  assert.ok(feLt.ok);
  assert.equal(feLt.limit, beLt.limit);
  assert.equal(feLt.qty, beLt.qty);

  const rhVenue = { ...entropyVenue, venue: 'rh', name: 'Lighter RH', markets: [lighterEth] };
  assert.ok(validateOrderBenchForm({ ...DEFAULT_ORDER_BENCH_FORM, venue: 'rh', symbol: 'eth' }, rhVenue, null, false).ok, '标的大小写不敏感匹配');

  const tooSmall8Dec = { symbol: 'TINY', id: 7, sizeDecimals: 2, priceDecimals: 9, minBase: 1, minQuote: 0.0001, bid: 0.000012345, ask: 0.00002, quoteAgeMs: 100 };
  assert.match(previewProbeOrder('entropy', tooSmall8Dec, '300').reason, /8 位小数/);
  const minQuoteFail = { symbol: 'MQ', id: 8, sizeDecimals: 0, priceDecimals: 2, minBase: 0, minQuote: 10, bid: 10, ask: 10.1, quoteAgeMs: 100 };
  const mqPreview = previewProbeOrder('entropy', minQuoteFail, '300');
  assert.ok(mqPreview.ok && mqPreview.qty >= 2 && mqPreview.notionalUsd >= 10);
  const crossed = { symbol: 'BAD', id: 10, sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, bid: 100, ask: 99, quoteAgeMs: 100 };
  assert.match(previewProbeOrder('lighter', crossed, '300').reason, /有效买卖一档/);
  const tightTick = { symbol: 'TICK', id: 11, sizeDecimals: 2, priceDecimals: 0, minBase: 0.01, minQuote: 10, bid: 1, ask: 2, quoteAgeMs: 100 };
  assert.match(previewProbeOrder('lighter', tightTick, '300').reason, /无法严格低于/);
  const hugeMinBase = { symbol: 'HUGE', id: 12, sizeDecimals: 1, priceDecimals: 2, minBase: 2, minQuote: 1, bid: 100, ask: 101, quoteAgeMs: 100 };
  assert.match(previewProbeOrder('rh', hugeMinBase, '300').reason, /30 安全上限/);

  assert.match(validateOrderBenchForm({ ...DEFAULT_ORDER_BENCH_FORM, symbol: 'NVDA', intervalMs: '499' }, entropyVenue, null, false).error, /500 到 10000/);
  assert.match(validateOrderBenchForm({ ...DEFAULT_ORDER_BENCH_FORM, symbol: 'NVDA', offsetBps: '99' }, entropyVenue, null, false).error, /100 到 500/);
  assert.match(validateOrderBenchForm({ ...DEFAULT_ORDER_BENCH_FORM, symbol: 'NVDA', note: 'x'.repeat(61) }, entropyVenue, null, false).error, /60/);
});

test('资产页签：路由、只取资产与曲线、金额格式、曲线断点与空态说明', () => {
  assert.deepEqual(parseRoute('#/varlighter/accounts'), { page: 'varlighter', tab: 'accounts' }, '资产页签恢复 v0.237.0 去掉的旧地址');
  assert.ok(VARLIGHTER_TABS.some(item => item.id === 'accounts' && item.label === '资产'));
  assert.equal(ACCOUNTS_VIEW_PATH, '/api/varlighter/accounts?trades=0&funding=0&live=0');
  assert.equal(formatCurrencyAmount(-1234.5, 'USDG'), '−1,234.50 USDG');
  assert.equal(signedCurrencyAmount(3, 'USDC'), '+3.00 USDC');
  assert.equal(signedCurrencyAmount(null, 'USDC'), '—');
  assert.throws(() => parseAccountsView({ venues: [] }), /格式不对/);
  const view = { venues: [], totals: {}, equityCurve: [] };
  assert.equal(parseAccountsView(view), view);
  assert.deepEqual(equityChartPoints([{ t: 1, equity: 10 }, { t: 9, equity: 12, gapBefore: 5 }]), [{ t: 1, value: 10 }, { t: 5, value: null }, { t: 9, value: 12 }]);
  const base = { venue: 'entropy', name: 'Entropy', pnlCurve: [{ at: 1, pnlUsd: -1, equityUsd: null }, { at: 2, pnlUsd: 2, equityUsd: null }], pnlError: null, authRequired: false, hasTradingKey: true, historyAt: 2 };
  assert.deepEqual(venuePnlChart(base), { title: '累计净盈亏（含手续费与资金费）', points: [{ t: 1, value: -1 }, { t: 2, value: 2 }], empty: null });
  assert.match(venuePnlChart({ ...base, venue: 'rh', name: 'Lighter RH' }).title, /按日/);
  const readonlyText = '仅配置了只读账户；在「实盘准备」录入 API 凭据后可查看成交、资金费与盈亏';
  assert.match(venuePnlChart({ ...base, venue: 'lighter', pnlCurve: [], authRequired: true, hasTradingKey: false, pnlError: readonlyText }).empty, /下单凭据/);
  assert.match(venuePnlChart({ ...base, venue: 'lighter', pnlCurve: [], authRequired: true, pnlError: readonlyText }).empty, /鉴权没通过/, '已录凭据时是鉴权失败');
  assert.equal(venuePnlChart({ ...base, venue: 'lighter', authRequired: true }).empty, null, '只有成交或资金费鉴权失败时盈亏曲线照画');
  assert.match(venuePnlChart({ ...base, pnlCurve: [], historyAt: null }).empty, /尚未读取/);
  assert.equal(venuePnlChart({ ...base, pnlError: '成交历史分页截断' }).empty, '成交历史分页截断');
  assert.match(venuePnlChart({ ...base, pnlCurve: base.pnlCurve.slice(0, 1) }).empty, /至少需要 2 个/);
  assert.match(venueEquityEmpty({ venue: 'xyz', sharedMarginWith: 'entropy' }), /计在 Entropy/);
  assert.match(venueEquityEmpty({ venue: 'entropy_scalp', sharedMarginWith: 'xyz' }), /XYZ 账户地址相同.*已去重/);
  assert.match(venueEquityEmpty({ venue: 'entropy_scalp', sharedMarginWith: 'entropy' }), /主 Entropy 账户/);
  assert.match(duplicateAccountNote({ venue: 'entropy_scalp', sharedMarginWith: 'entropy' }), /重复，上方汇总只算一次/);
  assert.equal(duplicateAccountNote({ venue: 'xyz', sharedMarginWith: 'entropy' }), null);
  const venues = [{ venue: 'lighter', name: 'Lighter', configured: true }, { venue: 'rh', name: 'Lighter RH', configured: true }, { venue: 'entropy', name: 'Entropy', configured: false },
    { venue: 'entropy_scalp', name: 'Entropy 剥头皮', configured: true, sharedMarginWith: 'xyz' }];
  assert.equal(summaryCoverage({ venues }, ['lighter', 'rh']), '', '同址剥头皮不计入分母');
  assert.equal(summaryCoverage({ venues }, ['lighter']), '仅含 Lighter（1 / 2）');
  assert.equal(summaryCoverage({ venues }, []), '均未读到完整历史（0 / 2）');
  assert.equal(summaryCoverage({ venues: [] }, []), '');
  assert.match(venueEquityEmpty({ venue: 'lighter' }), /5 分钟/);
  assert.deepEqual(accountHealthBadge({ configured: true, at: null, stale: true, error: '超时' }), { tone: 'bad', label: '读取失败' });
  assert.deepEqual(accountHealthBadge({ configured: true, at: 1, stale: false, error: null }), { tone: 'ok', label: '正常' });
});

test('#89 P2-2：buildLiveResumePayload 仅在 haltSeq 为有效非负整数时附带 expectedHaltSeq', () => {
  assert.deepEqual(buildLiveResumePayload(0), { expectedHaltSeq: 0 });
  assert.deepEqual(buildLiveResumePayload(7), { expectedHaltSeq: 7 });
  assert.deepEqual(buildLiveResumePayload(undefined), {});
  assert.deepEqual(buildLiveResumePayload(null), {});
  assert.deepEqual(buildLiveResumePayload(-1), {});
  assert.deepEqual(buildLiveResumePayload(1.5), {});
  assert.deepEqual(buildLiveResumePayload(Number.NaN), {});
  assert.deepEqual(buildLiveResumePayload(Number.POSITIVE_INFINITY), {});
});

test('Perf #8b：paginateOverviewRows 在 > 100 配对时分页并将活跃持仓/未决/告警配对置顶常显', () => {
  const mkRow = (i, extra = {}) => ({
    key: `lighter:T${i}|entropy:T${i}`,
    symbol: `T${i}`,
    a: { venue: 'lighter', symbol: `T${i}`, name: 'Lighter' },
    b: { venue: 'entropy', symbol: `T${i}`, name: 'Entropy' },
    enabled: false,
    arb: false,
    identity: 'verified',
    eligible: true,
    position: null,
    gate: null,
    ...extra,
  });

  // <= 100 行不分页，保持原序
  const small = Array.from({ length: 80 }, (_, i) => mkRow(i));
  small[40] = mkRow(40, { position: { direction: 'a_cheap', openedAt: 1, pnlBps: 5, state: 'open' } });
  const pSmall = paginateOverviewRows(small, 1, OVERVIEW_PAGE_SIZE, []);
  assert.equal(pSmall.paginated, false);
  assert.equal(pSmall.visibleRows.length, 80);
  assert.equal(pSmall.visibleRows[40].key, small[40].key);

  // > 100 行（250 行）：位于尾部第 180、220、245 行的活跃持仓、风控 attention 告警、未关联实盘配对在所有页均置顶常显
  const large = Array.from({ length: 250 }, (_, i) => mkRow(i));
  large[180] = mkRow(180, { position: { direction: 'a_cheap', openedAt: 1, pnlBps: 12, state: 'opening' } });
  large[220] = mkRow(220, { enabled: true, gate: { blocker: '余额不足', attention: true, reached: true, deviation: 15, expectedNetBps: 8, last: null } });
  large[245] = mkRow(245, { enabled: true }); // legacy unlinked (not in livePairs)

  assert.equal(isPinnedOverviewRow(large[180], []), true);
  assert.equal(isPinnedOverviewRow(large[220], ['lighter:T220|entropy:T220']), true);
  assert.equal(isPinnedOverviewRow(large[245], []), true);
  assert.equal(isPinnedOverviewRow(large[0], []), false);

  const page1 = paginateOverviewRows(large, 1, 100, ['lighter:T220|entropy:T220']);
  assert.equal(page1.paginated, true);
  assert.equal(page1.pinnedCount, 3);
  assert.equal(page1.visibleRows.length, 100);
  assert.deepEqual(page1.visibleRows.slice(0, 3).map(r => r.symbol), ['T180', 'T220', 'T245']);
  assert.equal(page1.totalPages, 3); // 247 regular / 97 per page = 3 pages

  const page3 = paginateOverviewRows(large, 3, 100, ['lighter:T220|entropy:T220']);
  assert.equal(page3.page, 3);
  assert.deepEqual(page3.visibleRows.slice(0, 3).map(r => r.symbol), ['T180', 'T220', 'T245']);
  assert.equal(page3.visibleRows.length, 3 + (247 - 97 * 2));
});
