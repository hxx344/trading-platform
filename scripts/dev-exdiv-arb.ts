// 除息套利页（#/exdiv-arb，docs/exdiv-arb.md）本地替身预览：零外网、零真实密钥，预置路径 A/B/C 实时行情与双腿模拟执行。
//   pnpm build:web; node scripts/dev-exdiv-arb.ts [--port 4742]
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createExecutor } from '../src/executor.ts';
import { exdivArbHttp, exdivArbTradeRequests } from '../src/exdiv-arb/http.ts';
import {
  OKX_EWY_INST_ID,
  OKX_EWY_ULY,
  OKX_KORU_INST_ID,
  OKX_KORU_ULY,
  OKX_KORU_VERIFIED_SPECS,
  type OkxKoruInstId,
} from '../src/exdiv-arb/okx-koru/types.ts';
import { openExDivStore } from '../src/exdiv-arb/store.ts';
import { runExecutor } from '../src/runtime.ts';
import { openExDivArb } from '../src/service/exdiv-arb.ts';
import { createSimulatedVenues } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { demoHttp } from './demo-http.ts';

const { values } = parseArgs({ options: { port: { type: 'string', default: '4742' } } });
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');

const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-exdiv-arb-'));

const BN_PRICES: Record<string, { mid: number; indexPrice?: number; funding: number; vol: number; step: string; tick: string }> = {
  SOXSUSDT: { mid: 52.08, funding: 0.0001, vol: 1_850_000_000, step: '0.1', tick: '0.01' },
  SOXLUSDT: { mid: 32.9, funding: 0.0001, vol: 6_180_000_000, step: '0.1', tick: '0.01' },
  SQQQUSDT: { mid: 47.82, funding: -0.00015, vol: 146_000_000, step: '0.01', tick: '0.01' },
  TQQQUSDT: { mid: 45.98, funding: 0.0001, vol: 319_000_000, step: '0.01', tick: '0.01' },
  TMFUSDT: { mid: 29.83, funding: 0.00005, vol: 22_000_000, step: '0.01', tick: '0.01' },
  TBTUSDT: { mid: 38.15, funding: -0.0001, vol: 18_000_000, step: '0.01', tick: '0.01' },
  NVDUSDT: { mid: 6.21, funding: -0.00054, vol: 95_000_000, step: '0.1', tick: '0.001' },
  NVDLUSDT: { mid: 9.63, funding: 0, vol: 210_000_000, step: '0.1', tick: '0.01' },
  KORUUSDT: { mid: 5.80, indexPrice: 5.84, funding: 0.00003, vol: 42_000_000, step: '0.1', tick: '0.001' },
  TSLLUSDT: { mid: 14.20, funding: 0.0001, vol: 48_000_000, step: '0.01', tick: '0.01' },
  TSLAUSDT: { mid: 370, funding: 0.0001, vol: 350_000_000, step: '0.01', tick: '0.01' },
  BITOUSDT: { mid: 10.24, funding: 0.0001, vol: 10_000_000, step: '0.01', tick: '0.01' },
  BTCUSDT: { mid: 80_000, funding: 0.0001, vol: 2_000_000_000, step: '0.001', tick: '0.1' },
  URNMUSDT: { mid: 36.76, funding: 0.0001, vol: 12_000_000, step: '0.01', tick: '0.01' },
  EWZUSDT: { mid: 30.43, funding: 0.0001, vol: 45_000_000, step: '0.1', tick: '0.01' },
  EWYUSDT: { mid: 120.80, indexPrice: 120.78, funding: 0, vol: 225_000_000, step: '0.01', tick: '0.01' },
  EWJUSDT: { mid: 88.13, funding: 0.0001, vol: 38_000_000, step: '0.01', tick: '0.01' },
  EWTUSDT: { mid: 84.07, funding: 0.0001, vol: 29_000_000, step: '0.01', tick: '0.01' },
  XLEUSDT: { mid: 62.3, funding: 0.0001, vol: 84_000_000, step: '0.01', tick: '0.01' },
  TZAUSDT: { mid: 52.22, funding: 0.00005, vol: 32_000_000, step: '0.1', tick: '0.01' },
  IWMUSDT: { mid: 266.61, funding: 0.0001, vol: 180_000_000, step: '0.01', tick: '0.01' },
  MUUUSDT: { mid: 13.2, funding: -0.0008, vol: 65_000_000, step: '0.01', tick: '0.01' },
  MUUSDT: { mid: 739.96, funding: 0.0001, vol: 420_000_000, step: '0.01', tick: '0.01' },
};

