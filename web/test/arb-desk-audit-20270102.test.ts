import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PAIR_PRESETS, parseSymbolInfo } from '../../src/crossex/pair.ts';
import type { PairConfig, State } from '../../src/crossex/types.ts';
import {
  availableToCloseForPair,
  confirmedRefusal,
  leverageDraft,
  ownershipError,
  refusalHint,
} from '../src/crossex/crossex-form.ts';
import { previewCountdown } from '../src/dual-leg/dual-leg-form-shared.ts';
import { prepareCrossExImport } from '../src/monitor-perpetual/crossex-import.ts';
import { ApiError } from '../src/api.ts';
import { saveFailure } from '../src/monitor/monitor-variational.ts';
import { nativeBookNow } from '../src/native-spread/native-book.ts';
import { resolveCurrentPairRate } from '../src/native-spread/native-pair-rates.ts';
import {
  advanceServerNow,
  nativeConfirmedRefusalDetail,
  nativeOpportunity,
  prepareNativeSpreadImport,
  prepareVarNativeSpreadImport,
} from '../src/native-spread/native-spread-form.ts';
import { classifyNativeAccountWriteFailure } from '../src/native-spread/native-venue-account.ts';
import { readNativeHistory } from '../src/native-spread/native-spread-series.ts';
import {
  canReplayPauseTargets,
  canReplayRuleMaintenance,
  ruleRef,
  type RuleControlView,
} from '../src/native-spread/rule-control-form.ts';

const SRC_DIR = join(import.meta.dirname, '../src');

test('#1 Native Spread server-calibrated clock prevents premature preview lock on fast client clocks and blocks expired replay on slow client clocks', () => {
  const serverNow = 1_800_000_000_000;
  const expiresAt = serverNow + 20_000;

  // Case A: Client wall clock is +60s ahead of server clock -> freshly issued 20s preview must remain valid for 20s
  const fastAnchorLocal = serverNow + 60_000;
  const fastNowAtStart = advanceServerNow(serverNow, fastAnchorLocal, fastAnchorLocal + 1_000);
  assert.equal(fastNowAtStart, serverNow + 1_000);
  const fastCountdown = previewCountdown(expiresAt, fastNowAtStart);
  assert.equal(fastCountdown.expired, false);
  assert.match(fastCountdown.text, /19s/);

  // Case B: Client wall clock is -60s behind server clock -> after 21s elapsed, preview MUST be expired for both UI & Step-Up canReplay
  const slowAnchorLocal = serverNow - 60_000;
  const slowNowAfterTtl = advanceServerNow(serverNow, slowAnchorLocal, slowAnchorLocal + 21_000);
  assert.equal(slowNowAfterTtl, serverNow + 21_000);
  assert.equal(previewCountdown(expiresAt, slowNowAfterTtl).expired, true);
  assert.equal(slowNowAfterTtl < expiresAt, false);

  // Case C: Clock rollback or negative delta never rewinds serverNow; missing serverNow falls back cleanly
  assert.equal(advanceServerNow(serverNow, fastAnchorLocal, fastAnchorLocal - 5_000), serverNow);
  assert.equal(advanceServerNow(undefined, null, 123_456), 123_456);
  assert.equal(advanceServerNow(0, 100, 200), 200);

  // Case D: Spread quantile price-history validation succeeds under -60s client clock skew when calibrated via serverNow
  const calibratedAt = advanceServerNow(serverNow, slowAnchorLocal, slowAnchorLocal + 500);
  const hourEnd = Math.floor(serverNow / 3_600_000) * 3_600_000;
  const historyPayload = {
    schemaVersion: 1,
    generatedAt: serverNow + 400,
    intervalMs: 3_600_000,
    legs: {
      'binance:BTCUSDT': {
        key: 'binance:BTCUSDT',
        exchange: 'binance',
        symbol: 'BTCUSDT',
        status: 'ready',
        currency: 'USDT',
        identity: JSON.stringify(['binance', 'BTCUSDT', 'BTC', 'USDT', null, 1, null, 'USDT']),
        fetchedAt: serverNow,
        from: hourEnd - 3_600_000,
        to: hourEnd,
        error: '',
        backfillComplete: false,
        points: [{ time: hourEnd, close: 90_000 }],
      },
      'bybit:BTCUSDT': {
        key: 'bybit:BTCUSDT',
        exchange: 'bybit',
        symbol: 'BTCUSDT',
        status: 'ready',
        currency: 'USDT',
        identity: JSON.stringify(['bybit', 'BTCUSDT', 'BTC', 'USDT', null, 1, null, 'USDT']),
        fetchedAt: serverNow,
        from: hourEnd - 3_600_000,
        to: hourEnd,
        error: '',
        backfillComplete: false,
        points: [{ time: hourEnd, close: 90_100 }],
      },
    },
  };
  const pair = { base: 'BTC', longKey: 'binance:BTCUSDT', shortKey: 'bybit:BTCUSDT' };
  // Raw slow client clock (serverNow - 59_500) would fail generatedAt > now + 5_000, whereas calibratedAt succeeds:
  assert.equal(readNativeHistory(historyPayload, pair, slowAnchorLocal + 500), null);
  assert.ok(readNativeHistory(historyPayload, pair, calibratedAt));

  // Source-level contract checks: no raw Date.now() vs expiresAt in Ticket or NativeSingleOrder
  const pageSrc = readFileSync(join(SRC_DIR, 'native-spread/NativeSpreadPage.tsx'), 'utf8');
  const singleSrc = readFileSync(join(SRC_DIR, 'native-spread/NativeSingleOrder.tsx'), 'utf8');
  const chartSrc = readFileSync(join(SRC_DIR, 'native-spread/NativeSpreadChart.tsx'), 'utf8');
  assert.equal(/expiresAt\s*<=\s*Date\.now\(\)|Date\.now\(\)\s*<\s*(?:current|preview)\.expiresAt/.test(pageSrc), false);
  assert.equal(/Date\.now\(\)\s*<\s*preview\.expiresAt/.test(singleSrc), false);
  assert.equal(/readNativeHistory\(raw,\s*pair,\s*Date\.now\(\)\)/.test(chartSrc), false);
});

