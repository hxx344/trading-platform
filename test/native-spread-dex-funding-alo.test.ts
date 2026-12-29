import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { recoverAddress } from 'ethers';
import { addressOf } from '../src/core/secp256k1.ts';
import { VenueError, type AccountBalanceSnapshot, type NativePositionsSnapshot, type OrderReport, type OrderRequest, type PlaceOptions, type VenueConnector } from '../src/connector.ts';
import { ACCOUNT_MODES, accountKey, ContractError, VENUE_SETTLE_ASSET, type AccountBinding, type AccountSnapshot, type Confirm, type Instrument, type Quote, type Venue } from '../src/contracts.ts';
import { add, cmp, isZero, mul, sub } from '../src/decimal.ts';
import { createExecutor } from '../src/executor.ts';
import { AsterClient, POST_ONLY_REJECT_CODE, RequestBudget } from '../src/live/aster-client.ts';
import { createAsterMarket } from '../src/live/aster-market.ts';
import { asterDigest, pythonUrlencode } from '../src/live/aster-signing.ts';
import { createAsterConnector } from '../src/live/aster.ts';
import { createHlXyzConnector, createHyperliquidConnector, toCloid } from '../src/live/hyperliquid.ts';
import { signL1Action, type PackValue } from '../src/live/hyperliquid-signing.ts';
import { DEX_FUNDING_RULE_VENUES, FIRST_LEG_MAKER_VENUES, FUNDING_RULE_VENUES, nativeIntent, nativeMakerLeadIsShort, parseNativeTicket, type NativeTicket } from '../src/native-contracts.ts';
import {
  adlClientOrderId, classifyExternalAdlEvent, createNativeAdlGuard, NATIVE_ADL_TIERS,
  planNativeAdlReduction, selectNativeAdlTier, stepNativeAdlIncident,
} from '../src/native-spread/adl-guard.ts';
import {
  advanceNegativeFundingStreak, detectFundingLegSwitch, evaluateFundingPayback,
  evaluateSettlementCloseFreeze, fundingSignal, POST_SETTLEMENT_FREEZE_WINDOW_MS, type FundingQuoteRow,
} from '../src/native-spread/funding-guard.ts';
import { nativeSpreadExecution } from '../src/service/executor-capabilities.ts';
import { nativeSpreadHttp } from '../src/native-spread/module-http.ts';
import { decodeRule, encodeRule, type Rule } from '../src/native-spread/records.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';
import { openStore } from '../src/store.ts';
import { checkNativePreview, makeNativeTicket, nativeFundingSummary, type NativeForm } from '../web/src/native-spread/native-spread-form.ts';
import { nativePreview } from '../web/src/native-spread/native-spread-requests.ts';
import { newRequestId, RequestIds } from '../web/src/shared/request-ids.ts';
import { tradeRequestIdForDomain } from '../src/trade-request.ts';
import { SESSION } from './harness.ts';

type ConnectorQueryOptions = Parameters<VenueConnector['query']>[2];

const confirm = (previewId: string): Confirm => ({ previewId, requestId: randomUUID(), confirmLive: true });

interface ScriptedDexVenue {
  venue: Venue;
  accountId: string;
  binding: AccountBinding;
  connector: VenueConnector;
  positionMode: 'one-way' | 'hedge';
  contractSize: string;
  accountDelayMs: number;
  bid: string;
  ask: string;
  assetClass: 'crypto' | 'equity';
  tickSize: string;
  quantityStep: string;
  minQuantity: string;
  minNotional: string;
  longQty: string;
  shortQty: string;
  shortUnrealizedPnl: string;
  shortEntryPrice: string;
  placed: { request: OrderRequest; options: PlaceOptions }[];
  queried: string[];
  queryOptions: ConnectorQueryOptions[];
  canceled: string[];
  accountReads: number;
  orders: Map<string, OrderReport>;
  onPlace?: (request: OrderRequest, options: PlaceOptions) => OrderReport | Promise<OrderReport>;
  onQuery?: (request: OrderRequest, remoteId?: string | null, options?: ConnectorQueryOptions) => OrderReport | null | Promise<OrderReport | null>;
  onCancel?: (request: OrderRequest, remoteId?: string | null) => OrderReport | Promise<OrderReport>;
}

function createScriptedDexVenue(
  venue: Venue,
  now: () => number,
  options: {
    positionMode?: 'one-way' | 'hedge';
    contractSize?: string;
    accountDelayMs?: number;
    postOnly?: boolean;
    cancelable?: boolean;
    assetClass?: 'crypto' | 'equity';
    bid?: string;
    ask?: string;
    tickSize?: string;
    quantityStep?: string;
    minQuantity?: string;
    minNotional?: string;
  } = {},
): ScriptedDexVenue {
  const positionMode = options.positionMode ?? 'one-way';
  const accountId = `0x${venue.replace(/[^a-z0-9]/gi, '').padEnd(40, 'a').slice(0, 40)}`;
  const binding: AccountBinding = {
    venue,
    environment: 'mainnet',
    accountId,
    accountMode: ACCOUNT_MODES[venue][0]!,
    credentialVersion: 1,
  };
  const settle = VENUE_SETTLE_ASSET[venue];
  const state: ScriptedDexVenue = {
    venue,
    accountId,
    binding,
    connector: null as unknown as VenueConnector,
    positionMode,
    contractSize: options.contractSize ?? '1',
    accountDelayMs: options.accountDelayMs ?? 0,
    bid: options.bid ?? '3000',
    ask: options.ask ?? '3001',
    assetClass: options.assetClass ?? 'crypto',
    tickSize: options.tickSize ?? '0.1',
    quantityStep: options.quantityStep ?? '0.01',
    minQuantity: options.minQuantity ?? '0.01',
    minNotional: options.minNotional ?? '5',
    longQty: '0',
    shortQty: '0',
    shortUnrealizedPnl: '0',
    shortEntryPrice: '3000',
    placed: [],
    queried: [],
    queryOptions: [],
    canceled: [],
    accountReads: 0,
    orders: new Map(),
  };

  let seq = 1;
  const applyPositionFill = (request: OrderRequest, deltaQty: string) => {
    if (isZero(deltaQty)) return;
    if (request.reduceOnly) {
      if (request.positionSide === 'long') {
        state.longQty = cmp(state.longQty, deltaQty) > 0 ? sub(state.longQty, deltaQty) : '0';
      } else {
        state.shortQty = cmp(state.shortQty, deltaQty) > 0 ? sub(state.shortQty, deltaQty) : '0';
      }
    } else if (request.positionSide === 'long') {
      state.longQty = add(state.longQty, deltaQty);
    } else {
      state.shortQty = add(state.shortQty, deltaQty);
    }
  };

  const connector: VenueConnector = {
    venue,
    capabilities: {
      transport: 'live',
      clientOrderId: venue !== 'variational',
      queryByClientOrderId: venue !== 'variational',
      cancelByClientOrderId: options.cancelable ?? (venue !== 'lighter' && venue !== 'rh-lighter' && venue !== 'variational'),
      cancelable: options.cancelable ?? (venue !== 'lighter' && venue !== 'rh-lighter' && venue !== 'variational'),
      maxClientOrderIdLength: 36,
      ...(options.postOnly ?? FIRST_LEG_MAKER_VENUES.includes(venue) ? { postOnly: true } : {}),
      requestValidityMs: 30_000,
    },
    available: () => true,
    matchesBinding: b => b.venue === venue && b.accountId === accountId && b.credentialVersion === 1,
    async instrument(symbol): Promise<Instrument> {
      return {
        venue,
        symbol,
        kind: 'linear-perpetual',
        settleAsset: settle,
        contractSize: state.contractSize,
        tickSize: state.tickSize,
        quantityStep: state.quantityStep,
        minQuantity: state.minQuantity,
        maxQuantity: '10000',
        maxMarketQuantity: '10000',
        minNotional: state.minNotional,
        assetClass: state.assetClass,
        catalogVersion: `${venue}-v1`,
      };
    },
    async quote(symbol): Promise<Quote> {
      const at = now();
      return {
        venue,
        symbol,
        bid: state.bid,
        ask: state.ask,
        sourceTime: at,
        receivedAt: at,
        connectionGeneration: 1,
        sequence: at,
        complete: true,
      };
    },
    async account(_b, symbols): Promise<AccountSnapshot> {
      if (state.accountDelayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, state.accountDelayMs));
      }
      state.accountReads += 1;
      const symbol = symbols[0]!;
      const positions = [
        ...(!isZero(state.longQty) ? [{ symbol, side: 'long' as const, quantity: state.longQty }] : []),
        ...(!isZero(state.shortQty) ? [{ symbol, side: 'short' as const, quantity: state.shortQty }] : []),
      ];
      const openOrders = [...state.orders.values()]
        .filter(o => !o.terminal && o.symbol === symbol)
        .map(o => ({ symbol: o.symbol, clientOrderId: o.clientOrderId, remoteId: o.remoteId ?? '0' }));
      return {
        venue,
        accountId,
        positionModes: Object.fromEntries(symbols.map(s => [s, state.positionMode])),
        positions,
        openOrders,
        receivedAt: now(),
      };
    },
    async place(_b, request, placeOpts): Promise<OrderReport> {
      if (state.positionMode === 'hedge' && placeOpts.positionMode !== 'hedge') {
        throw new VenueError('not-sent', `${venue} 双向持仓必须传入 positionMode=hedge（实际 ${String(placeOpts.positionMode)}）`);
      }
      placeOpts.beforeSend();
      state.placed.push({ request, options: placeOpts });
      if (state.onPlace) {
        const custom = await state.onPlace(request, placeOpts);
        const prevFilled = state.orders.get(request.clientOrderId)?.filledQuantity ?? '0';
        if (cmp(custom.filledQuantity, prevFilled) > 0) {
          applyPositionFill(request, sub(custom.filledQuantity, prevFilled));
        }
        state.orders.set(request.clientOrderId, custom);
        return custom;
      }
      const remoteId = String(9000 + seq++);
      if (request.timeInForce === 'gtx') {
        const crosses = request.side === 'buy'
          ? cmp(request.limitPrice!, state.ask) >= 0
          : cmp(request.limitPrice!, state.bid) <= 0;
        if (crosses) {
          throw new VenueError('rejected', `${venue} Post-Only 触盘拒单`, { reasonCode: 'price_moved' });
        }
        const resting: OrderReport = {
          clientOrderId: request.clientOrderId,
          remoteId,
          symbol: request.symbol,
          side: request.side,
          quantity: request.quantity,
          filledQuantity: '0',
          averagePrice: null,
          status: 'new',
          terminal: false,
          updatedAt: now(),
        };
        state.orders.set(request.clientOrderId, resting);
        return resting;
      }
      const price = request.side === 'buy' ? state.ask : state.bid;
      if (request.type === 'limit' && request.limitPrice !== null) {
        const misses = request.side === 'buy'
          ? cmp(request.limitPrice, state.ask) < 0
          : cmp(request.limitPrice, state.bid) > 0;
        if (misses) {
          const expired: OrderReport = {
            clientOrderId: request.clientOrderId,
            remoteId,
            symbol: request.symbol,
            side: request.side,
            quantity: request.quantity,
            filledQuantity: '0',
            averagePrice: null,
            status: 'canceled',
            terminal: true,
            updatedAt: now(),
          };
          state.orders.set(request.clientOrderId, expired);
          return expired;
        }
      }
      applyPositionFill(request, request.quantity);
      const filled: OrderReport = {
        clientOrderId: request.clientOrderId,
        remoteId,
        symbol: request.symbol,
        side: request.side,
        quantity: request.quantity,
        filledQuantity: request.quantity,
        averagePrice: price,
        status: 'filled',
        terminal: true,
        updatedAt: now(),
      };
      state.orders.set(request.clientOrderId, filled);
      return filled;
    },
    async query(_b, request, opts): Promise<OrderReport | null> {
      if (state.positionMode === 'hedge' && opts.positionMode !== 'hedge') {
        throw new VenueError('not-sent', `${venue} 双向持仓查单必须传入 positionMode=hedge（实际 ${String(opts.positionMode)}）`);
      }
      state.queried.push(request.clientOrderId);
      state.queryOptions.push(opts);
      if (state.onQuery) return state.onQuery(request, opts.remoteId, opts);
      return state.orders.get(request.clientOrderId) ?? null;
    },
    async cancel(_b, request, opts): Promise<OrderReport> {
      opts.beforeSend();
      state.canceled.push(request.clientOrderId);
      if (state.onCancel) {
        const custom = await state.onCancel(request, opts.remoteId);
        const prevFilled = state.orders.get(request.clientOrderId)?.filledQuantity ?? '0';
        if (cmp(custom.filledQuantity, prevFilled) > 0) {
          applyPositionFill(request, sub(custom.filledQuantity, prevFilled));
        }
        state.orders.set(request.clientOrderId, custom);
        return custom;
      }
      const existing = state.orders.get(request.clientOrderId);
      if (!existing) throw new VenueError('uncertain', '撤单后查无原委托');
      if (existing.terminal) return existing;
      const canceled: OrderReport = { ...existing, status: 'canceled', terminal: true, updatedAt: now() };
      state.orders.set(request.clientOrderId, canceled);
      return canceled;
    },
    async nativePositions(): Promise<NativePositionsSnapshot> {
      const rows: NativePositionsSnapshot['positions'] = [];
      if (!isZero(state.longQty)) {
        const baseLong = mul(state.longQty, state.contractSize);
        rows.push({
          symbol: 'ETHUSDT', venueSymbol: 'ETH', canonicalBase: 'ETH', assetClass: state.assetClass, tradableNative: true,
          side: 'long', quantity: baseLong, contracts: state.longQty, contractSize: state.contractSize,
          entryPrice: '3000', markPrice: state.bid, notional: String(Number(baseLong) * Number(state.bid)),
          unrealizedPnl: '0', leverage: '5', liquidationPrice: '2400', updatedAt: now(), quoteCurrency: settle, marginMode: 'cross',
        });
      }
      if (!isZero(state.shortQty)) {
        const baseShort = mul(state.shortQty, state.contractSize);
        rows.push({
          symbol: 'ETHUSDT', venueSymbol: 'ETH', canonicalBase: 'ETH', assetClass: state.assetClass, tradableNative: true,
          side: 'short', quantity: baseShort, contracts: state.shortQty, contractSize: state.contractSize,
          entryPrice: state.shortEntryPrice, markPrice: state.ask, notional: String(Number(baseShort) * Number(state.ask)),
          unrealizedPnl: state.shortUnrealizedPnl, leverage: '5', liquidationPrice: '3600', updatedAt: now(), quoteCurrency: settle, marginMode: 'cross',
        });
      }
      return { venue, accountId, positions: rows, receivedAt: now() };
    },
    async accountBalance(): Promise<AccountBalanceSnapshot> {
      const currency = settle === 'USDG' ? 'USDG' : settle === 'USDC' ? 'USDC' : 'USDT';
      return {
        venue, accountId, currency, equity: '50000', available: '40000', walletBalance: '50000',
        unrealizedPnl: '0', initialMargin: '10000', maintMargin: '1000', usdt: null, receivedAt: now(),
      };
    },
  };

  state.connector = connector;
  return state;
}