const HL_XYZ_COINS = [
  { coin: 'xyz:URNM', mid: 36.72, funding: 0.000012, vol: 6_500_000, oi: 2_800_000, szDecimals: 2 },
  { coin: 'xyz:EWZ', mid: 30.4, funding: 0.00001, vol: 9_200_000, oi: 4_100_000, szDecimals: 2 },
  { coin: 'xyz:EWY', mid: 120.76, funding: 0.000012, vol: 38_000_000, oi: 21_200_000, szDecimals: 2 },
  { coin: 'xyz:EWJ', mid: 88.08, funding: 0.00001, vol: 8_400_000, oi: 5_400_000, szDecimals: 2 },
  { coin: 'xyz:EWT', mid: 84.02, funding: 0.00001, vol: 4_200_000, oi: 2_100_000, szDecimals: 2 },
  { coin: 'xyz:XLE', mid: 62.26, funding: 0.000012, vol: 14_000_000, oi: 6_900_000, szDecimals: 2 },
];

const SAMPLE_KORU_CSV = [
  'Account,KORU',
  'Fund Name,Direxion Daily South Korea Bull 3X Shares',
  'Shares Outstanding:119148482',
  '',
  'TradeDate,AccountTicker,StockTicker,SecurityDescription,Shares,Price,MarketValue,Cusip,HoldingsPercent',
  '12/16/2026,KORU,EWY,EWY SWAP ASSET LEG,4820000,120.80,582256000.00,,85.08',
  '12/16/2026,KORU,EWY,EWY SWAP ASSET LEG,2410000,120.80,291128000.00,,42.54',
  '12/16/2026,KORU,EWY,ISHARES MSCI SOUTH KOREA ETF,3122750,120.80,377228200.00,464286772,55.12',
  '12/16/2026,KORU,CASH,US DOLLAR,307100000,1.00,307100000.00,,44.88',
].join('\n');

function makeDepth(mid: number) {
  const bids: [string, string][] = [];
  const asks: [string, string][] = [];
  for (let i = 0; i < 8; i++) {
    const bp = mid * (1 - 0.0002 * (i + 1));
    const ap = mid * (1 + 0.0002 * (i + 1));
    bids.push([bp.toFixed(4), (50_000 / bp).toFixed(2)]);
    asks.push([ap.toFixed(4), (50_000 / ap).toFixed(2)]);
  }
  return { bids, asks };
}

// 离线替身模拟的 Binance 实盘持仓与可用保证金（与下方预置 live KORU/EWY 样本持仓一致）
const mockPositions = new Map<string, number>([
  ['KORUUSDT', -1000],
  ['EWYUSDT', 135],
]);
let mockAvailableBalance = 25_000;
let mockOrderSeq = 10_000;
const mockOrders = new Map<string, Record<string, unknown>>();

// OKX 原生 1:3 Maker-Taker 离线替身状态（严格对齐 EWY-USDT-SWAP / KORU-USDT-SWAP 已实查合约参数）
const OKX_QUOTES: Record<OkxKoruInstId, { mid: number; indexPrice: number; fundingRate: number; tickDecimals: number }> = {
  [OKX_EWY_INST_ID]: { mid: 120.78, indexPrice: 120.78, fundingRate: 0.00005, tickDecimals: 2 },
  [OKX_KORU_INST_ID]: { mid: 5.802, indexPrice: 5.84, fundingRate: 0.00003, tickDecimals: 3 },
};
const okxPositions = new Map<OkxKoruInstId, { qty: number; avgPx: number }>();
interface MockOkxOrder {
  ordId: string;
  clOrdId: string;
  instId: OkxKoruInstId;
  tdMode: 'cross';
  side: 'buy' | 'sell';
  posSide: string;
  ordType: string;
  px: string;
  sz: string;
  accFillSz: string;
  avgPx: string;
  fee: string;
  feeCcy: string;
  state: string;
  reduceOnly: string;
  cancelSource: string;
  cTime: string;
  uTime: string;
}
interface MockOkxFill {
  billId: string;
  tradeId: string;
  ordId: string;
  instId: OkxKoruInstId;
  side: 'buy' | 'sell';
  fillSz: string;
  fillPx: string;
  fee: string;
  feeCcy: string;
  ts: string;
}
const okxOrdersByClOrdId = new Map<string, MockOkxOrder>();
const okxOrdersByOrdId = new Map<string, MockOkxOrder>();
const okxFills: MockOkxFill[] = [];
let okxOrdSeq = 500_000;
let okxTradeSeq = 800_000;