test('#2 Native Spread read-only / retired-lease fail-closed, revision-0 drift guard, and Step-Up authority scope disable all writes', () => {
  const pausedRule: RuleControlView = {
    id: '11111111-1111-4111-8111-111111111111',
    revision: 0,
    phase: 'holding',
    paused: 'all',
    stopping: false,
    positionVerified: true,
    held: '0.02',
    completed: 1,
    ticket: {
      action: 'open',
      symbol: 'BTCUSDT',
      longVenue: 'binance',
      shortVenue: 'bybit',
      slippageBps: 15,
      quantity: '0.02',
      automation: { openPercent: '0.8', closePercent: '0.1', maxLegUsdt: '2000', rounds: 3 },
    },
  };
  const activeRule: RuleControlView = { ...pausedRule, paused: undefined };
  const targetRefs = [ruleRef(activeRule)];

  // 1) revision === 0 live phase/stopping/closeOnly/paused drift blocks pause replay even when revision stays 0
  assert.equal(canReplayPauseTargets([activeRule], targetRefs, false), true);
  assert.equal(canReplayPauseTargets([activeRule], targetRefs, true), true);
  assert.equal(canReplayPauseTargets([{ ...activeRule, phase: 'review' }], targetRefs, false), false);
  assert.equal(canReplayPauseTargets([{ ...activeRule, phase: 'ended' }], targetRefs, false), false);
  assert.equal(canReplayPauseTargets([{ ...activeRule, stopping: true }], targetRefs, false), false);
  assert.equal(canReplayPauseTargets([{ ...activeRule, closeOnly: true }], targetRefs, true), false);
  assert.equal(canReplayPauseTargets([{ ...activeRule, paused: 'open' }], targetRefs, true), false);
  assert.equal(canReplayPauseTargets([{ ...activeRule, paused: 'open' }], targetRefs, false), true);
  assert.equal(canReplayPauseTargets([{ ...activeRule, revision: undefined }], targetRefs, false), false);
  assert.equal(canReplayPauseTargets([], targetRefs, false), false);

  // 2) RuleMaintenance live drift guard (held, completed, working/review/ended, positionVerified, paused='open' vs edit)
  const baseExpected = { id: pausedRule.id, revision: 0, held: '0.02', completed: 1 };
  assert.equal(canReplayRuleMaintenance(pausedRule, 'edit', baseExpected), true);
  assert.equal(canReplayRuleMaintenance(pausedRule, 'resume', baseExpected), true);
  assert.equal(canReplayRuleMaintenance({ ...pausedRule, paused: 'open' }, 'edit', baseExpected), false);
  assert.equal(canReplayRuleMaintenance({ ...pausedRule, paused: 'open' }, 'resume', baseExpected), true);
  assert.equal(canReplayRuleMaintenance({ ...pausedRule, phase: 'working' }, 'resume', baseExpected), false);
  assert.equal(canReplayRuleMaintenance({ ...pausedRule, phase: 'review' }, 'resume', baseExpected), false);
  assert.equal(canReplayRuleMaintenance({ ...pausedRule, positionVerified: false }, 'resume', baseExpected), false);
  assert.equal(canReplayRuleMaintenance({ ...pausedRule, stopping: true }, 'resume', baseExpected), false);
  assert.equal(canReplayRuleMaintenance({ ...pausedRule, held: '0.04' }, 'resume', baseExpected), false);
  assert.equal(canReplayRuleMaintenance({ ...pausedRule, completed: 2 }, 'resume', baseExpected), false);
  assert.equal(canReplayRuleMaintenance({ ...pausedRule, id: 'other' }, 'resume', baseExpected), false);

  // 3) Component fail-closed wiring checks across NativeRuleControls, NativeSingleOrder, and NativeSpreadPage
  const ruleCtrlSrc = readFileSync(join(SRC_DIR, 'native-spread/NativeRuleControls.tsx'), 'utf8');
  const singleSrc = readFileSync(join(SRC_DIR, 'native-spread/NativeSingleOrder.tsx'), 'utf8');
  const pageSrc = readFileSync(join(SRC_DIR, 'native-spread/NativeSpreadPage.tsx'), 'utf8');
  assert.match(ruleCtrlSrc, /const blocked = stale \|\| Boolean\(writeDisabledReason\);/);
  assert.match(ruleCtrlSrc, /canReplayPauseTargets\(latestRules\.current,\s*targetRefs,\s*batch\)/);
  assert.match(ruleCtrlSrc, /canReplayRuleMaintenance\(latestRule\.current,\s*action,\s*expected\)/);
  assert.match(singleSrc, /const nativeHere = captureNative\?\.\(\);/);
  assert.match(singleSrc, /readServerNow\(\) < preview\.expiresAt/);
  assert.match(pageSrc, /if \(!writable \|\| refreshing\) return;/);
  assert.match(pageSrc, /if \(stoppingId \|\| writeDisabledReason\) return;/);
  assert.match(pageSrc, /stale=\{stale \|\| formLocked \|\| Boolean\(writeDisabledReason\)\}/);
});