function makeDexExecutorHarness(venueNames: readonly Venue[], initialClock = Date.UTC(2026, 11, 25, 2, 10, 0)) {
  const dir = mkdtempSync(join(tmpdir(), 'pa-dex-alo-'));
  const file = join(dir, 'executor.sqlite');
  const clock = { now: initialClock, mono: 1_000 };
  const now = () => clock.now;
  const venues = new Map<Venue, ScriptedDexVenue>(
    venueNames.map(v => [v, createScriptedDexVenue(v, now)]),
  );
  const quotes = new Map<string, FundingQuoteRow>();
  const store = openStore(file);
  const connectors = [...venues.values()].map(v => v.connector);
  let liveRules: ReturnType<typeof createNativeRules> | null = null;

  const ex = createExecutor({
    store,
    environment: 'mainnet',
    connectors,
    now,
    budgets: {
      callTimeoutMs: 200,
      chaseRepriceMs: 2_000,
      cancelAttempts: 3,
      cancelRetryMs: 1_000,
      absentChecks: 2,
      absentSpacingMs: 1_000,
      unresolvedGraceMs: 15_000,
    },
    nativeRules: (db, hooks) => {
      liveRules = createNativeRules(db, {
        ...hooks,
        monotonicNow: () => clock.mono,
        funding: pair => fundingSignal(pair, (exchange, symbol) => quotes.get(`${exchange}:${symbol}`), clock.now),
      });
      return liveRules;
    },
  });
  assert.equal(ex.acquire(), true);
  for (const v of venues.values()) {
    ex.registerAccount(v.binding);
  }

  const advance = (ms: number) => {
    let left = ms;
    while (left > 0) {
      const step = Math.min(left, 10_000);
      clock.now += step;
      clock.mono += step;
      left -= step;
      ex.acquire();
    }
  };

  const step = async (rounds = 1) => {
    for (let i = 0; i < rounds; i++) {
      await ex.tickNative();
      await ex.tick();
    }
  };

  const dispose = () => {
    ex.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return { clock, venues, quotes, store, ex, rules: () => liveRules!, advance, step, dispose };
}

function setFundingRow(
  quotes: Map<string, FundingQuoteRow>,
  venue: Venue,
  symbol: string,
  now: number,
  ratePerHour: number,
  overrides: Partial<FundingQuoteRow> = {},
) {
  const settle = VENUE_SETTLE_ASSET[venue];
  const nextHour = (Math.floor(now / 3_600_000) + 1) * 3_600_000;
  const base = symbol.replace(/^(?:xyz:|io:)/, '').replace(/(?:-USDT-SWAP|_USDT|USDT)$/, '');
  const exchange = overrides.exchange ?? venue;
  const row: FundingQuoteRow = {
    exchange,
    symbol,
    base,
    quoteCurrency: settle,
    collateralCurrency: settle,
    settlementCurrency: settle,
    multiplier: 1,
    assetClass: 'crypto',
    comparable: true,
    historyIdentity: `${exchange}:${symbol}:v1`,
    listedAt: 1_700_000_000_000,
    delisting: false,
    fundingAt: now,
    fundingRate: ratePerHour,
    fundingIntervalHours: 1,
    nextFundingAt: nextHour,
    bidAskAt: now,
    ...overrides,
  };
  quotes.set(`${exchange}:${symbol}`, row);
}

test('策略 2B：放开六大 DEX 绑定 automation.funding，校验 USDC/USDG/USDT 跨币结算与 1:1 RWA 股票身份', () => {
  assert.deepEqual(DEX_FUNDING_RULE_VENUES, ['hyperliquid', 'hl-xyz', 'lighter', 'rh-lighter', 'variational', 'aster']);
  for (const dex of DEX_FUNDING_RULE_VENUES) {
    assert.equal(FUNDING_RULE_VENUES.includes(dex), true, `${dex} 应纳入 FUNDING_RULE_VENUES`);
  }

  const now = Date.UTC(2026, 11, 25, 3, 15, 0);
  const quotes = new Map<string, FundingQuoteRow>();
  // Hyperliquid 主盘 USDT 计价 + USDC 结算加密合约 vs Lighter USDC
  setFundingRow(quotes, 'hyperliquid', 'ETH', now, -0.00002, { quoteCurrency: 'USDT', settlementCurrency: 'USDC', collateralCurrency: 'USDC' });
  setFundingRow(quotes, 'lighter', 'ETH', now, 0.00006);
  // Lighter RH USDG vs Variational USDC 与 Aster USDT
  setFundingRow(quotes, 'rh-lighter', 'ETH', now, 0.00001);
  setFundingRow(quotes, 'variational', 'ETH', now, 0.00008);
  setFundingRow(quotes, 'aster', 'ETHUSDT', now, 0.00009);

  const hlLighter = fundingSignal({ symbol: 'ETHUSDT', longVenue: 'hyperliquid', shortVenue: 'lighter' }, (e, s) => quotes.get(`${e}:${s}`), now);
  assert.ok(hlLighter);
  assert.equal(hlLighter.crossSettlement, false);
  assert.ok(hlLighter.gapPct > 65, '双边同收：多腿负费率 + 空腿正费率叠加');

  const rhAster = fundingSignal({ symbol: 'ETHUSDT', longVenue: 'rh-lighter', shortVenue: 'aster' }, (e, s) => quotes.get(`${e}:${s}`), now);
  assert.ok(rhAster);
  assert.equal(rhAster.crossSettlement, true);
  assert.deepEqual([rhAster.longSettle, rhAster.shortSettle], ['USDG', 'USDT']);

  // 已核对 1:1 股票 RWA：Variational 0% RWA 多 + HL-XYZ / Entropy(io:) 高正费率空
  setFundingRow(quotes, 'variational', 'NVDA', now, 0, { assetClass: 'equity', base: 'EQUITY:NVDA', rawBase: 'NVDA' });
  setFundingRow(quotes, 'hl-xyz', 'xyz:NVDA', now, 0.00005, { assetClass: 'equity', base: 'EQUITY:NVDA', rawBase: 'NVDA' });
  setFundingRow(quotes, 'hyperliquid', 'io:NVDA', now, 0.00004, { exchange: 'entropy', assetClass: 'equity', base: 'EQUITY:NVDA', rawBase: 'NVDA' });

  const varXyz = fundingSignal({ symbol: 'NVDAUSDT', longVenue: 'variational', shortVenue: 'hl-xyz' }, (e, s) => quotes.get(`${e}:${s}`), now);
  assert.ok(varXyz && varXyz.gapPct > 40);
  const varIo = fundingSignal({ symbol: 'NVDAUSDT', longVenue: 'variational', shortVenue: 'hyperliquid' }, (e, s) => quotes.get(`${e}:${s}`), now);
  assert.ok(varIo && varIo.gapPct > 30);

  // 错误结算币种（如 Binance 伪报 USDC）与伪造股票类别（BTC 标为 equity）必须拒绝
  setFundingRow(quotes, 'binance', 'ETHUSDT', now, 0.00001, { quoteCurrency: 'USDC' });
  assert.equal(fundingSignal({ symbol: 'ETHUSDT', longVenue: 'binance', shortVenue: 'aster' }, (e, s) => quotes.get(`${e}:${s}`), now), null);
  setFundingRow(quotes, 'lighter', 'BTC', now, 0.00005, { assetClass: 'equity', base: 'BTC' });
  setFundingRow(quotes, 'variational', 'BTC', now, 0, { assetClass: 'equity', base: 'BTC' });
  assert.equal(fundingSignal({ symbol: 'BTCUSDT', longVenue: 'variational', shortVenue: 'lighter' }, (e, s) => quotes.get(`${e}:${s}`), now), null);

  // parseNativeTicket 接受全部六大 DEX 资金费扩展参数并拦截越界参数
  const parsed = parseNativeTicket({
    symbol: 'NVDAUSDT', longVenue: 'variational', shortVenue: 'hl-xyz', action: 'open', quantity: '2', slippageBps: 15,
    firstLegMaker: true,
    automation: {
      openPercent: '-0.05', closePercent: '-0.25', maxLegUsdt: '2000', rounds: 2,
      funding: {
        openAnnPct: 20, closeAnnPct: -5, exitSpreadCapPercent: '0.2',
        maxPaybackHours: 12, roundTripFeeBps: 4, negativeExitPeriods: 3, settlementFreeze: true,
      },
    },
  });
  assert.equal(parsed.firstLegMaker, true);
  assert.equal(nativeMakerLeadIsShort(parsed), true, 'Variational 不支持只挂单时自动以 HL-XYZ 空腿为 Alo 首腿');
  assert.deepEqual(parsed.automation?.funding, {
    openAnnPct: 20, closeAnnPct: -5, exitSpreadCapPercent: '0.2',
    maxPaybackHours: 12, roundTripFeeBps: 4, negativeExitPeriods: 3, settlementFreeze: true,
  });
  assert.throws(() => parseNativeTicket({
    ...parsed,
    automation: { ...parsed.automation!, funding: { ...parsed.automation!.funding!, negativeExitPeriods: 1 } },
  }), /2 至 6/);
  assert.throws(() => parseNativeTicket({
    ...parsed,
    automation: { ...parsed.automation!, funding: { ...parsed.automation!.funding!, maxPaybackHours: 0 } },
  }), /0.01 至 720/);
});

test('策略 2B：进场基差 + 费率回本期门禁（maxPaybackHours）、[00m..04m] UTC 防踩踏冻结与 L084 豁免、连续多期负费率退出与换腿建议', async () => {
  // 1. 纯函数边界验证
  const rejectPayback = evaluateFundingPayback({
    openSpreadPercent: '-0.12', // -12 bps 逆向基差
    roundTripFeeBps: 4,         // +4 bps 摩擦 => 16 bps 总成本
    netAnnPct: 87.6,            // 1.0 bp/h => 16 小时回本
    maxPaybackHours: 12,
  });
  assert.equal(rejectPayback.allowed, false);
  assert.ok(Math.abs(rejectPayback.paybackHours - 16) < 1e-6);

  const resonate = evaluateFundingPayback({
    openSpreadPercent: '0.08', // +8 bps 正基差 >= 4 bps 摩擦
    roundTripFeeBps: 4,
    netAnnPct: 35,
    maxPaybackHours: 6,
  });
  assert.equal(resonate.allowed, true);
  assert.equal(resonate.resonant, true);
  assert.equal(resonate.paybackHours, 0);

  const at01m30s = Date.UTC(2026, 11, 25, 4, 1, 30);
  const at04m00s = Date.UTC(2026, 11, 25, 4, 4, 0);
  const at04m01s = Date.UTC(2026, 11, 25, 4, 4, 1);
  assert.equal(POST_SETTLEMENT_FREEZE_WINDOW_MS, 240_000);
  assert.equal(evaluateSettlementCloseFreeze({ nowMs: at01m30s, enabled: true }).frozen, true);
  assert.equal(evaluateSettlementCloseFreeze({ nowMs: at04m00s, enabled: true }).frozen, true);
  assert.equal(evaluateSettlementCloseFreeze({ nowMs: at04m01s, enabled: true }).frozen, false);
  for (const exemptReason of ['stop', 'emergency', 'liquidation', 'adl'] as const) {
    const res = evaluateSettlementCloseFreeze({ nowMs: at01m30s, enabled: true, reason: exemptReason });
    assert.deepEqual([res.frozen, res.exempt, res.exemption], [false, true, exemptReason], `L084 必须 100% 豁免 ${exemptReason}`);
  }
  assert.equal(evaluateSettlementCloseFreeze({ nowMs: at01m30s, enabled: true, isPassiveMaker: true }).frozen, false);

  // 2. 端到端规则驱动验证（Hyperliquid + Lighter + Aster 换腿候选）
  const h = makeDexExecutorHarness(['hyperliquid', 'lighter', 'aster'], Date.UTC(2026, 11, 25, 2, 10, 0));
  try {
    const hl = h.venues.get('hyperliquid')!;
    const lt = h.venues.get('lighter')!;
    const refreshFeeds = (hlRate: number, ltRate: number, asterRate = 0.00012) => {
      setFundingRow(h.quotes, 'hyperliquid', 'ETH', h.clock.now, hlRate);
      setFundingRow(h.quotes, 'lighter', 'ETH', h.clock.now, ltRate);
      setFundingRow(h.quotes, 'aster', 'ETHUSDT', h.clock.now, asterRate);
    };

    // 逆向开仓基差 -15 bps (HL ask=3004.5, LT bid=3000 => -0.1498%)，净费率 87.6% (1 bp/h) => 回本 ~19h > maxPaybackHours=10h
    hl.bid = '3004.0'; hl.ask = '3004.5';
    lt.bid = '3000.0'; lt.ask = '3000.5';
    refreshFeeds(0, 0.0001); // 0.0001 * 8760 * 100 = 87.6%

    const ticket: NativeTicket = {
      symbol: 'ETHUSDT',
      longVenue: 'hyperliquid',
      shortVenue: 'lighter',
      action: 'open',
      quantity: '1',
      slippageBps: 20,
      automation: {
        openPercent: '-0.25',
        closePercent: '-0.5',
        maxLegUsdt: '5000',
        rounds: 1,
        funding: {
          openAnnPct: 25,
          closeAnnPct: -5,
          exitSpreadCapPercent: '0.3',
          maxPaybackHours: 10,
          roundTripFeeBps: 4,
          negativeExitPeriods: 2,
          settlementFreeze: true,
        },
      },
    };
    const plan = await h.ex.nativePreview(ticket, SESSION);
    const { rule: started } = h.ex.startNative(confirm(plan.id), SESSION);

    await h.step();
    let ruleState = h.ex.nativeState().rules.find(r => r.id === started.id)!;
    assert.equal(ruleState.phase, 'waiting');
    assert.match(ruleState.note, /回本周期/);
    assert.equal(hl.placed.length, 0, '回本期超限须拦截建仓');

    // 正基差 + 正净费率共振（HL ask=3000, LT bid=3003 => +10 bps >= 4 bps 摩擦）=> 立即放行开仓
    h.advance(5_000);
    hl.bid = '2999.5'; hl.ask = '3000.0';
    lt.bid = '3003.0'; lt.ask = '3003.5';
    refreshFeeds(-0.00002, 0.00008);
    await h.step(4);
    ruleState = h.ex.nativeState().rules.find(r => r.id === started.id)!;
    assert.equal(ruleState.phase, 'holding');
    assert.equal(ruleState.held, '1');

    // 推进到下一个整点结算后 03:01:20 UTC（位于 [00m00s..04m00s] 冻结窗口内），即使平仓价差达标也暂停主动 Taker 平仓
    const toNextHour01m20s = Date.UTC(2026, 11, 25, 3, 1, 20) - h.clock.now;
    h.advance(toNextHour01m20s);
    hl.bid = '3010.0'; hl.ask = '3010.5';
    lt.bid = '2990.0'; lt.ask = '2990.5'; // close spread = (2990.5 - 3010)/3010 = -0.64% <= -0.5%
    refreshFeeds(-0.00002, 0.00008);
    const placedBeforeFreezeCheck = hl.placed.length;
    await h.step();
    ruleState = h.ex.nativeState().rules.find(r => r.id === started.id)!;
    assert.equal(ruleState.phase, 'holding');
    assert.match(ruleState.note, /每小时整点后前 4 分钟暂停主动市价\/Taker 平仓/);
    assert.equal(hl.placed.length, placedBeforeFreezeCheck, '整点后 4 分钟窗口内禁止主动 Taker 抢跑平仓');

    // 出冻结窗（03:05:00 UTC），恢复常规价差（>-0.5% 但 <=0.3% exitSpreadCapPercent），检验单期负费率毛刺不会误平仓
    h.advance(Date.UTC(2026, 11, 25, 3, 5, 0) - h.clock.now);
    hl.bid = '3000.0'; hl.ask = '3000.5';
    lt.bid = '3000.5'; lt.ask = '3001.0'; // close spread = +0.033% <= 0.3%
    refreshFeeds(0.00005, -0.00005); // net = -87.6% <= -5% (第 1 期)
    await h.step();
    ruleState = h.ex.nativeState().rules.find(r => r.id === started.id)!;
    assert.equal(ruleState.phase, 'holding', '仅 1 期负费率不得触发退出');
    assert.equal(ruleState.fundingExitStreak?.count, 1);
    assert.match(ruleState.note, /连续 1\/2 次采样确认/);

    // 同一采样周期内再次轮询不会重复累加期数
    h.advance(5_000);
    await h.step();
    ruleState = h.ex.nativeState().rules.find(r => r.id === started.id)!;
    assert.equal(ruleState.fundingExitStreak?.count, 1);

    // 下一期费率恢复为正 => 连续负费率计数清零，继续稳健持仓
    h.advance(65_000);
    refreshFeeds(0, 0.00006); // +52.56% > -5%
    await h.step();
    ruleState = h.ex.nativeState().rules.find(r => r.id === started.id)!;
    assert.equal(ruleState.phase, 'holding');
    assert.equal(ruleState.fundingExitStreak?.count, 0);

    // 连续 2 期真实负费率反转（同时 Aster 空腿维持高正费率）=> 第 2 期触发退出并输出换腿建议！
    h.advance(65_000);
    refreshFeeds(0.00004, -0.00004, 0.00012); // 第 1 期
    await h.step();
    assert.equal(h.ex.nativeState().rules.find(r => r.id === started.id)!.phase, 'holding');

    h.advance(65_000);
    refreshFeeds(0.00004, -0.00004, 0.00012); // 第 2 期
    await h.step(4);
    ruleState = h.ex.nativeState().rules.find(r => r.id === started.id)!;
    assert.equal(ruleState.phase, 'ended');
    assert.equal(ruleState.held, '0');
    assert.ok(ruleState.fundingSwitch, '连续负费率退出时应给出同标的更优正费率换腿信号');
    assert.equal(ruleState.fundingSwitch?.shortVenue, 'aster');
    assert.match(ruleState.note, /建议换腿/);

    // L084 验证：即使在 04:01:00 UTC 整点冻结窗口内，手动急停 + emergencyClose 平仓 100% 放行！
    hl.longQty = '1'; lt.shortQty = '1';
    h.advance(Date.UTC(2026, 11, 25, 4, 1, 0) - h.clock.now);
    const emergencyTicket = parseNativeTicket({
      symbol: 'ETHUSDT', longVenue: 'hyperliquid', shortVenue: 'lighter',
      action: 'close', quantity: '1', slippageBps: 30, emergencyClose: true,
    });
    const emergencyPlan = await h.ex.nativePreview(emergencyTicket, SESSION);
    const emergencyConfirm = h.ex.confirm(confirm(emergencyPlan.id), SESSION);
    assert.equal(emergencyConfirm.accepted, true);
    await h.ex.tick();
    await h.ex.tick();
    await h.ex.tick();
    assert.equal(h.ex.jobView(emergencyConfirm.job.id).status, 'completed');
    assert.deepEqual([hl.longQty, lt.shortQty], ['0', '0']);
  } finally {
    h.dispose();
  }
});

test('策略 2B：Hyperliquid / HL-XYZ 实盘连接器 Alo 挂撤单与 Aster GTX Post-Only 编码及拒单分类', async () => {
  const privKey = `0x${'31'.repeat(32)}`;
  const account = addressOf(privKey).toLowerCase();
  const clock = { now: 1_800_000_000_000 };
  const exchangeCalls: Record<string, unknown>[] = [];
  let orderReply: Record<string, unknown> = { status: 'ok', response: { type: 'order', data: { statuses: [{ resting: { oid: 7701 } }] } } };
  let cancelReply: Record<string, unknown> = { status: 'ok', response: { type: 'cancel', data: { statuses: ['success'] } } };
  let statusReply: Record<string, unknown> = { status: 'unknownOid' };
  let fillsReply: Record<string, unknown>[] = [];

  const hlFetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (url.endsWith('/exchange')) {
      exchangeCalls.push(body);
      const action = body.action as Record<string, unknown>;
      return new Response(JSON.stringify(action.type === 'cancelByCloid' ? cancelReply : orderReply), { status: 200 });
    }
    if (body.type === 'metaAndAssetCtxs') {
      return new Response(JSON.stringify([
        { universe: [{ name: 'BTC', szDecimals: 5 }, { name: 'ETH', szDecimals: 4 }] },
        [{ markPx: '65000', midPx: '65000', oraclePx: '65000', funding: '0.00001' }, { markPx: '3000', midPx: '3000', oraclePx: '3000', funding: '0.00002' }],
      ]), { status: 200 });
    }
    if (body.type === 'l2Book') {
      return new Response(JSON.stringify({ coin: body.coin, time: clock.now, levels: [[{ px: '3000.1', sz: '5' }], [{ px: '3000.2', sz: '5' }]] }), { status: 200 });
    }
    if (body.type === 'orderStatus') {
      return new Response(JSON.stringify(statusReply), { status: 200 });
    }
    if (body.type === 'userFillsByTime') {
      return new Response(JSON.stringify(fillsReply), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  const hl = createHyperliquidConnector({
    credentials: () => ({ address: account, privateKey: privKey, validUntil: clock.now + 86_400_000, credentialVersion: 1 }),
    fetchImpl: hlFetch,
    now: () => clock.now,
  });
  const hlXyz = createHlXyzConnector({
    credentials: () => ({ address: account, privateKey: privKey, validUntil: clock.now + 86_400_000, credentialVersion: 1 }),
    fetchImpl: hlFetch,
    now: () => clock.now,
  });
  assert.equal(hl.capabilities.postOnly, true);
  assert.equal(hlXyz.capabilities.postOnly, true);

  const hlBinding: AccountBinding = { venue: 'hyperliquid', environment: 'mainnet', accountId: account, accountMode: 'one-way', credentialVersion: 1 };
  const cid = 'pa1-0123456789abcdef01234567-0';
  const cloid = toCloid(cid)!;
  const aloReq: OrderRequest = {
    clientOrderId: cid, symbol: 'ETHUSDT', side: 'buy', positionSide: 'long',
    quantity: '0.5', type: 'limit', limitPrice: '3000.1', timeInForce: 'gtx', reduceOnly: false,
  };

  // 1. Alo 挂单报文与 EIP-712 签名逐字节一致
  const ack = await hl.place(hlBinding, aloReq, { signal: new AbortController().signal, beforeSend: () => undefined });
  assert.deepEqual([ack.status, ack.terminal, ack.remoteId], ['acknowledged', false, '7701']);
  const sent = exchangeCalls.at(-1)!;
  const wireOrder = ((sent.action as { orders: Record<string, unknown>[] }).orders)[0]!;
  assert.deepEqual(wireOrder.t, { limit: { tif: 'Alo' } });
  assert.equal(wireOrder.c, cloid);
  assert.deepEqual(
    sent.signature,
    signL1Action(sent.action as PackValue, sent.nonce as number, privKey, true, undefined, sent.expiresAfter as number),
  );

  // 2. Alo 触盘拒单明确识别为 rejected + reasonCode: 'price_moved'
  orderReply = {
    status: 'ok',
    response: { type: 'order', data: { statuses: [{ error: 'Post only order would have immediately matched, bbo was 3000.0 / 3000.1. asset=1' }] } },
  };
  await assert.rejects(
    hl.place(hlBinding, aloReq, { signal: new AbortController().signal, beforeSend: () => undefined }),
    (err: unknown) => err instanceof VenueError && err.kind === 'rejected' && err.reasonCode === 'price_moved',
  );

  // 3. 撤单回执成功但查无原单（unknownOid）绝不按零成交放行，必须抛 uncertain（L039/L212）
  statusReply = { status: 'unknownOid' };
  await assert.rejects(
    hl.cancel(hlBinding, aloReq, { signal: new AbortController().signal, beforeSend: () => undefined, remoteId: '7701' }),
    (err: unknown) => err instanceof VenueError && err.kind === 'uncertain',
  );

  // 4. 撤单期间部分成交：cancelByCloid 后查单与 userFillsByTime 两头核实 tif='Alo' 实成 0.2
  statusReply = {
    status: 'order',
    order: {
      status: 'canceled',
      statusTimestamp: clock.now,
      order: {
        oid: 7701, cloid, coin: 'ETH', side: 'B', limitPx: '3000.1',
        origSz: '0.5', sz: '0.3', tif: 'Alo', reduceOnly: false, timestamp: clock.now - 1_000,
      },
    },
  };
  fillsReply = [{ oid: 7701, tid: 501, coin: 'ETH', sz: '0.2', px: '3000.1' }];
  const canceledReport = await hl.cancel(hlBinding, aloReq, { signal: new AbortController().signal, beforeSend: () => undefined, remoteId: '7701' });
  assert.deepEqual([canceledReport.status, canceledReport.terminal, canceledReport.filledQuantity, canceledReport.averagePrice], ['canceled', true, '0.2', '3000.1']);

  // 5. Aster GTX Post-Only 与 -5022 触盘拒单分类
  const asterSignerKey = `0x${'41'.repeat(32)}`;
  const asterSigner = addressOf(asterSignerKey).toLowerCase();
  const asterUser = `0x${'4a'.repeat(20)}`;
  let asterReject5022 = false;
  let lastAsterOrderParams: Record<string, string> = {};
  const asterFetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const parsed = new URL(url);
    const method = init?.method ?? 'GET';
    const params = Object.fromEntries(new URLSearchParams(method === 'GET' ? parsed.search : String(init?.body ?? '')));
    if (params.signature) {
      const { signature, ...unsigned } = params;
      assert.equal(recoverAddress(asterDigest(pythonUrlencode(unsigned)), signature).toLowerCase(), asterSigner);
    }
    if (`${method} ${parsed.pathname}` === 'GET /fapi/v3/exchangeInfo') {
      return new Response(JSON.stringify({
        timezone: 'UTC', serverTime: clock.now,
        symbols: [{
          symbol: 'ETHUSDT', pair: 'ETHUSDT', contractType: 'PERPETUAL', deliveryDate: 4_133_404_800_000, onboardDate: 1_569_398_400_000,
          status: 'TRADING', baseAsset: 'ETH', quoteAsset: 'USDT', marginAsset: 'USDT', underlyingType: 'COIN', underlyingSubType: [],
          orderTypes: ['LIMIT', 'MARKET'], timeInForce: ['GTC', 'IOC', 'FOK', 'GTX'],
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.1', minPrice: '0.1', maxPrice: '100000' },
            { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01', maxQty: '1000' },
            { filterType: 'MARKET_LOT_SIZE', stepSize: '0.01', minQty: '0.01', maxQty: '1000' },
            { filterType: 'MIN_NOTIONAL', notional: '5' },
          ],
        }],
      }), { status: 200 });
    }
    if (`${method} ${parsed.pathname}` === 'GET /fapi/v3/fundingInfo') return new Response(JSON.stringify([]), { status: 200 });
    if (`${method} ${parsed.pathname}` === 'GET /fapi/v3/premiumIndex') {
      return new Response(JSON.stringify({ symbol: 'ETHUSDT', markPrice: '3000.1', indexPrice: '3000.1', lastFundingRate: '0.0001', nextFundingTime: clock.now + 3_600_000, time: clock.now }), { status: 200 });
    }
    if (`${method} ${parsed.pathname}` === 'POST /fapi/v3/order') {
      lastAsterOrderParams = params;
      if (asterReject5022) {
        return new Response(JSON.stringify({ code: POST_ONLY_REJECT_CODE, msg: 'Post Only order rejected.' }), { status: 400 });
      }
      return new Response(JSON.stringify({
        orderId: 8801, symbol: 'ETHUSDT', status: 'NEW', clientOrderId: params.newClientOrderId,
        price: params.price, avgPrice: '0', origQty: params.quantity, executedQty: '0',
        timeInForce: 'GTX', type: 'LIMIT', reduceOnly: false, side: 'BUY', positionSide: 'BOTH', updateTime: clock.now,
      }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
  const asterClient = new AsterClient({ budget: new RequestBudget({ limitPerMinute: 2_400, now: () => clock.now }), fetchImpl: asterFetch });
  const aster = createAsterConnector({
    credentials: () => ({ user: asterUser, signer: asterSigner, privateKey: asterSignerKey, credentialVersion: 1 }),
    client: asterClient,
    market: createAsterMarket({ client: asterClient, now: () => clock.now }),
    now: () => clock.now,
  });
  assert.equal(aster.capabilities.postOnly, true);
  const asterBinding: AccountBinding = { venue: 'aster', environment: 'mainnet', accountId: asterUser, accountMode: 'one-way', credentialVersion: 1 };
  const gtxReport = await aster.place(asterBinding, aloReq, { signal: new AbortController().signal, beforeSend: () => undefined });
  assert.equal(lastAsterOrderParams.timeInForce, 'GTX');
  assert.deepEqual([gtxReport.status, gtxReport.terminal], ['new', false]);

  asterReject5022 = true;
  await assert.rejects(
    aster.place(asterBinding, aloReq, { signal: new AbortController().signal, beforeSend: () => undefined }),
    (err: unknown) => err instanceof VenueError && err.kind === 'rejected' && err.reasonCode === 'price_moved',
  );
});

test('DEX 普通分时选空腿 Alo，签单前卖一仍够但卖出可成交价差缩小时不送单', async () => {
  const h = makeDexExecutorHarness(['lighter', 'hyperliquid']);
  try {
    const lt = h.venues.get('lighter')!;
    const hl = h.venues.get('hyperliquid')!;
    lt.bid = '2999.5'; lt.ask = '3000';
    hl.bid = '3006'; hl.ask = '3006.5';
    const plan = await h.ex.nativePreview({ symbol: 'ETHUSDT', longVenue: 'lighter', shortVenue: 'hyperliquid',
      action: 'open', quantity: '0', slippageBps: 25, firstLegMaker: true, makerLeadSide: 'short',
      automation: { timed: { totalQuantity: '2', maxQuantity: '1', intervalSec: 60, spreadPercent: '0.2', maxLegUsdt: '7000' } } }, SESSION);
    h.ex.startNative(confirm(plan.id), SESSION);
    await h.ex.tickNative();
    assert.equal(h.ex.nativeState().rules[0]?.phase, 'working');
    hl.bid = '3005.5';
    await h.ex.tickJobs();
    assert.deepEqual([hl.placed.length, lt.placed.length], [0, 0]);
    assert.match(h.ex.nativeState().jobs[0]?.reason ?? '', /价差/);
  } finally { h.dispose(); }
});

test('策略 2B R3 执行链路：首腿 Alo + 对冲腿 Lighter 0bp IOC（含空腿首腿路由、触盘拒单、撤单期满成/部成净差额幂等对冲、撤单查无重读转待核锁仓）', async () => {
  // 场景 A：做多 Lighter（无只挂单）+ 做空 Hyperliquid（Alo 首腿）=> 自动路由 Hyperliquid 空腿为首腿，撤单期间分两段成交仅按净差额对冲！
  const h1 = makeDexExecutorHarness(['lighter', 'hyperliquid']);
  try {
    const lt = h1.venues.get('lighter')!;
    const hl = h1.venues.get('hyperliquid')!;
    lt.bid = '2999.5'; lt.ask = '3000.0';
    hl.bid = '3005.0'; hl.ask = '3005.5';

    // 注入撤单期增量成交：挂单期间先成交 0.4，随后盘口上移触发改价撤单，撤单落地前又成交 0.6（累计 1.0 全成）
    hl.onQuery = request => {
      const cur = hl.orders.get(request.clientOrderId);
      if (!cur || cur.terminal) return cur ?? null;
      if (cur.filledQuantity === '0') {
        const partial: OrderReport = { ...cur, filledQuantity: '0.4', averagePrice: cur.averagePrice ?? '3005.5', status: 'partially-filled', terminal: false, updatedAt: h1.clock.now };
        hl.shortQty = '0.4';
        hl.orders.set(request.clientOrderId, partial);
        return partial;
      }
      return cur;
    };
    hl.onCancel = request => {
      const cur = hl.orders.get(request.clientOrderId)!;
      // filled_during_cancel: 撤单到达交易所时剩余 0.6 已被吃满，累计成交 1.0
      return { ...cur, filledQuantity: '1', averagePrice: '3005.5', status: 'filled', terminal: true, updatedAt: h1.clock.now };
    };

    const ticket = parseNativeTicket({
      symbol: 'ETHUSDT', longVenue: 'lighter', shortVenue: 'hyperliquid',
      action: 'open', quantity: '1', slippageBps: 25, firstLegMaker: true,
    });
    const intent = nativeIntent(ticket);
    assert.deepEqual([intent.legs[0].venue, intent.legs[0].orderType, intent.legs[1].venue, intent.legs[1].orderType], ['hyperliquid', 'local-chase', 'lighter', 'market']);

    const plan = await h1.ex.nativePreview(ticket, SESSION);
    assert.equal(plan.legs[0].venue, 'hyperliquid');
    assert.equal((plan.legs[0] as { nativeLead?: { tif: string } }).nativeLead?.tif, 'gtx');
    const accepted = h1.ex.confirm(confirm(plan.id), SESSION);
    assert.equal(accepted.accepted, true);
    const jobId = accepted.job.id;

    // 第 1 轮：发出 HL Alo 首腿（0 成交挂单）
    await h1.ex.tick();
    assert.equal(hl.placed.length, 1);
    assert.equal(hl.placed[0]!.request.timeInForce, 'gtx');
    assert.equal(lt.placed.length, 0);

    // 第 2 轮：查单发现部分成交 0.4 => 立即向 Lighter 派发 0.4 IOC 对冲单
    h1.advance(1_000);
    await h1.ex.tick();
    assert.equal(lt.placed.length, 1);
    assert.equal(lt.placed[0]!.request.quantity, '0.4');
    assert.equal(lt.placed[0]!.request.timeInForce, 'ioc');

    // 第 3 轮：盘口移动触发 reprice 撤单，撤单回报累计满成 1.0 => 仅对新增净成交差额 (1.0 - 0.4 = 0.6) 补发对冲单！
    h1.advance(2_500);
    hl.bid = '3006.0'; hl.ask = '3006.5';
    await h1.ex.tick();
    await h1.ex.tick();
    await h1.ex.tick();
    const view = h1.ex.jobView(jobId);
    assert.equal(view.status, 'completed');
    assert.equal(lt.placed.length, 2, '分两次仅对冲新增净成交差额，严禁重复对冲');
    assert.deepEqual(lt.placed.map(p => p.request.quantity), ['0.4', '0.6']);
    assert.deepEqual([lt.longQty, hl.shortQty], ['1', '1']);
  } finally {
    h1.dispose();
  }

  // 场景 B：撤单期间部分成交后撤销（partial_during_cancel 0.35 / 1.0），然后停止追价 => 仅对冲实成 0.35，双腿严丝合缝
  const h2 = makeDexExecutorHarness(['hyperliquid', 'lighter']);
  try {
    const hl = h2.venues.get('hyperliquid')!;
    const lt = h2.venues.get('lighter')!;
    hl.bid = '3000.0'; hl.ask = '3000.5';
    lt.bid = '3005.0'; lt.ask = '3005.5';
    hl.onCancel = request => {
      const cur = hl.orders.get(request.clientOrderId)!;
      return { ...cur, filledQuantity: '0.35', averagePrice: '3000.0', status: 'canceled', terminal: true, updatedAt: h2.clock.now };
    };
    const ticket = parseNativeTicket({
      symbol: 'ETHUSDT', longVenue: 'hyperliquid', shortVenue: 'lighter',
      action: 'open', quantity: '1', slippageBps: 20, firstLegMaker: true,
    });
    const plan = await h2.ex.nativePreview(ticket, SESSION);
    const { job } = h2.ex.confirm(confirm(plan.id), SESSION);
    await h2.ex.tick(); // 挂出 Alo
    // 到期触发撤单，撤单回报实成 0.35
    h2.advance(61_000);
    await h2.ex.tick();
    await h2.ex.tick();
    await h2.ex.tick();
    const view = h2.ex.jobView(job.id);
    assert.equal(view.status, 'completed');
    assert.equal(lt.placed.length, 1);
    assert.equal(lt.placed[0]!.request.quantity, '0.35');
    assert.deepEqual([hl.longQty, lt.shortQty], ['0.35', '0.35']);
  } finally {
    h2.dispose();
  }

  // 场景 C：Alo 连续触盘拒单（price_moved）=> 零成交安全失败，绝不发对冲腿
  const h3 = makeDexExecutorHarness(['hyperliquid', 'lighter']);
  try {
    const hl = h3.venues.get('hyperliquid')!;
    const lt = h3.venues.get('lighter')!;
    hl.bid = '3000.0'; hl.ask = '3000.5';
    lt.bid = '3005.0'; lt.ask = '3005.5';
    hl.onPlace = () => {
      throw new VenueError('rejected', 'Hyperliquid 拒绝委托：Post only order would have immediately matched', { reasonCode: 'price_moved' });
    };
    const ticket = parseNativeTicket({
      symbol: 'ETHUSDT', longVenue: 'hyperliquid', shortVenue: 'lighter',
      action: 'open', quantity: '1', slippageBps: 20, firstLegMaker: true,
    });
    const plan = await h3.ex.nativePreview(ticket, SESSION);
    const { job } = h3.ex.confirm(confirm(plan.id), SESSION);
    for (let i = 0; i < 6; i++) {
      await h3.ex.tick();
      if (h3.ex.jobView(job.id).status !== 'running') break;
      h3.advance(1_000);
    }
    const view = h3.ex.jobView(job.id);
    assert.equal(view.status, 'failed');
    assert.equal(view.endCode, 'native_price_rejected');
    assert.equal(lt.placed.length, 0, '首腿 Alo 被拒时对冲腿必须零发单');
  } finally {
    h3.dispose();
  }

  // 场景 D：R3 核心失败路径 —— 改价撤单后交易所返回 uncertain / 查无原单（unknownOid）：
  // 即使盘口跳回原挂单价也必须继续有界核查原单，耗尽后执行 L091 现场重读并转入 attention 保留合约锁，严禁重发 r1 或盲发对冲！
  const h4 = makeDexExecutorHarness(['hyperliquid', 'lighter']);
  try {
    const hl = h4.venues.get('hyperliquid')!;
    const lt = h4.venues.get('lighter')!;
    hl.bid = '3000.0'; hl.ask = '3000.5';
    lt.bid = '3005.0'; lt.ask = '3005.5';
    let cancelTriggered = false;
    hl.onCancel = () => {
      cancelTriggered = true;
      throw new VenueError('uncertain', 'Hyperliquid 撤单已受理，但查不到该委托');
    };
    hl.onQuery = request => cancelTriggered ? null : (hl.orders.get(request.clientOrderId) ?? null);

    const ticket = parseNativeTicket({
      symbol: 'ETHUSDT', longVenue: 'hyperliquid', shortVenue: 'lighter',
      action: 'open', quantity: '1', slippageBps: 20, firstLegMaker: true,
    });
    const plan = await h4.ex.nativePreview(ticket, SESSION);
    const { job } = h4.ex.confirm(confirm(plan.id), SESSION);
    await h4.ex.tick(); // 挂出首单 pa1-...-0
    assert.equal(hl.placed.length, 1);

    // 2.5s 后盘口变化触发第 1 次改价撤单（返回 uncertain），随后盘口立刻跳回 3000.0！
    h4.advance(2_500);
    hl.bid = '3000.2'; hl.ask = '3000.7';
    await h4.ex.tick();
    assert.equal(hl.canceled.length, 1);
    hl.bid = '3000.0'; hl.ask = '3000.5'; // 盘口跳回原价，验证 wantsStop 仍继续推进有界撤单核查！

    const readsBeforeEscalation = hl.accountReads;
    for (let i = 0; i < 6; i++) {
      h4.advance(1_200);
      await h4.ex.tick();
      if (h4.ex.jobView(job.id).status === 'attention') break;
    }
    const view = h4.ex.jobView(job.id);
    assert.equal(view.status, 'attention', '有界撤单核查仍未确认终态时必须转入 attention 待人工核对');
    assert.equal(view.locked, true, '必须保留同 UID 合约锁阻塞后续新单');
    assert.match(view.reason ?? '', /现场重读持仓/, 'L091：最终判定前必须重读账户现场');
    assert.ok(hl.accountReads > readsBeforeEscalation);
    assert.equal(hl.placed.length, 1, '严禁盲目重发第二笔首腿 r1');
    assert.equal(lt.placed.length, 0, '未证实成交时严禁盲发对冲腿');

    // 合约锁生效期间拒绝同一配对新预览
    await assert.rejects(h4.ex.nativePreview(ticket, SESSION), (err: unknown) => err instanceof ContractError && err.code === 'symbol_locked');
  } finally {
    h4.dispose();
  }
});

test('策略 5B：adl-guard 纯状态机/算价与双腿监控（L205 本机在途排除、L054 重读核实、三档保护限价 reduceOnly IOC、整点豁免与失败有界停机）', async () => {
  // 1. 纯函数校验：三档参数、算价与本机在途排除
  assert.deepEqual(NATIVE_ADL_TIERS.map(t => [t.tier, t.maxFromBestBps, t.batchCapUsd]), [
    [1, 20n, '10000'],
    [2, 35n, '20000'],
    [3, 65n, '30000'],
  ]);
  assert.equal(selectNativeAdlTier(0).tier, 1);
  assert.equal(selectNativeAdlTier(1).tier, 2);
  assert.equal(selectNativeAdlTier(5).tier, 3);
  assert.ok(toCloid(adlClientOrderId(randomUUID(), 0)), 'ADL 自编号须 100% 兼容 Hyperliquid 128 位 cloid');
  assert.ok(toCloid(adlClientOrderId(randomUUID(), 2)));

  const excludedInFlight = classifyExternalAdlEvent({
    symbol: 'ETHUSDT', shortVenue: 'hyperliquid', longVenue: 'lighter',
    previousShortQuantity: '5', liveShortQuantity: '2', liveLongQuantity: '5',
    shortProfitable: true, eventTag: 'Auto-Deleveraging', hasLocalInFlightJob: true,
  });
  assert.deepEqual([excludedInFlight.isExternalAdl, excludedInFlight.excludedBy], [false, 'local_inflight']);

  const excludedLocalId = classifyExternalAdlEvent({
    symbol: 'ETHUSDT', shortVenue: 'hyperliquid', longVenue: 'lighter',
    previousShortQuantity: '5', liveShortQuantity: '2', liveLongQuantity: '5',
    shortProfitable: true, eventClientOrderId: 'pa1-0123456789abcdef01234567-1',
  });
  assert.deepEqual([excludedLocalId.isExternalAdl, excludedLocalId.excludedBy], [false, 'local_order_match']);

  const excludedNoDrop = classifyExternalAdlEvent({
    symbol: 'ETHUSDT', shortVenue: 'hyperliquid', longVenue: 'lighter',
    previousShortQuantity: '5', liveShortQuantity: '5', liveLongQuantity: '5',
    shortProfitable: true, eventTag: 'Auto-Deleveraging',
  });
  assert.deepEqual([excludedNoDrop.isExternalAdl, excludedNoDrop.excludedBy], [false, 'no_short_drop']);

  const tier1Plan = planNativeAdlReduction({
    venue: 'lighter',
    quote: { bid: '2000', ask: '2001' },
    instrument: { tickSize: '0.1', quantityStep: '0.01', minQuantity: '0.01', maxQuantity: '1000', maxMarketQuantity: '1000', contractSize: '1' },
    remainingQuantity: '3',
    liveLongQuantity: '5',
    attemptIndex: 0,
  });
  assert.equal(tier1Plan.ok, true);
  if (tier1Plan.ok) {
    // 2000 * (1 - 20bp) = 1996.0, reduceOnly: true, timeInForce: 'ioc'
    assert.deepEqual([tier1Plan.tier, tier1Plan.quantity, tier1Plan.limitPrice, tier1Plan.reduceOnly, tier1Plan.timeInForce, tier1Plan.side, tier1Plan.positionSide], [1, '3', '1996', true, 'ioc', 'sell', 'long']);
  }

  // 2. 运行时双腿 ADL 守护：在 05:01:15 UTC（整点冻结窗口内！）识别盈利空腿 ADL -> 暂停同配对规则 -> Tier 1 部成 + Tier 2 滑点未成 + Tier 3 补齐完成！
  const h = makeDexExecutorHarness(['lighter', 'hyperliquid'], Date.UTC(2026, 11, 25, 5, 1, 15));
  try {
    const lt = h.venues.get('lighter')!;
    const hl = h.venues.get('hyperliquid')!;
    lt.bid = '2000.0'; lt.ask = '2000.5';
    hl.bid = '2010.0'; hl.ask = '2010.5';

    // 先启动一条自动规则并建仓持有 6 ETH（多 Lighter 6 / 空 Hyperliquid 6）
    const ruleTicket = parseNativeTicket({
      symbol: 'ETHUSDT', longVenue: 'lighter', shortVenue: 'hyperliquid',
      action: 'open', quantity: '6', slippageBps: 20,
      automation: { openPercent: '0.3', closePercent: '-0.5', maxLegUsdt: '20000', rounds: 1 },
    });
    const rulePreview = await h.ex.nativePreview(ruleTicket, SESSION);
    const { rule: startedRule } = h.ex.startNative(confirm(rulePreview.id), SESSION);
    await h.step(4);
    assert.equal(h.ex.nativeState().rules.find(r => r.id === startedRule.id)?.phase, 'holding');
    assert.deepEqual([lt.longQty, hl.shortQty], ['6', '6']);

    // 模拟 Hyperliquid 盈利空腿发生外部 ADL 被动减仓 4 ETH（空腿从 6 降至 2，浮盈为正），对侧 Lighter 按三档递进成交：
    // Tier 1 (max $10k => 5 ETH, 部分成交 1.5) -> Tier 2 (0 成交 canceled) -> Tier 3 (补齐剩余 2.5，总减仓 4.0，多腿降至 2.0 对齐！)
    hl.shortQty = '2';
    hl.shortUnrealizedPnl = '1800';
    hl.shortEntryPrice = '2450';
    const ltOrdersBeforeAdl = lt.placed.length;
    let adlOrderSeq = 0;
    lt.onPlace = request => {
      adlOrderSeq += 1;
      assert.equal(request.reduceOnly, true, 'ADL 对侧减仓单必须 100% 强制 reduceOnly: true');
      assert.equal(request.timeInForce, 'ioc');
      assert.equal(request.side, 'sell');
      assert.equal(request.positionSide, 'long');
      if (adlOrderSeq === 1) {
        return {
          clientOrderId: request.clientOrderId, remoteId: '9911', symbol: request.symbol, side: 'sell',
          quantity: request.quantity, filledQuantity: '1.5', averagePrice: request.limitPrice,
          status: 'canceled', terminal: true, updatedAt: h.clock.now,
        };
      }
      if (adlOrderSeq === 2) {
        return {
          clientOrderId: request.clientOrderId, remoteId: '9912', symbol: request.symbol, side: 'sell',
          quantity: request.quantity, filledQuantity: '0', averagePrice: null,
          status: 'canceled', terminal: true, updatedAt: h.clock.now,
        };
      }
      return {
        clientOrderId: request.clientOrderId, remoteId: '9913', symbol: request.symbol, side: 'sell',
        quantity: request.quantity, filledQuantity: request.quantity, averagePrice: request.limitPrice,
        status: 'filled', terminal: true, updatedAt: h.clock.now,
      };
    };

    const adlRes = await h.ex.evaluateNativeAdl({
      symbol: 'ETHUSDT',
      shortVenue: 'hyperliquid',
      longVenue: 'lighter',
      previousShortQuantity: '6',
      shortProfitable: true,
      eventTag: 'Auto-Deleveraging',
      eventQuantity: '4',
    });
    assert.equal(adlRes.triggered, true);
    assert.equal(adlRes.incident?.status, 'completed');
    assert.equal(adlRes.incident?.reducedQuantity, '4');
    assert.equal(adlRes.incident?.remainingQuantity, '0');
    assert.deepEqual(adlRes.incident?.attempts.map(a => a.tier), [1, 2, 3]);
    // 保护限价逐档放宽：Tier 1 (1996) > Tier 2 (1993) > Tier 3 (1987)
    assert.deepEqual(adlRes.incident?.attempts.map(a => a.limitPrice), ['1996', '1993', '1987']);
    assert.equal(lt.placed.length - ltOrdersBeforeAdl, 3);
    assert.deepEqual([lt.longQty, hl.shortQty], ['2', '2'], '对侧多头精准减至 2 ETH，与空腿完全对齐且绝不反向开空');

    // 同配对自动规则已暂停进入 review（L205）
    const pausedRule = h.ex.nativeState().rules.find(r => r.id === startedRule.id)!;
    assert.equal(pausedRule.phase, 'review');
    assert.match(pausedRule.note, /ADL 被动减仓/);
  } finally {
    h.dispose();
  }

  // 3. R3 失败路径：ADL 对侧减仓遇 uncertain 且原号有界复查查无 -> 重读现场持仓并有界停机在 manual_review，阻塞新单直至人工确认（HTTP 鉴权核验）
  const hFail = makeDexExecutorHarness(['aster', 'hyperliquid'], Date.UTC(2026, 11, 25, 5, 2, 0));
  try {
    const aster = hFail.venues.get('aster')!;
    const hl = hFail.venues.get('hyperliquid')!;
    aster.longQty = '5';
    hl.shortQty = '2';
    hl.shortUnrealizedPnl = '950';

    aster.onPlace = () => { throw new VenueError('uncertain', 'Aster HTTP 502 网关超时'); };
    aster.onQuery = () => null;

    const guard = createNativeAdlGuard({
      db: hFail.store.db,
      connectors: [aster.connector, hl.connector],
      boundAccount: venue => hFail.venues.get(venue)?.binding,
      assertWriter: () => hFail.ex.assertWriter(),
      fence: work => hFail.store.tx(work),
      now: () => hFail.clock.now,
      maxReconcileChecks: 2,
    });

    const first = await guard.evaluateAndGuard({
      symbol: 'ETHUSDT', shortVenue: 'hyperliquid', longVenue: 'aster',
      previousShortQuantity: '5', shortProfitable: true, eventTag: 'Auto-Deleveraging',
    });
    assert.equal(first.triggered, true);
    assert.equal(first.incident?.status, 'awaiting_reconcile', '第 1 次查无后保持 awaiting_reconcile，禁止重发第 2 笔');
    assert.equal(aster.placed.length, 1);

    const http = nativeSpreadHttp(nativeSpreadExecution(hFail.ex), undefined);
    const ackRoute = http.routes.find(r => r.path === '/api/native-spread/adl/acknowledge')!;
    assert.ok(ackRoute);
    await assert.rejects(async () => ackRoute.handle({
      access: 'session', sessionId: SESSION, method: 'POST', params: [],
      url: new URL('http://127.0.0.1/api/native-spread/adl/acknowledge'),
      signal: new AbortController().signal,
      readJson: async () => ({ id: first.incident!.id, requestId: 'exec-v1-' + randomUUID() }), guardReply: check => check(),
    }), { code: 'adl_incident_active' });
    const readsBeforeFinal = aster.accountReads;
    const second = await guard.reconcileIncident(first.incident!.id);
    assert.equal(second?.status, 'manual_review', '有界原号复查耗尽后停在 manual_review');
    assert.equal(aster.placed.length, 1, '绝不盲目重发第二笔只减仓单');
    assert.ok(aster.accountReads > readsBeforeFinal, 'L091：停机前必须重读对侧账户最新现场持仓');
    assert.equal(second?.lastLongPosition, '5');
    assert.throws(() => guard.guardPair('ETHUSDT', ['aster', 'hyperliquid']), /未结清或待人工确认的 ADL/);

    // 验证 HTTP /api/native-spread/adl/acknowledge 强制要求登录会话鉴权，确认后释放拦截

    await assert.rejects(
      async () => ackRoute.handle({
        access: 'read-token',
        method: 'POST',
        params: [],
        url: new URL('http://127.0.0.1/api/native-spread/adl/acknowledge'),
        signal: new AbortController().signal,
        readJson: async () => ({ id: second!.id, requestId: `exec-v1-${randomUUID()}` }),
        guardReply: check => check(),
      }),
      (err: unknown) => err instanceof ContractError && err.status === 401,
    );
    const ackReply = await ackRoute.handle({
      access: 'session',
      sessionId: SESSION,
      method: 'POST',
      params: [],
      url: new URL('http://127.0.0.1/api/native-spread/adl/acknowledge'),
      signal: new AbortController().signal,
      readJson: async () => ({ id: second!.id, requestId: `exec-v1-${randomUUID()}` }),
      guardReply: check => check(),
    });
    assert.equal('status' in ackReply ? ackReply.status : 0, 200);
    assert.equal(guard.view().pendingReviewCount, 0);
    assert.doesNotThrow(() => guard.guardPair('ETHUSDT', ['aster', 'hyperliquid']));

    // 纯状态机幂等防超算验证
    const terminalReplay = stepNativeAdlIncident(second!, {
      type: 'order_terminal',
      clientOrderId: second!.attempts[0]!.clientOrderId,
      remoteId: '8800',
      filledQuantity: '3',
      averagePrice: '1996',
      orderStatus: 'filled',
      at: hFail.clock.now + 1_000,
    });
    assert.equal(terminalReplay.reducedQuantity, '3');
  } finally {
    hFail.dispose();
  }
});

test('前后端表单校验、预览一致性与 v0.385.0 回滚降级存储安全', () => {
  const form: NativeForm = {
    symbol: ' ethusdt ',
    longVenue: 'lighter',
    shortVenue: 'hyperliquid',
    mode: 'auto',
    quantity: '1.50',
    slippage: '15',
    open: '-0.05',
    close: '-0.35',
    budget: '6000',
    rounds: '3',
    firstLegMaker: true,
    funding: {
      openAnnPct: '28.5',
      closeAnnPct: '-4',
      exitSpreadCapPercent: '0.25',
      maxPaybackHours: '16',
      roundTripFeeBps: '3.5',
      negativeExitPeriods: '3',
      settlementFreeze: true,
    },
  };
  const ticket = makeNativeTicket(form);
  assert.equal(ticket.firstLegMaker, true);
  assert.deepEqual(ticket.automation?.funding, {
    openAnnPct: 28.5,
    closeAnnPct: -4,
    exitSpreadCapPercent: '0.25',
    maxPaybackHours: 16,
    roundTripFeeBps: 3.5,
    negativeExitPeriods: 3,
    settlementFreeze: true,
  });
  checkNativePreview(ticket, structuredClone(ticket));
  const summary = nativeFundingSummary(ticket.automation!);
  assert.match(summary, /最大回本周期 ≤ 16 小时/);
  assert.match(summary, /连续 3 次采样确认/);
  assert.match(summary, /每小时整点后前 4 分钟/);

  // 前端 nativePreview 校验支持空腿首腿 Alo (tif: 'gtx') + 多腿 Lighter IOC 顺序
  const previewParsed = nativePreview({
    id: randomUUID(),
    expiresAt: Date.now() + 30_000,
    notional: '4500',
    intent: { native: ticket },
    legs: [
      {
        venue: 'hyperliquid', symbol: 'ETHUSDT', side: 'short', orderSide: 'sell', quantity: '1.5', reduceOnly: false,
        accountId: '0x***abcd', priceBound: '3000', nativeLead: { tif: 'gtx', automatic: false },
        instrument: { contractSize: '1' }, quote: { bid: '3005', ask: '3006', receivedAt: Date.now() },
      },
      {
        venue: 'lighter', symbol: 'ETHUSDT', side: 'long', orderSide: 'buy', quantity: '1.5', reduceOnly: false,
        accountId: '***1001', priceBound: '3004',
        instrument: { contractSize: '1' }, quote: { bid: '2999', ask: '3000', receivedAt: Date.now() },
      },
    ],
  });
  assert.equal(previewParsed.legs[0].tif, 'gtx');
  assert.deepEqual([previewParsed.legs[0].side, previewParsed.legs[1].side], ['short', 'long']);

  // 回滚安全（v0.385.0 兼容）：落盘 JSON 顶层 ticket 不携带 firstLegMaker / funding 扩展键，旧版读取为 review fail-closed，新版完整恢复
  const rule: Rule = {
    id: randomUUID(),
    ticket: { ...ticket, automation: ticket.automation! },
    fundingIdentity: '[["lighter:ETH:v1",1],["hyperliquid:ETH:v1",1]]',
    fundingExitStreak: { count: 2, lastPeriodKey: 'p2' },
    principals: [
      { accountKey: 'k1', credentialVersion: 1, accountMode: 'one-way', contractSize: '1', quantityStep: '0.01', assetClass: 'crypto' },
      { accountKey: 'k2', credentialVersion: 1, accountMode: 'one-way', contractSize: '1', quantityStep: '0.01', assetClass: 'crypto' },
    ],
    phase: 'holding',
    held: '1.5',
    positionVerified: true,
    completed: 0,
    stopping: false,
    pending: null,
    lastJob: null,
    note: '等待平仓阈值',
    createdAt: Date.now(),
  };
  const encoded = encodeRule(rule, 7);
  const rawStored = JSON.parse(encoded) as { phase: string; ticket: Record<string, unknown> };
  assert.equal(rawStored.phase, 'review', '旧版本二进制直接读取时处于暂停待核态，绝不误发 Taker 单');
  assert.equal('firstLegMaker' in rawStored.ticket, false, '降级信封剥离新顶层键，兼容旧版 exactKeys');

  const restored = decodeRule(encoded, 0, 7);
  assert.equal(restored.phase, 'holding');
  assert.equal(restored.ticket.firstLegMaker, true);
  assert.deepEqual(restored.ticket.automation.funding, ticket.automation?.funding);
  assert.deepEqual(restored.fundingExitStreak, { count: 2, lastPeriodKey: 'p2' });

  // detectFundingLegSwitch 纯函数单腿优先验证（双腿翻转仅高出 <2% 年化时优先保留单腿不变以减半换仓摩擦）
  const now = Date.UTC(2026, 11, 25, 6, 10, 0);
  const switchMap = new Map<string, FundingQuoteRow>();
  setFundingRow(switchMap, 'lighter', 'ETH', now, 0);
  setFundingRow(switchMap, 'hyperliquid', 'ETH', now, -0.000001);
  setFundingRow(switchMap, 'variational', 'ETH', now, 0.00006);
  const sw = detectFundingLegSwitch(
    { symbol: 'ETHUSDT', longVenue: 'lighter', shortVenue: 'hyperliquid' },
    -0.88,
    { openAnnPct: 20 },
    (e, s) => switchMap.get(`${e}:${s}`),
    now,
    ['lighter', 'hyperliquid', 'variational'],
  );
  assert.ok(sw);
  assert.equal(sw.longVenue, 'lighter', '优先保留原多腿 Lighter、仅切换空腿至 Variational 以减半换仓摩擦');
  assert.equal(sw.shortVenue, 'variational');
  assert.equal(sw.singleLegSwitch, true);
});

test('R3 P0-3 / P2 回归：双向持仓 hedge + OKX 张数折算 ADL 减仓、jobs $.legs 排除、双腿平仓保留手动多头底仓、并发单飞锁、startNative 拦截、working 规则暂停与已绑定场所换腿过滤', async () => {
  // 1. [P0-3] ① 双向持仓（positionMode: 'hedge'）+ OKX contractSize='0.1'（1 张 = 0.1 ETH）+ 非终态 acknowledged 原号查单复核
  const dir1 = mkdtempSync(join(tmpdir(), 'pa-adl-hedge-'));
  const store1 = openStore(join(dir1, 'executor.sqlite'));
  const clock1 = { now: Date.UTC(2026, 11, 25, 7, 1, 0) };
  const okxHedge = createScriptedDexVenue('okx', () => clock1.now, {
    positionMode: 'hedge',
    contractSize: '0.1',
    quantityStep: '1',
    minQuantity: '1',
    bid: '2500.0',
    ask: '2500.5',
  });
  const hlShort = createScriptedDexVenue('hyperliquid', () => clock1.now, {
    bid: '2502.0',
    ask: '2502.5',
  });
  const ex1 = createExecutor({
    store: store1,
    environment: 'mainnet',
    connectors: [okxHedge.connector, hlShort.connector],
    now: () => clock1.now,
    nativeRules: (db, hooks) => createNativeRules(db, { ...hooks, monotonicNow: () => clock1.now }),
  });
  try {
    assert.equal(ex1.acquire(), true);
    ex1.registerAccount(okxHedge.binding);
    ex1.registerAccount(hlShort.binding);

    // OKX 多头持有 10 张（1.0 ETH），Hyperliquid 盈利空头从 1.0 ETH 被动 ADL 至 0.4 ETH（需减 OKX 多头 0.6 ETH = 6 张）
    okxHedge.longQty = '10';
    hlShort.shortQty = '0.4';
    hlShort.shortUnrealizedPnl = '420';

    okxHedge.onPlace = (request, opts) => {
      assert.equal(opts.positionMode, 'hedge', '双向持仓下 place 必须透传真实 positionMode=hedge');
      assert.equal(request.quantity, '6', '0.6 ETH 必须按 contractSize=0.1 折算为 6 张发单');
      assert.equal(request.reduceOnly, true);
      assert.equal(request.side, 'sell');
      assert.equal(request.positionSide, 'long');
      return {
        clientOrderId: request.clientOrderId,
        remoteId: 'okx-hedge-701',
        symbol: request.symbol,
        side: 'sell',
        quantity: '6',
        filledQuantity: '0',
        averagePrice: null,
        status: 'acknowledged',
        terminal: false,
        updatedAt: clock1.now,
      };
    };
    okxHedge.onQuery = (request, remoteId, opts) => {
      assert.equal(opts?.positionMode, 'hedge', '双向持仓下 query 必须透传真实 positionMode=hedge');
      assert.equal(remoteId, 'okx-hedge-701');
      okxHedge.longQty = '4'; // 10 - 6 = 4 张（0.4 ETH）
      return {
        clientOrderId: request.clientOrderId,
        remoteId: 'okx-hedge-701',
        symbol: request.symbol,
        side: 'sell',
        quantity: '6',
        filledQuantity: '6',
        averagePrice: request.limitPrice,
        status: 'filled',
        terminal: true,
        updatedAt: clock1.now,
      };
    };

    const hedgeRes = await ex1.evaluateNativeAdl({
      symbol: 'ETHUSDT',
      shortVenue: 'hyperliquid',
      longVenue: 'okx',
      previousShortQuantity: '1',
      shortProfitable: true,
      eventTag: 'Auto-Deleveraging',
    });
    assert.equal(hedgeRes.triggered, true);
    assert.equal(hedgeRes.incident?.status, 'completed');
    assert.equal(hedgeRes.incident?.longPositionMode, 'hedge');
    assert.equal(hedgeRes.incident?.longContractSize, '0.1');
    assert.equal(hedgeRes.incident?.targetReduceQuantity, '0.6');
    assert.equal(hedgeRes.incident?.reducedQuantity, '0.6');
    assert.equal(hedgeRes.incident?.remainingQuantity, '0');
    assert.equal(hedgeRes.incident?.attempts[0]?.quantity, '0.6');
    assert.equal(hedgeRes.incident?.attempts[0]?.orderQuantity, '6');
    assert.equal(okxHedge.placed.length, 1);
    assert.equal(okxHedge.queryOptions.length, 1);
    assert.equal(okxHedge.longQty, '4', 'OKX 多头减至 4 张（0.4 ETH），与空腿 0.4 ETH 精准对齐');
  } finally {
    ex1.close();
    store1.close();
    rmSync(dir1, { recursive: true, force: true });
  }

  // 2. [P0-3] ②a & ②b SQLite jobs 表 $.legs[0/1].symbol 在途排除 + 共用账户多余手动多头底仓保护
  const h2 = makeDexExecutorHarness(['lighter', 'hyperliquid'], Date.UTC(2026, 11, 25, 7, 10, 0));
  try {
    const lt = h2.venues.get('lighter')!;
    const hl = h2.venues.get('hyperliquid')!;
    lt.longQty = '1.5'; // 1.0 已配对 + 0.5 用户手动多头底仓
    hl.shortQty = '1';
    hl.shortUnrealizedPnl = '310';

    // 插入一条无顶层 symbol、仅在 $.legs[0/1].symbol 携带标的的未完结 native 任务（且无 locks 行）
    const fakeJobId = randomUUID();
    h2.store.db.prepare(`INSERT INTO jobs(id, status, final, version, created_at, updated_at, json) VALUES (?, 'running', 0, 1, ?, ?, ?)`).run(
      fakeJobId,
      h2.clock.now,
      h2.clock.now,
      JSON.stringify({
        id: fakeJobId,
        status: 'running',
        legs: [
          { venue: 'lighter', accountKey: accountKey(lt.binding), symbol: 'ETHUSDT' },
          { venue: 'hyperliquid', accountKey: accountKey(hl.binding), symbol: 'ETHUSDT' },
        ],
      }),
    );

    const blockedByJob = await h2.ex.evaluateNativeAdl({
      symbol: 'ETHUSDT',
      shortVenue: 'hyperliquid',
      longVenue: 'lighter',
      previousShortQuantity: '1.4',
      shortProfitable: true,
      eventTag: 'Auto-Deleveraging',
    });
    assert.deepEqual([blockedByJob.triggered, blockedByJob.excludedBy], [false, 'local_inflight'], 'jobs $.legs[0/1] 未完结任务必须 100% 排除误判');
    assert.equal(lt.placed.length, 0);

    // 清理测试在途任务，建立双腿组合监控基线（多 1.5 / 空 1.0 => 配对基线 1.0，手动余量 0.5）
    h2.store.db.prepare('DELETE FROM jobs WHERE id = ?').run(fakeJobId);
    await h2.ex.refreshNativePortfolio();
    assert.equal(h2.ex.nativeState().adl?.incidents.length ?? 0, 0);

    // 场景 ②b-1：正常双腿同步平仓 0.2 ETH（空 1.0 -> 0.8，多 1.5 -> 1.3），绝不能将 0.5 手动多头余量误判为外部 ADL！
    h2.advance(3_000);
    hl.shortQty = '0.8';
    lt.longQty = '1.3';
    await h2.ex.refreshNativePortfolio();
    assert.equal(h2.ex.nativeState().adl?.incidents.length ?? 0, 0, '双腿同步减少时严禁误触发 ADL 侵占手动多头底仓');
    assert.equal(lt.placed.length, 0);
    assert.equal(lt.longQty, '1.3');

    // 场景 ②b-2：随后发生真实的单边盈利空腿外部 ADL 0.3 ETH（空 0.8 -> 0.5，多仍为 1.3），仅同步削减 0.3 ETH，完整保留 0.5 手动多头底仓！
    h2.advance(3_000);
    hl.shortQty = '0.5';
    await h2.ex.refreshNativePortfolio();
    const incidentsAfterAdl = h2.ex.nativeState().adl?.incidents ?? [];
    assert.equal(incidentsAfterAdl.length, 1);
    assert.equal(incidentsAfterAdl[0]?.status, 'completed');
    assert.equal(incidentsAfterAdl[0]?.targetReduceQuantity, '0.3');
    assert.equal(incidentsAfterAdl[0]?.reducedQuantity, '0.3');
    assert.equal(lt.placed.length, 1);
    assert.equal(lt.placed[0]?.request.quantity, '0.3');
    assert.equal(lt.longQty, '1', '削减后多头 1.0 ETH = 0.5 配对 + 0.5 手动底仓，零超卖');
  } finally {
    h2.dispose();
  }

  // 3. [P0-3] ③ 单飞互斥锁（并发 refreshNativePortfolio + evaluateNativeAdl 不双发）、working 规则暂停 stopping=true、startNative 拦截与 [P2-1] 已绑定场所换腿过滤
  const h3 = makeDexExecutorHarness(['hyperliquid', 'lighter', 'variational'], Date.UTC(2026, 11, 25, 8, 10, 0));
  try {
    const hl = h3.venues.get('hyperliquid')!;
    const lt = h3.venues.get('lighter')!;
    // 3a. 并发单飞验证：注入 25ms 异步账户读取延迟，同时发起 refreshNativePortfolio 与两次 evaluateNativeAdl
    hl.accountDelayMs = 25;
    lt.accountDelayMs = 25;
    lt.longQty = '2';
    hl.shortQty = '2';
    hl.shortUnrealizedPnl = '500';
    await h3.ex.refreshNativePortfolio();

    h3.advance(3_000);
    hl.shortQty = '1.2'; // 单边被动减仓 0.8 ETH
    const [ , evalA, evalB ] = await Promise.all([
      h3.ex.refreshNativePortfolio(),
      h3.ex.evaluateNativeAdl({
        symbol: 'ETHUSDT', shortVenue: 'hyperliquid', longVenue: 'lighter',
        previousShortQuantity: '2', shortProfitable: true, eventTag: 'Auto-Deleveraging',
      }),
      h3.ex.evaluateNativeAdl({
        symbol: 'ETHUSDT', shortVenue: 'hyperliquid', longVenue: 'lighter',
        previousShortQuantity: '2', shortProfitable: true, eventTag: 'Auto-Deleveraging',
      }),
    ]);
    const triggeredCount = [evalA.triggered, evalB.triggered].filter(Boolean).length;
    assert.ok(triggeredCount <= 1, '单飞队列下并发触发最多仅 1 次新建事件');
    assert.equal(h3.ex.nativeState().adl?.incidents.length, 1, '严禁并发创建重复 ADL 事件');
    assert.equal(lt.placed.length, 1, '严禁并发发出双倍 reduceOnly IOC 减仓单');
    assert.equal(lt.placed[0]?.request.quantity, '0.8');
    assert.equal(lt.longQty, '1.2');

    // 恢复同步读取速度，归零测试仓位
    hl.accountDelayMs = 0;
    lt.accountDelayMs = 0;
    lt.longQty = '0';
    hl.shortQty = '0';

    // 3b. [P2-1] 连续负费率退出时，未绑定执行账户的场所（aster 虽有超高费率但未注册在 h3）不得出现在换腿建议中，仅推荐已绑定的 variational
    hl.bid = '2999.5'; hl.ask = '3000.0';
    lt.bid = '3003.0'; lt.ask = '3003.5';
    setFundingRow(h3.quotes, 'hyperliquid', 'ETH', h3.clock.now, -0.00002);
    setFundingRow(h3.quotes, 'lighter', 'ETH', h3.clock.now, 0.00008);
    setFundingRow(h3.quotes, 'variational', 'ETH', h3.clock.now, 0.00009);
    setFundingRow(h3.quotes, 'aster', 'ETHUSDT', h3.clock.now, 0.00035); // 未绑定账户的超高费率干扰项

    const boundRuleTicket = parseNativeTicket({
      symbol: 'ETHUSDT', longVenue: 'hyperliquid', shortVenue: 'lighter',
      action: 'open', quantity: '1', slippageBps: 20,
      automation: {
        openPercent: '-0.2', closePercent: '-0.5', maxLegUsdt: '5000', rounds: 1,
        funding: { openAnnPct: 20, closeAnnPct: -5, exitSpreadCapPercent: '0.3', negativeExitPeriods: 2, settlementFreeze: false },
      },
    });
    const boundPlan = await h3.ex.nativePreview(boundRuleTicket, SESSION);
    const { rule: boundRule } = h3.ex.startNative(confirm(boundPlan.id), SESSION);
    await h3.step(4);
    assert.equal(h3.ex.nativeState().rules.find(r => r.id === boundRule.id)?.phase, 'holding');

    hl.bid = '3000.0'; hl.ask = '3000.5';
    lt.bid = '3000.5'; lt.ask = '3001.0';
    h3.advance(65_000);
    setFundingRow(h3.quotes, 'hyperliquid', 'ETH', h3.clock.now, 0.00005);
    setFundingRow(h3.quotes, 'lighter', 'ETH', h3.clock.now, -0.00005);
    setFundingRow(h3.quotes, 'variational', 'ETH', h3.clock.now, 0.00009);
    setFundingRow(h3.quotes, 'aster', 'ETHUSDT', h3.clock.now, 0.00035);
    await h3.step();
    h3.advance(65_000);
    setFundingRow(h3.quotes, 'hyperliquid', 'ETH', h3.clock.now, 0.00005);
    setFundingRow(h3.quotes, 'lighter', 'ETH', h3.clock.now, -0.00005);
    setFundingRow(h3.quotes, 'variational', 'ETH', h3.clock.now, 0.00009);
    setFundingRow(h3.quotes, 'aster', 'ETHUSDT', h3.clock.now, 0.00035);
    await h3.step(4);
    const endedBoundRule = h3.ex.nativeState().rules.find(r => r.id === boundRule.id)!;
    assert.equal(endedBoundRule.phase, 'ended');
    assert.equal(endedBoundRule.fundingSwitch?.shortVenue, 'variational', '换腿建议必须过滤掉未绑定的 aster，仅推荐已绑定账户的 variational');

    // 3c. working 阶段规则遇 pauseForAdl 时必须标记 stopping=true，且未确认 manual_review ADL 事件必须拦截 startNative
    hl.bid = '3000.0'; hl.ask = '3000.5';
    lt.bid = '3005.0'; lt.ask = '3005.5';
    const workingTicket = parseNativeTicket({
      symbol: 'ETHUSDT', longVenue: 'hyperliquid', shortVenue: 'lighter',
      action: 'open', quantity: '1', slippageBps: 20, firstLegMaker: true,
      automation: { openPercent: '0.1', closePercent: '-0.5', maxLegUsdt: '5000', rounds: 2 },
    });
    const workingPlan = await h3.ex.nativePreview(workingTicket, SESSION);
    const { rule: workingRule } = h3.ex.startNative(confirm(workingPlan.id), SESSION);
    await h3.step(1); // 首腿 Alo 已挂单未成，规则正处于 phase === 'working'
    assert.equal(h3.ex.nativeState().rules.find(r => r.id === workingRule.id)?.phase, 'working');

    // 在 BTCUSDT 配对上先获取预览，随后触发一笔停在 manual_review 的 ADL 事件，验证 startNative 被 guardPair 拒绝（native_adl_active）
    const btcTicket = parseNativeTicket({
      symbol: 'BTCUSDT', longVenue: 'hyperliquid', shortVenue: 'lighter',
      action: 'open', quantity: '0.1', slippageBps: 20,
      automation: { openPercent: '0.1', closePercent: '-0.5', maxLegUsdt: '5000', rounds: 1 },
    });
    const btcPlan = await h3.ex.nativePreview(btcTicket, SESSION);
    lt.onPlace = () => {
      throw new VenueError('rejected', 'Lighter 只减仓保证金校验拒绝');
    };
    // 直接对 h3 活动规则实例调用 pauseForAdl 验证 working 规则置 stopping=true（因为 ETHUSDT 当前持有本机 working job，evaluateNativeAdl 会按 L205 正确排除本机在途任务）
    const pausedId = h3.rules().pauseForAdl({ symbol: 'ETHUSDT', longVenue: 'hyperliquid', shortVenue: 'lighter' }, '外部 ADL 紧急暂停测试');
    assert.equal(pausedId, workingRule.id);
    const pausedWorking = h3.ex.nativeState().rules.find(r => r.id === workingRule.id)!;
    assert.equal(pausedWorking.stopping, true, 'working 阶段规则遇 ADL 暂停必须标记 stopping=true 防结清后继续下一轮');
    assert.match(pausedWorking.note, /等待在途任务结清后停止/);

    // #36 [P2-1] 验证：RequestIds.run('adl-ack:' + incidentId, ...) 在网络超时后重试复用同一 requestId，收到 HTTP 应答后才释放
    const ackIds = new RequestIds(() => tradeRequestIdForDomain('execution', newRequestId()));
    const seenIds: string[] = [];
    await assert.rejects(
      ackIds.run('adl-ack:' + workingRule.id, workingRule.id, async reqId => {
        seenIds.push(reqId);
        throw new DOMException('请求超时，结果未知', 'TimeoutError');
      }),
      /请求超时/,
    );
    await ackIds.run('adl-ack:' + workingRule.id, workingRule.id, async reqId => {
      seenIds.push(reqId);
      return { ok: true };
    });
    assert.equal(seenIds.length, 2);
    assert.equal(seenIds[0], seenIds[1], '未知网络超时后重试必须复用原 requestId');

    // 注入一条未确认 manual_review 的 BTCUSDT ADL 记录，验证 startNative 抛 ContractError(409, 'native_adl_active')
    const manualIncidentId = randomUUID();
    h3.store.db.prepare(`INSERT INTO native_adl_incidents(id, pair_key, status, created_at, updated_at, json) VALUES (?, ?, 'manual_review', ?, ?, ?)`).run(
      manualIncidentId,
      'BTCUSDT:hyperliquid:lighter',
      h3.clock.now,
      h3.clock.now,
      JSON.stringify({
        id: manualIncidentId,
        pairKey: 'BTCUSDT:hyperliquid:lighter',
        symbol: 'BTCUSDT',
        shortVenue: 'lighter',
        shortAccountKey: accountKey(lt.binding),
        shortAccountMasked: '***aaaa',
        longVenue: 'hyperliquid',
        longAccountKey: accountKey(hl.binding),
        longAccountMasked: '***aaaa',
        previousShortQuantity: '0.5',
        confirmedShortQuantity: '0.2',
        targetReduceQuantity: '0.3',
        reducedQuantity: '0',
        remainingQuantity: '0.3',
        sendAttempts: 1,
        maxSendAttempts: 3,
        refusalCount: 0,
        maxRefusals: 3,
        status: 'manual_review',
        freezeExempt: true,
        pausedRuleId: null,
        attempts: [],
        lastLongPosition: '0.5',
        reason: '待人工核对',
        acknowledgedAt: null,
        createdAt: h3.clock.now,
        updatedAt: h3.clock.now,
      }),
    );
    assert.throws(
      () => h3.ex.startNative(confirm(btcPlan.id), SESSION),
      (err: unknown) => err instanceof ContractError && err.code === 'native_adl_active' && err.status === 409,
    );
  } finally {
    h3.dispose();
  }

  // 4. [#49 P1-2] 共用账户 native_manual_positions 已标记手动多头底仓保护（L205）：
  // 账户初始持有 1.5 ETH 多头（1.0 配对 + 0.5 已登记在 native_manual_positions 的手动多头）与 1.0 ETH 空头；
  // 空头遭外部 ADL 从 1.0 -> 0，且在现场重读窗口用户已在交易所手动平掉 0.6 ETH 配对多头（现场 liveLong = 0.9 ETH，其中 0.5 为手动保护底仓）：
  // evaluateNativeAdl 与 driveReduction 必须先扣除 0.5 ETH 手动多头底仓，仅对可减敞口 0.9 - 0.5 = 0.4 ETH 发 reduceOnly IOC，100% 保留 0.5 ETH 手动多头！
  const h4 = makeDexExecutorHarness(['lighter', 'hyperliquid'], Date.UTC(2026, 11, 25, 9, 10, 0));
  try {
    const lt4 = h4.venues.get('lighter')!;
    const hl4 = h4.venues.get('hyperliquid')!;
    lt4.longQty = '1.5';
    hl4.shortQty = '1';
    hl4.shortUnrealizedPnl = '420';

    // 同步完整组合视图并通过正式接口 markNativeManual 登记 0.5 ETH 未配平手动多头底仓（写入 native_manual_positions，venue_symbol='ETH'）
    const initState = await h4.ex.refreshNativePortfolio();
    const unmatchedEth = initState.portfolio.unmatched.find(u => u.venue === 'lighter' && u.side === 'long')!;
    assert.ok(unmatchedEth, '应识别出 0.5 ETH 未配平多头余量');
    assert.equal(unmatchedEth.quantity, '0.5');
    const markedView = h4.ex.markNativeManual(
      {
        venue: 'lighter',
        accountId: unmatchedEth.accountId,
        venueSymbol: unmatchedEth.venueSymbol,
        side: 'long',
        marginMode: unmatchedEth.marginMode,
        manual: true,
      },
      SESSION,
    );
    assert.equal(markedView.portfolio.summary.manualCount, 1);

    // 空头遭外部 ADL 清零（1.0 -> 0），同时用户在现场重读前已手动平掉 0.6 ETH 配对多头（现场总多头剩 0.9 ETH = 0.4 配对残余 + 0.5 手动底仓）
    hl4.shortQty = '0';
    lt4.longQty = '0.9';
    const manualProtectedRes = await h4.ex.evaluateNativeAdl({
      symbol: 'ETHUSDT',
      shortVenue: 'hyperliquid',
      longVenue: 'lighter',
      previousShortQuantity: '1',
      shortProfitable: true,
      eventTag: 'Auto-Deleveraging',
    });
    assert.equal(manualProtectedRes.triggered, true);
    assert.equal(manualProtectedRes.incident?.status, 'completed');
    assert.equal(manualProtectedRes.incident?.targetReduceQuantity, '0.4', '可减上限必须先扣除 0.5 ETH 手动多头底仓（0.9 - 0.5 = 0.4）');
    assert.equal(manualProtectedRes.incident?.reducedQuantity, '0.4');
    assert.equal(lt4.placed.length, 1);
    assert.equal(lt4.placed[0]?.request.quantity, '0.4');
    assert.equal(lt4.longQty, '0.5', '削减后账户必须完整保留 native_manual_positions 标记的 0.5 ETH 手动多头底仓');
  } finally {
    h4.dispose();
  }

  // 5. [#54 P1-2] 完整 refreshNativePortfolio 巡检链路回归：
  // ① refreshNativePortfolio (1.5 多 / 1.0 空，建立打标前基线) -> markNativeManual(0.5 多) -> 空腿发生外部 ADL (1.0 -> 0.5 及 1.0 -> 0) -> refreshNativePortfolio：
  //    断言打标元数据绝不伪造 0.5 longDrop 吞掉空腿 ADL，精准削减 0.5 / 1.0 多头并保留 0.5 手动多头底仓！
  // ② 用户在交易所平掉已标记的 0.5 手动多头（剩 1.0 空 + 1.0 多满配） -> refreshNativePortfolio 先跑 pruneManualMarks 清除脏标记再更新 1.0/1.0 满配基线 -> 下一拍空腿 ADL 全量削减 1.0！
  const h5 = makeDexExecutorHarness(['lighter', 'hyperliquid'], Date.UTC(2026, 11, 25, 10, 10, 0));
  try {
    const lt5 = h5.venues.get('lighter')!;
    const hl5 = h5.venues.get('hyperliquid')!;
    lt5.longQty = '1.5';
    hl5.shortQty = '1';
    hl5.shortUnrealizedPnl = '500';

    // 第 1 步：打标前先跑一次 refreshNativePortfolio 建立原始基线（rawLong=1.5, rawShort=1.0）
    const s0 = await h5.ex.refreshNativePortfolio();
    const unm = s0.portfolio.unmatched.find(u => u.venue === 'lighter' && u.side === 'long')!;
    assert.equal(unm.quantity, '0.5');
    h5.ex.markNativeManual(
      { venue: 'lighter', accountId: unm.accountId, venueSymbol: unm.venueSymbol, side: 'long', marginMode: unm.marginMode, manual: true },
      SESSION,
    );

    // 第 2 步：空腿遭外部 ADL 1.0 -> 0.5（多头 1.5 未动），通过 refreshNativePortfolio 巡检必须精准触发 0.5 同步减仓（绝不被打标伪造的 longDrop 吞掉！）
    h5.advance(5_000);
    hl5.shortQty = '0.5';
    const s1 = await h5.ex.refreshNativePortfolio();
    assert.equal(s1.adl.incidents.length, 1, '打标后巡检不得吞掉 0.5 ETH 真实空腿 ADL');
    assert.equal(s1.adl.incidents[0]?.targetReduceQuantity, '0.5');
    assert.equal(s1.adl.incidents[0]?.reducedQuantity, '0.5');
    assert.equal(lt5.longQty, '1', '多头由 1.5 精准减至 1.0（0.5 配对 + 0.5 手动保护）');

    // 推进下一轮建立 (1.0 多 / 0.5 空，其中 0.5 手动) 基线，再发生空腿 0.5 -> 0 全量 ADL -> refreshNativePortfolio 精准再减 0.5，完整保留 0.5 手动底仓！
    h5.advance(5_000);
    await h5.ex.refreshNativePortfolio();
    h5.advance(5_000);
    hl5.shortQty = '0';
    const s2 = await h5.ex.refreshNativePortfolio();
    assert.equal(s2.adl.incidents.length, 2);
    assert.equal(s2.adl.incidents[0]?.reducedQuantity, '0.5');
    assert.equal(lt5.longQty, '0.5', '空腿全量 ADL 后多头精确停在 0.5 ETH 手动保护底仓');

    // 第 3 步（路径 ②）：重新在 BTCUSDT 建立 1.5 多 / 1.0 空并标记 0.5 手动多头，随后用户在交易所手动平掉该 0.5 多头（剩 1.0 多 + 1.0 空满配）：
    // refreshNativePortfolio 先执行 pruneManualMarks 删掉过期手动标，再将基线更新为满配 1.0 / 1.0；下一拍空腿 1.0 -> 0 ADL 时必须全额减掉 1.0（而非少减一半）！
    const h6 = makeDexExecutorHarness(['lighter', 'hyperliquid'], Date.UTC(2026, 11, 25, 11, 10, 0));
    try {
      const lt6 = h6.venues.get('lighter')!;
      const hl6 = h6.venues.get('hyperliquid')!;
      lt6.longQty = '1.5';
      hl6.shortQty = '1';
      hl6.shortUnrealizedPnl = '380';
      const b0 = await h6.ex.refreshNativePortfolio();
      const unm6 = b0.portfolio.unmatched.find(u => u.venue === 'lighter' && u.side === 'long')!;
      h6.ex.markNativeManual(
        { venue: 'lighter', accountId: unm6.accountId, venueSymbol: unm6.venueSymbol, side: 'long', marginMode: unm6.marginMode, manual: true },
        SESSION,
      );
      assert.equal(h6.ex.nativeState().portfolio.summary.manualCount, 1);

      // 用户在交易所平掉 0.5 手动多头（剩 1.0 多 / 1.0 空） -> refreshNativePortfolio 先 pruneManualMarks 清零 manualCount，再登记 1.0 配对基线
      h6.advance(5_000);
      lt6.longQty = '1';
      const b1 = await h6.ex.refreshNativePortfolio();
      assert.equal(b1.portfolio.summary.manualCount, 0, 'pruneManualMarks 必须先于 inspectPortfolio 清除已平掉的手动标记');

      // 下一拍空腿 1.0 -> 0 全量 ADL -> 必须按完整 1.0 配对基线减完 1.0 多头！
      h6.advance(5_000);
      hl6.shortQty = '0';
      const b2 = await h6.ex.refreshNativePortfolio();
      assert.equal(b2.adl.incidents.length, 1);
      assert.equal(b2.adl.incidents[0]?.targetReduceQuantity, '1', '先清理过期手动标记后，1.0 空腿 ADL 必须全额减掉 1.0 配对多头');
      assert.equal(b2.adl.incidents[0]?.reducedQuantity, '1');
      assert.equal(lt6.longQty, '0');
    } finally {
      h6.dispose();
    }
  } finally {
    h5.dispose();
  }
});

test('Gate 用真实乘数核仓、基础币加仓，双向 ADL 只发基础币数量，步长漂移时停发', async () => {
  for (const side of ['long', 'short'] as const) {
    const h = makeDexExecutorHarness(['gate', 'hyperliquid']);
    try {
      const gate = h.venues.get('gate')!, hl = h.venues.get('hyperliquid')!;
      const positionRead = gate.connector.nativePositions!.bind(gate.connector);
      gate.connector.nativePositions = async (...args) => {
        const snapshot = await positionRead(...args);
        return { ...snapshot, positions: snapshot.positions.map(row => ({
          ...row, contractSize: '0.01', contracts: mul(row.quantity, '100'), venueSymbol: 'ETH_USDT',
        })) };
      };
      gate[side === 'long' ? 'longQty' : 'shortQty'] = '1';
      hl[side === 'long' ? 'shortQty' : 'longQty'] = '1';
      hl.shortUnrealizedPnl = '100'; hl.bid = '3100'; hl.ask = '3101';
      const pair = (await h.ex.refreshNativePortfolio()).portfolio.pairs[0]!;
      assert.ok(pair.increaseBaselineId);
      const ticket = { symbol: 'ETHUSDT', longVenue: pair.longVenue, shortVenue: pair.shortVenue,
        action: 'open', slippageBps: 10, quantity: '0.1', increase: { held: '1', baselineId: pair.increaseBaselineId } };
      const plan = await h.ex.nativePreview(ticket, SESSION);
      assert.deepEqual(plan.legs.map(leg => leg.quantity), ['0.1', '0.1']);
      gate.quantityStep = '0.02';
      await assert.rejects(h.ex.nativePreview(ticket, SESSION), { code: 'native_increase_changed' });
      hl[side === 'long' ? 'shortQty' : 'longQty'] = '0.8';
      await h.ex.refreshNativePortfolio();
      assert.equal(gate.placed.length, 0);
      gate.quantityStep = '0.01';
      const incident = (await h.ex.refreshNativePortfolio()).adl.incidents[0]!;
      assert.equal(incident.status, 'completed');
      assert.deepEqual(gate.placed.map(p => [p.request.positionSide, p.request.quantity, p.request.reduceOnly, p.options.expectedGateSpec?.quantityStep]),
        [[side, '0.2', true, '0.01']]);
    } finally { h.dispose(); }
  }
});

test('加仓刷新中或第三所同标的共腿时撤销入口，已受理未发送也会拦截首腿', async () => {
  const h = makeDexExecutorHarness(['aster', 'hyperliquid', 'lighter']);
  try {
    const a = h.venues.get('aster')!, b = h.venues.get('hyperliquid')!, c = h.venues.get('lighter')!;
    a.longQty = b.shortQty = '1';
    const pair = (await h.ex.refreshNativePortfolio()).portfolio.pairs[0]!;
    const ticket = { symbol: 'ETHUSDT', longVenue: 'aster', shortVenue: 'hyperliquid', action: 'open',
      quantity: '0.1', slippageBps: 10, increase: { held: '1', baselineId: pair.increaseBaselineId! } };
    const plan = await h.ex.nativePreview(ticket, SESSION);
    c.shortQty = '1';
    const refreshing = h.ex.refreshNativePortfolio();
    assert.equal(h.ex.nativeState().portfolio.pairs[0]?.increaseBaselineId, undefined);
    assert.throws(() => h.ex.confirm(confirm(plan.id), SESSION), { code: 'native_increase_changed' });
    await refreshing;
    await assert.rejects(h.ex.nativePreview(ticket, SESSION), { code: 'native_increase_changed' });
    c.shortQty = '0';
    ticket.increase.baselineId = (await h.ex.refreshNativePortfolio()).portfolio.pairs[0]!.increaseBaselineId!;
    const again = await h.ex.nativePreview(ticket, SESSION);
    h.ex.confirm(confirm(again.id), SESSION);
    c.shortQty = '1';
    await h.ex.refreshNativePortfolio();
    await h.step(3);
    assert.equal(h.ex.nativeState().jobs[0]?.status, 'failed');
    assert.equal(a.placed.length + b.placed.length + c.placed.length, 0);
  } finally { h.dispose(); }
});

test('配对加仓签名期间才出现第三所共腿，发送前最后一道检查拒绝首腿', async () => {
  const h = makeDexExecutorHarness(['aster', 'hyperliquid', 'lighter']);
  try {
    const a = h.venues.get('aster')!, b = h.venues.get('hyperliquid')!, c = h.venues.get('lighter')!;
    a.longQty = b.shortQty = '1';
    const pair = (await h.ex.refreshNativePortfolio()).portfolio.pairs[0]!;
    const plan = await h.ex.nativePreview({ symbol: 'ETHUSDT', longVenue: 'aster', shortVenue: 'hyperliquid',
      action: 'open', quantity: '0.1', slippageBps: 10, increase: { held: '1', baselineId: pair.increaseBaselineId! } }, SESSION);
    const lead = h.venues.get(plan.legs[0].venue)!;
    const place = lead.connector.place.bind(lead.connector);
    let signing = false;
    lead.connector.place = async (...args) => {
      signing = true;
      c.shortQty = '1';
      await h.ex.refreshNativePortfolio();
      return place(...args); // 内部先校验 beforeSend，再写入 placed。
    };
    h.ex.confirm(confirm(plan.id), SESSION);
    await h.step(3);
    assert.equal(signing, true);
    assert.equal(h.ex.nativeState().jobs[0]?.status, 'failed');
    assert.equal(a.placed.length + b.placed.length + c.placed.length, 0);
  } finally { h.dispose(); }
});