function makeOkxBook(instId: OkxKoruInstId, levels = 20) {
  const quote = OKX_QUOTES[instId];
  const tick = Number(OKX_KORU_VERIFIED_SPECS[instId].tickSz);
  const halfSpread = Math.max(tick, Math.round((quote.mid * 0.00015) / tick) * tick);
  const bids: [string, string, string, string][] = [];
  const asks: [string, string, string, string][] = [];
  for (let i = 0; i < levels; i++) {
    const bp = Math.max(tick, quote.mid - halfSpread - i * tick);
    const ap = quote.mid + halfSpread + i * tick;
    const sz = (30_000 / bp).toFixed(2);
    bids.push([bp.toFixed(quote.tickDecimals), sz, '0', '1']);
    asks.push([ap.toFixed(quote.tickDecimals), sz, '0', '1']);
  }
  return { bids, asks, ts: String(Date.now()) };
}

function buildOkxInstrumentRow(instId: OkxKoruInstId) {
  const spec = OKX_KORU_VERIFIED_SPECS[instId];
  const baseCcy = instId === OKX_EWY_INST_ID ? 'EWY' : 'KORU';
  return {
    instType: 'SWAP',
    instId: spec.instId,
    uly: spec.uly,
    instFamily: spec.uly,
    ctVal: spec.ctVal,
    ctMult: spec.ctMult,
    ctValCcy: baseCcy,
    settleCcy: 'USDT',
    ctType: 'linear',
    lotSz: spec.lotSz,
    minSz: spec.minSz,
    tickSz: spec.tickSz,
    lever: spec.lever,
    maxMktSz: spec.maxMktSz,
    maxLmtSz: '200000',
    maxLmtAmt: spec.maxLmtAmt,
    groupId: spec.groupId,
    instCategory: spec.instCategory,
    ruleType: 'normal',
    expTime: '',
    state: 'live',
  };
}

const fakeFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const parsedUrl = new URL(url);
  const method = (init?.method ?? 'GET').toUpperCase();
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

  if (parsedUrl.pathname.startsWith('/api/v5/')) {
    const okxOk = (data: unknown[]) => json({ code: '0', msg: '', data });
    if (parsedUrl.pathname === '/api/v5/public/time') {
      return okxOk([{ ts: String(Date.now()) }]);
    }
    if (parsedUrl.pathname === '/api/v5/public/instruments') {
      const instId = parsedUrl.searchParams.get('instId');
      if (instId === OKX_EWY_INST_ID || instId === OKX_KORU_INST_ID) {
        return okxOk([buildOkxInstrumentRow(instId)]);
      }
      return okxOk([buildOkxInstrumentRow(OKX_EWY_INST_ID), buildOkxInstrumentRow(OKX_KORU_INST_ID)]);
    }
    if (parsedUrl.pathname === '/api/v5/market/books') {
      const instId = parsedUrl.searchParams.get('instId');
      const sz = Math.min(20, Math.max(1, Number(parsedUrl.searchParams.get('sz') ?? '20') || 20));
      if (instId === OKX_EWY_INST_ID || instId === OKX_KORU_INST_ID) {
        return okxOk([makeOkxBook(instId, sz)]);
      }
      return okxOk([]);
    }
    if (parsedUrl.pathname === '/api/v5/market/index-tickers') {
      const instId = parsedUrl.searchParams.get('instId');
      const nowStr = String(Date.now());
      if (instId === OKX_EWY_ULY) {
        return okxOk([{ instId: OKX_EWY_ULY, idxPx: OKX_QUOTES[OKX_EWY_INST_ID].indexPrice.toFixed(2), ts: nowStr }]);
      }
      if (instId === OKX_KORU_ULY) {
        return okxOk([{ instId: OKX_KORU_ULY, idxPx: OKX_QUOTES[OKX_KORU_INST_ID].indexPrice.toFixed(3), ts: nowStr }]);
      }
      return okxOk([]);
    }
    if (parsedUrl.pathname === '/api/v5/public/funding-rate') {
      const instId = parsedUrl.searchParams.get('instId');
      if (instId === OKX_EWY_INST_ID || instId === OKX_KORU_INST_ID) {
        const eightHours = 8 * 3_600_000;
        const fundingTime = Math.ceil(Date.now() / eightHours) * eightHours;
        const rate = OKX_QUOTES[instId].fundingRate;
        return okxOk([{
          instId,
          instType: 'SWAP',
          fundingRate: String(rate),
          nextFundingRate: String(rate),
          fundingTime: String(fundingTime),
          nextFundingTime: String(fundingTime + eightHours),
        }]);
      }
      return okxOk([]);
    }
    if (parsedUrl.pathname === '/api/v5/account/config') {
      const reqHeaders = new Headers(init?.headers);
      const accessKey = reqHeaders.get('OK-ACCESS-KEY');
      const uid = accessKey === 'demo-okx-native-key-1' ? '900100201' : '900100200';
      return okxOk([{
        uid,
        posMode: 'net_mode',
        acctLv: '2',
        perm: 'read_only,trade',
        ip: '127.0.0.1',
      }]);
    }
    if (parsedUrl.pathname === '/api/v5/account/balance') {
      return okxOk([{
        totalEq: '150000',
        details: [{
          ccy: 'USDT',
          eq: '150000',
          availBal: '120000',
          availEq: '120000',
          cashBal: '150000',
        }],
      }]);
    }
    if (parsedUrl.pathname === '/api/v5/account/leverage-info') {
      const requested = (parsedUrl.searchParams.get('instId') ?? `${OKX_EWY_INST_ID},${OKX_KORU_INST_ID}`)
        .split(',')
        .map(s => s.trim())
        .filter((s): s is OkxKoruInstId => s === OKX_EWY_INST_ID || s === OKX_KORU_INST_ID);
      return okxOk(requested.map(instId => ({
        instId,
        mgnMode: 'cross',
        posSide: 'net',
        lever: '5',
      })));
    }
    if (parsedUrl.pathname === '/api/v5/account/positions') {
      const reqInstId = parsedUrl.searchParams.get('instId');
      const rows: Record<string, unknown>[] = [];
      for (const [instId, pos] of okxPositions) {
        if (reqInstId && reqInstId !== instId) continue;
        if (Math.abs(pos.qty) < 1e-9) continue;
        rows.push({
          instType: 'SWAP',
          instId,
          ccy: 'USDT',
          mgnMode: 'cross',
          posSide: 'net',
          pos: String(Number(pos.qty.toFixed(4))),
          avgPx: pos.avgPx.toFixed(OKX_QUOTES[instId].tickDecimals),
          markPx: OKX_QUOTES[instId].mid.toFixed(OKX_QUOTES[instId].tickDecimals),
          upl: '0',
          lever: '5',
          uTime: String(Date.now()),
        });
      }
      return okxOk(rows);
    }
    if (parsedUrl.pathname === '/api/v5/trade/orders-pending' || parsedUrl.pathname === '/api/v5/trade/orders-algo-pending') {
      return okxOk([]);
    }
    if (parsedUrl.pathname === '/api/v5/trade/order' && method === 'POST') {
      const payload = JSON.parse(String(init?.body ?? '{}')) as {
        instId?: string;
        side?: string;
        posSide?: string;
        ordType?: string;
        px?: string;
        sz?: string;
        clOrdId?: string;
        reduceOnly?: boolean | string;
      };
      const instId = (payload.instId === OKX_EWY_INST_ID || payload.instId === OKX_KORU_INST_ID)
        ? payload.instId
        : OKX_EWY_INST_ID;
      const side: 'buy' | 'sell' = payload.side === 'sell' ? 'sell' : 'buy';
      const ordType = payload.ordType ?? 'ioc';
      const quote = OKX_QUOTES[instId];
      const szNum = Number(payload.sz ?? '0');
      const fillPxNum = ordType === 'post_only' && Number.isFinite(Number(payload.px)) && Number(payload.px) > 0
        ? Number(payload.px)
        : quote.mid;
      const fillPx = fillPxNum.toFixed(quote.tickDecimals);
      const nowStr = String(Date.now());
      const ordId = String(++okxOrdSeq);
      const clOrdId = payload.clOrdId ?? `devokx${ordId}`;
      const feeRate = ordType === 'post_only' ? 0.0002 : 0.0005;
      const fee = (-szNum * fillPxNum * feeRate).toFixed(6);

      const prev = okxPositions.get(instId) ?? { qty: 0, avgPx: fillPxNum };
      const signedDelta = side === 'buy' ? szNum : -szNum;
      const nextQty = Number((prev.qty + signedDelta).toFixed(4));
      if (Math.abs(nextQty) < 1e-9) {
        okxPositions.delete(instId);
      } else {
        const sameDir = prev.qty === 0 || Math.sign(prev.qty) === Math.sign(signedDelta);
        const nextAvg = sameDir
          ? (Math.abs(prev.qty) * prev.avgPx + szNum * fillPxNum) / Math.abs(nextQty)
          : (Math.sign(nextQty) === Math.sign(prev.qty) ? prev.avgPx : fillPxNum);
        okxPositions.set(instId, { qty: nextQty, avgPx: nextAvg });
      }

      const order: MockOkxOrder = {
        ordId,
        clOrdId,
        instId,
        tdMode: 'cross',
        side,
        posSide: payload.posSide ?? 'net',
        ordType,
        px: payload.px ?? fillPx,
        sz: String(payload.sz ?? '0'),
        accFillSz: String(payload.sz ?? '0'),
        avgPx: fillPx,
        fee,
        feeCcy: 'USDT',
        state: 'filled',
        reduceOnly: String(Boolean(payload.reduceOnly)),
        cancelSource: '',
        cTime: nowStr,
        uTime: nowStr,
      };
      okxOrdersByClOrdId.set(clOrdId, order);
      okxOrdersByOrdId.set(ordId, order);
      const tradeId = String(++okxTradeSeq);
      okxFills.unshift({
        billId: tradeId,
        tradeId,
        ordId,
        instId,
        side,
        fillSz: order.accFillSz,
        fillPx,
        fee,
        feeCcy: 'USDT',
        ts: nowStr,
      });
      return okxOk([{ ordId, clOrdId, sCode: '0', sMsg: '', ts: nowStr }]);
    }
    if (parsedUrl.pathname === '/api/v5/trade/order' && method === 'GET') {
      const clOrdId = parsedUrl.searchParams.get('clOrdId');
      const ordId = parsedUrl.searchParams.get('ordId');
      const found = (clOrdId ? okxOrdersByClOrdId.get(clOrdId) : undefined)
        ?? (ordId ? okxOrdersByOrdId.get(ordId) : undefined);
      return found ? okxOk([found]) : json({ code: '51603', msg: 'Order does not exist', data: [] });
    }
    if (parsedUrl.pathname === '/api/v5/trade/cancel-order' && method === 'POST') {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { ordId?: string; clOrdId?: string };
      const found = (payload.clOrdId ? okxOrdersByClOrdId.get(payload.clOrdId) : undefined)
        ?? (payload.ordId ? okxOrdersByOrdId.get(payload.ordId) : undefined);
      if (found?.state === 'filled') {
        return okxOk([{ ordId: found.ordId, clOrdId: found.clOrdId, sCode: '51400', sMsg: 'Cancellation failed as the order has already been filled' }]);
      }
      return okxOk([{ ordId: found?.ordId ?? payload.ordId ?? String(++okxOrdSeq), clOrdId: found?.clOrdId ?? payload.clOrdId ?? '', sCode: '0', sMsg: '' }]);
    }
    if (parsedUrl.pathname === '/api/v5/trade/fills') {
      const instId = parsedUrl.searchParams.get('instId');
      const ordId = parsedUrl.searchParams.get('ordId');
      const after = parsedUrl.searchParams.get('after');
      const limit = Math.min(100, Math.max(1, Number(parsedUrl.searchParams.get('limit') ?? '100') || 100));
      const matched = okxFills.filter(f =>
        (!instId || f.instId === instId)
        && (!ordId || f.ordId === ordId)
        && (!after || BigInt(f.billId) < BigInt(after)),
      );
      return okxOk(matched.slice(0, limit));
    }
    return json({ code: '50000', msg: `Unhandled OKX stub route: ${parsedUrl.pathname}`, data: [] }, 404);
  }

  if (parsedUrl.pathname === '/api/v3/account') {
    return json({ uid: 1000001 });
  }
  if (parsedUrl.pathname === '/fapi/v1/time') {
    return json({ serverTime: Date.now() });
  }
  if (parsedUrl.pathname === '/fapi/v1/accountConfig') {
    return json({ dualSidePosition: false });
  }
  if (parsedUrl.pathname === '/fapi/v3/account') {
    return json({
      totalMarginBalance: '50000',
      availableBalance: String(mockAvailableBalance),
      totalWalletBalance: '50000',
      totalUnrealizedProfit: '0',
      totalInitialMargin: '2500',
      totalMaintMargin: '250',
      multiAssetsMargin: false,
      assets: [],
    });
  }
  if (parsedUrl.pathname === '/fapi/v1/openOrders' || parsedUrl.pathname === '/fapi/v1/openAlgoOrders') {
    return json([]);
  }
  if (parsedUrl.pathname === '/fapi/v3/positionRisk') {
    const reqSym = parsedUrl.searchParams.get('symbol');
    const symbols = reqSym ? [reqSym] : [...mockPositions.keys()];
    return json(symbols.map(sym => {
      const qty = mockPositions.get(sym) ?? 0;
      const mid = BN_PRICES[sym]?.mid ?? 10;
      return {
        symbol: sym,
        marginAsset: 'USDT',
        positionSide: 'BOTH',
        positionAmt: String(qty),
        entryPrice: String(mid),
        markPrice: String(mid),
        unRealizedProfit: '0',
        leverage: '5',
        liquidationPrice: '0',
        updateTime: Date.now(),
      };
    }));
  }
  if (parsedUrl.pathname === '/fapi/v1/order') {
    if (method === 'POST') {
      const sym = parsedUrl.searchParams.get('symbol') ?? 'EWYUSDT';
      const side = parsedUrl.searchParams.get('side') ?? 'BUY';
      const qty = parsedUrl.searchParams.get('quantity') ?? '0';
      const price = parsedUrl.searchParams.get('price') ?? String(BN_PRICES[sym]?.mid ?? 10);
      const clientOrderId = parsedUrl.searchParams.get('newClientOrderId') ?? `dev-${++mockOrderSeq}`;
      const reduceOnly = parsedUrl.searchParams.get('reduceOnly') === 'true';
      const fillPrice = String(BN_PRICES[sym]?.mid ?? Number(price));
      const delta = side === 'BUY' ? Number(qty) : -Number(qty);
      mockPositions.set(sym, Number(((mockPositions.get(sym) ?? 0) + delta).toFixed(4)));
      const report = {
        orderId: ++mockOrderSeq,
        clientOrderId,
        symbol: sym,
        side,
        type: 'LIMIT',
        timeInForce: parsedUrl.searchParams.get('timeInForce') ?? 'IOC',
        price,
        origQty: qty,
        executedQty: qty,
        avgPrice: fillPrice,
        positionSide: 'BOTH',
        reduceOnly,
        status: 'FILLED',
        updateTime: Date.now(),
      };
      mockOrders.set(`${sym}:${clientOrderId}`, report);
      return json(report);
    }
    const sym = parsedUrl.searchParams.get('symbol') ?? '';
    const cid = parsedUrl.searchParams.get('origClientOrderId') ?? '';
    const found = mockOrders.get(`${sym}:${cid}`);
    return found ? json(found) : json({ code: -2013, msg: 'Order does not exist.' }, 400);
  }
  if (url.includes('/fapi/v1/exchangeInfo')) {
    return json({
      symbols: Object.entries(BN_PRICES).map(([symbol, info]) => ({
        symbol,
        baseAsset: symbol.slice(0, -4),
        status: 'TRADING',
        contractType: 'TRADIFI_PERPETUAL',
        underlyingType: 'EQUITY',
        underlyingSubType: ['ETF'],
        quoteAsset: 'USDT',
        marginAsset: 'USDT',
        deliveryDate: 4133404800000,
        orderTypes: ['LIMIT', 'MARKET'],
        timeInForce: ['GTC', 'IOC', 'GTX'],
        filters: [
          { filterType: 'PRICE_FILTER', tickSize: info.tick },
          { filterType: 'LOT_SIZE', stepSize: info.step, minQty: info.step, maxQty: '1000000' },
          { filterType: 'MARKET_LOT_SIZE', stepSize: info.step, minQty: info.step, maxQty: '1000000' },
          { filterType: 'MIN_NOTIONAL', notional: '5' },
        ],
      })),
    });
  }
  if (url.includes('/fapi/v1/fundingInfo')) return json([]);
  if (url.includes('/fapi/v1/depth')) {
    const sym = new URL(url).searchParams.get('symbol') ?? 'SOXSUSDT';
    const info = BN_PRICES[sym] ?? { mid: 10 };
    return json(makeDepth(info.mid));
  }
  if (url.includes('/fapi/v1/premiumIndex')) {
    const sym = new URL(url).searchParams.get('symbol') ?? 'SOXSUSDT';
    const info = BN_PRICES[sym] ?? { mid: 10, funding: 0.0001 };
    return json({
      symbol: sym,
      markPrice: String(info.mid),
      indexPrice: String(info.indexPrice ?? info.mid),
      lastFundingRate: String(info.funding),
      nextFundingTime: Date.now() + 3_600_000,
    });
  }
  if (url.includes('direxion.com/holdings/KORU.csv')) {
    return new Response(SAMPLE_KORU_CSV, { status: 200, headers: { 'content-type': 'text/csv; charset=utf-8' } });
  }
  if (url.includes('/fapi/v1/ticker/24hr')) {
    const sym = new URL(url).searchParams.get('symbol') ?? 'SOXSUSDT';
    const info = BN_PRICES[sym] ?? { mid: 10, vol: 20_000_000 };
    return json({ symbol: sym, lastPrice: String(info.mid), quoteVolume: String(info.vol) });
  }
  if (url.includes('api.hyperliquid.xyz/info')) {
    const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string; coin?: string };
    if (body.type === 'perpDexs') return json([null, { name: 'xyz' }]);
    if (body.type === 'metaAndAssetCtxs') {
      return json([
        { universe: HL_XYZ_COINS.map(c => ({ name: c.coin, szDecimals: c.szDecimals })) },
        HL_XYZ_COINS.map(c => ({
          markPx: String(c.mid),
          midPx: String(c.mid),
          funding: String(c.funding),
          dayNtlVlm: String(c.vol),
          openInterest: String(c.oi / c.mid),
        })),
      ]);
    }
    if (body.type === 'l2Book') {
      const found = HL_XYZ_COINS.find(c => c.coin === body.coin) ?? HL_XYZ_COINS[0]!;
      const d = makeDepth(found.mid);
      return json({
        levels: [
          d.bids.map(([px, sz]) => ({ px, sz })),
          d.asks.map(([px, sz]) => ({ px, sz })),
        ],
      });
    }
  }
  return new Response('{}', { status: 404 });
}) as typeof fetch;

