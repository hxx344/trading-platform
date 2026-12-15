// 除息套利双腿执行引擎（docs/exdiv-arb.md）。
// 覆盖监控、Shadow 模拟盘、手动双腿实盘（Preview → Confirm → 幂等提交）、自动规则建仓/平仓，
// 严格遵循 L039/L084/L093/L095/L205/L212（写前落盘、按 Leg 1 实际成交比例对冲、不确定态不盲目重发、异常态保留 L205 锁）。
import { createHash, randomUUID } from 'node:crypto';
import { ContractError, exactKeys, type AccountBinding } from '../contracts.ts';
import { add, cmp, floorToStep, fromUnits, sub, units } from '../decimal.ts';
import { VenueError, type OrderRequest, type VenueConnector } from '../connector.ts';
import { createBinanceConnector } from '../live/binance.ts';
import type { FetchLike } from '../live/http.ts';
import type { LiveCredentials } from '../live/values.ts';
import type { TradeRequestRejectionCode } from '../trade-request.ts';
import type { ExDivAccountsManager } from './accounts.ts';
import { autoEntryTerms, normalizeExemptSymbols, parseEventInput } from './calendar.ts';
import { formatHlPrice, formatHlSize, generateHlCloid, type HlXyzClient } from './hl-xyz-client.ts';
import type { ExDivMarketFeed } from './market-feed.ts';
import { binanceDividendWindow, computeEventPricing, countBinanceFundingSettlements, openBlockReason } from './pricing.ts';
import {
  hedgeTargetQty, normalizePlanPrice, PLAN_AUTO_MAX_ATTEMPTS, PLAN_AUTO_WINDOW_MS, PLAN_SETTLE_MS,
  planBelowFloor, planCrossCheck, planDelta, planEntryBase, planOpenBlock, planPhase, planTheoPrice, rebalancedTargetQty,
} from './rebalance.ts';
import type { ExDivStore, TradeRequestRecord } from './store.ts';
import {
  sanitizeErrorText, type ExDivAutoRule, type ExDivEvent, type ExDivEventQuote, type ExDivEventRowView,
  type ExDivHedgeBase, type ExDivHedgePlan, type ExDivJob, type ExDivJobLeg, type ExDivLegQuote, type ExDivMode,
  type ExDivPlanEstimateRow, type ExDivPlanPositionView, type ExDivPlanView, type ExDivPosition,
  type ExDivPreview, type ExDivRebalancePlan, type ExDivRebalancePreview, type ExDivSettings, type ExDivSide,
  type ExDivStateView, type ExDivVenue,
} from './types.ts';

const PREVIEW_TTL_MS = 20_000;
const LEG2_MAX_ATTEMPTS = 2;
/**
 * 首腿发出后的核单与对冲腿的总时限。这段不跟随页面请求或调度循环的取消信号：
 * 关页、反代超时或停机都不能让已成交的首腿丢掉对冲（L084/L095）。
 */
/** 首腿发出后每个阶段（首腿核单、对冲腿发单、对冲腿核单）各自的时限，前一阶段的耗时不占后一阶段的额度。 */
const SETTLE_TIMEOUT_MS = 15_000;

/** 校验依据只保存在执行进程，不接收客户端回传的账户、持仓或盘口参数。 */
interface CheckedPreview {
  preview: ExDivPreview;
  event: ExDivEvent;
  settingsRevision: number;
  autoQuote?: ExDivEventQuote;
  positionHash: string | null;
  accounts: Partial<Record<ExDivVenue, string>>;
  leg2Quote: Pick<ExDivLegQuote, 'stepSize' | 'tickSize' | 'bid' | 'ask'>;
  /** 带调仓计划的开仓：本次按哪次收盘的价格配比。 */
  hedgeBase?: ExDivHedgeBase;
}

/** 单腿调仓预览的校验依据，同样只保存在执行进程。 */
interface CheckedRebalance {
  preview: ExDivRebalancePreview;
  /** 已还原成该仓自己交易腿的事件。 */
  event: ExDivEvent;
  positionHash: string;
  accounts: Partial<Record<ExDivVenue, string>>;
  /** 预览所用的调仓收盘价，受理时须与持仓锁定价或事件上的现值一致。 */
  pricesKey: string;
  stepSize: string;
  minQty: string | null;
  minNotional: number | null;
}

type RebalancePrices = NonNullable<ExDivHedgePlan['rebalance']>;

interface OpeningCheck {
  event: ExDivEvent;
  rule?: ExDivAutoRule;
  settingsRevision: number;
  hedgeBase?: ExDivHedgeBase;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

function hedgeBaseKey(base: Pick<ExDivHedgeBase, 'leverage' | 'leg1' | 'leg2' | 'anchoredOn'> | null | undefined): string | null {
  return base ? JSON.stringify([base.leverage, base.leg1, base.leg2, base.anchoredOn]) : null;
}

/** 事件此刻对新开仓给出的配比依据；不带计划的事件恒为 null。 */
function currentHedgeBaseKey(event: ExDivEvent, at: number): string | null {
  return event.path === 'A' && event.rebalancePlan ? hedgeBaseKey(planEntryBase(event.rebalancePlan, at)) : null;
}

function openHedgePlan(base: ExDivHedgeBase, leg1Qty: string): ExDivHedgePlan {
  return {
    ...base, targetQty: hedgeTargetQty(leg1Qty, base),
    status: base.anchoredOn === 'rebalance' ? 'not_needed' : 'pending', jobs: 0, autoAttempts: 0,
  };
}

/** 已受理过调仓的持仓用锁定价，其余用事件上的调仓收盘价。 */
function rebalancePricesFor(pos: ExDivPosition, plan: ExDivRebalancePlan | undefined): RebalancePrices | null {
  if (pos.hedgePlan?.rebalance) return pos.hedgePlan.rebalance;
  const prices = plan?.rebalance;
  return prices ? { leg1: prices.leg1, leg2: prices.leg2, source: prices.source } : null;
}

/**
 * 把一笔已终结的调仓委托记到持仓上。数量以受理时的基数加减累计成交，重复调用结果相同。
 * 加仓按数量加权更新均价；减仓保留均价，已实现盈亏累计到 rebalanceRealizedUsd。
 */
function applyRebalanceFill(pos: ExDivPosition, info: NonNullable<ExDivJob['rebalance']>, leg: ExDivJobLeg): ExDivPosition {
  if (units(leg.filledQty) === 0n) return { ...pos, leg2Qty: info.startLeg2Qty };
  const filled = Number(leg.filledQty);
  const price = Number(leg.avgPrice ?? leg.limitPrice);
  if (info.direction === 'increase') {
    const leg2Qty = add(info.startLeg2Qty, leg.filledQty);
    const leg2EntryPrice = (Number(info.startLeg2Qty) * pos.leg2EntryPrice + filled * price) / Number(leg2Qty);
    return { ...pos, leg2Qty, leg2EntryPrice };
  }
  const sign = pos.leg2Side === 'long' ? 1 : -1;
  return {
    ...pos, leg2Qty: sub(info.startLeg2Qty, leg.filledQty),
    rebalanceRealizedUsd: round2((pos.rebalanceRealizedUsd ?? 0) + sign * (price - pos.leg2EntryPrice) * filled),
  };
}

function tradingTerms(event: ExDivEvent): string {
  const { path, cutoffUtcMs, leg1, leg2 } = event;
  const leg = (l: typeof leg1) => [l.venue, l.symbol, l.openSide, l.notionalRatio];
  return JSON.stringify([path, event.exDate, cutoffUtcMs, leg(leg1), leg(leg2)]);
}

function needsEntryReview(event: ExDivEvent, rule: ExDivAutoRule): boolean {
  if (event.path === 'C' && (!rule.entryTerms || event.binanceDividendUsd === undefined)) return true;
  return rule.entryTerms !== undefined && rule.entryTerms !== autoEntryTerms(event);
}

function checkOpenWindow(event: ExDivEvent, at: number): void {
  const reason = openBlockReason(event, at);
  if (reason) throw new ContractError(409, 'entry_blocked', reason);
}

/** 旧版允许编辑已开仓的事件，退出和查盘口一律还原该仓自己的交易腿。 */
function exitEvent(event: ExDivEvent, pos: ExDivPosition): ExDivEvent {
  return {
    ...event, path: pos.path, name: pos.eventName,
    leg1: { ...event.leg1, venue: pos.leg1Venue, symbol: pos.leg1Symbol, openSide: pos.leg1Side },
    leg2: { ...event.leg2, venue: pos.leg2Venue, symbol: pos.leg2Symbol, openSide: pos.leg2Side },
  };
}

function remainingAfterClose(job: ExDivJob, l1?: ExDivJobLeg, l2?: ExDivJobLeg) {
  if (!job.closeStart) return {};
  return {
    leg1Qty: sub(job.closeStart.leg1Qty, l1?.filledQty ?? '0'),
    leg2Qty: sub(job.closeStart.leg2Qty, l2?.filledQty ?? '0'),
  };
}

export interface LegFillOutcome {
  status: 'filled' | 'partial' | 'rejected' | 'uncertain' | 'canceled';
  filledQty: string;
  avgPrice: string | null;
  remoteOrderId: string | null;
  error: string | null;
}

export interface ExDivBinanceAdapter {
  placeIoc(params: {
    binding: AccountBinding;
    credentials: LiveCredentials;
    symbol: string;
    side: ExDivSide;
    quantity: string;
    limitPrice: string;
    reduceOnly: boolean;
    clientOrderId: string;
    signal: AbortSignal;
  }): Promise<LegFillOutcome>;
  queryOrder(params: {
    binding: AccountBinding;
    credentials: LiveCredentials;
    symbol: string;
    side: ExDivSide;
    quantity: string;
    limitPrice: string | null;
    reduceOnly: boolean;
    clientOrderId: string;
    remoteOrderId: string | null;
    signal: AbortSignal;
  }): Promise<LegFillOutcome>;
}

export interface ExDivEngineOptions {
  store: ExDivStore;
  feed: ExDivMarketFeed;
  accounts: ExDivAccountsManager;
  hlClient: HlXyzClient;
  /** 可注入 Binance 执行适配（单测/替身用）；默认使用 createBinanceConnector({ nativeSpreads: true, allowTradfiPerpetual: true })。 */
  binanceAdapter?: ExDivBinanceAdapter;
  fetchImpl?: FetchLike;
  now?: () => number;
  /** 首腿发出后各阶段的时限（毫秒），测试可注入。 */
  settleTimeoutMs?: number;
  /** 本地外部冲突检查（使用 oil 共享 Binance 账户时调用，返回冲突说明数组）。 */
  externalOilConflicts?: (symbols: readonly string[]) => string[];
  /** 远端 Binance L205 冲突检查（检查账户远端持仓与挂单，排除本模块自有在持合约；读取失败时返回阻塞原因 fail-closed）。 */
  remoteOilConflicts?: (symbols: readonly string[], ownLiveSymbols: ReadonlySet<string>, signal: AbortSignal) => Promise<string[]>;
  notify?: (category: 'exdiv-arb-fault' | 'exdiv-arb-progress', text: string) => void;
  log?: (line: string) => void;
}

function floorStep(value: number, stepText: string | null): string {
  const step = stepText ? Number(stepText) : 0.01;
  if (!Number.isFinite(step) || step <= 0 || !Number.isFinite(value) || value <= 0) return '0';
  const decimals = stepText && stepText.includes('.') ? stepText.split('.')[1]!.replace(/0+$/, '').length : 0;
  const steps = Math.floor((value + 1e-12) / step);
  if (steps <= 0) return '0';
  const result = (steps * step).toFixed(decimals);
  return decimals > 0 ? result.replace(/0+$/, '').replace(/\.$/, '') : result;
}

function roundTick(value: number, tickText: string | null, side: ExDivSide): string {
  const tick = tickText ? Number(tickText) : 0.001;
  if (!Number.isFinite(tick) || tick <= 0 || !Number.isFinite(value) || value <= 0) return value.toFixed(4);
  const decimals = tickText && tickText.includes('.') ? tickText.split('.')[1]!.replace(/0+$/, '').length : 0;
  const steps = side === 'long' ? Math.ceil((value - 1e-12) / tick) : Math.floor((value + 1e-12) / tick);
  const result = (Math.max(1, steps) * tick).toFixed(decimals);
  return decimals > 0 ? result.replace(/0+$/, '').replace(/\.$/, '') : result;
}

function protectivePrice(bid: number, ask: number, side: ExDivSide, maxSlippageBp: number): number {
  const slip = Math.max(5, maxSlippageBp) / 10_000;
  return side === 'long' ? ask * (1 + slip) : bid * (1 - slip);
}

function makeBinanceClientOrderId(jobId: string, legIndex: 1 | 2, attempt = 1): string {
  const compact = jobId.replace(/[^a-zA-Z0-9]/g, '').slice(-16);
  return `exd${compact}L${legIndex}A${attempt}`.slice(0, 36);
}

function hashPayload(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex').slice(0, 32);
}

function strictFiniteNumber(v: unknown, fallback: number, min: number, max: number, label: string, code: string): number {
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
    throw new ContractError(400, code, `${label}须为 ${min}–${max} 之间的有效数字`);
  }
  return v;
}

export function createDefaultBinanceAdapter(fetchImpl?: FetchLike, now: () => number = Date.now): ExDivBinanceAdapter {
  // 按 (accountId, accountMode, credsHash) 缓存不可变 connector 实例，彻底消除共享可变凭据闭包导致的跨账户并发竞态（BP0-2）
  const connectors = new Map<string, VenueConnector>();
  function connectorFor(binding: AccountBinding, credentials: LiveCredentials): VenueConnector {
    const keyHash = createHash('sha256').update(`${credentials.apiKey}\0${credentials.apiSecret}`).digest('hex').slice(0, 16);
    const key = `${binding.accountId}:${binding.accountMode}:${keyHash}`;
    let conn = connectors.get(key);
    if (!conn) {
      if (connectors.size >= 16) {
        const firstKey = connectors.keys().next().value;
        if (firstKey !== undefined) connectors.delete(firstKey);
      }
      const immutableCreds: LiveCredentials = { apiKey: credentials.apiKey, apiSecret: credentials.apiSecret };
      conn = createBinanceConnector({
        nativeSpreads: true,
        allowTradfiPerpetual: true,
        credentials: () => immutableCreds,
        ...(fetchImpl ? { fetchImpl } : {}),
        now,
      });
      connectors.set(key, conn);
    }
    return conn;
  }

  function mapReport(report: { status: string; filledQuantity: string; averagePrice: string | null; remoteId: string | null }): LegFillOutcome {
    const filledNum = Number(report.filledQuantity);
    if (report.status === 'filled') {
      return { status: 'filled', filledQty: report.filledQuantity, avgPrice: report.averagePrice, remoteOrderId: report.remoteId, error: null };
    }
    if (filledNum > 0 && (report.status === 'canceled' || report.status === 'expired')) {
      return { status: 'partial', filledQty: report.filledQuantity, avgPrice: report.averagePrice, remoteOrderId: report.remoteId, error: null };
    }
    if (report.status === 'rejected' && filledNum === 0) {
      return { status: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: report.remoteId, error: 'Binance 拒单（rejected）' };
    }
    if (report.status === 'canceled' || report.status === 'expired') {
      return { status: 'canceled', filledQty: '0', avgPrice: null, remoteOrderId: report.remoteId, error: 'IOC 未成交已撤销' };
    }
    return { status: 'uncertain', filledQty: report.filledQuantity, avgPrice: report.averagePrice, remoteOrderId: report.remoteId, error: `订单状态未终结：${report.status}` };
  }

  return {
    async placeIoc(params) {
      const connector = connectorFor(params.binding, params.credentials);
      const positionSide = params.reduceOnly ? (params.side === 'long' ? 'short' : 'long') : params.side;
      const order: OrderRequest = {
        symbol: params.symbol,
        side: params.side === 'long' ? 'buy' : 'sell',
        positionSide,
        type: 'limit',
        timeInForce: 'ioc',
        quantity: params.quantity,
        limitPrice: params.limitPrice,
        reduceOnly: params.reduceOnly,
        clientOrderId: params.clientOrderId,
      };
      try {
        const report = await connector.place(params.binding, order, { signal: params.signal, beforeSend: () => {} });
        return mapReport(report);
      } catch (err) {
        // 明确未送达（not-sent）或交易所明确拒单（rejected）视为未成交；其余网络/超时/读异常一律 uncertain（L039/L212）
        if (err instanceof VenueError && (err.kind === 'not-sent' || err.kind === 'rejected')) {
          return { status: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: sanitizeErrorText(err) };
        }
        return { status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: sanitizeErrorText(err) };
      }
    },
    async queryOrder(params) {
      const connector = connectorFor(params.binding, params.credentials);
      const positionSide = params.reduceOnly ? (params.side === 'long' ? 'short' : 'long') : params.side;
      const order: OrderRequest = {
        symbol: params.symbol,
        side: params.side === 'long' ? 'buy' : 'sell',
        positionSide,
        type: 'limit',
        timeInForce: 'ioc',
        quantity: params.quantity,
        limitPrice: params.limitPrice,
        reduceOnly: params.reduceOnly,
        clientOrderId: params.clientOrderId,
      };
      try {
        const report = await connector.query(params.binding, order, {
          signal: params.signal,
          ...(params.remoteOrderId ? { remoteId: params.remoteOrderId } : {}),
        });
        if (!report) {
          // L093/L212: Binance -2013（查无此单）在订单在途或索引延迟期间无法证明未成交，保持 uncertain 待核对持仓
          return { status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'Binance 暂未查到该委托（可能仍在途或索引延迟），请核对账户持仓' };
        }
        return mapReport(report);
      } catch (err) {
        return { status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: params.remoteOrderId, error: sanitizeErrorText(err) };
      }
    },
  };
}

