// Explicit whitelist projections for newly exposed read-only token routes (docs/mcp.md).
// Every projector copies only named fields so future session-only fields, secrets, confirmation tokens,
// credential fingerprints, custom RPC/Blockscout URLs, raw account names, or retry mutation tokens
// can never leak to read-only tokens. All outputs still pass through `createRedactor`.
import type { ApyxExecStateView } from './apyx/exec-engine.ts';
import type { FlashLoopStateView } from './apyx/flash-loop-engine.ts';
import type { CapYtHistoryView, CapYtSnapshotView } from './cap-yt/model.ts';
import type { CrossExLocalHistorySnapshot, CrossExLocalSnapshot } from './crossex/service.ts';
import type { MakerCancelReason, MakerStats } from './crossex/types.ts';
import Decimal from './vendor/decimal.mjs';
import type { ExDivStateView } from './exdiv-arb/types.ts';
import type { BackfillDetails, FundingArbDetailView, FundingArbStateView } from './funding-arb/types.ts';
import type { CrowdSecView } from './service/crowdsec.ts';
import type { AlphaControlStateView } from './token-regime/alpha-control-rules.ts';
import type { SourceHealthItem, TokenRegimeDetailView, TokenRegimeStateView, WatchedTokenSummaryView } from './token-regime/types.ts';
import type { OnchainDiscountDetailView, OnchainDiscountItemView, OnchainDiscountStateView } from './onchain-discount/types.ts';

function shortHex(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^0x[0-9a-fA-F]{12,}$/.test(trimmed)) {
    return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
  }
  return trimmed.slice(0, 16);
}