const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit } = createSimulatedVenues(Date.now);
const executor = createExecutor({ store, connectors: [binance, bybit] });
if (!executor.acquire()) throw new Error('写入租约被占用');
// 预置一笔 live KORU/EWY 样例持仓（与 mockPositions 及 demo-oil-bn 账户键保持一致），方便离线浏览器直接验收 EWY 单腿调仓预览与配置
{
  const seedStore = openExDivStore(dir);
  const now = Date.now();
  const demoBnKey = createHash('sha256')
    .update(JSON.stringify(['oil', 'demo-oil-bn', 'standard', 'mainnet', 'demo-oil-api-key-123456']))
    .digest('hex')
    .slice(0, 32);
  seedStore.saveAccountKey('binance', demoBnKey);
  seedStore.upsertPosition({
    id: 'exp-deadbeef0001',
    revision: 1,
    eventId: 'seed-a-koru-ewy-2026-12-29',
    eventName: 'KORU 3x 多韩国 / EWY 对冲',
    path: 'A',
    mode: 'live',
    status: 'open',
    leg1Venue: 'binance',
    leg1Symbol: 'KORUUSDT',
    leg1Side: 'short',
    leg1Qty: '1000',
    leg1EntryPrice: 5.8,
    leg1ClosePrice: null,
    leg2Venue: 'binance',
    leg2Symbol: 'EWYUSDT',
    leg2Side: 'long',
    leg2Qty: '135',
    leg2EntryPrice: 120.8,
    leg2ClosePrice: null,
    notionalLeg1Usd: 5840,
    initialLeg2NotionalUsd: 17520,
    mergedSlices: 1,
    estimatedPnlUsd: 320,
    realizedPnlUsd: null,
    attentionReason: null,
    openedAt: now - 3_600_000,
    closedAt: null,
    updatedAt: now - 3_600_000,
  });
  seedStore.close();
}