export function createExDivEngine(options: ExDivEngineOptions) {
  const { store, feed, accounts, hlClient } = options;
  const now = options.now ?? Date.now;
  const settleTimeoutMs = options.settleTimeoutMs ?? SETTLE_TIMEOUT_MS;
  const log = options.log ?? (() => {});
  const notify = options.notify ?? (() => {});
  const binance = options.binanceAdapter ?? createDefaultBinanceAdapter(options.fetchImpl, now);

  const previews = new Map<string, CheckedPreview>();
  const rebalancePreviews = new Map<string, CheckedRebalance>();
  const interrupted = new Map<string, ExDivJob>();
  const pendingConfirmations = new Map<string, { subject: string; action: string; hash: string; result: Promise<unknown> }>();
  const busyPositions = new Set<string>();
  let lastRefreshAt: number | null = null;
  let lastRefreshError: string | null = null;

  function finishJob(job: ExDivJob, position: ExDivPosition | null): void {
    store.transaction(() => {
      if (position) store.upsertPosition(position);
      store.upsertJob(job);
      store.finishJobRequest(job, position);
    });
  }

  /**
   * 启动崩溃恢复（BP0-6 / L039 / L095）：扫描上次退出前残留的 pending/running 任务与 closing 持仓，
   * 坚持「只查不发」原则全部转为 attention 并保留 L205 锁，补齐可核单/可解除入口。
   */
  function recoverInFlight(startup: boolean): number {
    if (!startup && !interrupted.size) return 0;
    const t = now();
    const inFlight = startup ? store.listInFlightJobs() : [...interrupted.keys()].map(id => store.getJob(id));
    let recovered = 0;
    for (const persisted of inFlight) {
      if (!persisted) continue;
      if (persisted.status !== 'running' && persisted.status !== 'pending') {
        interrupted.delete(persisted.id);
        continue;
      }
      // 任务是否已结算以库为准。回报写入失败时，尽量连同尚在内存的原号与成交证据一起补写。
      const legs = (interrupted.get(persisted.id) ?? persisted).legs.map(leg =>
        leg.status === 'submitted' ? { ...leg, status: 'uncertain' as const } : leg);
      const job = { ...persisted, legs };
      const reason = job.action === 'rebalance'
        ? '调仓任务中断，已停止发单并转人工核对，核清前不能平仓，请先点击「核单」'
        : '双腿任务中断，已停止发单并转人工核对，请先点击「核单」或核对交易所后「解除异常」';
      const event = store.getEvent(job.eventId);
      const l1 = job.legs.find(l => l.legIndex === 1);
      const l2 = [...job.legs].reverse().find(l => l.legIndex === 2);
      const existingPos = job.positionId ? store.getPosition(job.positionId) : null;
      const updatedPos: ExDivPosition = existingPos
        ? { ...existingPos, ...remainingAfterClose(job, l1, l2), status: 'attention', attentionReason: reason, updatedAt: t }
        : {
            id: `exp-${randomUUID().slice(0, 12)}`,
            eventId: job.eventId,
            eventName: event?.name ?? job.eventId,
            path: event?.path ?? 'B',
            mode: job.mode,
            status: 'attention',
            leg1Venue: l1?.venue ?? event?.leg1.venue ?? 'binance',
            leg1Symbol: l1?.symbol ?? event?.leg1.symbol ?? '',
            leg1Side: l1?.side ?? event?.leg1.openSide ?? 'short',
            leg1Qty: l1?.filledQty ?? '0',
            leg1EntryPrice: Number(l1?.avgPrice ?? l1?.limitPrice ?? 0),
            leg1ClosePrice: null,
            leg2Venue: l2?.venue ?? event?.leg2.venue ?? 'binance',
            leg2Symbol: l2?.symbol ?? event?.leg2.symbol ?? '',
            leg2Side: l2?.side ?? event?.leg2.openSide ?? 'short',
            leg2Qty: l2?.filledQty ?? '0',
            leg2EntryPrice: Number(l2?.avgPrice ?? l2?.limitPrice ?? 0),
            leg2ClosePrice: null,
            notionalLeg1Usd: job.notionalLeg1Usd,
            estimatedPnlUsd: null,
            realizedPnlUsd: null,
            attentionReason: reason,
            ...(job.hedgeBase ? { hedgePlan: openHedgePlan(job.hedgeBase, l1?.filledQty ?? '0') } : {}),
            openedAt: job.createdAt,
            closedAt: null,
            updatedAt: t,
          };
      const updatedJob: ExDivJob = {
        ...job,
        status: 'attention',
        positionId: updatedPos.id,
        message: reason,
        updatedAt: t,
      };
      finishJob(updatedJob, updatedPos);
      interrupted.delete(job.id);
      recovered++;
    }
    // 防御孤立的 closing 持仓（对应任务已被清理或状态异常）
    for (const pos of startup ? store.listActivePositions() : []) {
      if (pos.status === 'closing') {
        store.upsertPosition({
          ...pos,
          status: 'attention',
          attentionReason: '平仓持仓在服务重启前处于 closing 状态，已转人工核对并保留合约锁',
          updatedAt: t,
        });
        recovered++;
      }
    }
    if (recovered > 0) {
      const msg = `【除息套利${startup ? '重启恢复' : '执行中断'}】检测到 ${recovered} 笔未收敛在途任务/平仓持仓，已全部转为人工核对并保持 L205 锁定`;
      log(msg);
      notify('exdiv-arb-fault', msg);
    }
    return recovered;
  }

  recoverInFlight(true);

  // 每个场所同一时间只允许一个账户。旧库的账户来源和凭据写入已有活跃保护，
  // 首次升级只为占用中的场所补记当前绑定；后续重启不得用新账户覆盖旧归属。
  for (const venue of activeVenues()) {
    if (store.getAccountKey(venue) !== null) continue;
    const key = venue === 'binance' ? resolveBn()?.key : resolveXyz()?.key;
    if (key) store.saveAccountKey(venue, key);
  }

  function prunePreviews(): void {
    const t = now();
    for (const [id, p] of previews) {
      if (p.preview.expiresAt <= t) previews.delete(id);
    }
    for (const [id, p] of rebalancePreviews) {
      if (p.preview.expiresAt <= t) rebalancePreviews.delete(id);
    }
  }

  /** 返回本模块当前所有活跃实盘持仓与在途实盘任务占用的 Binance 合约集合（不限 oil/dedicated）。 */
  function ownLiveBinanceSymbols(): Set<string> {
    const out = new Set<string>();
    for (const pos of store.listActivePositions()) {
      if (pos.mode !== 'live') continue;
      if (pos.leg1Venue === 'binance') out.add(pos.leg1Symbol);
      if (pos.leg2Venue === 'binance') out.add(pos.leg2Symbol);
    }
    for (const job of store.listInFlightJobs()) {
      if (job.mode !== 'live') continue;
      for (const leg of job.legs) {
        if (leg.venue === 'binance') out.add(leg.symbol);
      }
    }
    return out;
  }

  /** 返回本模块当前占用共享 Binance 账户的合约集合（含活跃实盘持仓、在途实盘任务和待人工核对异常）。 */
  function busyBinanceSymbols(): Set<string> {
    const settings = store.getSettings();
    if (settings.binanceSource !== 'oil') return new Set<string>();
    return ownLiveBinanceSymbols();
  }

  /** 返回本模块正在占用共享 oil Binance 的阻塞原因（供设置页停用 oil 检查）。 */
  function oilSwitchBlockers(): string[] {
    const settings = store.getSettings();
    if (settings.binanceSource !== 'oil') return [];
    const blockers: string[] = [];
    const liveActive = store.listActivePositions().filter(p => p.mode === 'live');
    if (liveActive.length > 0) {
      blockers.push(`除息套利存在 ${liveActive.length} 笔复用主服务 Binance 的实盘持仓或待核对异常`);
    }
    const liveInFlight = store.listInFlightJobs().filter(j => j.mode === 'live');
    if (liveInFlight.length > 0) {
      blockers.push(`除息套利存在 ${liveInFlight.length} 笔复用主服务 Binance 的在途/未决实盘任务`);
    }
    const armedLiveRules = store.listAutoRules().filter(r => r.enabled && r.mode === 'live');
    if (armedLiveRules.length > 0 && settings.mode === 'live') {
      blockers.push(`除息套利存在 ${armedLiveRules.length} 条启用中的实盘自动规则`);
    }
    return blockers;
  }

  /** 凭据变更守卫：活跃实盘持仓或未决实盘任务依赖对应独立账户时禁止覆盖或删除（BP1-3）。 */
  function activeLiveAccountGuard(target: 'binance-dedicated' | 'hl-xyz'): string | null {
    const settings = store.getSettings();
    const livePos = store.listActivePositions().filter(p => p.mode === 'live');
    const liveJobs = store.listInFlightJobs().filter(j => j.mode === 'live');
    if (target === 'binance-dedicated') {
      if (settings.binanceSource !== 'dedicated') return null;
      if (livePos.length > 0 || liveJobs.length > 0) {
        return '存在使用独立 Binance 子账号的活跃实盘持仓或未决任务，请先平仓/核对后再修改或移除凭据';
      }
      return null;
    }
    const hasHlPos = livePos.some(p => p.leg1Venue === 'hyperliquid-xyz' || p.leg2Venue === 'hyperliquid-xyz');
    const hasHlJob = liveJobs.some(j => j.legs.some(l => l.venue === 'hyperliquid-xyz'));
    if (hasHlPos || hasHlJob) {
      return '存在使用 Hyperliquid xyz 的活跃实盘持仓或未决任务，请先平仓/核对后再修改或移除凭据';
    }
    return null;
  }

  function usesOilBinance(): boolean {
    return store.getSettings().binanceSource === 'oil';
  }

  function idempotentReplay(requestId: string, subject: string, operation: string, payloadHash?: string): unknown | null {
    const existing = store.getTradeRequestAnySubject(requestId);
    if (!existing) return null;
    if (existing.subject !== subject || existing.operation !== operation) {
      throw new ContractError(409, 'request_reused', '该请求编号已被其他操作占用，请刷新后重试');
    }
    if (payloadHash && existing.payloadHash && existing.payloadHash !== payloadHash) {
      throw new ContractError(409, 'request_reused', '该请求编号对应不同请求参数，拒绝复用，请刷新后重试');
    }
    if (existing.state === 'rejected') {
      let msg = '该请求此前已被拒绝';
      try {
        const parsed = JSON.parse(existing.responseJson) as { message?: string };
        if (parsed.message) msg = parsed.message;
      } catch { /* ignore */ }
      throw new ContractError(409, existing.rejectionCode ?? 'precondition_failed', msg);
    }
    return JSON.parse(existing.responseJson);
  }

  function recordAccepted(requestId: string, subject: string, operation: string, kind: string, id: string, value: unknown, payloadHash: string | null = null): void {
    store.saveTradeRequest({
      requestId,
      subject,
      operation,
      state: 'accepted',
      rejectionCode: null,
      referenceKind: kind,
      referenceId: id,
      payloadHash,
      responseJson: JSON.stringify(value),
      acceptedAt: now(),
    });
  }

  function recordRejected(requestId: string, subject: string, operation: string, code: TradeRequestRejectionCode, message: string, payloadHash: string | null = null): void {
    store.saveTradeRequest({
      requestId,
      subject,
      operation,
      state: 'rejected',
      rejectionCode: code,
      referenceKind: 'rejected',
      referenceId: requestId,
      payloadHash,
      responseJson: JSON.stringify({ code, message }),
      acceptedAt: now(),
    });
  }

  function mapRejectionCode(err: ContractError): TradeRequestRejectionCode {
    if (err.status === 400) return 'invalid_request';
    return 'precondition_failed';
  }

  function recordIfDeterministicContractError(requestId: string, subject: string, operation: string, payloadHash: string | null, err: unknown): void {
    if (err instanceof ContractError && err.status >= 400 && err.status < 500 && err.code !== 'request_reused') {
      recordRejected(requestId, subject, operation, mapRejectionCode(err), err.message, payloadHash);
    }
  }

  function computeRows(): ExDivEventRowView[] {
    const settings = store.getSettings();
    const events = store.listEvents();
    const rulesByEvent = new Map(store.listAutoRules().map(r => [r.eventId, r]));
    const activePositions = store.listActivePositions();
    const t = now();
    return events.map(event => {
      const quote = feed.getCachedQuote(event.id);
      const autoRule = rulesByEvent.get(event.id) ?? null;
      const pricing = computeEventPricing(event, quote, {
        nowMs: t,
        notionalLeg1Usd: settings.defaultNotionalUsd,
        binanceTakerFeeBp: settings.binanceTakerFeeBp,
        hlTakerFeeBp: settings.hlTakerFeeBp,
        maxQuoteAgeMs: settings.maxQuoteAgeMs,
        exitHoldMinutes: autoRule?.exitAfterCutoffMinutes ?? settings.defaultExitHoldMinutes,
        entryLeadMinutes: autoRule?.entryLeadMinutes ?? 180,
      });
      const openPos = activePositions.filter(p => p.eventId === event.id && p.status !== 'closed');
      return {
        event,
        quote,
        pricing,
        autoRule,
        entryTerms: autoEntryTerms(event),
        activeModes: [...new Set(openPos.map(p => p.mode))],
        autoEntryNeedsReview: !!autoRule?.enabled && needsEntryReview(event, autoRule),
        openPositionCount: openPos.length,
        openNotionalLeg1Usd: Math.round(openPos.reduce((s, p) => s + p.notionalLeg1Usd, 0) * 100) / 100,
      };
    });
  }

  function stateView(): ExDivStateView {
    recoverInFlight(false);
    const settings = store.getSettings();
    const positions = store.listPositions(100);
    const attentionCount = positions.filter(p => p.status === 'attention').length;
    return {
      now: now(),
      settings,
      accounts: accounts.view(settings.binanceSource),
      events: computeRows(),
      positions,
      recentJobs: store.listJobs(40),
      plans: planViews(),
      busySymbols: [...busyBinanceSymbols()].sort(),
      attentionCount,
      lastRefreshAt,
      lastRefreshError,
    };
  }

  async function refreshQuotes(signal: AbortSignal): Promise<ExDivStateView> {
    try {
      const events = store.listEvents();
      await feed.refreshEvents(events, signal);
      lastRefreshAt = now();
      lastRefreshError = null;
    } catch (err) {
      lastRefreshError = sanitizeErrorText(err);
      log(`除息套利行情刷新失败：${lastRefreshError}`);
    }
    return stateView();
  }

  function saveSettings(raw: unknown, requestId: string, subject: string): ExDivSettings {
    const pHash = hashPayload(raw);
    const replayed = idempotentReplay(requestId, subject, 'settings', pHash);
    if (replayed) return replayed as ExDivSettings;

    try {
      const body = exactKeys(raw, ['expectedRevision', 'settings']);
      const current = store.getSettings();
      if (typeof body.expectedRevision !== 'number' || body.expectedRevision !== current.revision) {
        throw new ContractError(409, 'revision_conflict', `配置版本已变更（当前 v${current.revision}），请刷新后重试`);
      }
      if (!body.settings || typeof body.settings !== 'object' || Array.isArray(body.settings)) {
        throw new ContractError(400, 'invalid_settings', '设置内容须为对象');
      }
      const patch = body.settings as Partial<ExDivSettings>;
      const mode: ExDivMode = patch.mode ?? current.mode;
      if (mode !== 'monitor' && mode !== 'shadow' && mode !== 'live') {
        throw new ContractError(400, 'invalid_mode', '运行模式须为 monitor、shadow 或 live');
      }
      const binanceSource = patch.binanceSource ?? current.binanceSource;
      if (binanceSource !== 'oil' && binanceSource !== 'dedicated') {
        throw new ContractError(400, 'invalid_binance_source', 'Binance 账户来源须为 oil 或 dedicated');
      }
      if (binanceSource !== current.binanceSource) {
        const liveBusy = store.listActivePositions().some(p => p.mode === 'live') || store.listInFlightJobs().some(j => j.mode === 'live');
        if (liveBusy) {
          throw new ContractError(409, 'live_busy', '存在活跃实盘持仓或未决实盘任务时不能切换 Binance 账户来源');
        }
      }

      const num = (v: unknown, fallback: number, min: number, max: number, label: string): number =>
        strictFiniteNumber(v, fallback, min, max, label, 'invalid_setting_value');

      const next: ExDivSettings = {
        mode,
        binanceSource,
        defaultNotionalUsd: num(patch.defaultNotionalUsd, current.defaultNotionalUsd, 10, 100_000, '默认参考名义金额'),
        maxSingleNotionalUsd: num(patch.maxSingleNotionalUsd, current.maxSingleNotionalUsd, 10, 200_000, '单次上限金额'),
        maxSlippageBp: num(patch.maxSlippageBp, current.maxSlippageBp, 5, 300, '最大滑点保护'),
        maxQuoteAgeMs: num(patch.maxQuoteAgeMs, current.maxQuoteAgeMs, 3_000, 120_000, '行情新鲜度上限'),
        binanceTakerFeeBp: num(patch.binanceTakerFeeBp, current.binanceTakerFeeBp, 0, 50, 'Binance 手续费'),
        hlTakerFeeBp: num(patch.hlTakerFeeBp, current.hlTakerFeeBp, 0, 50, 'Hyperliquid 手续费'),
        alertMinNetYieldBp: num(patch.alertMinNetYieldBp, current.alertMinNetYieldBp, 0, 5_000, '机会告警阈值'),
        alertOpportunityEnabled: typeof patch.alertOpportunityEnabled === 'boolean' ? patch.alertOpportunityEnabled : current.alertOpportunityEnabled,
        defaultExitHoldMinutes: num(patch.defaultExitHoldMinutes, current.defaultExitHoldMinutes, 0, 1440, '除息后默认持有分钟'),
        exemptSymbols: patch.exemptSymbols === undefined ? current.exemptSymbols : normalizeExemptSymbols(patch.exemptSymbols),
        planDiscountAlertBp: num(patch.planDiscountAlertBp, current.planDiscountAlertBp, 0, 2_000, '调仓计划贴水告警阈值'),
        revision: current.revision + 1,
        updatedAt: now(),
      };
      store.saveSettings(next);
      recordAccepted(requestId, subject, 'settings', 'settings', String(next.revision), next, pHash);
      return next;
    } catch (err) {
      recordIfDeterministicContractError(requestId, subject, 'settings', pHash, err);
      throw err;
    }
  }

  function guardEventChange(eventId: string): void {
    if (store.listActivePositions().some(p => p.eventId === eventId) || store.listInFlightJobs().some(j => j.eventId === eventId)) {
      throw new ContractError(409, 'event_has_positions', '该事件仍有活跃持仓或未决任务，不能删除或更换交易腿、路径、配比和切价时刻');
    }
  }

  function upsertEvent(raw: unknown): ExDivEvent {
    const parsed = parseEventInput(raw, now(), new Set(store.getSettings().exemptSymbols));
    const existing = store.getEvent(parsed.id);
    if (existing && existing.exDate === parsed.exDate && (raw as { cutoffUtcMs?: number }).cutoffUtcMs === undefined) {
      parsed.cutoffUtcMs = existing.cutoffUtcMs;
    }
    if (!existing || tradingTerms(parsed) !== tradingTerms(existing)) guardEventChange(parsed.id);
    // 调仓计划的倍数和两个收盘时刻与交易腿、日期绑定，本期不能在页面改；金额、备注和启停照常可改。
    const rebalancePlan = existing?.rebalancePlan;
    if (existing && rebalancePlan && tradingTerms(parsed) !== tradingTerms(existing)) {
      throw new ContractError(409, 'plan_event_locked', '带单次调仓计划的事件不能更换路径、日期、交易腿、配比和切价时刻');
    }
    const saved: ExDivEvent = {
      ...parsed,
      ...(rebalancePlan ? { rebalancePlan } : {}),
      builtin: existing?.builtin ?? false,
      createdAt: existing?.createdAt ?? parsed.createdAt,
      updatedAt: existing ? Math.max(now(), existing.updatedAt + 1) : now(),
    };
    store.upsertEvent(saved);
    return saved;
  }

  function deleteEvent(eventId: string): { deleted: boolean } {
    guardEventChange(eventId);
    return { deleted: store.deleteEvent(eventId) };
  }

  function saveAutoRule(raw: unknown, requestId: string, subject: string): ExDivAutoRule {
    const pHash = hashPayload(raw);
    const replayed = idempotentReplay(requestId, subject, 'auto-rule', pHash);
    if (replayed) return replayed as ExDivAutoRule;

    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new ContractError(400, 'invalid_rule', '自动规则参数须为对象');
      }
      const body = raw as Partial<ExDivAutoRule> & { expectedEntryTerms?: string };
      const eventId = typeof body.eventId === 'string' ? body.eventId.trim() : '';
      const event = store.getEvent(eventId);
      if (!event) throw new ContractError(404, 'event_not_found', '找不到对应的除息事件');

      const mode = body.mode === 'live' ? 'live' : 'shadow';
      const enabled = Boolean(body.enabled);
      if (enabled && body.expectedEntryTerms !== autoEntryTerms(event)) {
        throw new ContractError(409, 'event_changed', '除息条件已变化，请重新核对交易腿、日期和公告金额后保存规则');
      }
      const num = (v: unknown, def: number, min: number, max: number, label: string): number =>
        strictFiniteNumber(v, def, min, max, label, 'invalid_rule_value');

      const settings = store.getSettings();
      const sliceNotionalUsd = num(body.sliceNotionalUsd, settings.defaultNotionalUsd, 10, settings.maxSingleNotionalUsd, '单批名义金额');
      const maxTotalNotionalUsd = num(body.maxTotalNotionalUsd, sliceNotionalUsd, sliceNotionalUsd, settings.maxSingleNotionalUsd * 10, '总目标名义金额');
      // 带调仓计划的事件须在调仓收盘前建仓，提前量上限放宽到 7 天；实际开仓仍只在建仓期内。
      const entryLeadMinutes = num(body.entryLeadMinutes, 180, 10, event.rebalancePlan ? 10_080 : 4320, '提前建仓窗口');
      const entryStopBeforeMinutes = num(body.entryStopBeforeMinutes, 5, 1, Math.max(1, entryLeadMinutes - 1), '停止新开仓缓冲');
      const minNetYieldBp = num(body.minNetYieldBp, 40, -500, 10_000, '最低净收益门槛');
      const maxNegFundingBp = num(body.maxNegFundingBp, 50, 0, 1_000, '最大负资金费容忍');
      const exitAfterCutoffMinutes = num(body.exitAfterCutoffMinutes, settings.defaultExitHoldMinutes, 1, 1440, '除息后平仓延迟');
      // 停用不要求旧页面先刷新，也不可把旧标的豁免确认写回当前条件。
      const confirmUnverifiedExemption = enabled && mode === 'live' && event.exemptionStatus === 'unverified'
        && body.confirmUnverifiedExemption === true;
      // 与豁免确认并列、互不替代：金额为推算时启用实盘规则须另行确认。
      const estimated = event.path !== 'C' && event.dividendHighUsd !== undefined;
      const confirmEstimatedDividend = enabled && mode === 'live' && estimated && body.confirmEstimatedDividend === true;

      if (enabled && (event.path === 'C' || event.path === 'A' && event.leg1.dividendUsd === 0)) {
        // 已过窗口仍允许为已有仓位保存退出规则，但禁止用待核金额启用新开仓。
        const window = binanceDividendWindow(event);
        if (!store.listActivePositions().some(p => p.eventId === eventId && p.mode === mode)) {
          checkOpenWindow(event, now());
          if (window && event.cutoffUtcMs - entryLeadMinutes * 60_000 >= window.entryDeadline) {
            throw new ContractError(400, 'invalid_rule_value', '建仓窗口须在币安只减仓前至少 20 秒开始');
          }
        }
      }
      if (enabled && mode === 'live' && event.exemptionStatus === 'unverified' && !confirmUnverifiedExemption) {
        throw new ContractError(400, 'unverified_exemption_required', '该标的不在当前 Binance 豁免名单中，启用实盘自动规则前必须勾选“我已人工核实豁免规则”');
      }
      if (enabled && mode === 'live' && estimated && !confirmEstimatedDividend) {
        throw new ContractError(400, 'estimated_dividend_confirm_required', '该事件的金额为推算、未经发行方公告，启用实盘自动规则前必须勾选“金额未经发行方公告”确认');
      }

      const existing = store.getAutoRuleByEvent(eventId);
      const rule: ExDivAutoRule = {
        id: existing?.id ?? `rule-${randomUUID().slice(0, 8)}`,
        eventId,
        enabled,
        mode,
        entryTerms: autoEntryTerms(event),
        entryLeadMinutes,
        entryStopBeforeMinutes,
        minNetYieldBp,
        maxNegFundingBp,
        sliceNotionalUsd,
        maxTotalNotionalUsd,
        exitAfterCutoffMinutes,
        confirmUnverifiedExemption,
        confirmEstimatedDividend,
        lastEvaluatedAt: existing?.lastEvaluatedAt ?? null,
        lastAction: existing?.lastAction ?? null,
        lastError: null,
        updatedAt: existing ? Math.max(now(), existing.updatedAt + 1) : now(),
      };
      store.upsertAutoRule(rule);
      recordAccepted(requestId, subject, 'auto-rule', 'auto-rule', rule.id, rule, pHash);
      return rule;
    } catch (err) {
      recordIfDeterministicContractError(requestId, subject, 'auto-rule', pHash, err);
      throw err;
    }
  }

  function deleteAutoRule(eventId: string): { deleted: boolean } {
    return { deleted: store.deleteAutoRuleByEvent(eventId) };
  }

  function activeVenues(): Set<ExDivVenue> {
    const venues = new Set<ExDivVenue>();
    for (const pos of store.listActivePositions()) {
      if (pos.mode === 'live') venues.add(pos.leg1Venue).add(pos.leg2Venue);
    }
    for (const job of store.listInFlightJobs()) {
      if (job.mode === 'live') for (const leg of job.legs) venues.add(leg.venue);
    }
    return venues;
  }

  function resolveBn() {
    const source = store.getSettings().binanceSource;
    const bn = accounts.resolveBinance(source);
    if (!bn) return null;
    const { accountId, accountMode, environment } = bn.binding;
    return { ...bn, key: hashPayload([source, accountId, accountMode, environment, bn.credentials.apiKey]) };
  }

  function resolveXyz() {
    const hl = accounts.resolveHl();
    return hl ? { credentials: hl, key: hashPayload([hl.address, hl.master ?? null]) } : null;
  }

  function accountMismatch(): ContractError {
    return new ContractError(409, 'account_changed', '交易账户与预览或原持仓不符，请恢复原账户并重新预览或核单');
  }

  function liveAccountKeys(event: ExDivEvent, mode: 'shadow' | 'live'): CheckedPreview['accounts'] {
    if (mode !== 'live') return {};
    const settings = store.getSettings();
    if (settings.mode !== 'live') {
      throw new ContractError(409, 'mode_not_live', '当前模块运行模式不是「实盘」，请先在账户与设置中切换到实盘模式');
    }
    const bn = resolveBn();
    if (!bn) {
      throw new ContractError(409, 'binance_not_ready', settings.binanceSource === 'oil'
        ? '未检测到可用的主服务 Binance 账户，请配置 oil Binance 或录入独立 Binance 子账号'
        : '未配置独立 Binance 子账号凭据');
    }
    const keys: CheckedPreview['accounts'] = { binance: bn.key };
    if (event.leg1.venue === 'hyperliquid-xyz') {
      const hl = resolveXyz();
      if (!hl) {
        throw new ContractError(409, 'hl_not_ready', '路径 C 需要先在账户设置中录入并验证 Hyperliquid xyz: API 钱包凭据（或授权已过期）');
      }
      keys['hyperliquid-xyz'] = hl.key;
    }
    for (const venue of activeVenues()) {
      if (keys[venue] && keys[venue] !== store.getAccountKey(venue)) throw accountMismatch();
    }
    return keys;
  }

  /** 不依赖进程内锁。对同事件及交叉占用任一腿的未决任务，远端“自有”豁免不能作为准入证明。 */
  function checkUnsettled(event: ExDivEvent, mode: 'shadow' | 'live'): void {
    const overlaps = (venue: ExDivVenue, symbol: string) =>
      [event.leg1, event.leg2].some(l => l.venue === venue && l.symbol === symbol);
    if (store.listInFlightJobs().some(j => j.mode === mode
      && (j.eventId === event.id || j.legs.some(l => overlaps(l.venue, l.symbol))))
      || store.listActivePositions().some(p => p.mode === mode && p.status !== 'open'
        && (p.eventId === event.id || overlaps(p.leg1Venue, p.leg1Symbol) || overlaps(p.leg2Venue, p.leg2Symbol)))) {
      throw new ContractError(409, 'event_busy', '该事件或相关合约已有未结任务或异常仓位，请先核对原任务');
    }
  }

  function checkSharedBinance(event: ExDivEvent): string[] {
    const symbols = [event.leg1, event.leg2].filter(l => l.venue === 'binance').map(l => l.symbol);
    const conflicts = options.externalOilConflicts?.(symbols) ?? [];
    if (conflicts.length) {
      throw new ContractError(409, 'l205_conflict', `共享 Binance 账户冲突（L205 隔离）：${conflicts.join('；')}`);
    }
    return symbols;
  }

  async function checkLivePrerequisites(
    event: ExDivEvent, mode: 'shadow' | 'live',
    action: 'open' | 'close' | 'rebalance-increase' | 'rebalance-decrease', signal: AbortSignal,
  ) {
    checkUnsettled(event, mode);
    const keys = liveAccountKeys(event, mode);
    if (mode !== 'live') return keys;
    const settings = store.getSettings();
    if (settings.binanceSource === 'oil') {
      const bnSyms = checkSharedBinance(event);
      // 仅实盘开仓与调仓加仓做远端 Binance 持仓/挂单核查（平仓与调仓减仓属于减险，不因远端自有持仓被拦截，L084/L205）。
      // 调仓加仓的合约已属本模块占用，沿用开仓时对自有合约的豁免。
      if ((action === 'open' || action === 'rebalance-increase') && options.remoteOilConflicts && bnSyms.length > 0) {
        const remoteConflicts = await options.remoteOilConflicts(bnSyms, ownLiveBinanceSymbols(), signal);
        if (remoteConflicts.length > 0) {
          throw new ContractError(409, 'l205_conflict', `共享 Binance 远端冲突（L205 隔离）：${remoteConflicts.join('；')}`);
        }
      }
    }
    return keys;
  }

  function autoEntryCheck(event: ExDivEvent, quote: ExDivEventQuote | null, rule: ExDivAutoRule,
    settings: ExDivSettings, at: number, notionalLeg1Usd: number) {
    const pricing = computeEventPricing(event, quote, {
      nowMs: at, notionalLeg1Usd, binanceTakerFeeBp: settings.binanceTakerFeeBp,
      hlTakerFeeBp: settings.hlTakerFeeBp, maxQuoteAgeMs: settings.maxQuoteAgeMs,
      exitHoldMinutes: rule.exitAfterCutoffMinutes, entryLeadMinutes: rule.entryLeadMinutes,
    });
    const negative = (leg: ExDivLegQuote | null | undefined) => leg ? Math.max(0, -leg.fundingRate * 10_000) : NaN;
    const funding = Math.max(negative(quote?.leg1), event.leg2.openSide === 'short' ? negative(quote?.leg2) : 0);
    // 带调仓计划的事件：自动开仓窗口与建仓期取交集，调仓收盘后的新开仓只留给手动。
    const inWindow = pricing.msToCutoff <= rule.entryLeadMinutes * 60_000
      && pricing.msToCutoff >= rule.entryStopBeforeMinutes * 60_000
      && (!event.rebalancePlan || planPhase(event.rebalancePlan, at).phase === 'entry');
    const problem = !inWindow ? '已超出开仓窗口'
      : !pricing.executable ? pricing.blockReasons.join('；')
      : needsEntryReview(event, rule) ? '事件条件已变化，请核对并重新保存自动规则'
      : !(funding <= rule.maxNegFundingBp) ? `做空腿负资金费 ${funding.toFixed(1)} bp 超出上限 ${rule.maxNegFundingBp} bp 或不可用`
      : !(pricing.netYieldLeg1Bp >= rule.minNetYieldBp) ? '净收益未达到开仓门槛'
      : null;
    return { pricing, problem, inWindow };
  }

  async function buildPreview(params: {
    action: 'open' | 'close';
    autoOpen?: ExDivAutoRule;
    eventId?: string;
    positionId?: string;
    notionalLeg1Usd?: number;
    mode?: 'shadow' | 'live';
    signal: AbortSignal;
  }): Promise<CheckedPreview> {
    recoverInFlight(false);
    prunePreviews();
    const settings = store.getSettings();
    let event: ExDivEvent | null = null;
    let position: ExDivPosition | null = null;
    let mode: 'shadow' | 'live' = params.mode ?? (settings.mode === 'live' ? 'live' : 'shadow');
    let notionalLeg1Usd: number;

    if (params.action === 'close') {
      if (!params.positionId) throw new ContractError(400, 'missing_position', '缺少待平仓持仓编号');
      position = store.getPosition(params.positionId);
      if (!position) throw new ContractError(404, 'position_not_found', '找不到对应持仓');
      if (position.status !== 'open') throw new ContractError(409, 'position_not_open', `当前持仓状态为 ${position.status}，不能发起普通平仓`);
      event = store.getEvent(position.eventId);
      if (!event) throw new ContractError(404, 'event_not_found', '找不到持仓对应的除息事件');
      event = exitEvent(event, position);
      mode = position.mode;
      notionalLeg1Usd = position.notionalLeg1Usd;
    } else {
      if (!params.eventId) throw new ContractError(400, 'missing_event', '缺少除息事件编号');
      event = store.getEvent(params.eventId);
      if (!event) throw new ContractError(404, 'event_not_found', '找不到对应的除息事件');
      checkOpenWindow(event, now());
      notionalLeg1Usd = Number(params.notionalLeg1Usd ?? settings.defaultNotionalUsd);
      if (!Number.isFinite(notionalLeg1Usd) || notionalLeg1Usd < 10 || notionalLeg1Usd > settings.maxSingleNotionalUsd) {
        throw new ContractError(400, 'invalid_notional', `Leg 1 名义金额须在 10–${settings.maxSingleNotionalUsd} USD 之间`);
      }
    }

    const accountKeys = await checkLivePrerequisites(event, mode, params.action, params.signal);

    const quote = await feed.fetchEventQuote(event, params.signal);
    const pricing = computeEventPricing(event, quote, {
      nowMs: now(),
      notionalLeg1Usd,
      binanceTakerFeeBp: settings.binanceTakerFeeBp,
      hlTakerFeeBp: settings.hlTakerFeeBp,
      maxQuoteAgeMs: settings.maxQuoteAgeMs,
      exitHoldMinutes: params.autoOpen?.exitAfterCutoffMinutes ?? settings.defaultExitHoldMinutes,
    });
    if (!quote.leg1 || !quote.leg2) {
      throw new ContractError(503, 'quote_unavailable', quote.error ?? '双腿盘口行情暂不可用');
    }
    if (quote.leg1.symbol !== event.leg1.symbol || quote.leg1.venue !== event.leg1.venue
      || quote.leg2.symbol !== event.leg2.symbol || quote.leg2.venue !== event.leg2.venue) {
      throw new ContractError(409, 'quote_mismatch', '双腿盘口与本次委托的交易合约不符，请重新预览');
    }

    if (params.action === 'open' && !pricing.executable) {
      throw new ContractError(409, 'entry_blocked', pricing.blockReasons.join('；'));
    }

    const leg1Side: ExDivSide = params.action === 'open' ? event.leg1.openSide : (event.leg1.openSide === 'long' ? 'short' : 'long');
    const leg2Side: ExDivSide = params.action === 'open' ? event.leg2.openSide : (event.leg2.openSide === 'long' ? 'short' : 'long');
    const leg1Ref = leg1Side === 'long' ? quote.leg1.ask : quote.leg1.bid;
    const leg2Ref = leg2Side === 'long' ? quote.leg2.ask : quote.leg2.bid;
    const leg1Prot = protectivePrice(quote.leg1.bid, quote.leg1.ask, leg1Side, settings.maxSlippageBp);
    const leg2Prot = protectivePrice(quote.leg2.bid, quote.leg2.ask, leg2Side, settings.maxSlippageBp);

    const leg1Qty = params.action === 'close' && position
      ? position.leg1Qty
      : event.leg1.venue === 'hyperliquid-xyz'
        ? formatHlSize(notionalLeg1Usd / leg1Ref, quote.leg1.szDecimals ?? 2)
        : floorStep(notionalLeg1Usd / leg1Ref, quote.leg1.stepSize);

    // 带调仓计划的事件：对冲数量 = |L| × 首腿数量 × 首腿收盘价 ÷ 对冲腿收盘价，与现价无关。
    let hedgeBase: ExDivHedgeBase | undefined;
    if (params.action === 'open' && event.path === 'A' && event.rebalancePlan) {
      const base = planEntryBase(event.rebalancePlan, now());
      if (!base) {
        throw new ContractError(409, 'entry_blocked', planOpenBlock(event.rebalancePlan, now()) ?? '调仓计划当前不接受开仓');
      }
      hedgeBase = { ...base, entryTheoPrice: planTheoPrice(base, quote.leg2.indexPrice ?? quote.leg2.mid) };
    }

    const targetLeg2Notional = notionalLeg1Usd * event.leg2.notionalRatio;
    const leg2Qty = params.action === 'close' && position
      ? position.leg2Qty
      : hedgeBase
        ? floorToStep(hedgeTargetQty(leg1Qty, hedgeBase), quote.leg2.stepSize ?? '0.01')
        : floorStep(targetLeg2Notional / leg2Ref, quote.leg2.stepSize);

    if (Number(leg1Qty) <= 0 || Number(leg2Qty) <= 0) {
      throw new ContractError(400, 'qty_too_small', '按交易所数量步长取整后委托数量为 0，请增大名义金额');
    }
    const leg1ActualNotional = Number(leg1Qty) * leg1Ref;
    const leg2ActualNotional = Number(leg2Qty) * leg2Ref;
    if (hedgeBase) {
      // 收盘价录错或过期时，按收盘价换算的对冲名义会明显偏离「倍数 × 首腿名义」；偏离一倍以上不放行。
      const ratio = leg2ActualNotional / (Math.abs(hedgeBase.leverage) * leg1ActualNotional);
      if (!(ratio >= 0.5 && ratio <= 2)) {
        throw new ContractError(409, 'plan_ratio_implausible', '按收盘价换算的对冲名义与现价下的倍数配比相差过大，请核对调仓计划的收盘价');
      }
    }
    if (params.action === 'open') {
      if (quote.leg1.minNotional && leg1ActualNotional < quote.leg1.minNotional) {
        throw new ContractError(400, 'below_min_notional', `${event.leg1.symbol} 低于最小名义金额 $${quote.leg1.minNotional}`);
      }
      if (quote.leg2.minNotional && leg2ActualNotional < quote.leg2.minNotional) {
        throw new ContractError(400, 'below_min_notional', `${event.leg2.symbol} 低于最小名义金额 $${quote.leg2.minNotional}`);
      }
    }

    const leg1Limit = event.leg1.venue === 'hyperliquid-xyz'
      ? formatHlPrice(leg1Prot, quote.leg1.szDecimals ?? 2, leg1Side)
      : roundTick(leg1Prot, quote.leg1.tickSize, leg1Side);
    const leg2Limit = roundTick(leg2Prot, quote.leg2.tickSize, leg2Side);

    const createdAt = now();
    const preview: ExDivPreview = {
      previewId: `prv-${randomUUID().slice(0, 12)}`,
      eventId: event.id,
      action: params.action,
      mode,
      positionId: position?.id ?? null,
      notionalLeg1Usd: Math.round(leg1ActualNotional * 100) / 100,
      leg1: {
        venue: event.leg1.venue,
        symbol: event.leg1.symbol,
        side: leg1Side,
        quantity: leg1Qty,
        limitPrice: leg1Limit,
        referencePrice: leg1Ref,
        notionalUsd: Math.round(leg1ActualNotional * 100) / 100,
      },
      leg2: {
        venue: event.leg2.venue,
        symbol: event.leg2.symbol,
        side: leg2Side,
        quantity: leg2Qty,
        limitPrice: leg2Limit,
        referencePrice: leg2Ref,
        notionalUsd: Math.round(leg2ActualNotional * 100) / 100,
      },
      pricing,
      exemptionWarning: event.exemptionStatus === 'unverified'
        ? `注意：${event.leg1.symbol} / ${event.leg2.symbol} 不在当前 Binance 豁免名单中，实盘下单前请先人工确认是否会被扣收特殊分红资金费。`
        : null,
      requiresUnverifiedConfirm: params.action === 'open' && mode === 'live' && event.exemptionStatus === 'unverified',
      estimatedDividendWarning: event.path !== 'C' && event.dividendHighUsd !== undefined
        ? `注意：${event.leg1.symbol} 的每股金额为推算（保守 $${event.leg1.dividendUsd}，高情景 $${event.dividendHighUsd}），发行方尚未公告，实际金额可能更低。`
        : null,
      requiresEstimatedConfirm: params.action === 'open' && mode === 'live' && event.path !== 'C' && event.dividendHighUsd !== undefined,
      hedgeBase: hedgeBase ?? null,
      crossSettlementWarning: event.path === 'C'
        ? '路径 C 为跨所套利：Hyperliquid xyz 保证金为 USDC（独立于主盘），Binance 为 USDT；大幅单边行情下存在跨所保证金割裂与基差扩大风险。'
        : null,
      createdAt,
      expiresAt: createdAt + PREVIEW_TTL_MS,
    };
    const { stepSize, tickSize, bid, ask } = quote.leg2;
    return {
      preview, event, accounts: accountKeys, positionHash: position ? hashPayload(position) : null,
      settingsRevision: settings.revision, ...(params.autoOpen ? { autoQuote: quote } : {}),
      leg2Quote: { stepSize, tickSize, bid, ask },
      ...(hedgeBase ? { hedgeBase } : {}),
    };
  }

  async function submitOneLeg(params: {
    venue: ExDivVenue;
    symbol: string;
    side: ExDivSide;
    quantity: string;
    limitPrice: string;
    reduceOnly: boolean;
    clientOrderId: string;
    signal: AbortSignal;
    opening?: OpeningCheck;
  }): Promise<LegFillOutcome> {
    // 只有新开仓首腿受截止限制。首腿已有成交时仍须继续核单并对冲。
    const cutoffRejection = (): LegFillOutcome | null => {
      if (!params.opening) return null;
      const { event, rule } = params.opening;
      const current = store.getEvent(event.id);
      const reject = (error: string): LegFillOutcome => ({
        status: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error,
      });
      if (store.getSettings().revision !== params.opening.settingsRevision) return reject('首腿发送前开仓设置已变化');
      if (!current || autoEntryTerms(current) !== autoEntryTerms(event) || current.exemptionStatus !== event.exemptionStatus) {
        return reject('首腿发送前除息条件或豁免已变化');
      }
      const at = now();
      const reason = openBlockReason(current, at);
      if (reason) return reject(reason);
      if (hedgeBaseKey(params.opening.hedgeBase) !== currentHedgeBaseKey(current, at)) {
        return reject('首腿发送前调仓计划的收盘价或阶段已变化');
      }
      if (rule) {
        const active = store.getAutoRuleByEvent(event.id);
        if (!current.enabled || !active?.enabled || active.id !== rule.id || active.updatedAt !== rule.updatedAt
          || at > current.cutoffUtcMs - rule.entryStopBeforeMinutes * 60_000) {
          return reject('首腿发送前自动规则或建仓窗口已变化');
        }
      }
      return null;
    };
    if (params.venue === 'binance') {
      const resolved = resolveBn();
      if (!resolved) {
        return { status: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'Binance 账户凭据不可用' };
      }
      if (resolved.key !== store.getAccountKey('binance')) throw accountMismatch();
      const rejected = cutoffRejection();
      if (rejected) return rejected;
      return await binance.placeIoc({
        binding: resolved.binding,
        credentials: resolved.credentials,
        symbol: params.symbol,
        side: params.side,
        quantity: params.quantity,
        limitPrice: params.limitPrice,
        reduceOnly: params.reduceOnly,
        clientOrderId: params.clientOrderId,
        signal: params.signal,
      });
    }
    const asset = await feed.resolveHlXyzAsset(params.symbol, params.signal);
    const hlKey = resolveXyz();
    if (!hlKey) {
      return { status: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'Hyperliquid xyz 凭据不可用或已过期' };
    }
    if (hlKey.key !== store.getAccountKey('hyperliquid-xyz')) throw accountMismatch();
    const rejected = cutoffRejection();
    if (rejected) return rejected;
    const res = await hlClient.placeIocOrder({
      key: hlKey.credentials,
      assetId: asset.assetId,
      szDecimals: asset.szDecimals,
      coin: params.symbol,
      side: params.side,
      price: Number(params.limitPrice),
      size: Number(params.quantity),
      reduceOnly: params.reduceOnly,
      cloid: params.clientOrderId,
      entryDeadline: params.opening ? binanceDividendWindow(params.opening.event)?.entryDeadline : undefined,
      signal: params.signal,
    });
    return {
      status: res.outcome,
      filledQty: res.filledQty,
      avgPrice: res.avgPrice,
      remoteOrderId: res.remoteOrderId,
      error: res.error,
    };
  }

  function applyReport(leg: ExDivJobLeg, report: LegFillOutcome): ExDivJobLeg['status'] {
    // 查无、异常数量和换号均不能抹掉先前可归属的成交，也不能据此确认零成交。
    const orderConflict = leg.remoteOrderId && report.remoteOrderId && leg.remoteOrderId !== report.remoteOrderId;
    const filled = units(report.filledQty);
    const requested = units(leg.requestedQty);
    if (orderConflict || filled < units(leg.filledQty) || filled > requested) {
      leg.status = 'uncertain';
      leg.error = '委托编号或累计成交量与已知回报冲突，请核对原单';
    } else {
      const invalid = (report.status === 'filled' && filled !== requested)
        || (report.status === 'partial' && filled <= 0n)
        || ((report.status === 'rejected' || report.status === 'canceled') && filled !== 0n);
      leg.status = invalid ? 'uncertain' : report.status;
      leg.filledQty = report.filledQty;
      leg.avgPrice = report.avgPrice ?? leg.avgPrice;
      leg.remoteOrderId = report.remoteOrderId ?? leg.remoteOrderId;
      leg.error = invalid ? '委托状态与累计成交量不符，请核对原单' : report.error;
    }
    leg.updatedAt = now();
    store.upsertJobLeg(leg);
    return leg.status;
  }

  /** `sendSignal` 只管这一笔发不发；发出后的核单另起时限，调用方取消或前面阶段耗时都不会让结果停在「不确定」。 */
  async function sendLeg(leg: ExDivJobLeg, job: ExDivJob, sendSignal: AbortSignal, opening?: OpeningCheck): Promise<void> {
    leg.status = 'submitted';
    leg.updatedAt = now();
    store.upsertJobLeg(leg);
    const result = await submitOneLeg({ ...leg, quantity: leg.requestedQty, signal: sendSignal, opening });
    if (applyReport(leg, result) === 'uncertain') {
      applyReport(leg, await queryLegStatus(leg, job.createdAt, AbortSignal.timeout(settleTimeoutMs)));
    }
  }

  // 进行中的双腿执行；停机时先等它们收敛再关库。
  const executing = new Set<Promise<unknown>>();
  function trackExecution<T>(run: Promise<T>): Promise<T> {
    const tracked = run.then(() => undefined, () => undefined);
    executing.add(tracked);
    void tracked.then(() => { executing.delete(tracked); });
    return run;
  }
  function executePreview(params: Parameters<typeof runPreview>[0]): ReturnType<typeof runPreview> {
    return trackExecution(runPreview(params));
  }

  async function runPreview(params: {
    checked: CheckedPreview;
    requestId: string;
    subject: string;
    autoRule?: ExDivAutoRule;
    confirmUnverifiedExemption: boolean;
    confirmEstimatedDividend?: boolean;
    payloadHash?: string | null;
    signal: AbortSignal;
  }): Promise<{ job: ExDivJob; position: ExDivPosition | null }> {
    const { checked, requestId, subject, autoRule, confirmUnverifiedExemption, signal } = params;
    const { preview, event } = checked;
    const pHash = params.payloadHash ?? null;
    const operation = preview.action;
    const replayed = idempotentReplay(requestId, subject, operation, pHash ?? undefined);
    if (replayed) return replayed as { job: ExDivJob; position: ExDivPosition | null };

    await checkLivePrerequisites(event, preview.mode, operation, signal);


    const createdAt = now();
    const jobId = `exj-${randomUUID().slice(0, 12)}`;
    const leg1ClientId = preview.leg1.venue === 'hyperliquid-xyz'
      ? generateHlCloid()
      : makeBinanceClientOrderId(jobId, 1, 1);
    const leg2ClientId = makeBinanceClientOrderId(jobId, 2, 1);

    const leg1: ExDivJobLeg = {
      id: `${jobId}-1`,
      jobId,
      legIndex: 1,
      venue: preview.leg1.venue,
      symbol: preview.leg1.symbol,
      side: preview.leg1.side,
      reduceOnly: preview.action === 'close',
      clientOrderId: leg1ClientId,
      remoteOrderId: null,
      requestedQty: preview.leg1.quantity,
      filledQty: '0',
      limitPrice: preview.leg1.limitPrice,
      avgPrice: null,
      feeUsd: null,
      status: 'pending',
      error: null,
      updatedAt: createdAt,
    };
    const leg2: ExDivJobLeg = {
      id: `${jobId}-2`,
      jobId,
      legIndex: 2,
      venue: preview.leg2.venue,
      symbol: preview.leg2.symbol,
      side: preview.leg2.side,
      reduceOnly: preview.action === 'close',
      clientOrderId: leg2ClientId,
      remoteOrderId: null,
      requestedQty: preview.leg2.quantity,
      filledQty: '0',
      limitPrice: preview.leg2.limitPrice,
      avgPrice: null,
      feeUsd: null,
      status: 'pending',
      error: null,
      updatedAt: createdAt,
    };

    // 远端检查后，在同一写事务内核对未决风险、账户、持仓版本及额度，并锁定原请求号。
    const { job, existingPos } = store.transaction(() => {
      if (store.getTradeRequestAnySubject(requestId)) {
        throw new ContractError(409, 'request_reused', '该请求编号已被其他操作占用，请刷新后重试');
      }
      const current = store.getEvent(event.id);
      if (!current) throw new ContractError(404, 'event_not_found', '除息事件不存在');
      const settings = store.getSettings();
      if (now() >= preview.expiresAt) throw new ContractError(409, 'preview_expired', '预览已过期，请重新预览');
      if (operation === 'open') {
        if (tradingTerms(current) !== tradingTerms(event) || current.updatedAt !== event.updatedAt) {
          throw new ContractError(409, 'event_changed', '除息事件已修改，请重新预览');
        }
        checkOpenWindow(current, now());
        if (store.listActivePositions().some(p => p.mode === preview.mode && p.eventId === event.id
          && tradingTerms(exitEvent(current, p)) !== tradingTerms(current))) {
          throw new ContractError(409, 'event_changed', '该事件与历史持仓的交易腿不一致，请先核实原持仓');
        }
        if (preview.mode === 'live' && (preview.requiresUnverifiedConfirm || current.exemptionStatus === 'unverified')
          && !confirmUnverifiedExemption) {
          throw new ContractError(400, 'unverified_exemption_required', '该标的不在当前 Binance 豁免名单中，请勾选确认后再提交实盘委托');
        }
        if (preview.mode === 'live' && current.path !== 'C' && current.dividendHighUsd !== undefined
          && params.confirmEstimatedDividend !== true) {
          throw new ContractError(400, 'estimated_dividend_confirm_required', '该事件的金额为推算、未经发行方公告，请勾选「金额未经发行方公告」确认后再提交实盘委托');
        }
        if (hedgeBaseKey(checked.hedgeBase) !== currentHedgeBaseKey(current, now())) {
          throw new ContractError(409, 'plan_changed', '调仓计划的收盘价或阶段已变化，请重新预览');
        }
      }
      if (operation === 'open' && settings.revision !== checked.settingsRevision) {
        throw new ContractError(409, 'settings_changed', '开仓设置已变更，请重新预览');
      }
      checkUnsettled(event, preview.mode);
      const keys = liveAccountKeys(event, preview.mode);
      if (hashPayload(keys) !== hashPayload(checked.accounts)) throw accountMismatch();
      for (const venue of Object.keys(keys) as ExDivVenue[]) {
        if (store.getAccountKey(venue) !== keys[venue]) store.saveAccountKey(venue, keys[venue]!);
      }

      const existingPos = preview.positionId ? store.getPosition(preview.positionId) : null;
      if (operation === 'close') {
        if (!existingPos || existingPos.status !== 'open') {
          throw new ContractError(409, 'position_not_open', '该持仓已不在可平仓状态');
        }
        if (hashPayload(existingPos) !== checked.positionHash) {
          throw new ContractError(409, 'position_changed', '持仓版本、交易身份或剩余数量已变更，请重新预览');
        }
        existingPos.revision = (existingPos.revision ?? 0) + 1;
      }
      if (autoRule) {
        const active = store.getAutoRuleByEvent(event.id);
        if (!current.enabled || !active?.enabled || active.id !== autoRule.id || active.updatedAt !== autoRule.updatedAt
          || active.mode !== preview.mode || settings.mode === 'monitor') {
          throw new ContractError(409, 'rule_changed', '自动规则已变更或停用，本次不发单');
        }
        if (operation === 'open') {
          const entry = autoEntryCheck(current, checked.autoQuote ?? null, active, settings, now(), preview.notionalLeg1Usd);
          if (entry.problem !== null) throw new ContractError(409, 'entry_changed', `暂缓开仓：${entry.problem}`);
          preview.pricing = entry.pricing;
          const used = store.listActivePositions().filter(p => p.eventId === event.id && p.mode === preview.mode)
            .reduce((sum, p) => sum + p.notionalLeg1Usd, 0);
          if (Math.round((used + preview.notionalLeg1Usd) * 100) > Math.round(active.maxTotalNotionalUsd * 100)) {
            throw new ContractError(409, 'target_exceeded', '自动规则剩余额度不足，本次不发单');
          }
        }
      }
      // 远端查询让出过执行权，本地互斥检查与写入意图之间不得再异步等待。
      if (preview.mode === 'live' && settings.binanceSource === 'oil') checkSharedBinance(event);
      const job: ExDivJob = {
        id: jobId, requestId, eventId: event.id, positionId: existingPos?.id ?? null,
        action: operation, mode: preview.mode, source: autoRule ? 'auto' : 'manual', status: 'running',
        notionalLeg1Usd: preview.notionalLeg1Usd, message: null, legs: [leg1, leg2], createdAt, updatedAt: createdAt,
        ...(existingPos ? { closeStart: { leg1Qty: existingPos.leg1Qty, leg2Qty: existingPos.leg2Qty } } : {}),
        ...(operation === 'open' && checked.hedgeBase ? { hedgeBase: checked.hedgeBase } : {}),
      };
      store.upsertJob(job);
      const closing = existingPos ? { ...existingPos, status: 'closing' as const, updatedAt: createdAt } : null;
      if (closing) store.upsertPosition(closing);
      recordAccepted(requestId, subject, operation, 'job', job.id, { job, position: closing }, pHash);
      return { job, existingPos };
    });

    try {
      // === Shadow 模式：零网络、本地按盘口模拟成交 ===
      if (preview.mode === 'shadow') {
        const t = now();
        leg1.status = 'filled';
        leg1.filledQty = leg1.requestedQty;
        leg1.avgPrice = String(preview.leg1.referencePrice);
        leg1.updatedAt = t;
        leg2.status = 'filled';
        leg2.filledQty = leg2.requestedQty;
        leg2.avgPrice = String(preview.leg2.referencePrice);
        leg2.updatedAt = t;
        job.status = 'completed';
        job.message = `模拟盘${preview.action === 'open' ? '双腿建仓' : '双腿平仓'}完成`;
        job.updatedAt = t;

        let position: ExDivPosition;
        if (preview.action === 'open') {
          position = {
            id: `exp-${randomUUID().slice(0, 12)}`,
            eventId: event.id,
            eventName: event.name,
            path: event.path,
            mode: 'shadow',
            shadowDividend: preview.pricing.binanceWindow && event.binanceDividendUsd !== undefined
              ? { settlement: preview.pricing.binanceWindow.settlement, usd: event.binanceDividendUsd } : undefined,
            status: 'open',
            leg1Venue: preview.leg1.venue,
            leg1Symbol: preview.leg1.symbol,
            leg1Side: preview.leg1.side,
            leg1Qty: leg1.filledQty,
            leg1EntryPrice: preview.leg1.referencePrice,
            leg1ClosePrice: null,
            leg2Venue: preview.leg2.venue,
            leg2Symbol: preview.leg2.symbol,
            leg2Side: preview.leg2.side,
            leg2Qty: leg2.filledQty,
            leg2EntryPrice: preview.leg2.referencePrice,
            leg2ClosePrice: null,
            notionalLeg1Usd: preview.notionalLeg1Usd,
            estimatedPnlUsd: preview.pricing.expectedPnlUsd,
            realizedPnlUsd: null,
            attentionReason: null,
            ...(checked.hedgeBase ? { hedgePlan: openHedgePlan(checked.hedgeBase, leg1.filledQty) } : {}),
            openedAt: t,
            closedAt: null,
            updatedAt: t,
          };
          job.positionId = position.id;
        } else {
          const p = existingPos!;
          const leg1Sign = p.leg1Side === 'long' ? 1 : -1;
          const leg2Sign = p.leg2Side === 'long' ? 1 : -1;
          const leg1Pnl = leg1Sign * (preview.leg1.referencePrice - p.leg1EntryPrice) * Number(p.leg1Qty);
          const leg2Pnl = leg2Sign * (preview.leg2.referencePrice - p.leg2EntryPrice) * Number(p.leg2Qty);
          const d = p.shadowDividend;
          const divCash = p.path === 'C' && d && p.openedAt < d.settlement && t >= d.settlement
            ? d.usd * Number(p.leg2Qty) : 0;
          const realized = Math.round((leg1Pnl + leg2Pnl + divCash + (p.rebalanceRealizedUsd ?? 0)) * 100) / 100;
          position = {
            ...p,
            status: 'closed',
            leg1ClosePrice: preview.leg1.referencePrice,
            leg2ClosePrice: preview.leg2.referencePrice,
            realizedPnlUsd: realized,
            closedAt: t,
            updatedAt: t,
          };
        }
        finishJob(job, position);
        return { job, position };
      }

      // === Live 模式：严格先 Leg 1 → 核实成交 → 按实际成交比例发 Leg 2 ===
      // 首腿发送前被取消是干净的「未发送」；一旦发出，核单与对冲腿改用各自的时限，不再跟随调用方的信号。
      await sendLeg(leg1, job, signal, operation === 'open'
        ? { event, rule: autoRule, settingsRevision: checked.settingsRevision, hedgeBase: checked.hedgeBase } : undefined);
      const filled1 = Number(leg1.filledQty);

      // Leg 1 确认零成交（rejected / canceled）：未形成敞口，安全失败退出
      if ((leg1.status === 'rejected' || leg1.status === 'canceled') && !(filled1 > 0)) {
        const t = now();
        job.status = 'failed';
        job.message = `首腿 ${leg1.symbol} 未成交（${leg1.error ?? leg1.status}），未发送对冲腿，无裸露敞口`;
        job.updatedAt = t;
        const position = existingPos ? { ...existingPos, status: 'open' as const, updatedAt: t } : null;
        finishJob(job, position);
        return { job, position };
      }

      // Leg 1 状态仍不确定：绝不盲目重发或对冲，转人工核对并保留 L205 锁
      if (leg1.status === 'uncertain') {
        const t = now();
        const reason = `首腿 ${leg1.symbol} 委托状态不确定（${leg1.error ?? '网络超时'}），已停止发送对冲腿并锁定合约，请核对交易所成交后在页面执行「核单」或「解除异常」`;
        const pos = attentionPosition(job, event, existingPos, preview, leg1, leg2, reason, t);
        job.status = 'attention';
        job.positionId = pos.id;
        job.message = reason;
        job.updatedAt = t;
        finishJob(job, pos);
        notify('exdiv-arb-fault', `【除息套利需人工核对】${event.name}（${preview.action === 'open' ? '开仓' : '平仓'}）：${reason}`);
        return { job, position: pos };
      }

      // Leg 1 已成交（全成或部分成交）：按实际成交比例计算 Leg 2 数量！
      const leg1FillPrice = Number(leg1.avgPrice ?? preview.leg1.referencePrice);
      // 平仓使用这次预览的合约步长，按本仓精确剩余量向下取整。事件缓存可能已被刷新。
      const { stepSize, tickSize, bid, ask } = checked.leg2Quote;
      const adjustedLeg2Qty = existingPos
        ? floorToStep(fromUnits(units(existingPos.leg2Qty) * units(leg1.filledQty) / units(existingPos.leg1Qty)), stepSize ?? '0.01')
        : checked.hedgeBase
          // 带调仓计划的开仓：按首腿实际成交量与收盘价配比，不随成交价和现价变化。
          ? floorToStep(hedgeTargetQty(leg1.filledQty, checked.hedgeBase), stepSize ?? '0.01')
          : floorStep((filled1 * leg1FillPrice * event.leg2.notionalRatio) / preview.leg2.referencePrice, stepSize);

      if (!(Number(adjustedLeg2Qty) > 0)) {
        const t = now();
        const reason = `首腿 ${leg1.symbol} 已成交 ${leg1.filledQty}，但按比例换算对冲腿 ${leg2.symbol} 数量低于最小步长，已转人工处理`;
        const pos = attentionPosition(job, event, existingPos, preview, leg1, leg2, reason, t);
        job.status = 'attention';
        job.positionId = pos.id;
        job.message = reason;
        job.updatedAt = t;
        finishJob(job, pos);
        notify('exdiv-arb-fault', `【除息套利对冲数量过小】${event.name}：${reason}`);
        return { job, position: pos };
      }

      leg2.requestedQty = adjustedLeg2Qty;
      let activeLeg2: ExDivJobLeg = leg2;
      const settings = store.getSettings();
      // 对冲腿的时限从首腿确认成交后起算，首腿下单与核单再慢也不占用它。
      const hedgeSignal = AbortSignal.timeout(settleTimeoutMs);

      for (let attempt = 1; attempt <= LEG2_MAX_ATTEMPTS; attempt++) {
        if (attempt > 1) {
          // 仅对明确 rejected 或带 remoteOrderId 的明确 IOC canceled（证明零成交）重试，且保留上一笔 attempt 的原始记录不覆盖（BP0-3/L084/L095）
          const widened = protectivePrice(
            bid,
            ask,
            leg2.side,
            Math.min(300, Math.max(settings.maxSlippageBp, settings.maxSlippageBp * 1.5)),
          );
          const retryLeg: ExDivJobLeg = {
            ...leg2,
            id: `${jobId}-2-a${attempt}`,
            clientOrderId: makeBinanceClientOrderId(jobId, 2, attempt),
            remoteOrderId: null,
            filledQty: '0',
            avgPrice: null,
            limitPrice: roundTick(widened, tickSize, leg2.side),
            status: 'submitted',
            error: null,
            updatedAt: now(),
          };
          job.legs.push(retryLeg);
          activeLeg2 = retryLeg;
        }

        await sendLeg(activeLeg2, job, hedgeSignal);
        const canSafeRetry = activeLeg2.status === 'rejected'
          || (activeLeg2.status === 'canceled' && activeLeg2.remoteOrderId !== null && Number(activeLeg2.filledQty) === 0);
        if (!canSafeRetry) {
          break;
        }
      }

      const filled2 = Number(activeLeg2.filledQty);
      const t = now();

      // 检查 Leg 2 是否完整对冲
      if (activeLeg2.status !== 'filled' || !(filled2 > 0) || leg1.status === 'partial') {
        const partialOk = filled2 > 0 && activeLeg2.status === 'filled' && leg1.status === 'partial';
        if (!partialOk) {
          const reason = `首腿 ${leg1.symbol} 已成交 ${leg1.filledQty}（均价 ${leg1.avgPrice ?? preview.leg1.referencePrice}），但对冲腿 ${activeLeg2.symbol} 状态为 ${activeLeg2.status}（成交 ${activeLeg2.filledQty}/${activeLeg2.requestedQty}，${activeLeg2.error ?? '需核对'}），已转人工并保持合约锁定`;
          const pos = attentionPosition(job, event, existingPos, preview, leg1, activeLeg2, reason, t);
          job.status = 'attention';
          job.positionId = pos.id;
          job.message = reason;
          job.updatedAt = t;
          finishJob(job, pos);
          notify('exdiv-arb-fault', `【除息套利对冲异常需人工介入】${event.name}：${reason}`);
          return { job, position: pos };
        }
      }

      // 两腿均按比例成交完成
      const leg2FillPrice = Number(activeLeg2.avgPrice ?? preview.leg2.referencePrice);
      let position: ExDivPosition;
      let completionLabel = preview.action === 'open' ? '双腿建仓完成' : '双腿平仓完成';
      if (preview.action === 'open') {
        position = {
          id: `exp-${randomUUID().slice(0, 12)}`,
          eventId: event.id,
          eventName: event.name,
          path: event.path,
          mode: 'live',
          status: 'open',
          leg1Venue: leg1.venue,
          leg1Symbol: leg1.symbol,
          leg1Side: leg1.side,
          leg1Qty: leg1.filledQty,
          leg1EntryPrice: leg1FillPrice,
          leg1ClosePrice: null,
          leg2Venue: activeLeg2.venue,
          leg2Symbol: activeLeg2.symbol,
          leg2Side: activeLeg2.side,
          leg2Qty: activeLeg2.filledQty,
          leg2EntryPrice: leg2FillPrice,
          leg2ClosePrice: null,
          notionalLeg1Usd: Math.round(filled1 * leg1FillPrice * 100) / 100,
          estimatedPnlUsd: preview.pricing.expectedPnlUsd,
          realizedPnlUsd: null,
          attentionReason: null,
          ...(checked.hedgeBase ? { hedgePlan: openHedgePlan(checked.hedgeBase, leg1.filledQty) } : {}),
          openedAt: t,
          closedAt: null,
          updatedAt: t,
        };
        job.positionId = position.id;
      } else {
        const p = existingPos!;
        const leg1Sign = p.leg1Side === 'long' ? 1 : -1;
        const leg2Sign = p.leg2Side === 'long' ? 1 : -1;
        const partRealized = Math.round((
          leg1Sign * (leg1FillPrice - p.leg1EntryPrice) * filled1
          + leg2Sign * (leg2FillPrice - p.leg2EntryPrice) * filled2
        ) * 100) / 100;
        const rem1Text = sub(p.leg1Qty, leg1.filledQty);
        const rem2Text = sub(p.leg2Qty, activeLeg2.filledQty);
        const leg1Zero = rem1Text === '0';
        const leg2Zero = rem2Text === '0';
        const fullyClosed = leg1Zero && leg2Zero;
        if (fullyClosed) {
          position = {
            ...p,
            status: 'closed',
            leg1ClosePrice: leg1FillPrice,
            leg2ClosePrice: leg2FillPrice,
            // 整仓平完时把调仓减仓累计的已实现盈亏并入结算。
            realizedPnlUsd: Math.round(((p.realizedPnlUsd ?? 0) + partRealized + (p.rebalanceRealizedUsd ?? 0)) * 100) / 100,
            closedAt: t,
            updatedAt: t,
          };
        } else if (leg1Zero !== leg2Zero) {
          // 单腿已清零而另一腿残留零头（避免回落 open 后因 previewClose 拒零而死锁），转人工核对并保留 L205 锁
          const reason = `部分平仓后单腿已清零而另一腿仍有残余敞口（剩余 ${leg1.symbol} ${rem1Text} / ${activeLeg2.symbol} ${rem2Text}），已转人工核对并保持 L205 锁定`;
          position = {
            ...p,
            status: 'attention',
            leg1Qty: rem1Text,
            leg2Qty: rem2Text,
            notionalLeg1Usd: Math.round(Number(rem1Text) * p.leg1EntryPrice * 100) / 100,
            realizedPnlUsd: Math.round(((p.realizedPnlUsd ?? 0) + partRealized) * 100) / 100,
            attentionReason: reason,
            updatedAt: t,
          };
          job.status = 'attention';
          job.message = reason;
          job.updatedAt = t;
          finishJob(job, position);
          notify('exdiv-arb-fault', `【除息套利平仓残余敞口需人工核对】${event.name}：${reason}`);
          return { job, position };
        } else {
          // BP0-5: 双腿均有剩余时严禁标 closed 或释放 L205 锁；扣减剩余数量保持 open 等待继续平仓
          completionLabel = `双腿部分平仓（剩余 ${leg1.symbol} ${rem1Text} / ${activeLeg2.symbol} ${rem2Text}，保持持仓与 L205 锁）`;
          position = {
            ...p,
            status: 'open',
            leg1Qty: rem1Text,
            leg2Qty: rem2Text,
            notionalLeg1Usd: Math.round(Number(rem1Text) * p.leg1EntryPrice * 100) / 100,
            realizedPnlUsd: Math.round(((p.realizedPnlUsd ?? 0) + partRealized) * 100) / 100,
            updatedAt: t,
          };
        }
      }
      job.status = 'completed';
      job.message = `实盘${completionLabel}：${leg1.symbol} ${leg1.filledQty}@${leg1FillPrice}，${activeLeg2.symbol} ${activeLeg2.filledQty}@${leg2FillPrice}`;
      job.updatedAt = t;
      finishJob(job, position);
      notify('exdiv-arb-progress', `【除息套利${preview.action === 'open' ? '建仓' : '平仓'}完成】${event.name}：${job.message}`);
      return { job, position };
    } catch (err) {
      interrupted.set(job.id, job);
      try {
        recoverInFlight(false);
      } catch (recoveryError) {
        // 持续故障时不重发。已提交的 running 意图保持占用，下一轮用原号和已知回报再收敛。
        log(`除息套利任务 ${job.id} 暂未恢复：${sanitizeErrorText(recoveryError)}`);
      }
      throw err;
    }
  }

  function attentionPosition(
    job: ExDivJob,
    event: ExDivEvent,
    existingPos: ExDivPosition | null,
    preview: ExDivPreview,
    leg1: ExDivJobLeg,
    leg2: ExDivJobLeg,
    reason: string,
    t: number,
  ): ExDivPosition {
    if (existingPos) {
      return { ...existingPos, ...remainingAfterClose(job, leg1, leg2), status: 'attention', attentionReason: reason, updatedAt: t };
    }
    return {
      id: `exp-${randomUUID().slice(0, 12)}`,
      eventId: event.id,
      eventName: event.name,
      path: event.path,
      mode: preview.mode,
      status: 'attention',
      leg1Venue: leg1.venue,
      leg1Symbol: leg1.symbol,
      leg1Side: leg1.side,
      leg1Qty: leg1.filledQty,
      leg1EntryPrice: Number(leg1.avgPrice ?? preview.leg1.referencePrice),
      leg1ClosePrice: null,
      leg2Venue: leg2.venue,
      leg2Symbol: leg2.symbol,
      leg2Side: leg2.side,
      leg2Qty: leg2.filledQty,
      leg2EntryPrice: Number(leg2.avgPrice ?? preview.leg2.referencePrice),
      leg2ClosePrice: null,
      notionalLeg1Usd: preview.notionalLeg1Usd,
      estimatedPnlUsd: preview.pricing.expectedPnlUsd,
      realizedPnlUsd: null,
      attentionReason: reason,
      ...(job.hedgeBase ? { hedgePlan: openHedgePlan(job.hedgeBase, leg1.filledQty) } : {}),
      openedAt: t,
      closedAt: null,
      updatedAt: t,
    };
  }

  async function queryLegStatus(leg: ExDivJobLeg, sinceMs: number, signal: AbortSignal): Promise<LegFillOutcome> {
    if (leg.venue === 'binance') {
      const resolved = resolveBn();
      if (!resolved) return { status: 'uncertain', filledQty: leg.filledQty, avgPrice: leg.avgPrice, remoteOrderId: leg.remoteOrderId, error: 'Binance 凭据不可用' };
      if (resolved.key !== store.getAccountKey('binance')) throw accountMismatch();
      return await binance.queryOrder({
        binding: resolved.binding,
        credentials: resolved.credentials,
        symbol: leg.symbol,
        side: leg.side,
        quantity: leg.requestedQty,
        limitPrice: leg.limitPrice,
        reduceOnly: leg.reduceOnly,
        clientOrderId: leg.clientOrderId,
        remoteOrderId: leg.remoteOrderId,
        signal,
      });
    }
    const hlKey = resolveXyz();
    if (!hlKey) return { status: 'uncertain', filledQty: leg.filledQty, avgPrice: leg.avgPrice, remoteOrderId: leg.remoteOrderId, error: 'Hyperliquid 凭据不可用' };
    if (hlKey.key !== store.getAccountKey('hyperliquid-xyz')) throw accountMismatch();
    const res = await hlClient.reconcileOrder({
      key: hlKey.credentials,
      coin: leg.symbol,
      cloid: leg.clientOrderId,
      sinceMs,
      requestedQty: leg.requestedQty,
      signal,
    });
    return {
      status: res.outcome,
      filledQty: res.filledQty,
      avgPrice: res.avgPrice,
      remoteOrderId: res.remoteOrderId,
      error: res.error,
    };
  }

  async function reconcilePosition(positionId: string, requestId: string, subject: string, signal: AbortSignal): Promise<ExDivPosition> {
    const pHash = hashPayload({ positionId });
    const replayed = idempotentReplay(requestId, subject, 'reconcile', pHash);
    if (replayed) return replayed as ExDivPosition;

    try {
      const pos = store.getPosition(positionId);
      if (!pos) throw new ContractError(404, 'position_not_found', '持仓不存在');
      if (pos.status !== 'attention') {
        throw new ContractError(409, 'not_attention', '当前持仓不处于待核对异常状态，无需查单核对');
      }
      if (busyPositions.has(positionId)) {
        throw new ContractError(409, 'position_busy', '该持仓正在核单或解除中，请稍候');
      }
      busyPositions.add(positionId);
      try {
        const relatedJob = store.findLatestJobForPosition(positionId);
        if (!relatedJob || (relatedJob.status !== 'attention' && relatedJob.status !== 'running' && relatedJob.status !== 'pending')) {
          recordAccepted(requestId, subject, 'reconcile', 'position', pos.id, pos, pHash);
          return pos;
        }

        // 调仓委托落库为 pending 即从未发出（sendLeg 先落 submitted 再发单）。仍按原订单号查一次，
        // 交易所没有给出可归属的成交时才按零成交核清，否则这类任务只能靠「解除异常」丢掉仍在场上的持仓。
        const neverSent = new Set(relatedJob.action === 'rebalance'
          ? relatedJob.legs.filter(leg => leg.status === 'pending' && units(leg.filledQty) === 0n).map(leg => leg.id) : []);
        for (const leg of relatedJob.legs) {
          if (leg.status === 'uncertain' || leg.status === 'submitted' || neverSent.has(leg.id)) {
            applyReport(leg, await queryLegStatus(leg, relatedJob.createdAt, signal));
          }
        }

        // L091: 异步查单返回后重新读取最新持仓状态，防止覆盖并发的人工解除
        const latestPos = store.getPosition(positionId);
        if (!latestPos || latestPos.status !== 'attention') {
          const out = latestPos ?? pos;
          recordAccepted(requestId, subject, 'reconcile', 'position', out.id, out, pHash);
          return out;
        }

        const t = now();
        const l1 = relatedJob.legs.find(l => l.legIndex === 1);
        const l2 = [...relatedJob.legs].reverse().find(l => l.legIndex === 2);
        if (relatedJob.action === 'rebalance') {
          // 单腿调仓任务：只核对冲腿这一笔，核清后按实际成交改 leg2Qty，不动首腿。
          const info = relatedJob.rebalance;
          const decrease = info?.direction === 'decrease';
          if (!l2 || !info || relatedJob.legs.length !== 1 || relatedJob.eventId !== latestPos.eventId
            || relatedJob.mode !== latestPos.mode || l2.venue !== latestPos.leg2Venue || l2.symbol !== latestPos.leg2Symbol
            || l2.reduceOnly !== decrease || (decrease ? l2.side === latestPos.leg2Side : l2.side !== latestPos.leg2Side)) {
            throw new ContractError(409, 'position_changed', '原任务与持仓归属不一致，请人工核对');
          }
          let rebalanced: ExDivPosition = { ...latestPos, updatedAt: t };
          const unsent = neverSent.has(l2.id) && units(l2.filledQty) === 0n && !l2.remoteOrderId
            && (l2.status === 'uncertain' || l2.status === 'pending');
          const terminal = unsent || l2.status === 'filled' || l2.status === 'partial' || l2.status === 'canceled' || l2.status === 'rejected';
          if (terminal) {
            const filled = units(l2.filledQty) > 0n;
            rebalanced = { ...applyRebalanceFill(rebalanced, info, l2), status: 'open', attentionReason: null };
            relatedJob.status = filled ? 'completed' : 'failed';
            relatedJob.message = filled
              ? `经查单核实调仓委托成交 ${l2.filledQty}，对冲腿数量已更新为 ${rebalanced.leg2Qty}`
              : unsent ? '调仓委托在发出前中断且交易所查无成交，持仓数量不变，可重新预览调仓'
                : '经查单核实调仓委托未成交，持仓数量不变，可重新预览调仓';
          } else {
            rebalanced.attentionReason = `最新查单结果：调仓委托 ${l2.symbol} 为 ${l2.status}（成交 ${l2.filledQty}/${l2.requestedQty}），核清前不能平仓；请核对交易所后再次「核单」`;
          }
          relatedJob.updatedAt = t;
          store.transaction(() => {
            store.upsertPosition(rebalanced);
            store.upsertJob(relatedJob);
          });
          recordAccepted(requestId, subject, 'reconcile', 'position', rebalanced.id, rebalanced, pHash);
          return rebalanced;
        }
        const closing = relatedJob.action === 'close';
        if (relatedJob.eventId !== latestPos.eventId || relatedJob.mode !== latestPos.mode
          || relatedJob.legs.some(leg => {
            const first = leg.legIndex === 1;
            const openSide = first ? latestPos.leg1Side : latestPos.leg2Side;
            return leg.venue !== (first ? latestPos.leg1Venue : latestPos.leg2Venue)
              || leg.symbol !== (first ? latestPos.leg1Symbol : latestPos.leg2Symbol)
              || leg.reduceOnly !== closing || (closing ? leg.side === openSide : leg.side !== openSide);
          })) {
          throw new ContractError(409, 'position_changed', '原任务与持仓归属不一致，请人工核对');
        }
        let updatedPos: ExDivPosition = { ...latestPos, ...remainingAfterClose(relatedJob, l1, l2), updatedAt: t };
        const l1FilledNum = l1 ? Number(l1.filledQty) : 0;
        const l2FilledNum = l2 ? Number(l2.filledQty) : 0;
        const l1PriceNum = l1?.avgPrice ? Number(l1.avgPrice) : null;
        const l2PriceNum = l2?.avgPrice ? Number(l2.avgPrice) : null;
        const start = relatedJob.closeStart ?? latestPos;
        const fullExit = l1 && l2 && cmp(start.leg1Qty, l1.filledQty) === 0 && cmp(start.leg2Qty, l2.filledQty) === 0;
        const partialExit = relatedJob.closeStart && l1?.status === 'partial'
          && units(updatedPos.leg1Qty) > 0n && units(updatedPos.leg2Qty) > 0n;
        if (l1 && l2 && (l1.status === 'filled' || l1.status === 'partial') && l2.status === 'filled'
          && (!closing || fullExit || partialExit)) {
          relatedJob.status = 'completed';
          relatedJob.message = '经查单核实两腿均已成交';
          if (relatedJob.action === 'open') {
            const p1 = l1PriceNum ?? updatedPos.leg1EntryPrice;
            const p2 = l2PriceNum ?? updatedPos.leg2EntryPrice;
            updatedPos = {
              ...updatedPos,
              status: 'open',
              leg1Qty: l1.filledQty,
              leg2Qty: l2.filledQty,
              leg1EntryPrice: p1,
              leg2EntryPrice: p2,
              notionalLeg1Usd: Math.round(l1FilledNum * p1 * 100) / 100,
              attentionReason: null,
              ...(relatedJob.hedgeBase ? { hedgePlan: openHedgePlan(relatedJob.hedgeBase, l1.filledQty) } : {}),
            };
          } else {
            const c1 = l1PriceNum ?? updatedPos.leg1EntryPrice;
            const c2 = l2PriceNum ?? updatedPos.leg2EntryPrice;
            const s1 = updatedPos.leg1Side === 'long' ? 1 : -1;
            const s2 = updatedPos.leg2Side === 'long' ? 1 : -1;
            const realized = Math.round((
              (updatedPos.realizedPnlUsd ?? 0)
              + s1 * (c1 - updatedPos.leg1EntryPrice) * l1FilledNum
              + s2 * (c2 - updatedPos.leg2EntryPrice) * l2FilledNum
              + (fullExit ? updatedPos.rebalanceRealizedUsd ?? 0 : 0)
            ) * 100) / 100;
            updatedPos = {
              ...updatedPos,
              ...(fullExit ? {
                status: 'closed' as const,
                leg1ClosePrice: c1, leg2ClosePrice: c2, closedAt: t,
              } : {
                status: 'open' as const,
                notionalLeg1Usd: Math.round(Number(updatedPos.leg1Qty) * updatedPos.leg1EntryPrice * 100) / 100,
              }),
              realizedPnlUsd: realized,
              attentionReason: null,
            };
          }
        } else if (l1 && (l1.status === 'canceled' || l1.status === 'rejected') && l1FilledNum === 0
          && l2FilledNum === 0 && (!l2 || l2.status === 'pending' || l2.status === 'canceled' || l2.status === 'rejected')) {
          relatedJob.status = 'failed';
          relatedJob.message = '经查单核实两腿均未成交，已解除异常锁定';
          updatedPos = {
            ...updatedPos,
            status: relatedJob.action === 'open' ? 'closed' : 'open',
            attentionReason: null,
            ...(relatedJob.action === 'open' ? { closedAt: t, realizedPnlUsd: 0 } : {}),
          };
        } else {
          // 同步已核实的部分/单腿成交数量与均价，避免页面展示 0 掩盖真实裸露敞口（BP1-5）
          if (relatedJob.action === 'open') {
            if (l1 && l1FilledNum > 0) {
              updatedPos.leg1Qty = l1.filledQty;
              if (l1PriceNum !== null) updatedPos.leg1EntryPrice = l1PriceNum;
              updatedPos.notionalLeg1Usd = Math.round(l1FilledNum * updatedPos.leg1EntryPrice * 100) / 100;
            }
            if (l2 && l2FilledNum > 0) {
              updatedPos.leg2Qty = l2.filledQty;
              if (l2PriceNum !== null) updatedPos.leg2EntryPrice = l2PriceNum;
            }
          }
          updatedPos.attentionReason = `最新查单结果：Leg1=${l1?.status ?? 'unknown'}(${l1?.filledQty ?? '0'})，Leg2=${l2?.status ?? 'unknown'}(${l2?.filledQty ?? '0'})；若已在交易所手工平仓/补对冲，请点击「解除异常」`;
        }
        relatedJob.updatedAt = t;
        store.transaction(() => {
          store.upsertPosition(updatedPos);
          store.upsertJob(relatedJob);
        });
        recordAccepted(requestId, subject, 'reconcile', 'position', updatedPos.id, updatedPos, pHash);
        return updatedPos;
      } finally {
        busyPositions.delete(positionId);
      }
    } catch (err) {
      recordIfDeterministicContractError(requestId, subject, 'reconcile', pHash, err);
      throw err;
    }
  }

  function dismissPosition(positionId: string, requestId: string, subject: string, note?: string): ExDivPosition {
    const pHash = hashPayload({ positionId, note: note ?? null });
    const replayed = idempotentReplay(requestId, subject, 'dismiss', pHash);
    if (replayed) return replayed as ExDivPosition;

    try {
      const pos = store.getPosition(positionId);
      if (!pos) throw new ContractError(404, 'position_not_found', '持仓不存在');
      if (busyPositions.has(positionId)) {
        throw new ContractError(409, 'position_busy', '该持仓正在核单中，请稍候再解除异常');
      }
      if (pos.status !== 'attention') {
        throw new ContractError(409, 'not_attention', '只有处于「待人工核对」状态的记录才能执行解除异常');
      }
      const t = now();
      const updated: ExDivPosition = {
        ...pos,
        status: 'closed',
        attentionReason: note ? `已人工解除：${sanitizeErrorText(note, 120)}` : '已由人工确认处理并解除锁定',
        closedAt: t,
        updatedAt: t,
      };
      const jobs = store.listInFlightJobs().filter(j => j.positionId === pos.id);
      store.transaction(() => {
        store.upsertPosition(updated);
        for (const j of jobs) {
          store.upsertJob({ ...j, status: 'failed', message: updated.attentionReason, updatedAt: t });
        }
      });
      recordAccepted(requestId, subject, 'dismiss', 'position', updated.id, updated, pHash);
      return updated;
    } catch (err) {
      recordIfDeterministicContractError(requestId, subject, 'dismiss', pHash, err);
      throw err;
    }
  }

  async function evaluateAutoRules(signal: AbortSignal): Promise<void> {
    recoverInFlight(false);
    // 调仓计划的采价、到位判定与自动调仓不依赖是否配置了自动规则。
    await evaluateRebalancePlans(signal);
    const settings = store.getSettings();
    const rules = store.listAutoRules().filter(r => r.enabled);
    if (!rules.length) return;
    const t = now();

    for (const rule of rules) {
      const event = store.getEvent(rule.eventId);
      if (!event || !event.enabled) continue;
      if (rule.mode === 'live' && settings.mode !== 'live') continue;
      if (rule.mode === 'shadow' && settings.mode === 'monitor') continue;

      const quote = feed.getCachedQuote(event.id);
      const { inWindow, problem } = autoEntryCheck(event, quote, rule, settings, t, rule.sliceNotionalUsd);

      const activeForEvent = store.listActivePositions().filter(p => p.eventId === event.id && p.mode === rule.mode);
      const openPositions = activeForEvent.filter(p => p.status === 'open');
      const hasAttention = activeForEvent.some(p => p.status === 'attention' || p.status === 'closing');
      let lastAction: string | null = rule.lastAction;
      let lastError: string | null = null;

      try {
        // 1. 除息切价后延迟自动平仓
        const exitTimeMs = event.cutoffUtcMs + rule.exitAfterCutoffMinutes * 60_000;
        if (t >= exitTimeMs && openPositions.length > 0 && !hasAttention) {
          let completedCount = 0;
          let attentionCount = 0;
          for (const pos of openPositions) {
            const checked = await buildPreview({ action: 'close', positionId: pos.id, signal });
            const res = await executePreview({
              checked,
              requestId: randomUUID(),
              subject: 'auto-scheduler',
              autoRule: rule,
              confirmUnverifiedExemption: rule.confirmUnverifiedExemption,
              confirmEstimatedDividend: rule.confirmEstimatedDividend === true,
              signal,
            });
            if (res.job.status === 'completed') completedCount++;
            else if (res.job.status === 'attention') {
              attentionCount++;
              lastError = res.job.message;
              break;
            } else {
              lastError = res.job.message;
            }
          }
          lastAction = attentionCount > 0
            ? `自动平仓转人工核对（已完成 ${completedCount} 笔）`
            : completedCount > 0
              ? `已在除息后自动平仓 ${completedCount} 笔`
              : '自动平仓未成交，等待下一轮重试';
        }
        // 2. 除息切价前窗口内满足净收益门槛自动分批建仓
        else if (!hasAttention && inWindow) {
          const openNotional = openPositions.reduce((s, p) => s + p.notionalLeg1Usd, 0);
          const remaining = rule.maxTotalNotionalUsd - openNotional;
          if (problem !== null) {
            lastAction = `暂缓开仓：${problem}`;
          } else if (remaining >= 10) {
            const slice = Math.min(rule.sliceNotionalUsd, remaining);
            const checked = await buildPreview({
              action: 'open',
              autoOpen: rule,
              eventId: event.id,
              notionalLeg1Usd: slice,
              mode: rule.mode,
              signal,
            });
            const res = await executePreview({
              checked,
              requestId: randomUUID(),
              subject: 'auto-scheduler',
              autoRule: rule,
              confirmUnverifiedExemption: rule.confirmUnverifiedExemption,
              confirmEstimatedDividend: rule.confirmEstimatedDividend === true,
              signal,
            });
            if (res.job.status === 'completed') {
              lastAction = `已自动建仓 $${slice.toFixed(0)}（净收益 ${checked.preview.pricing.netYieldLeg1Bp.toFixed(1)} bp）`;
            } else if (res.job.status === 'attention') {
              lastAction = '自动建仓转人工核对，已锁定合约';
              lastError = res.job.message;
            } else {
              lastAction = '自动建仓未成交，等待下一轮检查';
              lastError = res.job.message;
            }
          }
        }
      } catch (err) {
        lastError = sanitizeErrorText(err);
        log(`除息套利自动规则（${event.name}）执行异常：${lastError}`);
      }

      // BP1-1 / L089: 仅更新运行状态字段，绝不整行覆写配置或复活用户已停用/删除的规则
      store.updateAutoRuleStatus(event.id, {
        lastEvaluatedAt: t,
        lastAction,
        lastError,
      });
    }
  }

  function evaluateOpportunityAlerts(): void {
    evaluatePlanAlerts();
    const settings = store.getSettings();
    if (!settings.alertOpportunityEnabled) return;
    const t = now();
    for (const row of computeRows()) {
      if (!row.event.enabled || !row.pricing.executable) continue;
      if (row.pricing.msToCutoff <= 0 || row.pricing.msToCutoff > 48 * 3_600_000) continue;
      if (row.pricing.netYieldLeg1Bp < settings.alertMinNetYieldBp) continue;
      const dedupKey = `opp:${row.event.id}:${row.event.exDate}`;
      if (store.wasAlertSentRecently(dedupKey, 4 * 3_600_000, t)) continue;
      store.markAlertSent(dedupKey, t);
      const hrs = (row.pricing.msToCutoff / 3_600_000).toFixed(1);
      notify(
        'exdiv-arb-progress',
        `【除息套利机会 · 路径 ${row.event.path}】${row.event.name}（除息日 ${row.event.exDate}，距切价 ${hrs}h）：预估净收益 +${row.pricing.netYieldLeg1Bp.toFixed(1)} bp（参考 $${row.pricing.notionalLeg1Usd} 约 +$${row.pricing.expectedPnlUsd.toFixed(2)}）${row.event.exemptionStatus === 'unverified' ? ' [注意：豁免未核实]' : ''}`,
      );
    }
  }

  // === 单次调仓计划（docs/exdiv-arb.md《KORU 12/29 事件与单次调仓计划》） ===

  /** 人工录入两次收盘价、开关自动调仓。价格只写在事件上；已受理过调仓的持仓继续用自己锁定的价格。 */
  function saveRebalancePlan(eventId: string, raw: unknown, requestId: string, subject: string): ExDivEvent {
    const pHash = hashPayload({ eventId, raw });
    const replayed = idempotentReplay(requestId, subject, 'rebalance-plan', pHash);
    if (replayed) return replayed as ExDivEvent;
    try {
      const body = exactKeys(raw, [], ['anchor', 'rebalance', 'autoRebalance']);
      const parsePrices = (value: unknown, label: string): { leg1: string; leg2: string } | null | undefined => {
        if (value === undefined || value === null) return value;
        const pair = exactKeys(value, ['leg1', 'leg2']);
        return {
          leg1: normalizePlanPrice(pair.leg1, `${label}首腿价格`),
          leg2: normalizePlanPrice(pair.leg2, `${label}对冲腿价格`),
        };
      };
      const anchor = parsePrices(body.anchor, '锚定收盘');
      const rebalance = parsePrices(body.rebalance, '调仓收盘');
      const auto = body.autoRebalance;
      if (auto !== undefined && typeof auto !== 'boolean') {
        throw new ContractError(400, 'invalid_plan', '自动调仓开关须为布尔值');
      }
      if (anchor === undefined && rebalance === undefined && auto === undefined) {
        throw new ContractError(400, 'invalid_plan', '没有要修改的内容');
      }
      return store.transaction(() => {
        const event = store.getEvent(eventId);
        if (!event) throw new ContractError(404, 'event_not_found', '找不到对应的除息事件');
        const plan = event.rebalancePlan;
        if (!plan || event.path !== 'A') throw new ContractError(409, 'no_rebalance_plan', '该事件没有单次调仓计划');
        const t = now();
        if (anchor && t < plan.anchorCloseUtcMs) throw new ContractError(409, 'plan_price_early', '锚定收盘前不能录入锚定价');
        if (rebalance && t < plan.rebalanceCloseUtcMs) throw new ContractError(409, 'plan_price_early', '调仓收盘前不能录入调仓价');
        if ((anchor !== undefined || rebalance !== undefined)
          && store.listInFlightJobs().some(j => j.eventId === eventId && j.status !== 'attention')) {
          throw new ContractError(409, 'event_busy', '该事件有在途任务，请等它结束后再改收盘价');
        }
        const next: ExDivRebalancePlan = { ...plan };
        const stamp = (pair: { leg1: string; leg2: string }) => ({ ...pair, source: 'manual' as const, capturedAt: t });
        // 传 null 为清空，由下一轮自动采集重新读取。
        if (anchor !== undefined) { if (anchor) next.anchor = stamp(anchor); else delete next.anchor; }
        if (rebalance !== undefined) { if (rebalance) next.rebalance = stamp(rebalance); else delete next.rebalance; }
        if (auto !== undefined) next.autoRebalance = auto;
        const saved: ExDivEvent = { ...event, rebalancePlan: next, updatedAt: Math.max(t, event.updatedAt + 1) };
        store.upsertEvent(saved);
        if (rebalance !== undefined) {
          // 尚未执行过调仓、只是被判为「偏差低于下限」的持仓按新价重新判定；执行过的保持锁定价不变。
          for (const pos of store.listActivePositions()) {
            const hp = pos.hedgePlan;
            if (pos.eventId !== eventId || !hp || hp.anchoredOn !== 'anchor' || hp.status !== 'done' || hp.jobs > 0) continue;
            const { doneAt: _doneAt, doneNote: _doneNote, ...rest } = hp;
            store.upsertPosition({ ...pos, hedgePlan: { ...rest, status: 'pending' }, updatedAt: t });
          }
        }
        recordAccepted(requestId, subject, 'rebalance-plan', 'event', eventId, saved, pHash);
        return saved;
      });
    } catch (err) {
      recordIfDeterministicContractError(requestId, subject, 'rebalance-plan', pHash, err);
      throw err;
    }
  }

  /** 调仓收盘价落定后，该仓对冲腿的新目标与交叉校验；条件不具备时抛出明确原因。 */
  function rebalanceTarget(position: ExDivPosition, plan: ExDivRebalancePlan | undefined, at: number) {
    const hp = position.hedgePlan;
    if (!hp) throw new ContractError(409, 'no_hedge_plan', '该持仓没有单次调仓计划');
    if (hp.status === 'not_needed' || hp.anchoredOn !== 'anchor') {
      throw new ContractError(409, 'rebalance_not_needed', '该持仓按调仓收盘价建仓，无需调仓');
    }
    if (hp.status === 'done') throw new ContractError(409, 'rebalance_done', '该持仓已完成调仓');
    const phase = plan ? planPhase(plan, at).phase : 'post';
    if (phase !== 'rebalance' && phase !== 'post') {
      throw new ContractError(409, 'rebalance_not_ready', '调仓收盘价落定后（收盘后 2 分钟起）才能调仓');
    }
    const prices = rebalancePricesFor(position, plan);
    if (!prices) throw new ContractError(409, 'rebalance_price_missing', '缺少调仓收盘价，等待采集或人工录入');
    const check = planCrossCheck(hp.leverage, hp, prices);
    if (check.nearZero) {
      throw new ContractError(409, 'plan_near_zero', '1 + L·r 不高于 0.05，基金已接近归零，调仓公式失效，请人工处理');
    }
    // 旧目标按该仓当前首腿数量与开仓时抄录的收盘价重算，部分平仓后仍与两腿剩余量一致。
    const oldTargetQty = hedgeTargetQty(position.leg1Qty, hp);
    const newTargetQty = rebalancedTargetQty(oldTargetQty, hp.leverage, hp.leg2, prices.leg2);
    return { hp, prices, check, oldTargetQty, newTargetQty };
  }

  async function buildRebalancePreview(params: { positionId?: string; signal: AbortSignal }): Promise<CheckedRebalance> {
    recoverInFlight(false);
    prunePreviews();
    const settings = store.getSettings();
    if (!params.positionId) throw new ContractError(400, 'missing_position', '缺少待调仓持仓编号');
    const position = store.getPosition(params.positionId);
    if (!position) throw new ContractError(404, 'position_not_found', '找不到对应持仓');
    if (position.status !== 'open') {
      throw new ContractError(409, 'position_not_open', `当前持仓状态为 ${position.status}，不能调仓`);
    }
    const stored = store.getEvent(position.eventId);
    if (!stored) throw new ContractError(404, 'event_not_found', '找不到持仓对应的除息事件');
    const event = exitEvent(stored, position);
    const { hp, prices, check, oldTargetQty, newTargetQty } = rebalanceTarget(position, stored.rebalancePlan, now());
    const increase = cmp(newTargetQty, position.leg2Qty) >= 0;

    const accountKeys = await checkLivePrerequisites(
      event, position.mode, increase ? 'rebalance-increase' : 'rebalance-decrease', params.signal);

    const quote = await feed.fetchEventQuote(event, params.signal);
    const leg = quote.leg2;
    if (!leg) throw new ContractError(503, 'quote_unavailable', quote.error ?? '对冲腿盘口行情暂不可用');
    if (leg.symbol !== position.leg2Symbol || leg.venue !== position.leg2Venue) {
      throw new ContractError(409, 'quote_mismatch', '盘口与本次委托的交易合约不符，请重新预览');
    }
    if (quote.stale || now() - leg.receivedAt > settings.maxQuoteAgeMs) {
      throw new ContractError(409, 'quote_stale', '对冲腿盘口行情已过期，请重新预览');
    }
    const stepSize = leg.stepSize ?? '0.01';
    const delta = planDelta(position.leg2Qty, newTargetQty, stepSize);
    const side: ExDivSide = delta.direction === 'increase'
      ? position.leg2Side : position.leg2Side === 'long' ? 'short' : 'long';
    const referencePrice = side === 'long' ? leg.ask : leg.bid;
    const floor = planBelowFloor({
      quantity: delta.quantity, price: referencePrice, currentQty: position.leg2Qty,
      minNotional: leg.minNotional, minQty: leg.minQty,
    });
    if (floor.below) {
      throw new ContractError(409, 'below_rebalance_floor',
        `偏差低于下限（差额约 $${floor.notionalUsd.toFixed(2)}，下限 $${floor.floorUsd.toFixed(2)}），无需下单`);
    }
    const createdAt = now();
    const preview: ExDivRebalancePreview = {
      previewId: `prv-${randomUUID().slice(0, 12)}`,
      eventId: event.id,
      positionId: position.id,
      action: 'rebalance',
      mode: position.mode,
      leg: {
        venue: position.leg2Venue,
        symbol: position.leg2Symbol,
        side,
        quantity: delta.quantity,
        limitPrice: roundTick(protectivePrice(leg.bid, leg.ask, side, settings.maxSlippageBp), leg.tickSize, side),
        referencePrice,
        notionalUsd: round2(floor.notionalUsd),
        reduceOnly: delta.direction === 'decrease',
      },
      currentQty: position.leg2Qty,
      oldTargetQty,
      newTargetQty,
      deltaQty: delta.signed,
      factor: check.factor,
      leg2ChangeBp: round2(check.leg2ChangeBp),
      crossCheckBp: Number.isFinite(check.deviationBp) ? round2(check.deviationBp) : 99_999,
      requiresCrossCheckConfirm: check.exceeded,
      floorUsd: round2(floor.floorUsd),
      anchor: { leg1: hp.leg1, leg2: hp.leg2 },
      rebalance: prices,
      createdAt,
      expiresAt: createdAt + PREVIEW_TTL_MS,
    };
    return {
      preview, event, positionHash: hashPayload(position), accounts: accountKeys,
      pricesKey: JSON.stringify(prices), stepSize, minQty: leg.minQty, minNotional: leg.minNotional,
    };
  }

  /**
   * 调仓任务：只发对冲腿一条 IOC 委托。受理与开平仓同一条路：幂等回执、事务内复核预览与持仓版本、
   * 未结任务与账户归属、共享账户占用，落库任务和订单号之后才发单；结果未知不重发，转人工核对。
   */
  async function runRebalance(params: {
    checked: CheckedRebalance;
    requestId: string;
    subject: string;
    source: 'manual' | 'auto';
    confirmCrossCheck: boolean;
    payloadHash?: string | null;
    signal: AbortSignal;
  }): Promise<{ job: ExDivJob; position: ExDivPosition }> {
    const { checked, requestId, subject, source, signal } = params;
    const { preview, event } = checked;
    const pHash = params.payloadHash ?? null;
    const replayed = idempotentReplay(requestId, subject, 'rebalance', pHash ?? undefined);
    if (replayed) return replayed as { job: ExDivJob; position: ExDivPosition };

    const direction = preview.leg.reduceOnly ? 'decrease' as const : 'increase' as const;
    await checkLivePrerequisites(event, preview.mode, `rebalance-${direction}`, signal);

    const createdAt = now();
    const jobId = `exj-${randomUUID().slice(0, 12)}`;
    const leg: ExDivJobLeg = {
      id: `${jobId}-2`,
      jobId,
      legIndex: 2,
      venue: preview.leg.venue,
      symbol: preview.leg.symbol,
      side: preview.leg.side,
      reduceOnly: preview.leg.reduceOnly,
      clientOrderId: makeBinanceClientOrderId(jobId, 2, 1),
      remoteOrderId: null,
      requestedQty: preview.leg.quantity,
      filledQty: '0',
      limitPrice: preview.leg.limitPrice,
      avgPrice: null,
      feeUsd: null,
      status: 'pending',
      error: null,
      updatedAt: createdAt,
    };

    const { job, accepted } = store.transaction(() => {
      if (store.getTradeRequestAnySubject(requestId)) {
        throw new ContractError(409, 'request_reused', '该请求编号已被其他操作占用，请刷新后重试');
      }
      const stored = store.getEvent(event.id);
      if (!stored) throw new ContractError(404, 'event_not_found', '除息事件不存在');
      const settings = store.getSettings();
      if (now() >= preview.expiresAt) throw new ContractError(409, 'preview_expired', '预览已过期，请重新预览');
      const pos = store.getPosition(preview.positionId);
      if (!pos || pos.status !== 'open') throw new ContractError(409, 'position_not_open', '该持仓已不在可调仓状态');
      if (hashPayload(pos) !== checked.positionHash) {
        throw new ContractError(409, 'position_changed', '持仓版本、交易身份或数量已变更，请重新预览');
      }
      const hp = pos.hedgePlan;
      const prices = rebalancePricesFor(pos, stored.rebalancePlan);
      if (!hp || hp.status !== 'pending' || !prices || JSON.stringify(prices) !== checked.pricesKey) {
        throw new ContractError(409, 'plan_changed', '调仓收盘价或计划状态已变更，请重新预览');
      }
      if (preview.requiresCrossCheckConfirm && !params.confirmCrossCheck) {
        throw new ContractError(400, 'cross_check_confirm_required', '首腿实际涨跌与理论值偏差超过 150 bp，请核对两次收盘价并勾选确认后再提交');
      }
      if (source === 'auto') {
        const plan = stored.rebalancePlan;
        if (!stored.enabled || !plan?.autoRebalance || preview.requiresCrossCheckConfirm
          || hp.autoAttempts >= PLAN_AUTO_MAX_ATTEMPTS || now() >= plan.rebalanceCloseUtcMs + PLAN_AUTO_WINDOW_MS
          || (preview.mode === 'live' ? settings.mode !== 'live' : settings.mode === 'monitor')) {
          throw new ContractError(409, 'rule_changed', '自动调仓条件已变化，本次不发单');
        }
      }
      checkUnsettled(event, preview.mode);
      const keys = liveAccountKeys(event, preview.mode);
      if (hashPayload(keys) !== hashPayload(checked.accounts)) throw accountMismatch();
      for (const venue of Object.keys(keys) as ExDivVenue[]) {
        if (store.getAccountKey(venue) !== keys[venue]) store.saveAccountKey(venue, keys[venue]!);
      }
      // 远端查询让出过执行权，本地互斥检查与写入意图之间不得再异步等待。
      if (preview.mode === 'live' && settings.binanceSource === 'oil') checkSharedBinance(event);
      const job: ExDivJob = {
        id: jobId, requestId, eventId: event.id, positionId: pos.id,
        action: 'rebalance', mode: preview.mode, source, status: 'running',
        notionalLeg1Usd: pos.notionalLeg1Usd, message: null, legs: [leg], createdAt, updatedAt: createdAt,
        rebalance: { startLeg2Qty: pos.leg2Qty, direction, newTargetQty: preview.newTargetQty },
      };
      store.upsertJob(job);
      // 受理即锁定这次所用的调仓收盘价并作废旧预览；自动尝试次数与任务同事务落库。
      const accepted: ExDivPosition = {
        ...pos,
        revision: (pos.revision ?? 0) + 1,
        hedgePlan: { ...hp, rebalance: prices, jobs: hp.jobs + 1, autoAttempts: hp.autoAttempts + (source === 'auto' ? 1 : 0) },
        updatedAt: createdAt,
      };
      store.upsertPosition(accepted);
      recordAccepted(requestId, subject, 'rebalance', 'job', job.id, { job, position: accepted }, pHash);
      return { job, accepted };
    });

    try {
      const info = job.rebalance!;
      if (preview.mode === 'shadow') {
        leg.status = 'filled';
        leg.filledQty = leg.requestedQty;
        leg.avgPrice = String(preview.leg.referencePrice);
        leg.updatedAt = now();
      } else {
        await sendLeg(leg, job, signal);
      }
      const t = now();
      const label = `${event.name}（${direction === 'increase' ? '加仓' : '减仓'} ${leg.symbol} ${leg.requestedQty}）`;
      const terminal = leg.status === 'filled' || leg.status === 'partial' || leg.status === 'canceled' || leg.status === 'rejected';
      if (!terminal) {
        // 结果未知：不重发、不改数量，持仓转待核对并保留合约占用，核清前不能平仓。
        const reason = `调仓委托 ${leg.symbol} 状态不确定（${leg.error ?? '网络超时'}），已停止发单并锁定合约，核清前不能平仓，请核对交易所成交后执行「核单」`;
        job.status = 'attention';
        job.message = reason;
        job.updatedAt = t;
        const position: ExDivPosition = { ...accepted, status: 'attention', attentionReason: reason, updatedAt: t };
        finishJob(job, position);
        notify('exdiv-arb-fault', `【除息套利调仓结果未知需人工核对】${label}：${reason}`);
        return { job, position };
      }
      let position = applyRebalanceFill({ ...accepted, updatedAt: t }, info, leg);
      if (units(leg.filledQty) === 0n) {
        job.status = 'failed';
        job.message = `调仓委托 ${leg.symbol} 未成交（${leg.error ?? leg.status}），持仓数量不变，可重新预览`;
        job.updatedAt = t;
        finishJob(job, position);
        notify('exdiv-arb-fault', `【除息套利调仓失败】${label}：${job.message}`);
        return { job, position };
      }
      const rest = planDelta(position.leg2Qty, info.newTargetQty, checked.stepSize);
      const restFloor = planBelowFloor({
        quantity: rest.quantity, price: preview.leg.referencePrice, currentQty: position.leg2Qty,
        minNotional: checked.minNotional, minQty: checked.minQty,
      });
      const done = leg.status === 'filled' || restFloor.below;
      if (done) {
        position = {
          ...position,
          hedgePlan: { ...position.hedgePlan!, status: 'done', doneAt: t, doneNote: `已调至 ${position.leg2Qty}` },
        };
      }
      const prefix = preview.mode === 'shadow' ? '模拟盘' : '实盘';
      job.status = 'completed';
      job.message = done
        ? `${prefix}调仓完成：${leg.symbol} ${direction === 'increase' ? '加仓' : '减仓'} ${leg.filledQty}@${leg.avgPrice ?? leg.limitPrice}，对冲腿现为 ${position.leg2Qty}`
        : `${prefix}调仓部分成交：${leg.symbol} 成交 ${leg.filledQty}/${leg.requestedQty}，余量 ${rest.quantity} 待调，可再次预览执行`;
      job.updatedAt = t;
      finishJob(job, position);
      notify('exdiv-arb-progress', `【除息套利${done ? '调仓完成' : '调仓部分成交'}】${event.name}：${job.message}`);
      return { job, position };
    } catch (err) {
      interrupted.set(job.id, job);
      try {
        recoverInFlight(false);
      } catch (recoveryError) {
        // 持续故障时不重发。已提交的 running 意图保持占用，下一轮用原号和已知回报再收敛。
        log(`除息套利调仓任务 ${job.id} 暂未恢复：${sanitizeErrorText(recoveryError)}`);
      }
      throw err;
    }
  }

  async function confirmRebalance(body: unknown, requestId: string, subject: string, signal: AbortSignal) {
    const hash = hashPayload(body);
    const pending = pendingConfirmations.get(requestId);
    if (pending) {
      if (pending.subject !== subject || pending.hash !== hash || pending.action !== 'rebalance') {
        throw new ContractError(409, 'request_reused', '该请求编号已被其他操作占用，请刷新后重试');
      }
      return pending.result;
    }
    const replayed = idempotentReplay(requestId, subject, 'rebalance', hash);
    if (replayed) return replayed;
    try {
      const parsed = exactKeys(body, ['requestId', 'previewId'], ['confirmCrossCheck']);
      prunePreviews();
      const previewId = typeof parsed.previewId === 'string' ? parsed.previewId : '';
      const checked = rebalancePreviews.get(previewId);
      if (!checked) {
        throw new ContractError(409, 'preview_expired', '预览已过期或不存在，请重新预览后再确认提交');
      }
      rebalancePreviews.delete(previewId);
      const result = trackExecution(runRebalance({
        checked, requestId, subject, signal, payloadHash: hash, source: 'manual',
        confirmCrossCheck: parsed.confirmCrossCheck === true,
      }));
      pendingConfirmations.set(requestId, { subject, hash, action: 'rebalance', result });
      return await result;
    } catch (err) {
      recordIfDeterministicContractError(requestId, subject, 'rebalance', hash, err);
      throw err;
    } finally {
      pendingConfirmations.delete(requestId);
    }
  }

  /** 按状态触发的告警用 alert_dedup 限频，避免每轮调度重复推送。 */
  function notifyLimited(key: string, cooldownMs: number, category: 'exdiv-arb-fault' | 'exdiv-arb-progress', text: string): void {
    const t = now();
    if (store.wasAlertSentRecently(key, cooldownMs, t)) return;
    store.markAlertSent(key, t);
    notify(category, text);
  }

  /** 收盘后 2 分钟起采集币安指数价 1 分钟线的收盘值；失败不写任何估算值，告警后等人工录入。 */
  async function capturePlanPrice(eventId: string, which: 'anchor' | 'rebalance', signal: AbortSignal): Promise<void> {
    const event = store.getEvent(eventId);
    const plan = event?.rebalancePlan;
    if (!event || !plan || plan[which]) return;
    const closeMs = which === 'anchor' ? plan.anchorCloseUtcMs : plan.rebalanceCloseUtcMs;
    if (now() < closeMs + PLAN_SETTLE_MS) return;
    const label = which === 'anchor' ? '锚定收盘价' : '调仓收盘价';
    try {
      const [leg1, leg2] = await Promise.all([
        feed.fetchIndexClose(event.leg1.symbol, closeMs, signal),
        feed.fetchIndexClose(event.leg2.symbol, closeMs, signal),
      ]);
      const prices = { leg1: normalizePlanPrice(leg1, '首腿收盘价'), leg2: normalizePlanPrice(leg2, '对冲腿收盘价') };
      const saved = store.transaction(() => {
        // 读取期间可能已有人工录入或事件被改，以库里的现值为准。
        const current = store.getEvent(eventId);
        const currentPlan = current?.rebalancePlan;
        if (!current || !currentPlan || currentPlan[which]
          || current.leg1.symbol !== event.leg1.symbol || current.leg2.symbol !== event.leg2.symbol) return false;
        const t = now();
        store.upsertEvent({
          ...current,
          rebalancePlan: { ...currentPlan, [which]: { ...prices, source: 'index' as const, capturedAt: t } },
          updatedAt: Math.max(t, current.updatedAt + 1),
        });
        return true;
      });
      if (saved) {
        notify('exdiv-arb-progress', `【除息套利${label}已采集】${event.name}：${event.leg1.symbol} ${prices.leg1} / ${event.leg2.symbol} ${prices.leg2}（币安指数价 1 分钟线）`);
      }
    } catch (err) {
      if (signal.aborted) return;
      const reason = sanitizeErrorText(err);
      log(`除息套利${label}采集失败（${event.name}）：${reason}`);
      notifyLimited(`plan-capture:${eventId}:${which}`, 30 * 60_000, 'exdiv-arb-fault',
        `【除息套利价格采集失败】${event.name} 的${label}未能读取（${reason}），相关开仓或调仓已暂停，请在页面人工录入`);
    }
  }

  /** 调仓价落定后逐仓判定：偏差低于下限的记为完成；开启自动时在窗口内执行，最多 3 次。 */
  async function settlePlanPositions(eventId: string, signal: AbortSignal): Promise<void> {
    const event = store.getEvent(eventId);
    const plan = event?.rebalancePlan;
    if (!event || !plan) return;
    const { phase } = planPhase(plan, now());
    if (phase !== 'rebalance' && phase !== 'post') return;
    const candidates = store.listActivePositions().filter(p => p.eventId === eventId && p.status === 'open'
      && p.hedgePlan?.status === 'pending' && p.hedgePlan.anchoredOn === 'anchor');
    for (const listed of candidates) {
      if (signal.aborted) return;
      const pos = store.getPosition(listed.id);
      if (!pos || pos.status !== 'open' || pos.hedgePlan?.status !== 'pending') continue;
      const settings = store.getSettings();
      const quote = feed.getCachedQuote(eventId);
      const leg = quote?.leg2;
      const t = now();
      try {
        const { check, newTargetQty } = rebalanceTarget(pos, plan, t);
        if (!quote || !leg || quote.stale || leg.symbol !== pos.leg2Symbol || leg.venue !== pos.leg2Venue
          || t - leg.receivedAt > settings.maxQuoteAgeMs) continue;
        const delta = planDelta(pos.leg2Qty, newTargetQty, leg.stepSize ?? '0.01');
        const side: ExDivSide = delta.direction === 'increase' ? pos.leg2Side : pos.leg2Side === 'long' ? 'short' : 'long';
        const floor = planBelowFloor({
          quantity: delta.quantity, price: side === 'long' ? leg.ask : leg.bid, currentQty: pos.leg2Qty,
          minNotional: leg.minNotional, minQty: leg.minQty,
        });
        if (floor.below) {
          const note = `偏差低于下限（差额约 $${floor.notionalUsd.toFixed(2)}，下限 $${floor.floorUsd.toFixed(2)}），不下单`;
          const marked = store.transaction(() => {
            const current = store.getPosition(pos.id);
            if (!current || !current.hedgePlan || hashPayload(current) !== hashPayload(pos)) return false;
            store.upsertPosition({ ...current, hedgePlan: { ...current.hedgePlan, status: 'done', doneAt: t, doneNote: note }, updatedAt: t });
            return true;
          });
          if (marked) notify('exdiv-arb-progress', `【除息套利无需调仓】${event.name}（${pos.mode === 'live' ? '实盘' : '模拟盘'}）：${note}`);
          continue;
        }
        if (!plan.autoRebalance || !event.enabled || phase !== 'rebalance' || check.exceeded) continue;
        if (pos.mode === 'live' ? settings.mode !== 'live' : settings.mode === 'monitor') continue;
        if (pos.hedgePlan.autoAttempts >= PLAN_AUTO_MAX_ATTEMPTS) {
          notifyLimited(`plan-auto-exhausted:${pos.id}`, 60 * 60_000, 'exdiv-arb-fault',
            `【除息套利自动调仓已停止】${event.name}：已尝试 ${PLAN_AUTO_MAX_ATTEMPTS} 次仍未到位，请在页面手动预览调仓`);
          continue;
        }
        const checked = await buildRebalancePreview({ positionId: pos.id, signal });
        if (checked.preview.requiresCrossCheckConfirm) continue;
        await trackExecution(runRebalance({
          checked, requestId: randomUUID(), subject: 'auto-scheduler', source: 'auto', confirmCrossCheck: false, signal,
        }));
      } catch (err) {
        log(`除息套利自动调仓（${event.name}）未执行：${sanitizeErrorText(err)}`);
      }
    }
  }

  async function evaluateRebalancePlans(signal: AbortSignal): Promise<void> {
    for (const listed of store.listEvents()) {
      if (signal.aborted) return;
      if (listed.path !== 'A' || !listed.rebalancePlan) continue;
      const active = store.listActivePositions().filter(p => p.eventId === listed.id);
      // 停用且无持仓、或切价一天后已无持仓的事件不再采价。
      if (!active.length && (!listed.enabled || now() > listed.cutoffUtcMs + 86_400_000)) continue;
      try {
        await capturePlanPrice(listed.id, 'anchor', signal);
        await capturePlanPrice(listed.id, 'rebalance', signal);
        await settlePlanPositions(listed.id, signal);
        if (active.length) {
          const since = Math.min(...active.map(p => p.openedAt));
          await Promise.all([listed.leg1.symbol, listed.leg2.symbol].map(symbol =>
            feed.refreshFundingHistory(symbol, since, signal).catch(err => {
              if (!signal.aborted) log(`除息套利资金费历史读取失败（${symbol}）：${sanitizeErrorText(err)}`);
            })));
        }
      } catch (err) {
        if (!signal.aborted) log(`除息套利调仓计划（${listed.name}）评估异常：${sanitizeErrorText(err)}`);
      }
    }
  }

  /** 按公开结算费率估算某条腿自开仓以来的累计资金费（正数为支出）；读取不完整或未覆盖持仓期时返回 null。 */
  function accruedFundingUsd(symbol: string, side: ExDivSide, qty: string, fallbackPrice: number, openedAt: number, at: number): number | null {
    const history = feed.getCachedFundingHistory(symbol);
    if (!history || !history.complete || history.since > openedAt) return null;
    let total = 0;
    for (const point of history.points) {
      if (point.fundingTime <= openedAt || point.fundingTime > at) continue;
      total += (side === 'long' ? 1 : -1) * point.fundingRate * Number(qty) * (point.markPrice ?? fallbackPrice);
    }
    return total;
  }

  function planPositionView(
    pos: ExDivPosition, plan: ExDivRebalancePlan, phaseReached: boolean,
    q1: ExDivLegQuote | null, q2: ExDivLegQuote | null, leg2Now: number | null, at: number,
  ): ExDivPlanPositionView {
    const hp = pos.hedgePlan;
    const view: ExDivPlanPositionView = {
      positionId: pos.id, mode: pos.mode, status: pos.status,
      hedgeStatus: hp ? hp.status : 'untracked',
      hedgeNote: hp?.doneNote ?? (hp ? null : '该持仓开仓时没有调仓计划，不跟踪目标数量'),
      leg1Qty: pos.leg1Qty, leg2Qty: pos.leg2Qty,
      targetQty: null, deltaQty: null, deltaUsd: null, deltaPct: null, belowFloor: false, ifCloseNowQty: null,
      leg1PnlUsd: q1 ? round2((pos.leg1Side === 'long' ? 1 : -1) * (q1.mid - pos.leg1EntryPrice) * Number(pos.leg1Qty)) : null,
      leg2PnlUsd: q2 ? round2((pos.leg2Side === 'long' ? 1 : -1) * (q2.mid - pos.leg2EntryPrice) * Number(pos.leg2Qty)) : null,
      fundingUsd: null,
      rebalanceRealizedUsd: pos.rebalanceRealizedUsd ?? 0,
      autoAttempts: hp?.autoAttempts ?? 0,
    };
    const f1 = accruedFundingUsd(pos.leg1Symbol, pos.leg1Side, pos.leg1Qty, pos.leg1EntryPrice, pos.openedAt, at);
    const f2 = accruedFundingUsd(pos.leg2Symbol, pos.leg2Side, pos.leg2Qty, pos.leg2EntryPrice, pos.openedAt, at);
    if (f1 !== null && f2 !== null) view.fundingUsd = round2(f1 + f2);
    if (!hp) return view;
    try {
      const stepSize = q2?.stepSize ?? '0.01';
      const oldTarget = hedgeTargetQty(pos.leg1Qty, hp);
      const prices = hp.anchoredOn === 'anchor' && (phaseReached || hp.rebalance) ? rebalancePricesFor(pos, plan) : null;
      const target = prices ? rebalancedTargetQty(oldTarget, hp.leverage, hp.leg2, prices.leg2) : oldTarget;
      const delta = planDelta(pos.leg2Qty, target, stepSize);
      view.targetQty = target;
      view.deltaQty = delta.signed;
      const current = Number(pos.leg2Qty);
      view.deltaPct = current > 0 ? round2(Number(delta.signed) / current * 100) : null;
      if (q2) {
        view.deltaUsd = round2(Number(delta.signed) * q2.mid);
        view.belowFloor = planBelowFloor({
          quantity: delta.quantity, price: q2.mid, currentQty: pos.leg2Qty, minNotional: q2.minNotional, minQty: q2.minQty,
        }).below;
      }
      if (hp.anchoredOn === 'anchor' && hp.status === 'pending' && !prices && leg2Now !== null) {
        const ifNow = rebalancedTargetQty(oldTarget, hp.leverage, hp.leg2, leg2Now.toFixed(8));
        view.ifCloseNowQty = planDelta(pos.leg2Qty, ifNow, stepSize).signed;
      }
    } catch {
      // 展示用途：算不出时留空，不影响状态接口其余内容。
    }
    return view;
  }

  function planViews(): ExDivPlanView[] {
    const settings = store.getSettings();
    const t = now();
    const active = store.listActivePositions();
    const fee = settings.binanceTakerFeeBp / 10_000;
    const out: ExDivPlanView[] = [];
    for (const event of store.listEvents()) {
      const plan = event.rebalancePlan;
      if (event.path !== 'A' || !plan) continue;
      const info = planPhase(plan, t);
      const quote = feed.getCachedQuote(event.id);
      const q1 = quote?.leg1 && quote.leg1.symbol === event.leg1.symbol ? quote.leg1 : null;
      const q2 = quote?.leg2 && quote.leg2.symbol === event.leg2.symbol ? quote.leg2 : null;
      const phaseReached = info.phase === 'rebalance' || info.phase === 'post';
      // 理论价的基准：调仓收盘后只认调仓收盘价（旧锚已过一次重置），之前用锚定收盘价。
      const basePrices = t >= plan.rebalanceCloseUtcMs ? plan.rebalance : t >= plan.anchorCloseUtcMs ? plan.anchor : undefined;
      const base = basePrices ? { leverage: plan.leverage, leg1: basePrices.leg1, leg2: basePrices.leg2 } : null;
      const leg2Now = q2 ? (q2.indexPrice ?? q2.mid) : null;
      const theo = base && leg2Now !== null ? planTheoPrice(base, leg2Now) : null;
      const owned = active.filter(p => p.eventId === event.id);
      const positions = owned.map(p => planPositionView(p, plan, phaseReached, q1, q2, leg2Now, t));
      let crossCheck: ExDivPlanView['crossCheck'] = null;
      if (plan.anchor && plan.rebalance) {
        try {
          const check = planCrossCheck(plan.leverage, plan.anchor, plan.rebalance);
          crossCheck = {
            factor: check.factor, leg2ChangeBp: round2(check.leg2ChangeBp),
            deviationBp: Number.isFinite(check.deviationBp) ? round2(check.deviationBp) : 99_999,
            exceeded: check.exceeded, nearZero: check.nearZero,
          };
        } catch { crossCheck = null; }
      }

      // 收益预估：有实盘持仓按实盘合计，否则按模拟盘合计，都没有时按默认名义额做未开仓测算。
      const basis: ExDivPlanView['estimateBasis'] = owned.some(p => p.mode === 'live') ? 'live'
        : owned.length ? 'shadow' : 'reference';
      const basisPositions = owned.filter(p => p.mode === basis);
      const estimates: ExDivPlanEstimateRow[] = [];
      let estimateNotionalUsd = 0;
      if (q1 && q2) {
        const half1 = q1.mid > 0 ? (q1.ask - q1.bid) / 2 / q1.mid : 0;
        const half2 = q2.mid > 0 ? (q2.ask - q2.bid) / 2 / q2.mid : 0;
        let qty1 = 0, qty2 = 0, entry1Usd = 0, openCostUsd = 0, discountUsd = 0;
        let fundingAccruedUsd = 0, rebalanceQty = 0;
        if (basis === 'reference') {
          qty1 = settings.defaultNotionalUsd / q1.bid;
          qty2 = base ? Math.abs(plan.leverage) * qty1 * Number(base.leg1) / Number(base.leg2)
            : event.leg2.notionalRatio * settings.defaultNotionalUsd / q2.ask;
          entry1Usd = qty1 * q1.bid;
          openCostUsd = (fee + half1) * entry1Usd + (fee + half2) * qty2 * q2.ask;
          discountUsd = theo !== null ? (theo - q1.bid) * qty1 : 0;
        } else {
          for (const pos of basisPositions) {
            const n1 = Number(pos.leg1Qty) * pos.leg1EntryPrice, n2 = Number(pos.leg2Qty) * pos.leg2EntryPrice;
            qty1 += Number(pos.leg1Qty);
            qty2 += Number(pos.leg2Qty);
            entry1Usd += n1;
            // 已开仓：滑点已体现在成交均价里，这里只估手续费。
            openCostUsd += fee * (n1 + n2);
            const entryTheo = pos.hedgePlan?.entryTheoPrice ?? null;
            if (entryTheo !== null) discountUsd += (entryTheo - pos.leg1EntryPrice) * Number(pos.leg1Qty);
            const row = positions.find(p => p.positionId === pos.id);
            fundingAccruedUsd += row?.fundingUsd ?? 0;
            if (row?.hedgeStatus === 'pending') rebalanceQty += Math.abs(Number(row.ifCloseNowQty ?? row.deltaQty ?? 0));
          }
        }
        estimateNotionalUsd = round2(entry1Usd);
        const holdEnd = Math.max(t, event.cutoffUtcMs + settings.defaultExitHoldMinutes * 60_000);
        // 未开仓测算：锚定收盘落定前开不了仓，预计资金费从最早可建仓的时刻起算。
        const fundingFrom = basis === 'reference' ? Math.max(t, plan.anchorCloseUtcMs + PLAN_SETTLE_MS) : t;
        const projected = (q: ExDivLegQuote, side: ExDivSide, qty: number) => (side === 'long' ? 1 : -1) * q.fundingRate
          * countBinanceFundingSettlements(Math.min(fundingFrom, holdEnd), holdEnd, q.fundingIntervalHours || 8) * qty * q.mid;
        const fundingProjectedUsd = projected(q1, event.leg1.openSide, qty1) + projected(q2, event.leg2.openSide, qty2);
        const closeCostUsd = (fee + half1) * qty1 * q1.mid + (fee + half2) * qty2 * q2.mid;
        const rebalanceFeeUsd = fee * rebalanceQty * q2.mid;
        const row = (label: string, dividendUsd: number): ExDivPlanEstimateRow => {
          const grossUsd = dividendUsd * qty1;
          const netUsd = grossUsd - openCostUsd - rebalanceFeeUsd - closeCostUsd - fundingAccruedUsd - fundingProjectedUsd - discountUsd;
          return {
            label, dividendUsd, grossUsd: round2(grossUsd), openCostUsd: round2(openCostUsd),
            rebalanceFeeUsd: round2(rebalanceFeeUsd), closeCostUsd: round2(closeCostUsd),
            fundingAccruedUsd: round2(fundingAccruedUsd), fundingProjectedUsd: round2(fundingProjectedUsd),
            entryDiscountUsd: round2(discountUsd), netUsd: round2(netUsd),
            netBp: entry1Usd > 0 ? round2(netUsd / entry1Usd * 10_000) : 0,
          };
        };
        if (qty1 > 0) {
          estimates.push(row('保守', event.leg1.dividendUsd));
          if (event.dividendHighUsd !== undefined) estimates.push(row('高情景', event.dividendHighUsd));
        }
      }

      const notes: string[] = ['手续费按设置里的费率、资金费按公开结算费率与当前费率估算，均为估算值，以交易所实际结算为准。'];
      if (positions.some(p => p.fundingUsd === null)) notes.push('部分持仓的累计资金费暂未读到完整的公开结算记录，未计入。');
      if (crossCheck?.nearZero) notes.push('1 + L·r 不高于 0.05：基金已接近归零，调仓公式失效，已拒绝调仓。');
      else if (crossCheck?.exceeded) notes.push('首腿实际涨跌与 1 + L·r 的偏差超过 150 bp：自动调仓不执行，手动调仓须额外确认。');
      if (t >= plan.rebalanceCloseUtcMs + 86_400_000) notes.push('已跨过调仓收盘之后的下一个收盘，对冲比例再次漂移，本期不处理，请留意。');
      out.push({
        eventId: event.id, eventName: event.name, leg1Symbol: event.leg1.symbol, leg2Symbol: event.leg2.symbol,
        leverage: plan.leverage, phase: info.phase, settling: info.settling, nextPhaseAt: info.nextPhaseAt,
        anchorCloseUtcMs: plan.anchorCloseUtcMs, rebalanceCloseUtcMs: plan.rebalanceCloseUtcMs, cutoffUtcMs: event.cutoffUtcMs,
        anchor: plan.anchor ?? null, rebalance: plan.rebalance ?? null, autoRebalance: plan.autoRebalance,
        openBlock: openBlockReason(event, t),
        market: {
          leg2ChangeBp: base && leg2Now !== null ? round2((leg2Now / Number(base.leg2) - 1) * 10_000) : null,
          leg1TheoPrice: theo,
          leg1Mid: q1?.mid ?? null,
          leg1DiscountBp: theo !== null && q1 ? round2((q1.mid / theo - 1) * 10_000) : null,
          leg1PremiumBp: q1?.indexPrice ? round2((q1.markPrice / q1.indexPrice - 1) * 10_000) : null,
        },
        crossCheck, positions, estimateBasis: basis, estimateNotionalUsd, estimates, notes,
      });
    }
    return out;
  }

  /** 调仓计划的状态类告警：贴水超阈值、窗口内未完成、交叉校验超限。逐类限频。 */
  function evaluatePlanAlerts(): void {
    const settings = store.getSettings();
    for (const view of planViews()) {
      const event = store.getEvent(view.eventId);
      if (!event) continue;
      const pending = view.positions.filter(p => p.hedgeStatus === 'pending' && p.status !== 'closed');
      const discount = view.market.leg1DiscountBp;
      if (event.enabled && view.cutoffUtcMs > now() && settings.planDiscountAlertBp > 0 && discount !== null
        && discount <= -settings.planDiscountAlertBp) {
        notifyLimited(`plan-discount:${view.eventId}`, 60 * 60_000, 'exdiv-arb-progress',
          `【除息套利合约贴水】${view.eventName}：${view.leg1Symbol} 合约价相对理论价 ${discount.toFixed(1)} bp（阈值 -${settings.planDiscountAlertBp} bp）`);
      }
      if (!pending.length) continue;
      if (view.phase === 'post') {
        notifyLimited(`plan-unfinished:${view.eventId}`, 30 * 60_000, 'exdiv-arb-fault',
          `【除息套利调仓窗口内未完成】${view.eventName}：仍有 ${pending.length} 笔持仓待调仓，请在页面手动预览调仓`);
      }
      if ((view.phase === 'rebalance' || view.phase === 'post') && view.crossCheck && (view.crossCheck.exceeded || view.crossCheck.nearZero)) {
        notifyLimited(`plan-cross:${view.eventId}:${view.rebalance?.leg1}:${view.rebalance?.leg2}`, 60 * 60_000, 'exdiv-arb-fault',
          view.crossCheck.nearZero
            ? `【除息套利调仓已拒绝】${view.eventName}：1 + L·r 不高于 0.05，基金接近归零，请人工处理`
            : `【除息套利交叉校验超限】${view.eventName}：${view.leg1Symbol} 实际涨跌与 1 + L·r 偏差 ${view.crossCheck.deviationBp.toFixed(0)} bp（上限 150 bp），自动调仓不执行，请核对两次收盘价`);
      }
    }
  }

  function rememberPreview(checked: CheckedPreview): ExDivPreview {
    previews.set(checked.preview.previewId, checked);
    return structuredClone(checked.preview);
  }

  async function confirmPreview(action: 'open' | 'close', body: unknown, requestId: string, subject: string, signal: AbortSignal) {
    const hash = hashPayload(body);
    const pending = pendingConfirmations.get(requestId);
    if (pending) {
      if (pending.subject !== subject || pending.hash !== hash || pending.action !== action) {
        throw new ContractError(409, 'request_reused', '该请求编号已被其他操作占用，请刷新后重试');
      }
      return pending.result;
    }
    const replayed = idempotentReplay(requestId, subject, action, hash);
    if (replayed) return replayed;
    try {
      const parsed = exactKeys(body, ['requestId', 'previewId'],
        action === 'open' ? ['confirmUnverifiedExemption', 'confirmEstimatedDividend'] : []);
      prunePreviews();
      const previewId = typeof parsed.previewId === 'string' ? parsed.previewId : '';
      const checked = previews.get(previewId);
      if (!checked || checked.preview.action !== action) {
        throw new ContractError(409, 'preview_expired', '预览已过期或不存在，请重新预览后再确认提交');
      }
      previews.delete(previewId);
      const result = executePreview({
        checked, requestId, subject, signal, payloadHash: hash,
        confirmUnverifiedExemption: parsed.confirmUnverifiedExemption === true,
        confirmEstimatedDividend: parsed.confirmEstimatedDividend === true,
      });
      pendingConfirmations.set(requestId, { subject, hash, action, result });
      return await result;
    } catch (err) {
      recordIfDeterministicContractError(requestId, subject, action, hash, err);
      throw err;
    } finally {
      pendingConfirmations.delete(requestId);
    }
  }

  return {
    stateView,
    refreshQuotes,
    saveSettings,
    upsertEvent,
    deleteEvent,
    saveAutoRule,
    deleteAutoRule,
    previewOpen: (body: unknown, signal: AbortSignal) => {
      const parsed = exactKeys(body, ['eventId'], ['notionalLeg1Usd', 'mode']);
      return buildPreview({
        action: 'open',
        eventId: typeof parsed.eventId === 'string' ? parsed.eventId : undefined,
        notionalLeg1Usd: parsed.notionalLeg1Usd !== undefined ? Number(parsed.notionalLeg1Usd) : undefined,
        mode: parsed.mode === 'live' || parsed.mode === 'shadow' ? parsed.mode : undefined,
        signal,
      }).then(rememberPreview);
    },
    previewClose: (body: unknown, signal: AbortSignal) => {
      const parsed = exactKeys(body, ['positionId']);
      return buildPreview({
        action: 'close',
        positionId: typeof parsed.positionId === 'string' ? parsed.positionId : undefined,
        signal,
      }).then(rememberPreview);
    },
    executeOpen: (body: unknown, requestId: string, subject: string, signal: AbortSignal) =>
      confirmPreview('open', body, requestId, subject, signal),
    executeClose: (body: unknown, requestId: string, subject: string, signal: AbortSignal) =>
      confirmPreview('close', body, requestId, subject, signal),
    previewRebalance: (body: unknown, signal: AbortSignal) => {
      const parsed = exactKeys(body, ['positionId']);
      return buildRebalancePreview({
        positionId: typeof parsed.positionId === 'string' ? parsed.positionId : undefined,
        signal,
      }).then(checked => {
        rebalancePreviews.set(checked.preview.previewId, checked);
        return structuredClone(checked.preview);
      });
    },
    executeRebalance: confirmRebalance,
    saveRebalancePlan,
    evaluateRebalancePlans,
    reconcilePosition,
    dismissPosition,
    /** 等进行中的双腿执行全部收敛（成功、失败或转人工都算）。 */
    async settled(): Promise<void> { while (executing.size) await Promise.all([...executing]); },
    evaluateAutoRules,
    evaluateOpportunityAlerts,
    busyBinanceSymbols,
    oilSwitchBlockers,
    activeLiveAccountGuard,
    usesOilBinance,
    tradeRequest(requestId: string, subject: string): TradeRequestRecord | null {
      return store.getTradeRequest(requestId, subject);
    },
    accounts,
  };
}

export type ExDivEngine = ReturnType<typeof createExDivEngine>;