test('#3 resolveCurrentPairRate & nativeBookNow calibrate client clock skew and gate non-ready/resuming/offline states', () => {
  const serverNow = 1_800_000_000_000;
  const fetchedAt = serverNow - 1_000;
  const receivedAt = serverNow - 45_000; // Browser clock is 45s behind server!
  const pairRate = {
    symbol: 'BTCUSDT',
    longVenue: 'binance' as const,
    shortVenue: 'bybit' as const,
    long: { rate: 0.0001, intervalHours: 8, rate8h: 0.0001, annualized: 0.1095, nextAt: serverNow + 10_000, validUntil: serverNow + 60_000, observedAt: fetchedAt, source: 'rest' as const },
    short: { rate: 0.0003, intervalHours: 8, rate8h: 0.0003, annualized: 0.3285, nextAt: serverNow + 10_000, validUntil: serverNow + 60_000, observedAt: fetchedAt, source: 'rest' as const },
    net8h: 0.0002,
    netAnnualized: 0.219,
  };

  // 1) Raw slow browser clock would falsely hit fetchedAt - localNow > 5_000; calibrated clock accepts fresh funding
  const calibratedStart = nativeBookNow(serverNow, fetchedAt, receivedAt, receivedAt + 500);
  const readyRes = resolveCurrentPairRate(pairRate, { status: 'ready', error: null, fetchedAt }, calibratedStart);
  assert.equal(readyRes.issue, '');
  assert.equal(readyRes.item, pairRate);

  // 2) Once 11s elapse locally, calibrated clock crosses server nextAt (+10s) and immediately expires the funding rate
  const calibratedPastNext = nativeBookNow(serverNow, fetchedAt, receivedAt, receivedAt + 11_000);
  const expiredRes = resolveCurrentPairRate(pairRate, { status: 'ready', error: null, fetchedAt }, calibratedPastNext);
  assert.equal(expiredRes.item, undefined);
  assert.equal(expiredRes.issue, '当前费率已过期');

  // 3) Paused, resuming, reloading, offline, and error states never expose unverified rates
  for (const [resource, expected] of [
    [{ status: 'paused', error: null, fetchedAt }, '当前费率待刷新'],
    [{ status: 'ready', resuming: true, error: null, fetchedAt }, '当前费率待刷新'],
    [{ status: 'loading', error: null }, '读取中…'],
    [{ status: 'offline', error: null, fetchedAt }, '网络离线，待刷新'],
    [{ status: 'ready', error: new Error('timeout'), fetchedAt }, '当前读取失败'],
  ] as const) {
    const out = resolveCurrentPairRate(pairRate, resource, calibratedStart);
    assert.equal(out.item, undefined);
    assert.equal(out.issue, expected);
  }
});