const exdivArb = openExDivArb({
  dataDir: dir,
  oilBinanceBinding: { venue: 'binance', environment: 'mainnet', accountId: 'demo-oil-bn', accountMode: 'standard', credentialVersion: 1 },
  oilBinanceCredentials: { apiKey: 'demo-oil-api-key-123456', apiSecret: 'demo-oil-api-secret-123456' },
  oilOkxBinding: { venue: 'okx', environment: 'mainnet', accountId: '900100200', accountMode: 'cross', credentialVersion: 1 },
  oilOkxCredentials: { apiKey: 'demo-okx-oil-key-1234', apiSecret: 'demo-okx-oil-secret-1234', passphrase: 'demo-okx-passphrase-1' },
  nativeOkxAccount: () => ({
    credentials: { apiKey: 'demo-okx-native-key-1', apiSecret: 'demo-okx-native-sec-1', passphrase: 'demo-okx-passphrase-2' },
    uid: '900100201',
    accountMode: 'cross',
    savedAt: new Date().toISOString(),
  }),
  okxBaseUrl: 'https://www.okx.com',
  okxFetchImpl: fakeFetch,
  assertWriter: executor.assertWriter,
  fetchImpl: fakeFetch,
  checkRemoteBinanceL205: false,
  intervalMs: 60_000,
  okxKoruIntervalMs: 15_000,
});
if (!exdivArb.engine) throw new Error(`除息套利本地预览初始化失败：${exdivArb.degradedReason ?? 'unknown'}`);
const engine = exdivArb.engine;