const PUBLIC_LONG_HEX_RE = /0x[0-9a-fA-F]{32,}/g;
const PUBLIC_URL_RE = /https?:\/\/[^\s"'<>]+/g;

function shortenPublicHex(raw: string): string {
  return raw
    .replace(PUBLIC_URL_RE, '[url]')
    .replace(PUBLIC_LONG_HEX_RE, m => shortHex(m) ?? m.slice(0, 10));
}

function projectAlphaSources(sources: readonly SourceHealthItem[]): unknown[] {
  return sources.map(s => ({
    key: s.key,
    label: s.label,
    ok: s.ok,
    degraded: s.degraded,
    at: s.at,
    cooldownUntil: s.cooldownUntil,
    detail: shortenPublicHex(s.detail),
    error: s.error ? shortenPublicHex(s.error) : null,
  }));
}

/** Read-only projection for GET /api/crowdsec (system scope). Attacker IPs are aliased by `address` in `createRedactor`. */
export function readTokenCrowdSecView(view: CrowdSecView): unknown {
  const snap = view.snapshot;
  return {
    now: view.now,
    state: view.state,
    snapshot: snap === null ? null : {
      version: snap.version,
      sampledAt: snap.sampledAt,
      sshAlerts: snap.sshAlerts,
      lastAlert: snap.lastAlert,
      firewalls: snap.firewalls.map(f => ({
        id: f.id,
        lastPull: f.lastPull,
        firstReport: f.firstReport,
        lastReport: f.lastReport,
        reports: f.reports,
        processed: {
          packets: f.processed.packets,
          bytes: f.processed.bytes,
        },
        sources: f.sources.map(s => ({
          origin: s.origin,
          active: s.active,
          packets: s.packets,
          bytes: s.bytes,
        })),
        hours: f.hours.map(h => ({
          packets: h.packets,
          bytes: h.bytes,
        })),
      })),
      ...(snap.activity === undefined ? {} : {
        activity: snap.activity === null ? null : {
          moreBans: snap.activity.moreBans,
          moreAlerts: snap.activity.moreAlerts,
          bans: snap.activity.bans.map(b => ({
            decisionId: b.decisionId,
            alertId: b.alertId,
            address: b.address,
            origin: b.origin,
            country: b.country,
            asn: b.asn,
            network: b.network,
            scenario: b.scenario,
            events: b.events,
            at: b.at,
            until: b.until,
            start: b.start,
            end: b.end,
          })),
          alerts: snap.activity.alerts.map(a => ({
            alertId: a.alertId,
            address: a.address,
            country: a.country,
            asn: a.asn,
            network: a.network,
            scenario: a.scenario,
            events: a.events,
            at: a.at,
            start: a.start,
            end: a.end,
            banUntil: a.banUntil,
          })),
        },
      }),
    },
  };
}

const PairDecimal = Decimal.clone({ precision: 64 });

function formatPairKey(pair: NonNullable<CrossExLocalSnapshot['activePair']>): string {
  const ratio = (() => { try { return new PairDecimal(pair.ratio).toFixed(); } catch { return pair.ratio; } })();
  return `${pair.legA.symbol}:${pair.legA.side}|${pair.legB.symbol}:${pair.legB.side}|${pair.ratioMode}:${ratio}`;
}

// 只读层不加载执行器。只允许固定原因码和非负整数，不导出交易所原始字段。
const makerReasons: Record<MakerCancelReason, true> = {
  chase: true, priceGuard: true, market: true, size: true, risk: true, position: true, asset: true, order: true, trade: true,
  refresh: true, expired: true, ttl: true, stop: true, disconnect: true, fill: true, evidence: true, unknown: true,
};
function makerReason(value: MakerCancelReason | undefined) {
  return typeof value === 'string' && Object.hasOwn(makerReasons, value) ? { makerCancel: value } : {};
}
function projectMakerStats(stats?: MakerStats) {
  if (!stats) return {};
  const { since, settled, withFill, zeroCancelled, samePrice } = stats;
  if (![since, settled, withFill, zeroCancelled, samePrice].every(n => Number.isSafeInteger(n) && n >= 0)) return {};
  const zeroReasons: MakerStats['zeroReasons'] = {};
  for (const key of Object.keys(makerReasons) as MakerCancelReason[]) {
    const n = stats.zeroReasons?.[key];
    if (n !== undefined && Number.isSafeInteger(n) && n > 0) zeroReasons[key] = n;
  }
  const assetChecks: NonNullable<MakerStats['assetChecks']> = {};
  for (const key of ['echo', 'refreshed', 'failed', 'unverified', 'usdt', 'other'] as const) {
    const n = stats.assetChecks?.[key];
    if (n !== undefined && Number.isSafeInteger(n) && n > 0) assetChecks[key] = n;
  }
  return { makerStats: { since, settled, withFill, zeroCancelled, samePrice, zeroReasons,
    ...(Object.keys(assetChecks).length ? { assetChecks } : {}) } };
}

type StopReview = NonNullable<CrossExLocalSnapshot['stopReview']>;
const stopChecks: Record<import('./crossex/stop-trace.ts').StopCheck, string> = {
  'order-read': '原单详情读取未通过', 'order-history': '历史原单未能唯一确认', 'order-page': '原单历史分页不完整',
  'order-fields': '原单字段缺失或不合规', 'order-missing': '未查到原单', 'order-time': '原单更新时间与本地记录不同',
  'order-witness': '缺少本组原号的旧均价证据',
  'order-amount': '原单累计金额缺失或不符', 'order-average': '原单均价缺失或不符', 'order-mismatch': '原单与本批证据不符',
  'trade-read': '逐笔读取未通过', 'trade-page': '逐笔分页不完整或达到页上限', 'trade-fields': '逐笔字段缺失或不合规',
  'trade-identity': '逐笔身份或合约未核清', 'trade-duplicate': '页内成交号重复', 'trade-window': '成交时间超出查询区间',
  'trade-missing': '未取得原单逐笔', 'trade-quantity': '逐笔合计与满成数量不同', 'trade-amount': '逐笔金额与均价或累计额不符',
  'trade-conflict': '逐笔与已知回报冲突', progress: '中间累计量、均价或金额未核清', 'two-reads': '两轮成交证据不同',
  scope: '任务或账户状态变化', 'account-read': '账户读取未通过', 'account-positions': '持仓或委托列表未核清',
  'account-identity': '原仓身份未核清', 'position-time': '持仓时间未核清', 'account-version': '账户快照时间或版本未核清',
  'private-reads': '并发读取未结清', commit: '停止交接未完成',
};
function stopCount(n?: number) {
  return n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : null;
}
function stopFailureView(f: StopReview['lastFailure']) {
  if (!f || !stopCount(f.at) || (f.round !== 1 && f.round !== 2) || !['maker', 'hedge', 'both'].includes(f.leg) ||
      typeof f.check !== 'string' || !Object.hasOwn(stopChecks, f.check)) return null;
  return {
    at: f.at, round: f.round, leg: f.leg, check: f.check, detail: stopChecks[f.check],
    rows: stopCount(f.rows), reportedTotal: stopCount(f.reportedTotal), matched: stopCount(f.matched),
    matchedQty: stopNumber(f.matchedQty), matchedAmount: stopNumber(f.matchedAmount),
    timeDeltaMs: Number.isSafeInteger(f.timeDeltaMs) ? f.timeDeltaMs : null,
    readFailure: f.readFailure && ['auth', 'network', 'http', 'invalid', 'pagination'].includes(f.readFailure) ? f.readFailure : null,
  };
}

// 以本腿合约为单位。只累计实有字段，不从一腿推另一腿，不把缺失量价补成零。
const FragmentDecimal = Decimal.clone({ precision: 144 });
function stopNumber(s: unknown) {
  return typeof s === 'string' && /^(?:0|[1-9]\d{0,29})(?:\.\d{1,36})?$/.test(s) && /[1-9]/.test(s) ? s : null;
}
function stopLegView(leg: StopReview['maker'], fallback: 'OKX' | 'BINANCE', disputedBatch: boolean) {
  const venue = ['GATE', 'BINANCE', 'OKX', 'BYBIT', 'HYPERLIQUID', 'LIGHTER', 'ASTER'].includes(leg.venue) ? leg.venue :
    leg.venue === undefined ? fallback : null;
  const filled = stopNumber(leg.filled), executedAmount = stopNumber(leg.executedAmount);
  let qty = new FragmentDecimal(0), amount = new FragmentDecimal(0), quantified = 0, priced = 0;
  const fragments = leg.fragments.map(t => {
    const size = stopNumber(t.qty), price = stopNumber(t.price);
    if (size) {
      qty = qty.plus(size);
      quantified++;
      if (price) {
        amount = amount.plus(new FragmentDecimal(size).mul(price));
        priced++;
      }
    }
    return { qty: size, price, at: stopCount(t.at), identityConflict: t.identityConflict === true };
  });
  const completeQty = quantified > 0 && quantified === fragments.length && !!filled && qty.eq(filled);
  return {
    venue, filled, average: stopNumber(leg.average), executedAmount, at: stopCount(leg.at),
    truncatedPlaces: leg.truncatedPlaces !== undefined && leg.truncatedPlaces <= 36 ? stopCount(leg.truncatedPlaces) : null,
    disputed: leg.disputed === true, strictAmount: leg.strictAmount === true, preciseAverage: stopNumber(leg.preciseAverage),
    progressCount: stopCount(leg.progressCount), averageCheckCount: stopCount(leg.averageCheckCount),
    progress: leg.progress.slice(0, 8).map(p => ({ filled: stopNumber(p.filled), average: stopNumber(p.average),
      executedAmount: stopNumber(p.executedAmount), amountConflict: p.amountConflict === true ? true : disputedBatch ? null : false })),
    retained: {
      count: fragments.length, quantified, priced, knownQty: quantified ? qty.toFixed() : null,
      knownAmount: priced ? amount.toFixed() : null,
      fullAmountMatches: completeQty && priced === quantified && executedAmount ? amount.eq(executedAmount) : null,
      identityConflict: fragments.some(t => t.identityConflict), samples: fragments.slice(0, 8), truncated: fragments.length > 8,
    },
  };
}
function stopReviewView(data: StopReview) {
  return {
    ...('pendingClose' in data && data.pendingClose === true && { pendingClose: true }),
    localCandidate: data.localCandidate === true, confirmedConflict: data.confirmedConflict === true,
    hasPositionIdentity: data.hasPositionIdentity === true, lastFailure: stopFailureView(data.lastFailure),
    maker: stopLegView(data.maker, 'OKX', data.confirmedConflict), hedge: stopLegView(data.hedge, 'BINANCE', data.confirmedConflict),
  };
}

/**
 * Read-only local projection for GET /api/crossex/state (portfolio scope, 0 external HTTP calls).
 * Drops credential fingerprint & sessionScope; maps UID into `accountId` and order/trade refs into redacted order fields.
 */
export function readTokenCrossExStateView(snap: CrossExLocalSnapshot): unknown {
  const job = snap.job;
  return {
    now: snap.now,
    localOnly: true,
    revision: snap.revision,
    configured: snap.configured,
    accountId: snap.accountUid ? `crossex:${snap.accountUid}` : null,
    bindingVersion: snap.bindingVersion,
    ledgerBlocked: snap.ledgerBlocked,
    working: snap.working,
    commanding: snap.commanding,
    inBatch: snap.inBatch,
    leverageBlocked: snap.leverageBlocked,
    pendingLeverage: snap.pendingLeverage === null ? null : {
      venue: snap.pendingLeverage.venue,
      target: snap.pendingLeverage.target,
      requestedAt: snap.pendingLeverage.requestedAt,
    },
    absentAfter: snap.absentAfter,
    ...(snap.conflictHandoffAfter !== undefined ? { conflictHandoffAfter: snap.conflictHandoffAfter } : {}),
    pendingId: snap.pendingId,
    pendingFill: snap.pendingFill,
    pendingPositive: snap.pendingPositive,
    pendingConflict: snap.pendingConflict,
    pendingTrades: [...snap.pendingTrades],
    ...(snap.iocId !== undefined ? { iocId: snap.iocId } : {}),
    ...(snap.iocFill !== undefined ? { iocFill: snap.iocFill } : {}),
    ...(snap.iocPositive !== undefined ? { iocPositive: snap.iocPositive } : {}),
    ...(snap.iocConflict !== undefined ? { iocConflict: snap.iocConflict } : {}),
    owned: {
      GATE: snap.owned.GATE,
      BINANCE: snap.owned.BINANCE,
      OKX: snap.owned.OKX,
    },
    ...(snap.ownedBySymbol !== undefined ? { ownedBySymbol: { ...snap.ownedBySymbol } } : {}),
    ...(snap.activePair !== undefined ? { activePair: snap.activePair, selectedPairKey: formatPairKey(snap.activePair) } : {}),
    ...(snap.residualOwned !== undefined ? { residualOwned: snap.residualOwned } : {}),
    ...(snap.portfolio && { portfolio: {
      reservedUsd: snap.portfolio.reservedUsd, exposureUsd: snap.portfolio.exposureUsd,
      pairs: snap.portfolio.pairs.map(row => ({
        pairKey: row.key,
        sideA: row.pair.legA.side, sideB: row.pair.legB.side, ratio: row.pair.ratio, ratioMode: row.pair.ratioMode,
        legA: row.pair.legA.symbol, legB: row.pair.legB.symbol, ownedA: row.ownedA, ownedB: row.ownedB,
        status: row.job?.status ?? null, message: row.job?.message ?? null, done: row.job?.done ?? null, pending: row.pending, residual: row.residual,
        adl: row.adl, rebalance: row.rebalance, exposureUsd: row.exposureUsd, pnlUsd: row.pnlUsd,
      })),
    } }),
    ...(snap.rebalance !== undefined ? {
      rebalance: {
        config: snap.rebalance.config,
        lastAutoNyDate: snap.rebalance.lastAutoNyDate,
        lastAutoAt: snap.rebalance.lastAutoAt,
        lastResult: snap.rebalance.lastResult ? {
          at: snap.rebalance.lastResult.at,
          status: snap.rebalance.lastResult.status,
          message: snap.rebalance.lastResult.message,
          ...(snap.rebalance.lastResult.orderId !== undefined ? { orderId: snap.rebalance.lastResult.orderId } : {}),
          ...(snap.rebalance.lastResult.symbol !== undefined ? { symbol: snap.rebalance.lastResult.symbol } : {}),
          ...(snap.rebalance.lastResult.side !== undefined ? { side: snap.rebalance.lastResult.side } : {}),
          ...(snap.rebalance.lastResult.filledQty !== undefined ? { filledQty: snap.rebalance.lastResult.filledQty } : {}),
          ...(snap.rebalance.lastResult.auto !== undefined ? { auto: snap.rebalance.lastResult.auto } : {}),
        } : null,
        pending: snap.rebalance.pending ? {
          symbol: snap.rebalance.pending.symbol,
          side: snap.rebalance.pending.side,
          qty: snap.rebalance.pending.qty,
          filled: snap.rebalance.pending.filled,
          orderId: snap.rebalance.pending.orderId,
          clientOrderId: snap.rebalance.pending.clientOrderId,
          reduceOnly: snap.rebalance.pending.reduceOnly,
          conflict: snap.rebalance.pending.conflict,
          sentAt: snap.rebalance.pending.sentAt,
          action: snap.rebalance.pending.action,
        } : null,
      },
    } : {}),
    job: job === null ? null : {
      id: job.id,
      status: job.status,
      message: job.message,
      done: job.done,
      ...(job.startOwned !== undefined ? { startOwned: job.startOwned } : {}),
      batches: job.batches,
      ...projectMakerStats(job.makerStats),
      nextAt: job.nextAt,
      createdAt: job.createdAt,
      validUntil: job.validUntil,
      updatedAt: job.updatedAt,
      ...(job.pendingHedge === undefined ? {} : {
        pendingHedge: job.pendingHedge === null ? null : {
          gateFilled: job.pendingHedge.gateFilled,
          gateAvgPrice: job.pendingHedge.gateAvgPrice,
          hedgedQty: job.pendingHedge.hedgedQty,
          startedAt: job.pendingHedge.startedAt,
          attempts: job.pendingHedge.attempts,
          consecutiveRejects: job.pendingHedge.consecutiveRejects,
          ...(job.pendingHedge.lastKind !== undefined ? { lastKind: job.pendingHedge.lastKind } : {}),
          ...(job.pendingHedge.lastReason !== undefined ? { lastReason: job.pendingHedge.lastReason } : {}),
        },
      }),
      plan: {
        action: job.plan.action,
        short: job.plan.short,
        ...(job.plan.mode !== undefined ? { mode: job.plan.mode } : {}),
        ...(job.plan.makerLeg !== undefined ? { makerLeg: job.plan.makerLeg } : {}),
        ...(job.plan.hedgeOrderType !== undefined ? { hedgeOrderType: job.plan.hedgeOrderType } : {}),
        qty: job.plan.qty,
        slice: job.plan.slice,
        intervalSec: job.plan.intervalSec,
        spreadBps: job.plan.spreadBps,
        slippageBps: job.plan.slippageBps,
        gateLeverage: job.plan.gateLeverage,
        shortLeverage: job.plan.shortLeverage,
        feeBps: job.plan.feeBps,
        dividend: job.plan.dividend,
      },
      pending: job.pending === null ? null : {
        ...(job.pending.orderType !== undefined ? { orderType: job.pending.orderType } : {}),
        ...(job.pending.tif !== undefined ? { tif: job.pending.tif } : {}),
        venue: job.pending.venue,
        side: job.pending.side,
        qty: job.pending.qty,
        price: job.pending.price,
        reduceOnly: job.pending.reduceOnly,
        clientOrderId: job.pending.text,
      },
      ...(job.ioc === undefined ? {} : {
        ioc: job.ioc === null ? null : {
          ...(job.ioc.orderType !== undefined ? { orderType: job.ioc.orderType } : {}),
          ...(job.ioc.tif !== undefined ? { tif: job.ioc.tif } : {}),
          venue: job.ioc.venue,
          side: job.ioc.side,
          qty: job.ioc.qty,
          price: job.ioc.price,
          reduceOnly: job.ioc.reduceOnly,
          clientOrderId: job.ioc.text,
        },
      }),
      ...(job.genericRepair ? {
        genericRepair: {
          ...(snap.stopReview ? { stopReview: stopReviewView(snap.stopReview) } : {}),
          hasFirst: Boolean(job.genericRepair.first),
          firstFilled: job.genericRepair.first?.filled ?? null,
          hedged: job.genericRepair.hedged,
          reduced: job.genericRepair.reduced,
          reductions: job.genericRepair.reductions,
          priorReductions: job.genericRepair.priorReductions,
          ...(job.genericRepair.pendingChecks !== undefined ? { pendingChecks: job.genericRepair.pendingChecks } : {}),
          ...(job.genericRepair.residualChecks !== undefined ? { residualChecks: job.genericRepair.residualChecks } : {}),
          ...(job.genericRepair.slices !== undefined ? { slices: job.genericRepair.slices } : {}),
          ...(job.genericRepair.target !== undefined ? { target: job.genericRepair.target } : {}),
        },
      } : {}),
      ...(job.autoResume ? {
        autoResume: {
          attempts: job.autoResume.attempts,
          tries: job.autoResume.tries ?? 0,
          reduces: job.autoResume.reduces ?? 0,
          nextAt: job.autoResume.nextAt ?? null,
          ...(job.autoResume.checkingConflict ? { checkingConflict: true } : {}),
          ...(job.autoResume.generic ? { generic: true } : {}),
        },
      } : {}),
      // 不转发内部对象。reason / resultMessage 走诊断文本脱敏，保留最近一次的盘口证据。
      pushChecks: (job.pushChecks ?? []).slice(0, 20).map(({ at, reason, result, count, depth }) => ({
        at, reason, resultMessage: result, count: count ?? 1,
        ...(depth && { depth: {
          symbol: depth.symbol, side: depth.side, bookAt: depth.bookAt, best: depth.best,
          limit: depth.limit, requested: depth.requested, fillable: depth.fillable, minimum: depth.minimum,
        } }),
      })),
      lastOrders: job.lastOrders.map(o => ({
        ...makerReason(o.makerCancel),
        orderId: o.id,
        clientOrderId: o.text,
        ...(o.symbol !== undefined ? { symbol: o.symbol } : {}),
        ...(o.orderType !== undefined ? { orderType: o.orderType } : {}),
        ...(o.tif !== undefined ? { tif: o.tif } : {}),
        venue: o.venue,
        side: o.side,
        qty: o.qty,
        price: o.price,
        reduceOnly: o.reduceOnly,
        status: o.status,
        terminal: o.terminal,
        filled: o.filled,
        average: o.average,
        at: o.at,
        ...(o.executedAmount !== undefined ? { executedAmount: o.executedAmount } : {}),
        ...(o.fee !== undefined ? { fee: o.fee } : {}),
        ...(o.feeCoin !== undefined ? { feeCoin: o.feeCoin } : {}),
        ...(o.rejection !== undefined ? { rejection: o.rejection } : {}),
        ...(o.rejectionCode !== undefined ? { rejectionCode: o.rejectionCode } : {}),
        ...(o.rejectionReason !== undefined ? { rejectionReason: o.rejectionReason } : {}),
      })),
    },
    notice: snap.notice,
  };
}

/**
 * Read-only local projection for GET /api/crossex/local-history (portfolio scope, 0 external HTTP calls).
 * Maps order/client refs to `orderId`/`clientOrderId` for L215 HMAC redaction and omits batch/pair raw ids.
 */
export function readTokenCrossExLocalHistoryView(snap: CrossExLocalHistorySnapshot): unknown {
  return {
    now: snap.now,
    source: snap.source,
    complete: snap.complete,
    note: snap.note,
    pairKey: snap.pairKey,
    view: snap.view,
    status: snap.status,
    truncated: snap.truncated,
    page: snap.page,
    limit: snap.limit,
    total: snap.total,
    ...(snap.ordersTotal !== undefined ? { ordersTotal: snap.ordersTotal } : {}),
    ...(snap.pairsTotal !== undefined ? { pairsTotal: snap.pairsTotal } : {}),
    summary: {
      totalOrders: snap.summary.totalOrders,
      pairedCount: snap.summary.pairedCount,
      unmatchedCount: snap.summary.unmatchedCount,
      byStatus: { ...snap.summary.byStatus },
      byRejectionCode: { ...snap.summary.byRejectionCode },
    },
    ...(snap.orders !== undefined ? {
      orders: snap.orders.map(o => ({
        ...makerReason(o.makerCancel),
        orderId: o.id,
        clientOrderId: o.text,
        ...(o.symbol !== undefined ? { symbol: o.symbol } : {}),
        ...(o.orderType !== undefined ? { orderType: o.orderType } : {}),
        ...(o.tif !== undefined ? { tif: o.tif } : {}),
        venue: o.venue,
        side: o.side,
        qty: o.qty,
        price: o.price,
        reduceOnly: o.reduceOnly,
        status: o.status,
        terminal: o.terminal,
        filled: o.filled,
        average: o.average,
        at: o.at,
        ...(o.executedAmount !== undefined ? { executedAmount: o.executedAmount } : {}),
        ...(o.fee !== undefined ? { fee: o.fee } : {}),
        ...(o.feeCoin !== undefined ? { feeCoin: o.feeCoin } : {}),
        ...(o.rejection !== undefined ? { rejection: o.rejection } : {}),
        ...(o.rejectionCode !== undefined ? { rejectionCode: o.rejectionCode } : {}),
        ...(o.rejectionReason !== undefined ? { rejectionReason: o.rejectionReason } : {}),
      })),
    } : {}),
    ...(snap.pairs !== undefined ? {
      pairs: snap.pairs.map(p => ({
        action: p.action,
        shortVenue: p.shortVenue,
        ...(p.baseCoin !== undefined ? { baseCoin: p.baseCoin } : {}),
        ...(p.quoteCoin !== undefined ? { quoteCoin: p.quoteCoin } : {}),
        at: p.at,
        gapMs: p.gapMs,
        qty: p.qty,
        gatePrice: p.gatePrice,
        shortPrice: p.shortPrice,
        ...(p.mode !== undefined ? { mode: p.mode } : {}),
        ...(p.fokRepair !== undefined ? { fokRepair: p.fokRepair } : {}),
        ...(p.hedgeOrderType !== undefined ? { hedgeOrderType: p.hedgeOrderType } : {}),
      })),
    } : {}),
  };
}

/**
 * Read-only projection for GET /api/exdiv-arb/state (portfolio scope, 0 network calls, 0 DB writes).
 * Drops raw account labels/masks (keeping configured/ready/mode flags); order IDs are masked via `ORDER_REF_FIELDS`.
 */
export function readTokenExDivStateView(view: ExDivStateView): unknown {
  return {
    now: view.now,
    settings: {
      mode: view.settings.mode,
      revision: view.settings.revision,
      binanceSource: view.settings.binanceSource,
      defaultNotionalUsd: view.settings.defaultNotionalUsd,
      maxSingleNotionalUsd: view.settings.maxSingleNotionalUsd,
      maxSlippageBp: view.settings.maxSlippageBp,
      maxQuoteAgeMs: view.settings.maxQuoteAgeMs,
      binanceTakerFeeBp: view.settings.binanceTakerFeeBp,
      hlTakerFeeBp: view.settings.hlTakerFeeBp,
      alertMinNetYieldBp: view.settings.alertMinNetYieldBp,
      alertOpportunityEnabled: view.settings.alertOpportunityEnabled,
      defaultExitHoldMinutes: view.settings.defaultExitHoldMinutes,
      exemptSymbolCount: view.settings.exemptSymbols.length,
      updatedAt: view.settings.updatedAt,
    },
    accounts: {
      binanceSource: view.accounts.binanceSource,
      oilBinanceAvailable: view.accounts.oilBinanceAvailable,
      dedicatedBinanceConfigured: view.accounts.dedicatedBinance.configured,
      dedicatedBinanceStatus: view.accounts.dedicatedBinance.status,
      dedicatedBinanceError: view.accounts.dedicatedBinance.error ?? null,
      hyperliquidXyzConfigured: view.accounts.hyperliquidXyz.configured,
      hyperliquidXyzStatus: view.accounts.hyperliquidXyz.status,
      hyperliquidXyzError: view.accounts.hyperliquidXyz.error ?? null,
      activeBinanceReady: view.accounts.activeBinanceReady,
      activeHlReady: view.accounts.activeHlReady,
    },
    events: view.events.map(row => ({
      event: {
        id: row.event.id,
        name: row.event.name,
        path: row.event.path,
        issuer: row.event.issuer,
        exDate: row.event.exDate,
        cutoffUtcMs: row.event.cutoffUtcMs,
        exemptionStatus: row.event.exemptionStatus,
        leg1: {
          venue: row.event.leg1.venue,
          symbol: row.event.leg1.symbol,
          openSide: row.event.leg1.openSide,
          dividendUsd: row.event.leg1.dividendUsd,
          notionalRatio: row.event.leg1.notionalRatio,
        },
        leg2: {
          venue: row.event.leg2.venue,
          symbol: row.event.leg2.symbol,
          openSide: row.event.leg2.openSide,
          dividendUsd: row.event.leg2.dividendUsd,
          notionalRatio: row.event.leg2.notionalRatio,
        },
        ...(row.event.binanceDividendUsd !== undefined ? { binanceDividendUsd: row.event.binanceDividendUsd } : {}),
        ...(row.event.capitalGainHighUsd !== undefined ? { capitalGainHighUsd: row.event.capitalGainHighUsd } : {}),
        builtin: row.event.builtin,
        enabled: row.event.enabled,
      },
      quote: row.quote === null ? null : {
        fetchedAt: row.quote.fetchedAt,
        stale: row.quote.stale,
        leg1: row.quote.leg1 ? {
          venue: row.quote.leg1.venue,
          symbol: row.quote.leg1.symbol,
          bid: row.quote.leg1.bid,
          ask: row.quote.leg1.ask,
          mid: row.quote.leg1.mid,
          markPrice: row.quote.leg1.markPrice,
          ...(row.quote.leg1.indexPrice !== undefined ? { indexPrice: row.quote.leg1.indexPrice } : {}),
          fundingRate: row.quote.leg1.fundingRate,
          fundingIntervalHours: row.quote.leg1.fundingIntervalHours,
          nextFundingTimeMs: row.quote.leg1.nextFundingTimeMs,
          receivedAt: row.quote.leg1.receivedAt,
        } : null,
        leg2: row.quote.leg2 ? {
          venue: row.quote.leg2.venue,
          symbol: row.quote.leg2.symbol,
          bid: row.quote.leg2.bid,
          ask: row.quote.leg2.ask,
          mid: row.quote.leg2.mid,
          markPrice: row.quote.leg2.markPrice,
          ...(row.quote.leg2.indexPrice !== undefined ? { indexPrice: row.quote.leg2.indexPrice } : {}),
          fundingRate: row.quote.leg2.fundingRate,
          fundingIntervalHours: row.quote.leg2.fundingIntervalHours,
          nextFundingTimeMs: row.quote.leg2.nextFundingTimeMs,
          receivedAt: row.quote.leg2.receivedAt,
        } : null,
        error: row.quote.error,
      },
      pricing: row.pricing,
      autoRule: row.autoRule === null ? null : {
        eventId: row.autoRule.eventId,
        enabled: row.autoRule.enabled,
        mode: row.autoRule.mode,
        sliceNotionalUsd: row.autoRule.sliceNotionalUsd,
        maxTotalNotionalUsd: row.autoRule.maxTotalNotionalUsd,
      },
      activeModes: row.activeModes,
      ...(row.autoEntryNeedsReview !== undefined ? { autoEntryNeedsReview: row.autoEntryNeedsReview } : {}),
      openPositionCount: row.openPositionCount,
      openNotionalLeg1Usd: row.openNotionalLeg1Usd,
    })),
    positions: view.positions.map(p => ({
      id: p.id,
      eventId: p.eventId,
      eventName: p.eventName,
      path: p.path,
      mode: p.mode,
      status: p.status,
      leg1Venue: p.leg1Venue,
      leg1Symbol: p.leg1Symbol,
      leg1Side: p.leg1Side,
      leg1Qty: p.leg1Qty,
      leg1EntryPrice: p.leg1EntryPrice,
      leg1ClosePrice: p.leg1ClosePrice,
      leg2Venue: p.leg2Venue,
      leg2Symbol: p.leg2Symbol,
      leg2Side: p.leg2Side,
      leg2Qty: p.leg2Qty,
      leg2EntryPrice: p.leg2EntryPrice,
      leg2ClosePrice: p.leg2ClosePrice,
      notionalLeg1Usd: p.notionalLeg1Usd,
      ...(p.initialLeg2NotionalUsd !== undefined ? { initialLeg2NotionalUsd: p.initialLeg2NotionalUsd } : {}),
      ...(p.mergedSlices !== undefined ? { mergedSlices: p.mergedSlices } : {}),
      estimatedPnlUsd: p.estimatedPnlUsd,
      realizedPnlUsd: p.realizedPnlUsd,
      attentionReason: p.attentionReason,
      openedAt: p.openedAt,
      closedAt: p.closedAt,
      updatedAt: p.updatedAt,
    })),
    recentJobs: view.recentJobs.map(j => ({
      id: j.id,
      eventId: j.eventId,
      positionId: j.positionId,
      action: j.action,
      mode: j.mode,
      source: j.source,
      status: j.status,
      notionalLeg1Usd: j.notionalLeg1Usd,
      message: j.message,
      legs: j.legs.map(l => ({
        legIndex: l.legIndex,
        venue: l.venue,
        symbol: l.symbol,
        side: l.side,
        reduceOnly: l.reduceOnly,
        requestedQty: l.requestedQty,
        filledQty: l.filledQty,
        avgPrice: l.avgPrice,
        limitPrice: l.limitPrice,
        status: l.status,
        clientOrderId: l.clientOrderId,
        remoteOrderId: l.remoteOrderId,
        error: l.error,
      })),
      createdAt: j.createdAt,
      updatedAt: j.updatedAt,
    })),
    busySymbols: [...view.busySymbols],
    attentionCount: view.attentionCount,
    lastRefreshAt: view.lastRefreshAt,
    lastRefreshError: view.lastRefreshError,
    ...(view.koruMonitor !== undefined ? { koruMonitor: view.koruMonitor } : {}),
    ...(view.koruRebalance !== undefined ? {
      koruRebalance: {
        config: view.koruRebalance.config,
        state: {
          lastAutoNyDate: view.koruRebalance.state.lastAutoNyDate,
          lastAutoOutcome: view.koruRebalance.state.lastAutoOutcome,
          lastAutoJobId: view.koruRebalance.state.lastAutoJobId,
          lastAutoAt: view.koruRebalance.state.lastAutoAt,
          lastAutoMessage: view.koruRebalance.state.lastAutoMessage,
        },
      },
    } : {}),
  };
}

/**
 * Read-only projection for GET /api/cap-yt (portfolio scope, 0 network calls).
 * Maps walletId -> `accountId` (aliased as `acct-*`), drops raw wallet names/labels, raw hedge IDs/account names/notes,
 * and static contract addresses (preventing alias table pollution).
 */
export function readTokenCapYtView(view: CapYtSnapshotView): unknown {
  return {
    generatedAt: view.generatedAt,
    stale: view.stale,
    staleAfterMs: view.staleAfterMs,
    assetStatus: {
      enabled: view.assetStatus.enabled,
      imported: view.assetStatus.imported,
      evmWalletCount: view.assetStatus.evmWalletCount,
      positionsStatus: view.assetStatus.positionsStatus,
      positionsError: view.assetStatus.positionsError,
    },
    campaign: { ...view.campaign },
    market: { ...view.market },
    position: { ...view.position, accruedCap: view.position.accruedCapComplete === false ? null : view.position.accruedCap },
    settlement: view.settlement,
    hedge: {
      autoShortCap: view.hedge.autoShortCap,
      manualShortCap: view.hedge.manualShortCap,
      totalHedgedCap: view.hedge.totalHedgedCapComplete === false ? null : view.hedge.totalHedgedCap,
      weightedEntryPriceUsd: view.hedge.weightedEntryPriceUsd,
      hedgedNotionalUsd: view.hedge.hedgedNotionalUsd,
      hedgedUnrealizedPnlUsd: view.hedge.hedgedUnrealizedPnlUsd,
      coverageAccruedPct: view.hedge.coverageAccruedPct,
      coverageExpectedPct: view.hedge.coverageExpectedPct,
      netUnhedgedCap: view.hedge.netUnhedgedCap,
      lockedCapValueUsd: view.hedge.lockedCapValueUsd,
      positions: view.hedge.positions.map(p => ({
        source: p.source,
        venue: p.venue,
        symbol: p.symbol,
        qty: p.qty,
        entryPriceUsd: p.entryPriceUsd,
        markPriceUsd: p.markPriceUsd,
        notionalUsd: p.notionalUsd,
        unrealizedPnlUsd: p.unrealizedPnlUsd,
        updatedAt: p.updatedAt,
      })),
    },
    wallets: view.wallets.map(w => ({
      accountId: `cap-yt:${w.walletId}`,
      unreadable: w.unreadable,
      onchainYt: w.onchainYt,
      eligibleYt: w.eligibleYt,
      effectiveYt: w.effectiveYt,
      pendingEligibility: w.pendingEligibility,
      accruedCap: w.accruedCap,
      allocatedSharePct: w.allocatedSharePct,
      asOf: w.asOf,
      costUsd: w.costUsd,
      claimedYieldUsd: w.claimedYieldUsd,
      interestFinalizedAt: w.interestFinalizedAt,
      currentValueUsd: w.currentValueUsd,
      expectedYieldUsd: w.expectedYieldUsd,
      expectedRemainingCap: w.expectedRemainingCap,
      expectedTotalCap: w.expectedTotalCap,
      error: w.error,
    })),
    scenarios: view.scenarios,
    funding: view.funding,
    morpho: view.morpho,
    ...(view.dump ? { dump: view.dump } : {}),
    sources: view.sources,
    storage: view.storage,
  };
}

/** Read-only projection for GET /api/cap-yt/history (portfolio scope, 0 network calls). */
export function readTokenCapYtHistoryView(view: CapYtHistoryView): unknown {
  return {
    generatedAt: view.generatedAt,
    range: view.range,
    from: view.from,
    to: view.to,
    campaignPoints: view.campaignPoints,
    localSamples: view.localSamples,
    storage: view.storage,
  };
}

/**
 * Read-only projection for GET /api/funding-arb/state (public scope, 0 network calls).
 * For tokens without `portfolio` scope, strips ALL private watchlist presence/counts/IDs and `group === 'watch'` tracking stats.
 * Always strips free-text user `note`.
 */
export function readTokenFundingArbStateView(view: FundingArbStateView, includePortfolio: boolean): unknown {
  const kpi = includePortfolio ? view.kpi : (() => {
    const { watchlistCount: _wc, watchlistAlertCount: _wac, ...publicKpi } = view.kpi;
    return publicKpi;
  })();
  const rows = includePortfolio
    ? view.rows
    : view.rows.map(({ watchedId: _omitWatched, ...publicRow }) => publicRow);
  const tracking = !view.tracking || includePortfolio
    ? view.tracking
    : {
        ...view.tracking,
        stats: view.tracking.stats.filter(stat => stat.group !== 'watch'),
      };
  return {
    generatedAt: view.generatedAt,
    capturedAt: view.capturedAt,
    monitorSource: view.monitorSource,
    varSource: view.varSource,
    venues: view.venues,
    historyMeta: view.historyMeta,
    ...(view.fundamentalsStatus !== undefined ? { fundamentalsStatus: view.fundamentalsStatus } : {}),
    kpi,
    query: view.query,
    totalFiltered: view.totalFiltered,
    totalPages: view.totalPages,
    rows,
    backfill: view.backfill,
    tracking,
    ...(includePortfolio ? {
      watchlistCount: view.watchlist.length,
      watchlist: view.watchlist.map(w => ({
        record: {
          id: w.record.id,
          assetKey: w.record.assetKey,
          longVenue: w.record.longVenue,
          shortVenue: w.record.shortVenue,
          alertEnabled: w.record.alertEnabled,
          minGapAnnPct: w.record.minGapAnnPct,
          openSpreadTargetBps: w.record.openSpreadTargetBps,
          closeSpreadTargetBps: w.record.closeSpreadTargetBps,
          createdAt: w.record.createdAt,
          updatedAt: w.record.updatedAt,
        },
        status: w.status,
        statusNote: w.statusNote,
        opportunity: w.opportunity,
        betterLeg: w.betterLeg,
      })),
    } : {}),
    storageAvailable: view.storageAvailable,
    storageError: view.storageError,
  };
}

/** Read-only projection for GET /api/funding-arb/detail (public scope, 0 network calls). */
export function readTokenFundingArbDetailView(view: FundingArbDetailView, includePortfolio: boolean): unknown {
  const selectedPair = !view.selectedPair || includePortfolio
    ? view.selectedPair
    : (() => {
        const { watchedId: _omitWatched, ...publicPair } = view.selectedPair;
        return publicPair;
      })();
  return {
    generatedAt: view.generatedAt,
    capturedAt: view.capturedAt,
    assetKey: view.assetKey,
    symbol: view.symbol,
    category: view.category,
    hours: view.hours,
    window: view.window,
    execMode: view.execMode,
    varTier: view.varTier,
    paybackBasis: view.paybackBasis,
    legs: view.legs,
    pausedVenues: view.pausedVenues?.map(({ venue, contractSymbol, quoteCurrency, position, reason }) =>
      ({ venue, contractSymbol, quoteCurrency, position, reason })),
    selectedPair,
    betterLeg: view.betterLeg,
    history: view.history,
    settled: view.settled,
    depth: view.depth,
    tracking: view.tracking,
    ...(includePortfolio ? {
      watchlistMatchCount: view.watchlistMatches.length,
      watchlistMatches: view.watchlistMatches.map(m => ({
        id: m.id,
        assetKey: m.assetKey,
        longVenue: m.longVenue,
        shortVenue: m.shortVenue,
        alertEnabled: m.alertEnabled,
        minGapAnnPct: m.minGapAnnPct,
      })),
    } : {}),
  };
}

/** Read-only projection for GET /api/funding-arb/backfill (public scope, 0 network calls). Strips retry mutation tokens. */
export function readTokenFundingArbBackfillView(view: BackfillDetails): unknown {
  return {
    ...(view.breakdown !== undefined ? { breakdown: view.breakdown } : {}),
    at: view.at,
    total: view.total,
    page: view.page,
    pages: view.pages,
    items: view.items.map(item => ({
      venue: item.venue,
      symbol: item.symbol,
      base: item.base,
      listedAt: item.listedAt,
      from: item.from,
      to: item.to,
      ...(item.short !== undefined ? { short: item.short } : {}),
      limited: item.limited,
      ...(item.probeAt !== undefined ? { probeAt: item.probeAt } : {}),
      ...(item.recheck !== undefined ? { recheck: item.recheck } : {}),
      failures: item.failures.map(f => ({
        stage: f.stage,
        reason: f.reason,
        count: f.count,
        nextAt: f.nextAt,
        queued: f.queued,
      })),
      gaps: item.gaps,
      gapTotal: item.gapTotal,
      gapPage: item.gapPage,
      gapPages: item.gapPages,
      active: item.active,
    })),
  };
}

function projectWatchedTokenSummary(token: WatchedTokenSummaryView): Record<string, unknown> {
  // Drop user-entered `notes` and custom `chains[].blockscoutBaseUrl`; shorten public contract addresses so
  // public polling never floods the shared `read-token.json` alias table (`MAX_ALIASES = 5000`).
  const { notes: _omitNotes, chains, ...rest } = token;
  return {
    ...rest,
    chains: chains.map(c => ({
      chainId: c.chainId,
      tokenShort: shortHex(c.tokenAddress),
      decimals: c.decimals,
    })),
  };
}

/** Read-only projection for GET /api/token-regime/state (public scope, 0 network calls). */
export function readTokenTokenRegimeStateView(view: TokenRegimeStateView): unknown {
  return {
    generatedAt: view.generatedAt,
    samplingEnabled: view.samplingEnabled,
    storageAvailable: view.storageAvailable,
    storageError: view.storageError,
    perpSourceMode: view.perpSourceMode,
    sources: view.sources,
    kpis: {
      radarCandidateCount: view.kpis.radarCandidateCount,
      watchedCount: view.kpis.watchedCount,
      watchedLimit: view.kpis.watchedLimit,
      highRiskOrSqueezeCount: view.kpis.highRiskOrSqueezeCount,
      alerts24hCount: view.kpis.alerts24hCount,
      ...(view.kpis.alphaCandidate45_90Count !== undefined
        ? { alphaCandidate45_90Count: view.kpis.alphaCandidate45_90Count }
        : {}),
    },
    radar: view.radar,
    watchlist: view.watchlist.map(projectWatchedTokenSummary),
  };
}

/**
 * Read-only projection for GET /api/token-regime/alpha-control (public scope, 0 network calls).
 * Explicit whitelist only; all public contract & top-holder addresses are emitted solely via `shortHex`
 * under non-identifier keys (`contractShort` / `holderShort`) and embedded 32+ hex strings are shortened
 * so public reads record 0 aliases in the shared `read-token.json` lookup table (`MAX_ALIASES = 5000`).
 */
export function readTokenTokenRegimeAlphaControlView(view: AlphaControlStateView): unknown {
  return {
    generatedAt: view.generatedAt,
    samplingEnabled: view.samplingEnabled,
    storageAvailable: view.storageAvailable,
    storageError: view.storageError ? shortenPublicHex(view.storageError) : null,
    defaultWindow: {
      minAgeDays: view.defaultWindow.minAgeDays,
      maxAgeDays: view.defaultWindow.maxAgeDays,
    },
    meta: {
      lastDiscoveryAt: view.meta.lastDiscoveryAt,
      lastDeepScanAt: view.meta.lastDeepScanAt,
      universeTotal: view.meta.universeTotal,
      inWindow45_90Count: view.meta.inWindow45_90Count,
      sources: projectAlphaSources(view.meta.sources),
      updatedAt: view.meta.updatedAt,
      ...(view.meta.trackedCount !== undefined ? { trackedCount: view.meta.trackedCount } : {}),
      ...(view.meta.oldWashoutTrackedCount !== undefined ? { oldWashoutTrackedCount: view.meta.oldWashoutTrackedCount } : {}),
      ...(view.meta.deepScannedCount !== undefined ? { deepScannedCount: view.meta.deepScannedCount } : {}),
      ...(view.meta.pendingDeepScanCount !== undefined ? { pendingDeepScanCount: view.meta.pendingDeepScanCount } : {}),
    },
    sources: projectAlphaSources(view.sources),
    counts: {
      total: view.counts.total,
      inDefaultWindow: view.counts.inDefaultWindow,
      candidate: view.counts.candidate,
      candidateInDefaultWindow: view.counts.candidateInDefaultWindow,
      watch: view.counts.watch,
      rejected: view.counts.rejected,
      ...(view.counts.oldWashoutTotal !== undefined ? { oldWashoutTotal: view.counts.oldWashoutTotal } : {}),
      ...(view.counts.oldWashoutCandidate !== undefined ? { oldWashoutCandidate: view.counts.oldWashoutCandidate } : {}),
      ...(view.counts.candidateInOldWashout !== undefined ? { candidateInOldWashout: view.counts.candidateInOldWashout } : {}),
    },
    items: view.items.map(rec => ({
      alphaKey: shortenPublicHex(rec.alphaKey),
      alphaId: rec.alphaId ? shortenPublicHex(rec.alphaId) : null,
      symbol: rec.symbol,
      name: shortenPublicHex(rec.name),
      chainNorm: rec.chainNorm,
      chainIdRaw: rec.chainIdRaw,
      evmChainId: rec.evmChainId,
      contractShort: shortHex(rec.contractAddress) ?? shortHex(rec.contractShort),
      decimals: rec.decimals,
      listingTime: rec.listingTime,
      ageDays: rec.ageDays,
      inDefaultWindow: rec.inDefaultWindow,
      ...(rec.trackPool !== undefined ? { trackPool: rec.trackPool } : {}),
      ...(rec.nonEvmManualReview !== undefined ? { nonEvmManualReview: rec.nonEvmManualReview } : {}),
      onlineTge: rec.onlineTge,
      onlineAirdrop: rec.onlineAirdrop,
      alphaStatus: rec.alphaStatus,
      listingCex: rec.listingCex,
      cexCoinName: rec.cexCoinName,
      hasPriceMatchedBnSpot: rec.hasPriceMatchedBnSpot,
      bnTags: [...rec.bnTags],
      priceUsd: rec.priceUsd,
      marketCapUsd: rec.marketCapUsd,
      fdvUsd: rec.fdvUsd,
      circulatingSupply: rec.circulatingSupply,
      totalSupply: rec.totalSupply,
      alphaLiquidityUsd: rec.alphaLiquidityUsd,
      alphaVolume24hUsd: rec.alphaVolume24hUsd,
      dexLiquidityUsd: rec.dexLiquidityUsd,
      dexVolume24hUsd: rec.dexVolume24hUsd,
      dexTurnoverToLiq24h: rec.dexTurnoverToLiq24h,
      totalSpotVol24hUsd: rec.totalSpotVol24hUsd,
      totalVol24hUsd: rec.totalVol24hUsd,
      holdersCount: rec.holdersCount,
      verdict: rec.verdict,
      tier: rec.tier,
      windowStage: rec.windowStage,
      penetrationStatus: rec.penetrationStatus,
      vetoCodes: [...rec.vetoCodes],
      failedGates: [...rec.failedGates],
      effectiveControlMinPct: rec.effectiveControlMinPct,
      effectiveControlMaxPct: rec.effectiveControlMaxPct,
      trueFloatMinUsd: rec.trueFloatMinUsd,
      trueFloatMaxUsd: rec.trueFloatMaxUsd,
      buckets: {
        penetrationStatus: rec.buckets.penetrationStatus,
        source: rec.buckets.source,
        holderCount: rec.buckets.holderCount,
        rowsAnalyzed: rec.buckets.rowsAnalyzed,
        rpcVerifiedCount: rec.buckets.rpcVerifiedCount,
        burnPct: rec.buckets.burnPct,
        dataAnomalous: rec.buckets.dataAnomalous,
        top10LivePct: rec.buckets.top10LivePct,
        top20LivePct: rec.buckets.top20LivePct,
        top50LivePct: rec.buckets.top50LivePct,
        top100LivePct: rec.buckets.top100LivePct,
        hardLockContractPct: rec.buckets.hardLockContractPct,
        controlledEoaPct: rec.buckets.controlledEoaPct,
        zeroNonceEoaPct: rec.buckets.zeroNonceEoaPct,
        syncRoundZeroNonceClusterPct: rec.buckets.syncRoundZeroNonceClusterPct,
        syncRoundZeroNonceClusterCount: rec.buckets.syncRoundZeroNonceClusterCount,
        koreanCexPct: rec.buckets.koreanCexPct,
        bridgeSuspectedPct: rec.buckets.bridgeSuspectedPct,
        globalCexCustodyPct: rec.buckets.globalCexCustodyPct,
        retailGlobalCexPct: rec.buckets.retailGlobalCexPct,
        nonRetailGlobalCexPct: rec.buckets.nonRetailGlobalCexPct,
        dexLpPct: rec.buckets.dexLpPct,
        tailOutsideTop50Pct: rec.buckets.tailOutsideTop50Pct,
        retailOnchainAndDexPct: rec.buckets.retailOnchainAndDexPct,
        unclassifiedTop50Pct: rec.buckets.unclassifiedTop50Pct,
        effectiveControlMinPct: rec.buckets.effectiveControlMinPct,
        effectiveControlMaxPct: rec.buckets.effectiveControlMaxPct,
        trueFloatMinPct: rec.buckets.trueFloatMinPct,
        trueFloatMaxPct: rec.buckets.trueFloatMaxPct,
        trueFloatMinUsd: rec.buckets.trueFloatMinUsd,
        trueFloatMaxUsd: rec.buckets.trueFloatMaxUsd,
        ...(rec.buckets.top100CoverageComplete !== undefined
          ? { top100CoverageComplete: rec.buckets.top100CoverageComplete }
          : {}),
        ...(rec.buckets.estimatedExternalFloatMaxPct !== undefined
          ? { estimatedExternalFloatMaxPct: rec.buckets.estimatedExternalFloatMaxPct }
          : {}),
        ...(rec.buckets.estimatedExternalFloatMaxUsd !== undefined
          ? { estimatedExternalFloatMaxUsd: rec.buckets.estimatedExternalFloatMaxUsd }
          : {}),
        hiddenKoreanColdWalletSuspected: rec.buckets.hiddenKoreanColdWalletSuspected,
        t2BareEoaRisk: rec.buckets.t2BareEoaRisk,
      },
      security: {
        verdict: rec.security.verdict,
        supported: rec.security.supported,
        source: rec.security.source,
        isMintable: rec.security.isMintable,
        isHoneypot: rec.security.isHoneypot,
        canTakeBackOwnership: rec.security.canTakeBackOwnership,
        transferPausable: rec.security.transferPausable,
        isBlacklisted: rec.security.isBlacklisted,
        selfdestruct: rec.security.selfdestruct,
        slippageModifiable: rec.security.slippageModifiable,
        isProxy: rec.security.isProxy,
        isOpenSource: rec.security.isOpenSource,
        buyTaxPct: rec.security.buyTaxPct,
        sellTaxPct: rec.security.sellTaxPct,
        transferTaxPct: rec.security.transferTaxPct,
        holderCount: rec.security.holderCount,
        criticalReasons: rec.security.criticalReasons.map(shortenPublicHex),
        cautionReasons: rec.security.cautionReasons.map(shortenPublicHex),
        checkedAt: rec.security.checkedAt,
      },
      perp: {
        windowStage: rec.perp.windowStage,
        hasBinancePerp: rec.perp.hasBinancePerp,
        perpVenues: [...rec.perp.perpVenues],
        totalOiUsd: rec.perp.totalOiUsd,
        totalPerpVol24hUsd: rec.perp.totalPerpVol24hUsd,
        oiToMcPct: rec.perp.oiToMcPct,
        oiToFdvPct: rec.perp.oiToFdvPct,
        minFunding8h: rec.perp.minFunding8h,
        maxFunding8h: rec.perp.maxFunding8h,
        compressed1hVenues: [...rec.perp.compressed1hVenues],
        perpCollisionIgnored: rec.perp.perpCollisionIgnored,
        gateInDelisting: rec.perp.gateInDelisting,
        venueQuotes: rec.perp.venueQuotes.map(q => ({
          venue: q.venue,
          symbol: q.symbol,
          price: q.price,
          oiUsd: q.oiUsd,
          volume24hUsd: q.volume24hUsd,
          fundingRate8h: q.fundingRate8h,
          fundingIntervalHours: q.fundingIntervalHours,
          compressed1h: q.compressed1h,
        })),
      },
      krw: {
        krwSpotVol24hUsd: rec.krw.krwSpotVol24hUsd,
        krwSpotSharePct: rec.krw.krwSpotSharePct,
        krwTotalVolSharePct: rec.krw.krwTotalVolSharePct,
        krwPremiumPct: rec.krw.krwPremiumPct,
        upbitWarning: rec.krw.upbitWarning,
        krwCollisionIgnored: rec.krw.krwCollisionIgnored,
        venues: rec.krw.venues.map(v => ({
          venue: v.venue,
          priceUsd: v.priceUsd,
          volume24hUsd: v.volume24hUsd,
          warning: v.warning,
        })),
      },
      cycle: rec.cycle === null ? null : {
        source: rec.cycle.source,
        days: rec.cycle.days,
        firstDate: rec.cycle.firstDate,
        ath: rec.cycle.ath,
        athDate: rec.cycle.athDate,
        atl: rec.cycle.atl,
        atlDate: rec.cycle.atlDate,
        rawMaxPumpX: rec.cycle.rawMaxPumpX,
        cleanMaxPumpX: rec.cycle.cleanMaxPumpX,
        closeMaxPumpX: rec.cycle.closeMaxPumpX,
        closeLowDate: rec.cycle.closeLowDate,
        closeHighDate: rec.cycle.closeHighDate,
        runupFrom180dLowX: rec.cycle.runupFrom180dLowX,
        athDrawdownPct: rec.cycle.athDrawdownPct,
        pricePos30dPct: rec.cycle.pricePos30dPct,
        volRatio7dToPeakPct: rec.cycle.volRatio7dToPeakPct,
        isGraveyard: rec.cycle.isGraveyard,
        isExtended180d: rec.cycle.isExtended180d,
        isSuffocatedWashout: rec.cycle.isSuffocatedWashout,
      },
      unlockLinkage: {
        watchedTokenId: rec.unlockLinkage.watchedTokenId,
        externalReal30dPct: rec.unlockLinkage.externalReal30dPct,
        externalReal90dPct: rec.unlockLinkage.externalReal90dPct,
        externalReal90dTokens: rec.unlockLinkage.externalReal90dTokens,
        nominal90dTokens: rec.unlockLinkage.nominal90dTokens,
        nextRealUnlockAt: rec.unlockLinkage.nextRealUnlockAt,
      },
      topHoldersPreview: rec.topHoldersPreview.slice(0, 20).map(h => ({
        holderShort: shortHex(h.address) ?? shortHex(h.shortAddress),
        pct: h.pct,
        rawPct: h.rawPct,
        bucket: h.bucket,
        isContract: h.isContract,
        nonce: h.nonce,
        label: h.label ? shortenPublicHex(h.label) : null,
        fundingSource: h.fundingSource ? shortenPublicHex(h.fundingSource) : null,
        ...(h.isSyncRoundZeroNonceCluster !== undefined
          ? { isSyncRoundZeroNonceCluster: h.isSyncRoundZeroNonceCluster }
          : {}),
      })),
      primaryEvidence: shortenPublicHex(rec.primaryEvidence),
      evidences: rec.evidences.map(e => ({
        id: e.id,
        dimension: e.dimension,
        stance: e.stance,
        summary: shortenPublicHex(e.summary),
        measuredAt: e.measuredAt,
      })),
      watchedTokenId: rec.watchedTokenId,
      discoveredAt: rec.discoveredAt,
      deepScannedAt: rec.deepScannedAt,
      updatedAt: rec.updatedAt,
    })),
  };
}

/**
 * Read-only projection for GET /api/token-regime/detail (public scope, 0 network calls).
 * Public on-chain contract/holder/transfer/pool addresses & txHashes use `shortHex` under non-identifier keys
 * so repeated public reads never pollute the shared `read-token.json` alias table (`MAX_ALIASES = 5000`).
 * User-entered `valuation.unlocks[].recipientAddress` remains redacted via `createRedactor`.
 */
export function readTokenTokenRegimeDetailView(view: TokenRegimeDetailView): unknown {
  const latestVal = view.valuation.latest;
  return {
    generatedAt: view.generatedAt,
    token: projectWatchedTokenSummary(view.token),
    range: view.range,
    interval: view.interval,
    ...(view.effectiveInterval !== undefined ? { effectiveInterval: view.effectiveInterval } : {}),
    series: view.series,
    oiVenues: view.oiVenues,
    regimeHistory: view.regimeHistory,
    perpQuotes: view.perpQuotes,
    perpVenueCoverage: view.perpVenueCoverage,
    onchain: {
      holders: view.onchain.holders.map(h => ({
        chainId: h.chainId,
        capturedAt: h.capturedAt,
        sourceMode: h.sourceMode,
        top10Pct: h.top10Pct,
        top20Pct: h.top20Pct,
        totalSupply: h.totalSupply,
        holders: h.holders.slice(0, 20).map(e => ({
          holderShort: shortHex(e.address),
          balanceTokens: e.balanceTokens,
          sharePct: e.sharePct,
          tagType: e.tagType,
          exchangeName: e.exchangeName,
        })),
      })),
      transfersTotal: view.onchain.transfers.length,
      transfers: view.onchain.transfers.slice(0, 60).map(t => ({
        chainId: t.chainId,
        txShort: shortHex(t.txHash),
        blockNumber: t.blockNumber,
        timestamp: t.timestamp,
        fromShort: shortHex(t.fromAddress),
        toShort: shortHex(t.toAddress),
        amountTokens: t.amountTokens,
        usdValue: t.usdValue,
        flowType: t.flowType,
        fromTagType: t.fromTagType,
        toTagType: t.toTagType,
      })),
      internalRebalanceCount24h: view.onchain.internalRebalanceCount24h,
      cexInflow1hUsd: view.onchain.cexInflow1hUsd,
      cexOutflow1hUsd: view.onchain.cexOutflow1hUsd,
      cexNetInflow1hUsd: view.onchain.cexNetInflow1hUsd,
      cexNetInflow24hUsd: view.onchain.cexNetInflow24hUsd,
      tagCount: view.onchain.tags.length,
      cursors: view.onchain.cursors.map(c => ({
        chainId: c.chainId,
        tokenShort: shortHex(c.tokenAddress),
        lastBlock: c.lastBlock,
        coveredFrom: c.coveredFrom,
        coveredTo: c.coveredTo,
        truncated: c.truncated,
        lastScanAt: c.lastScanAt,
        lastError: c.lastError,
      })),
    },
    dex: view.dex === null ? null : {
      bucketAt: view.dex.bucketAt,
      sampledAt: view.dex.sampledAt,
      liquidityUsd: view.dex.liquidityUsd,
      volumeM5: view.dex.volumeM5,
      volumeH1: view.dex.volumeH1,
      volumeH6: view.dex.volumeH6,
      volumeH24: view.dex.volumeH24,
      buysM5: view.dex.buysM5,
      sellsM5: view.dex.sellsM5,
      buysH1: view.dex.buysH1,
      sellsH1: view.dex.sellsH1,
      buysH24: view.dex.buysH24,
      sellsH24: view.dex.sellsH24,
      sellShareH1: view.dex.sellShareH1,
      buySellRatioH1: view.dex.buySellRatioH1,
      turnoverToLiqH1: view.dex.turnoverToLiqH1,
      pools: view.dex.pools.slice(0, 12).map(p => ({
        dexId: p.dexId,
        chainId: p.chainId,
        pairShort: shortHex(p.pairAddress),
        tokenShort: shortHex(p.tokenAddress),
        quoteSymbol: p.quoteSymbol,
        priceUsd: p.priceUsd,
        liquidityUsd: p.liquidityUsd,
        volumeH1: p.volumeH1,
        volumeH24: p.volumeH24,
        fdvUsd: p.fdvUsd,
      })),
    },
    valuation: {
      latest: latestVal === null ? null : {
        bucketAt: latestVal.bucketAt,
        sampledAt: latestVal.sampledAt,
        tvlUsd: latestVal.tvlUsd,
        fdvUsd: latestVal.fdvUsd,
        mcapUsd: latestVal.mcapUsd,
        tvlFdvRatio: latestVal.tvlFdvRatio,
        source: latestVal.source,
        ...(latestVal.fdvPool ? {
          fdvPool: {
            chainId: latestVal.fdvPool.chainId,
            tokenShort: shortHex(latestVal.fdvPool.tokenAddress),
            pairShort: shortHex(latestVal.fdvPool.pairAddress),
            sampledAt: latestVal.fdvPool.sampledAt,
          },
        } : {}),
      },
      unlocks: view.valuation.unlocks.map(u => ({
        id: u.id,
        tokenId: u.tokenId,
        unlockAt: u.unlockAt,
        amountTokens: u.amountTokens,
        pctCirculating: u.pctCirculating,
        category: u.category,
        pressureClass: u.pressureClass,
        recipientAddress: u.recipientAddress,
      })),
      realUnlock7dTokens: view.valuation.realUnlock7dTokens,
      realUnlock30dTokens: view.valuation.realUnlock30dTokens,
      realUnlock7dPct: view.valuation.realUnlock7dPct,
      realUnlock30dPct: view.valuation.realUnlock30dPct,
      nominalUnlock7dTokens: view.valuation.nominalUnlock7dTokens,
      nominalUnlock30dTokens: view.valuation.nominalUnlock30dTokens,
    },
  };
}

/**
 * Read-only summary projection for GET /api/apyx/exec/state (portfolio scope, 0 network calls).
 * Exposes execution health, anchor, summary, wallet/binance readiness, and sanitized active positions/orders
 * while hiding raw secrets/RPC URLs and masking wallet addresses & order/tx identifiers via `createRedactor`.
 */
export function readTokenApyxExecView(view: ApyxExecStateView): unknown {
  return {
    available: view.available,
    mode: view.mode,
    status: view.status,
    bootRecovered: view.bootRecovered,
    bootRecoveryError: view.bootRecoveryError,
    haltReason: view.haltReason,
    blockReason: view.blockReason,
    configRevision: view.configRevision,
    configUpdatedAt: view.configUpdatedAt,
    config: {
      maxTotalUsdc: view.config.maxTotalUsdc,
      hedgeRatio: view.config.hedgeRatio,
      exitTargetRatio: view.config.exitTargetRatio,
      maxDailyLossUsd: view.config.maxDailyLossUsd,
      kyberEnabled: view.config.kyberEnabled,
      kyberSharePct: view.config.kyberSharePct,
      apyUsdEnabled: view.config.apyUsdEnabled,
      enabledTierCount: view.config.tiers.filter(t => t.enabled).length,
      enabledApyTierCount: view.config.apyUsdTiers.filter(t => t.enabled).length,
    },
    anchor: view.anchor,
    summary: view.summary,
    liveReady: view.liveReady,
    liveBlockers: view.liveBlockers,
    wallet: {
      configured: view.wallet.configured,
      mode: view.wallet.mode,
      address: view.wallet.address,
      tradingAddress: view.wallet.tradingAddress,
      operatorAddress: view.wallet.operatorAddress,
      vaultAddress: view.wallet.vaultAddress,
      expectedOwner: view.wallet.expectedOwner,
      approveSupported: view.wallet.approveSupported,
      rpcHost: view.wallet.rpcHost,
      customRpc: view.wallet.customRpc,
      error: view.wallet.error,
      onchainError: view.wallet.onchainError,
      onchain: view.wallet.onchain ? {
        blockNumber: view.wallet.onchain.blockNumber,
        blockTimestamp: view.wallet.onchain.blockTimestamp,
        nonce: view.wallet.onchain.nonce,
        ethWei: view.wallet.onchain.ethWei,
        usdcBalanceRaw: view.wallet.onchain.usdcBalanceRaw,
        apxBalanceRaw: view.wallet.onchain.apxBalanceRaw,
        ...(view.wallet.onchain.apyBalanceRaw !== undefined ? { apyBalanceRaw: view.wallet.onchain.apyBalanceRaw } : {}),
        checkedAt: view.wallet.onchain.checkedAt,
      } : null,
      vault: view.wallet.vault ? {
        paused: view.wallet.vault.paused,
        codeVerified: view.wallet.vault.codeVerified,
        codeHashMismatch: view.wallet.vault.codeHashMismatch,
        codeMissing: view.wallet.vault.codeMissing,
        operatorMatches: view.wallet.vault.operatorMatches,
        ownerSeparationOk: view.wallet.vault.ownerSeparationOk,
        protocolMatches: view.wallet.vault.protocolMatches,
        pairMatches: view.wallet.vault.pairMatches,
        domainMatches: view.wallet.vault.domainMatches,
        ...(view.wallet.vault.vaultVersion !== undefined ? { vaultVersion: view.wallet.vault.vaultVersion } : {}),
        vaultEthWei: view.wallet.vault.vaultEthWei,
        orderEpoch: view.wallet.vault.orderEpoch,
        checkedAt: view.wallet.vault.checkedAt,
        error: view.wallet.vault.error,
      } : null,
      pendingApproveCount: view.wallet.pendingApproves.length,
      pendingVaultTxCount: view.wallet.pendingVaultTxs.length,
    },
    binance: {
      configured: view.binance.configured,
      accountId: view.binance.accountId,
      accountMode: view.binance.accountMode,
      symbol: view.binance.symbol,
      book: view.binance.book,
      l205BlockedReason: view.binance.l205BlockedReason,
    },
    ...(view.kyber ? {
      kyber: {
        enabled: view.kyber.enabled,
        sharePct: view.kyber.sharePct,
        vaultReady: view.kyber.vaultReady,
        provisionalHedgeEnabled: view.kyber.provisionalHedgeEnabled,
        maxUnhedgedDustUsd: view.kyber.maxUnhedgedDustUsd,
        apiFreeze: view.kyber.apiFreeze,
        activeOrderCount: view.kyber.activeOrders.length,
        activeBuyNotionalUsdc: view.kyber.activeBuyNotionalUsdc,
        dustUsdc: view.kyber.dustUsdc,
      },
    } : {}),
    activeOrderCount: view.activeOrders.length,
    activeOrders: view.activeOrders.slice(0, 20).map(o => ({
      orderUid: o.orderUid,
      mode: o.mode,
      side: o.side,
      baseAsset: o.baseAsset ?? 'apxUSD',
      status: o.status,
      sellAmountRaw: o.sellAmountRaw,
      buyAmountRaw: o.buyAmountRaw,
      executedSellRaw: o.executedSellRaw,
      executedBuyRaw: o.executedBuyRaw,
      limitPriceUsd: o.limitPriceUsd,
      discountPct: o.discountPct,
      validTo: o.validTo,
      createdAt: o.createdAt,
      updatedAt: o.updatedAt,
      error: o.error,
    })),
    activePositions: view.activePositions.slice(0, 30).map(p => ({
      id: p.id,
      mode: p.mode,
      status: p.status,
      venue: p.venue ?? 'cow',
      baseAsset: p.baseAsset ?? 'apxUSD',
      apxQtyRaw: p.apxQtyRaw,
      apxSoldRaw: p.apxSoldRaw,
      entryUsdcRaw: p.entryUsdcRaw,
      exitUsdcRaw: p.exitUsdcRaw,
      entryAvgPriceUsd: p.entryAvgPriceUsd,
      exitAvgPriceUsd: p.exitAvgPriceUsd,
      anchorCrAtEntry: p.anchorCrAtEntry,
      hedgeRatio: p.hedgeRatio,
      targetStrcQty: p.targetStrcQty,
      hedgedStrcQty: p.hedgedStrcQty,
      unwoundStrcQty: p.unwoundStrcQty,
      hedgeAvgPrice: p.hedgeAvgPrice,
      unwindAvgPrice: p.unwindAvgPrice,
      hedgeFeeUsd: p.hedgeFeeUsd,
      realizedPnlUsd: p.realizedPnlUsd,
      attentionReason: p.attentionReason,
      openedAt: p.openedAt,
      closedAt: p.closedAt,
      updatedAt: p.updatedAt,
    })),
    ...(view.autoResume ? { autoResume: view.autoResume } : {}),
    updatedAt: view.updatedAt,
  };
}

/**
 * Read-only summary projection for GET /api/apyx/flash-loop/state (portfolio scope, 0 network calls).
 * Explicitly strips custom `rpcUrls` and `builderEndpoints` from config, and relies on `createRedactor`
 * to mask vault/operator/owner addresses, rpcHost/wsRpcHost, and tx/order references.
 */
export function readTokenApyxFlashLoopView(view: FlashLoopStateView): unknown {
  return {
    status: view.status,
    mode: view.mode,
    revision: view.revision,
    haltReason: view.haltReason,
    ...(view.haltKind !== undefined ? { haltKind: view.haltKind } : {}),
    ...(view.emergencyPauseState !== undefined ? { emergencyPauseState: view.emergencyPauseState } : {}),
    lastError: view.lastError,
    lastBlockNumber: view.lastBlockNumber,
    lastTickAt: view.lastTickAt,
    updatedAt: view.updatedAt,
    config: {
      enabled: view.config.enabled,
      marketKey: view.config.marketKey,
      minDiscountPct: view.config.minDiscountPct,
      maxDiscountPct: view.config.maxDiscountPct,
      targetExitCrRatioPct: view.config.targetExitCrRatioPct,
      equityPerTradeUsdc: view.config.equityPerTradeUsdc,
      maxTotalDebtUsdc: view.config.maxTotalDebtUsdc,
      targetSafeLtvPct: view.config.targetSafeLtvPct,
      offHoursMaxSafeLtvPct: view.config.offHoursMaxSafeLtvPct,
      emergencyDeLoopLtvPct: view.config.emergencyDeLoopLtvPct,
      submitMode: view.config.submitMode,
      enableBinanceHedge: view.config.enableBinanceHedge,
      hedgeRatio: view.config.hedgeRatio,
      mevShareEnabled: view.config.mevShareEnabled,
      customRpcCount: view.config.rpcUrls.length,
      builderCount: view.config.builderEndpoints.length,
    },
    watcher: {
      state: view.watcher.state,
      wsConfigured: view.watcher.wsConfigured,
      wsConnected: view.watcher.wsConnected,
      ...(view.watcher.logsSubscribed !== undefined ? { logsSubscribed: view.watcher.logsSubscribed } : {}),
      fallbackPolling: view.watcher.fallbackPolling,
      lastBlockNumber: view.watcher.lastBlockNumber,
      lastBlockAt: view.watcher.lastBlockAt,
      lastSource: view.watcher.lastSource,
      reconnectAttempts: view.watcher.reconnectAttempts,
      lastError: view.watcher.lastError,
    },
    wallet: {
      configured: view.wallet.configured,
      vaultAddress: view.wallet.vaultAddress,
      operatorAddress: view.wallet.operatorAddress,
      expectedOwner: view.wallet.expectedOwner,
      marketId: view.wallet.marketId,
      rpcHost: view.wallet.rpcHost,
      wsRpcHost: view.wallet.wsRpcHost,
      flashbotsIdentityAddress: view.wallet.flashbotsIdentityAddress,
      onchain: view.wallet.onchain ? {
        chainId: view.wallet.onchain.chainId,
        blockNumber: view.wallet.onchain.blockNumber,
        blockTimestamp: view.wallet.onchain.blockTimestamp,
        baseFeePerGasWei: view.wallet.onchain.baseFeePerGasWei,
        operatorNonce: view.wallet.onchain.operatorNonce,
        operatorEthWei: view.wallet.onchain.operatorEthWei,
        codeVerified: view.wallet.onchain.codeVerified,
        codeHashMismatch: view.wallet.onchain.codeHashMismatch,
        codeMissing: view.wallet.onchain.codeMissing,
        stateReadUnauthorized: view.wallet.onchain.stateReadUnauthorized,
        marketMatches: view.wallet.onchain.marketMatches,
        ...(view.wallet.onchain.marketKey !== undefined ? { marketKey: view.wallet.onchain.marketKey } : {}),
        operatorMatches: view.wallet.onchain.operatorMatches,
        ownerSeparationOk: view.wallet.onchain.ownerSeparationOk,
        paraswapAllowed: view.wallet.onchain.paraswapAllowed,
        pendleAllowed: view.wallet.onchain.pendleAllowed,
        ...(view.wallet.onchain.curveNgAllowed !== undefined ? { curveNgAllowed: view.wallet.onchain.curveNgAllowed } : {}),
        ...(view.wallet.onchain.adapterAllowed !== undefined ? { adapterAllowed: view.wallet.onchain.adapterAllowed } : {}),
        vaultEthWei: view.wallet.onchain.vaultEthWei,
        apxBalance: view.wallet.onchain.apxBalance,
        vaultRate18: view.wallet.onchain.vaultRate18,
        cappedCr1e8: view.wallet.onchain.cappedCr1e8,
        cappedCrUpdatedAtMs: view.wallet.onchain.cappedCrUpdatedAtMs,
        ...(view.wallet.onchain.inlineBorrowApyPct !== undefined ? { inlineBorrowApyPct: view.wallet.onchain.inlineBorrowApyPct } : {}),
        vaultState: view.wallet.onchain.vaultState ? {
          paused: view.wallet.onchain.vaultState.paused,
          loanDecimals: view.wallet.onchain.vaultState.loanDecimals,
          collateralDecimals: view.wallet.onchain.vaultState.collateralDecimals,
          lltv: view.wallet.onchain.vaultState.lltv,
          remainingEquityBudget: view.wallet.onchain.vaultState.remainingEquityBudget,
        } : null,
        positionState: view.wallet.onchain.positionState ? {
          collateral: view.wallet.onchain.positionState.collateral,
          borrowShares: view.wallet.onchain.positionState.borrowShares,
          debt: view.wallet.onchain.positionState.debt,
          oraclePrice: view.wallet.onchain.positionState.oraclePrice,
          ltvBps: view.wallet.onchain.positionState.ltvBps,
          healthFactor1e4: view.wallet.onchain.positionState.healthFactor1e4,
          loanBalance: view.wallet.onchain.positionState.loanBalance,
          collateralBalance: view.wallet.onchain.positionState.collateralBalance,
          morphoAvailableLoan: view.wallet.onchain.positionState.morphoAvailableLoan,
        } : null,
        checkedAt: view.wallet.onchain.checkedAt,
        error: view.wallet.onchain.error,
      } : null,
      pendingFinalityTxCount: view.wallet.pendingFinalityTxCount ?? 0,
      lastError: view.wallet.lastError,
    },
    binance: {
      configured: view.binance.configured,
      account: view.binance.account,
      symbol: view.binance.symbol,
      externalConflict: view.binance.externalConflict,
    },
    morpho: view.morpho,
    anchor: view.anchor,
    stats: view.stats,
    blockers: view.blockers,
    activePositionCount: view.activePositions.length,
    activePositions: view.activePositions.slice(0, 20).map(p => ({
      id: p.id,
      mode: p.mode,
      status: p.status,
      marketKey: p.marketKey ?? 'apyusd-usdc',
      equityUsdc: p.equityUsdc,
      collateralApy: p.collateralApy,
      debtUsdc: p.debtUsdc,
      entryPriceUsdc: p.entryPriceUsdc,
      entryAnchorCr: p.entryAnchorCr,
      entryVaultRate: p.entryVaultRate,
      routerUsed: p.routerUsed,
      hedgeSymbol: p.hedgeSymbol,
      hedgeRatio: p.hedgeRatio,
      targetHedgeQty: p.targetHedgeQty,
      hedgeQty: p.hedgeQty,
      unwoundHedgeQty: p.unwoundHedgeQty,
      realizedPnlUsdc: p.realizedPnlUsdc,
      attentionReason: p.attentionReason,
      createdAt: p.createdAt,
      closedAt: p.closedAt,
      updatedAt: p.updatedAt,
    })),
    recentTxCount: view.recentTxs.length,
    recentTxs: view.recentTxs.slice(0, 10).map(tx => ({
      txHash: tx.txHash,
      kind: tx.kind,
      status: tx.status,
      blockNumber: tx.blockNumber,
      error: tx.error,
      createdAt: tx.createdAt,
      updatedAt: tx.updatedAt,
    })),
    unlockCount: view.unlocks.length,
    ...(view.autoResume ? { autoResume: view.autoResume } : {}),
  };
}

function projectOnchainDiscountItem(item: OnchainDiscountItemView) {
  const t = item.target;
  return {
    target: {
      id: t.id,
      anchorSymbol: t.anchorSymbol,
      tokenSymbol: t.tokenSymbol,
      displayName: t.displayName,
      chainId: t.chainId,
      tokenShort: shortHex(t.tokenAddress),
      decimals: t.decimals,
      category: t.category,
      origin: t.origin,
      marketCapRank: t.marketCapRank,
      marketCapUsd: t.marketCapUsd,
      protocol: t.protocol,
      fixedCap: t.fixedCap,
      enabled: t.enabled,
    },
    latest: item.latest ? {
      ts: item.latest.ts,
      spotRefPriceUsd: item.latest.spotRefPriceUsd,
      spotQuorum: item.latest.spotQuorum,
      onchainExchangeRate: item.latest.onchainExchangeRate,
      fairPriceUsd: item.latest.fairPriceUsd,
      onchainPriceUsd: item.latest.onchainPriceUsd,
      discountPct: item.latest.discountPct,
      totalLiquidityUsd: item.latest.totalLiquidityUsd,
      volumeH1Usd: item.latest.volumeH1Usd,
      volumeH24Usd: item.latest.volumeH24Usd,
      sellPressureM5: item.latest.sellPressureM5,
      sellPressureH1: item.latest.sellPressureH1,
      volumeSpikeRatio: item.latest.volumeSpikeRatio,
      totalSupplyFormatted: item.latest.totalSupplyFormatted,
      supplyDelta15mPct: item.latest.supplyDelta15mPct,
      supplyDelta1hPct: item.latest.supplyDelta1hPct,
      supplyDelta24hPct: item.latest.supplyDelta24hPct,
      mintUsd1h: item.latest.mintUsd1h,
      mintToLiquidityRatio: item.latest.mintToLiquidityRatio,
      verdict: item.latest.verdict,
      confidence: item.latest.confidence,
      summary: shortenPublicHex(item.latest.summary),
      evidence: {
        ...item.latest.evidence,
        reasons: item.latest.evidence.reasons.map(shortenPublicHex),
        missingEvidence: item.latest.evidence.missingEvidence.map(shortenPublicHex),
      },
    } : null,
    stale: item.stale,
    updatedAt: item.updatedAt,
  };
}

/** Read-only projection for GET /api/onchain-discount/state (public scope, 0 network calls, zero alias pollution). */
export function readTokenOnchainDiscountStateView(view: OnchainDiscountStateView): unknown {
  return {
    storageAvailable: view.storageAvailable,
    storageError: view.storageError ? shortenPublicHex(view.storageError) : null,
    samplingEnabled: view.samplingEnabled,
    polling: view.polling,
    lastPollAt: view.lastPollAt,
    nextPollAt: view.nextPollAt,
    top100UpdatedAt: view.top100UpdatedAt,
    kpis: view.kpis,
    sourceHealth: view.sourceHealth.map(s => ({
      ...s,
      error: s.error ? shortenPublicHex(s.error) : null,
    })),
    items: view.items.map(projectOnchainDiscountItem),
  };
}

/** Read-only projection for GET /api/onchain-discount/detail (public scope, 0 network calls, zero alias pollution). */
export function readTokenOnchainDiscountDetailView(view: OnchainDiscountDetailView): unknown {
  return {
    storageAvailable: view.storageAvailable,
    storageError: view.storageError ? shortenPublicHex(view.storageError) : null,
    range: view.range,
    item: view.item ? projectOnchainDiscountItem(view.item) : null,
    series: view.series,
    mintEvents: view.mintEvents.slice(0, 30).map(ev => ({
      chainId: ev.chainId,
      txShort: shortHex(ev.txHash),
      logIndex: ev.logIndex,
      blockNumber: ev.blockNumber,
      recipientShort: shortHex(ev.recipient),
      amountFormatted: ev.amountFormatted,
      amountUsd: ev.amountUsd,
      transferredOutRatio: ev.transferredOutRatio,
      observedAt: ev.observedAt,
    })),
    recentAlerts: view.recentAlerts.slice(0, 20).map(a => ({
      kind: a.kind,
      verdict: a.verdict,
      discountPct: a.discountPct,
      supplyDelta1hPct: a.supplyDelta1hPct,
      title: shortenPublicHex(a.title),
      sentAt: a.sentAt,
      accepted: a.accepted,
    })),
  };
}