test('#4 ArbitrageDesk & Overview block mid-write navigation/remount on both channels and revoke CrossTab on catalog denial', () => {
  const deskSrc = readFileSync(join(SRC_DIR, 'arbitrage/ArbitrageDesk.tsx'), 'utf8');
  const overviewSrc = readFileSync(join(SRC_DIR, 'arbitrage/Overview.tsx'), 'utf8');
  const importBtnSrc = readFileSync(join(SRC_DIR, 'monitor-perpetual/CrossExImportButton.tsx'), 'utf8');
  const customPairSrc = readFileSync(join(SRC_DIR, 'crossex/CrossExCustomPairPanel.tsx'), 'utf8');
  const nativePageSrc = readFileSync(join(SRC_DIR, 'native-spread/NativeSpreadPage.tsx'), 'utf8');
  const nativeSingleSrc = readFileSync(join(SRC_DIR, 'native-spread/NativeSingleOrder.tsx'), 'utf8');

  assert.match(deskSrc, /原生跨所请求处理中，请稍后再切换或对比/);
  assert.match(deskSrc, /function open\(item: Selection\)\s*\{\s*if \(wait\) return;/);
  assert.match(deskSrc, /<Overview\b[^>]*busyReason=\{wait\}/);
  assert.match(overviewSrc, /disabled=\{!!busyReason\}\s*title=\{busyReason\}/);
  assert.match(nativePageSrc, /const ticketBusy = confirming \|\| lookup !== null;/);
  assert.match(nativeSingleSrc, /onBusyChange\?\.\(confirming\)/);
  assert.match(importBtnSrc, /useCrossCatalogGuard\(entry\.denied\)/);
  assert.match(importBtnSrc, /addEventListener\('visibilitychange'/);
  assert.match(customPairSrc, /useCrossCatalogGuard\(denied\)/);
});

test('#5 CrossEx generic pairs fail-closed on single-leg residuals, qty-ratio drift, and third-contract holdings', () => {
  const btcPair: PairConfig = {
    id: 'custom-btc',
    legA: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_BTC_USDT', side: 'LONG' },
    legB: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_BTC_USDT', side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '1',
  };
  const pepePair: PairConfig = {
    id: 'spread',
    legA: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_1000PEPE_USDT', side: 'LONG' },
    legB: { venue: 'OKX', symbol: 'OKX_FUTURE_PEPE_USDT', side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '1000',
  };
  const ewyPair = PAIR_PRESETS.find(p => p.id === 'bn-koru-gate-ewy-3x')!;

  function makeState(ownedBySymbol: Record<string, string>, withAccount = true): State {
    const owned = {
      GATE: ownedBySymbol.GATE_FUTURE_KORU_USDT ?? '0',
      BINANCE: ownedBySymbol.BINANCE_FUTURE_KORU_USDT ?? '0',
      OKX: ownedBySymbol.OKX_FUTURE_KORU_USDT ?? '0',
    };
    return {
      now: 1_800_000_000_000,
      configured: true,
      sessionScope: 'a'.repeat(64),
      bindingVersion: 'b1',
      revision: 5,
      leverageBlocked: null,
      pendingLeverage: null,
      accountError: null,
      owned,
      ownedBySymbol,
      account: withAccount ? {
        uid: 'u1',
        at: 1_800_000_000_000,
        available: '10000',
        openBlocked: null,
        openOrders: [],
        positions: owned,
        positionsBySymbol: ownedBySymbol,
        leverage: { GATE: '10', BINANCE: '10', OKX: '10' },
        leverageBySymbol: {},
        risks: {},
      } as unknown as State['account'] : null,
      job: null,
      market: { gate: {} as State['market']['gate'], short: {} as State['market']['short'] },
    } as unknown as State;
  }

  // 1) Generic 1:1 pair with single-leg residual (legA=2, legB=0) or partial hedge (legA=2, legB=-1): MUST fail-closed
  for (const broken of [
    { BINANCE_FUTURE_BTC_USDT: '2' },
    { BYBIT_FUTURE_BTC_USDT: '-2' },
    { BINANCE_FUTURE_BTC_USDT: '2', BYBIT_FUTURE_BTC_USDT: '-1' },
  ]) {
    for (const withAccount of [true, false]) {
      const st = makeState(broken, withAccount);
      assert.equal(availableToCloseForPair(st, btcPair), '');
      assert.match(ownershipError(st, { action: 'open', short: 'BINANCE', pair: btcPair, qty: '1' }) ?? '', /一键平衡|残腿/);
      assert.match(ownershipError(st, { action: 'close', short: 'BINANCE', pair: btcPair, qty: '1' }) ?? '', /一键平衡|残腿|可平/);
    }
  }

  // 2) PEPE 1000x qty pair: exact 2 vs -2000 passes; 2 vs -1000 (wrong ratio) fails closed
  const pepeMatched = makeState({ BINANCE_FUTURE_1000PEPE_USDT: '2', OKX_FUTURE_PEPE_USDT: '-2000' });
  assert.equal(availableToCloseForPair(pepeMatched, pepePair), '2');
  assert.equal(ownershipError(pepeMatched, { action: 'close', short: 'OKX', pair: pepePair, qty: '2' }), null);

  const pepeDrifted = makeState({ BINANCE_FUTURE_1000PEPE_USDT: '2', OKX_FUTURE_PEPE_USDT: '-1000' });
  assert.equal(availableToCloseForPair(pepeDrifted, pepePair), '');
  assert.match(ownershipError(pepeDrifted, { action: 'close', short: 'OKX', pair: pepePair, qty: '1' }) ?? '', /一键平衡/);

  // 3) Third-symbol holding blocks availableToCloseForPair as well as ownershipError
  const thirdSym = makeState({ BINANCE_FUTURE_BTC_USDT: '2', BYBIT_FUTURE_BTC_USDT: '-2', OKX_FUTURE_ETH_USDT: '1' });
  assert.equal(availableToCloseForPair(thirdSym, btcPair), '');
  assert.match(ownershipError(thirdSym, { action: 'close', short: 'BINANCE', pair: btcPair, qty: '2' }) ?? '', /其他合约/);

  // 4) Notional pair allows price-induced ratio drift when both legs are held, but rejects one-leg missing
  const ewyValid = makeState({ BINANCE_FUTURE_KORU_USDT: '-10', GATE_FUTURE_EWY_USDT: '58' });
  assert.equal(availableToCloseForPair(ewyValid, ewyPair), '10');
  assert.equal(ownershipError(ewyValid, { action: 'close', short: 'BINANCE', pair: ewyPair, qty: '10' }), null);

  const ewyBroken = makeState({ BINANCE_FUTURE_KORU_USDT: '-10', GATE_FUTURE_EWY_USDT: '0' });
  assert.equal(availableToCloseForPair(ewyBroken, ewyPair), '');
  assert.match(ownershipError(ewyBroken, { action: 'close', short: 'BINANCE', pair: ewyPair, qty: '10' }) ?? '', /残缺/);
});

test('#6 CrossEx generic position-backed leverageDraft never falls back to 0 notional / Tier 1 and BalanceBox rejects blank slippage coercion', () => {
  const now = 1_800_000_000_000;
  const sym = 'LIGHTER_FUTURE_AVNT_USDC';
  const tiers = [
    { min: '0', max: '10000', leverage: '20', maintenance: '0.02', deduction: '0' },
    { min: '10000', max: '100000', leverage: '5', maintenance: '0.05', deduction: '0' },
  ];
  const baseQuote = {
    venue: 'LIGHTER',
    symbol: sym,
    mark: '2.5',
    markAt: now,
    ruleAt: now,
    rule: { tiers },
  };
  const baseAccount = {
    uid: 'u-lev',
    at: now,
    available: '1000',
    openBlocked: null,
    positions: { GATE: '0', BINANCE: '0', OKX: '0' },
    positionsBySymbol: { [sym]: '10000' }, // $25,000 notional -> Tier 2 (max 5x)
    leverage: { GATE: '10', BINANCE: '10', OKX: '10' },
    leverageBySymbol: { [sym]: '5' },
    assetPrices: { USDC: '1' },
    risks: {},
  };
  const run = (quotePatch: Record<string, unknown> | null, accPatch: Record<string, unknown> = {}, target = '4') =>
    leverageDraft({
      revision: 4,
      leverageBlocked: null,
      pendingLeverage: null,
      accountError: null,
      market: {
        gate: (quotePatch === null ? { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_BTC_USDT' } : { ...baseQuote, ...quotePatch }) as State['market']['gate'],
        short: {} as State['market']['short'],
      },
      account: { ...baseAccount, ...accPatch } as unknown as State['account'],
    } as unknown as State, 'LIGHTER', target, now, sym);

  // Valid position in Tier 2 ($25,000): 10x rejected (max 5x), lowering 5x -> 4x needs $1,250 additional IM (> $1,000 available -> rejected!)
  assert.match(run({}, {}, '10').error ?? '', /上限 5×/);
  const loweredShort = run({}, {}, '4');
  assert.equal(loweredShort.request, null);
  assert.match(loweredShort.error ?? '', /可用保证金不足/);
  assert.match(loweredShort.detail, /1250 USD/);
  assert.equal(run({}, { available: '1500' }, '4').request?.symbol, sym);

  // Failure paths: missing quote when lowering, off-screen quote raising never falls back to Tier 1, missing/stale/zero mark, missing USDC FX, stale ruleAt, null positionMaxLeverage, tier overflow
  assert.match(run(null, { available: '5000' }).error ?? '', /切换/);
  const offScreenRaise = run(null, { available: '5000', risks: { [sym]: tiers } }, '12');
  assert.equal(offScreenRaise.error, null);
  assert.equal(offScreenRaise.detail, '提交时核对当前持仓档位上限');
  assert.equal(offScreenRaise.request?.leverage, '12');
  assert.match(run(null, { available: '5000', positionMaxLeverageBySymbol: { [sym]: '10' } }, '12').error ?? '', /上限 10×/);
  assert.match(run({ mark: null }, { available: '5000' }).error ?? '', /标记价缺失或过期/);
  assert.match(run({ mark: '0' }, { available: '5000' }).error ?? '', /标记价缺失或过期/);
  assert.match(run({ markAt: now - 12_000 }, { available: '5000' }).error ?? '', /标记价缺失或过期/);
  assert.match(run({}, { available: '5000', assetPrices: {} }).error ?? '', /汇率/);
  assert.match(run({ ruleAt: now - 30_000 }, { available: '5000' }).error ?? '', /规则或风险档位/);
  assert.match(run({}, { available: '5000', positionMaxLeverageBySymbol: { [sym]: null } }).error ?? '', /持仓杠杆上限无效/);
  assert.match(run({}, { available: '50000', positionsBySymbol: { [sym]: '100000' } }).error ?? '', /超出风险档位/);

  // BalanceBox strict decimal slippage comparison check (no Number("") === 0 coercion)
  const accountSrc = readFileSync(join(SRC_DIR, 'crossex/CrossExAccount.tsx'), 'utf8');
  assert.equal(/Number\(preview\.slippageBps\)\s*===\s*Number\(slippageBps\)/.test(accountSrc), false);
  assert.match(accountSrc, /new Decimal\(preview\.slippageBps\)\.eq\(trimmedSlip\)/);
});

test('#7 Ranking imports reject reduce-only / unverified non-PEPE contracts and CrossEx 409 refusalHint covers all execution/pricing conflicts without reflection leaks', () => {
  const now = 1_800_000_000_000;
  const baseLeg = (exchange: string, symbol: string) => ({
    exchange,
    symbol,
    base: 'BTC',
    rawBase: 'BTC',
    quoteCurrency: 'USDT',
    settlementCurrency: 'USDT',
    multiplier: 1,
    assetClass: 'crypto',
    identitySource: 'fixture',
    identityVerified: true,
    bid: 99_900,
    ask: 100_000,
    mark: 99_950,
    bidAskAt: now,
    markAt: now,
    receivedAt: now,
    fundingAt: now,
    fundingRate: 0.0001,
    fundingIntervalHours: 8,
  });
  const opts = { connected: true, now, staleAfterMs: 10_000, priceMode: 'book' as const, opportunityKind: 'spread' as const };
  const okRow = { base: 'BTC', long: baseLeg('gate', 'BTC_USDT'), short: baseLeg('bybit', 'BTCUSDT') };
  assert.equal(prepareCrossExImport(okRow, opts).href, '#/crossex/GATE_FUTURE_BTC_USDT/BYBIT_FUTURE_BTC_USDT');
  assert.equal(prepareNativeSpreadImport(okRow, opts).href, '#/native-spread/BTCUSDT/gate/bybit');
  assert.equal(nativeOpportunity(okRow), '#/native-spread/BTCUSDT/gate/bybit');

  // Future reduceOnlyAt (> now) is still openable; active reduceOnly / reduceOnlyAt <= now / identityVerified: false are rejected!
  const futureRow = { ...okRow, long: { ...okRow.long, reduceOnlyAt: now + 60_000 } };
  assert.ok(prepareCrossExImport(futureRow, opts).href);
  assert.ok(prepareNativeSpreadImport(futureRow, opts).href);

  for (const patch of [{ reduceOnly: true }, { reduceOnlyAt: now }, { identityVerified: false }]) {
    const badRow = { ...okRow, long: { ...okRow.long, ...patch } };
    assert.equal(prepareCrossExImport(badRow, opts).href, null, JSON.stringify(patch));
    assert.equal(prepareNativeSpreadImport(badRow, opts).href, null, JSON.stringify(patch));
    if ('reduceOnly' in patch || 'identityVerified' in patch) {
      assert.equal(nativeOpportunity(badRow), null, JSON.stringify(patch));
    }
    const varRes = prepareVarNativeSpreadImport({
      varItem: { symbol: 'BTC', category: 'crypto', contractType: 'perpetual', marketStatus: 'open', quoteStale: false },
      varSide: 'long',
      extVenue: 'bybit',
      extSymbol: 'BTCUSDT',
      extQuote: { ...okRow.short, ...patch } as Parameters<typeof prepareVarNativeSpreadImport>[0]['extQuote'],
      restAt: now,
      restStaleAfterMs: 30_000,
    }, { connected: true, now });
    assert.equal(varRes.href, null, JSON.stringify(patch));
  }

  // CrossEx 409 precondition_failed refusalHint coverage for newly audited messages + multi-part pricing.errors
  for (const msg of [
    '本批持仓身份已变化或缺失，已停止自动恢复，请人工核对原单与持仓',
    '核仓时原单或任务已变化，请重新核对',
    'BINANCE BTC 盘口缺失或过期',
    'HYPERLIQUID HYPE 开仓容量过期',
    'BYBIT 剩余开仓容量不足',
    'LIGHTER 杠杆或委托名义额超出风险档位上限',
    'OKX PEPE 杠杆 20× 超过当前档位上限 10×，请先调低杠杆',
    'BINANCE 1000PEPE 可开额度不足（剩余 1200.5）',
    'GATE EWY 不支持 RPI 挂单，请切换挂单腿或改选普通 Maker / 双 FOK',
    'BYBIT BTC 计算量 0.0001 低于最小下单量 0.001，请适当增大本批金额',
    '补齐数量低于最小委托量 0.01（含最低名义额），请改用只减平仓模式',
    'BINANCE BTC 吃单滑点超出 10 bp 上限；BYBIT BTC 盘口深度不足以覆盖 2.5 股',
    '原请求仍在处理中，暂不能封存',
    '自动补齐无法核实保证金档位',
    '缺少 USDC 估值',
    '缺少 USDC 折 USD 实时估值',
    '原生跨所 ADL 未结清，双腿合约占用（L205 隔离）',
    '原生跨所人工接管后原委托或持仓仍待核实（L205 隔离）',
    'CrossEx GATE_FUTURE_PEPE_USDT 存在跨策略 L205 冲突',
  ]) {
    const hint = refusalHint(409, 'precondition_failed', msg);
    assert.ok(hint && hint.endsWith('。'), `Expected refusalHint for: ${msg}`);
    const confirmed = confirmedRefusal('cx-v1-test', hint, new Error('原请求 cx-v1-test 已被拒绝，未派发。'));
    const prefix = msg.split('；')[0]!.split('，')[0]!;
    assert.ok(confirmed?.includes(prefix));
  }

  // Strict anti-reflection: untrusted / injected strings or wrong status/code still return undefined
  for (const bad of [
    'BINANCE BTC<script> 盘口缺失或过期',
    'UNKNOWN BTC 盘口缺失或过期',
    '请核对参数范围和小数格式（__proto__）',
    'BINANCE BTC 盘口缺失或过期；injected text',
  ]) {
    assert.equal(refusalHint(409, 'precondition_failed', bad), undefined, `Must reject: ${bad}`);
  }
  assert.equal(refusalHint(403, 'precondition_failed', 'BINANCE BTC 盘口缺失或过期'), undefined);
  assert.equal(parseSymbolInfo('BINANCE_FUTURE_1000PEPE_USDT')?.base, '1000PEPE');

  // Native Spread 409 native_order_pending & account_busy friendly Chinese hints without raw code exposure or proxy reflection
  const pendingDetail = nativeConfirmedRefusalDetail(new ApiError('<injected>', 409, 'native_order_pending'));
  assert.equal(pendingDetail, '前次人工接管仍有待核对的原委托或持仓，请先刷新核实或确认人工处理后再发起新委托。');
  assert.ok(!pendingDetail.includes('native_order_pending') && !pendingDetail.includes('<injected>'));
  assert.equal(nativeConfirmedRefusalDetail(new ApiError('unknown', 409, 'unknown_code')), undefined);
  assert.equal(nativeConfirmedRefusalDetail(new ApiError('forbidden', 403, 'native_order_pending')), undefined);

  const busyCex = classifyNativeAccountWriteFailure(
    new ApiError('该 Bitget 账户有未结束任务或 ADL 同步减仓原单待核，请先完成核对再更换或移除账户', 409, 'account_busy'),
  );
  assert.deepEqual(busyCex, {
    expired: false,
    message: '该 Bitget 账户有未结束任务或 ADL 同步减仓原单待核，请先完成核对再更换或移除账户',
    needsReload: false,
  });
  const busyCodeOnly = classifyNativeAccountWriteFailure(new ApiError('account_busy', 409, 'account_busy'));
  assert.equal(busyCodeOnly.expired, false);
  if (!busyCodeOnly.expired) {
    assert.equal(busyCodeOnly.needsReload, false);
    assert.ok(!busyCodeOnly.message.includes('account_busy') && busyCodeOnly.message.includes('请先完成核对'));
  }
  const busyVar = saveFailure(
    new ApiError('该 Variational 钱包仍有人工接管后待核实的原委托或持仓，请先刷新核实或确认人工处理后再更换或移除钱包', 409, 'account_busy'),
  );
  assert.deepEqual(busyVar, {
    message: '该 Variational 钱包仍有人工接管后待核实的原委托或持仓，请先刷新核实或确认人工处理后再更换或移除钱包',
    reload: false,
  });
  const busyVarCodeOnly = saveFailure(new ApiError('', 409, 'account_busy'));
  assert.equal(busyVarCodeOnly.reload, false);
  assert.ok(!busyVarCodeOnly.message.includes('account_busy') && busyVarCodeOnly.message.includes('Variational'));
});