// 初始化切换到 live 模式并预拉一次离线替身行情与 KORU.csv 快照，方便浏览器直接验收 EWY 实盘调仓与 OKX 原生 1:3 面板
const initCtrl = new AbortController();
await engine.refreshQuotes(initCtrl.signal);
await engine.refreshKoruHoldings(initCtrl.signal);
await exdivArb.okxKoru?.refreshMarket(initCtrl.signal);
engine.saveSettings({
  expectedRevision: 1,
  settings: { mode: 'live' },
}, 'dev-init-settings-0000-000000000001', 'dev-bootstrap');

const runtime = runExecutor({
  executor,
  store,
  dir,
  port,
  app,
  passes: [],
  tradeRequests: { 'exdiv-arb': exdivArbTradeRequests(engine, exdivArb.okxKoru) },
  ...demoHttp(executor, {
    modules: [exdivArbHttp(engine, exdivArb.degradedReason, exdivArb.okxKoru, exdivArb.okxKoruDegradedReason)],
    flags: { exdivArb: true },
  }),
  startedMessage: `除息套利本地预览（替身后端）已启动，数据目录 ${dir}`,
  background: ctx => [exdivArb.loop(ctx)],
});

let loginUrl = '';
for (let i = 0; i < 100 && !loginUrl; i++) {
  try { loginUrl = readFileSync(join(dir, 'access-url'), 'utf8').trim().split(/\r?\n/).at(-1)!; }
  catch { await new Promise(resolve => setTimeout(resolve, 50)); }
}
process.stdout.write(`除息套利本地预览已启动：\n  登录链接：${loginUrl}\n  页面地址：http://127.0.0.1:${port}/#/exdiv-arb\n  OKX 原生 1:3：http://127.0.0.1:${port}/#/exdiv-arb/okx-koru\n`);

const stop = async () => {
  await exdivArb.drain().catch(() => undefined);
  await runtime.shutdown('signal');
  rmSync(dir, { recursive: true, force: true });
  process.exit(0);
};
process.once('SIGINT', () => { void stop(); });
process.once('SIGTERM', () => { void stop(); });
