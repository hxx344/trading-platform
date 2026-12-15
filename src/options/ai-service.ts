// Coordinator for Bybit options AI proposals: single-flight analysis, scheduled periodic loop, live server-side
// re-evaluation against current Bybit option chain and risk budgets, proposal memory updates, auth-expiry handling,
// and deduplicated Feishu notifications. Never places orders automatically.
import { randomUUID } from 'node:crypto';
import { anySignal } from '../any-signal.mjs';
import { ContractError } from '../contracts.ts';
import { cmp, decimal, isMultiple, sub } from '../decimal.ts';
import { describe } from '../live/values.ts';
import type { FlashView } from '../news/feed.ts';
import type { AccountHealth, Position, summarizeGreeks } from './account.ts';
type GreeksSummary = ReturnType<typeof summarizeGreeks>;
import type { OptionsClient } from './client.ts';
import type { TrackedGroupView } from './engine.ts';
import { QUOTE_STALE_MS, type ChainSnapshot, type OptionMarket, type OptionRow } from './market.ts';
import {
  CUSTOM_MAX_EXPIRY_MS,
  CUSTOM_MIN_EXPIRY_MS,
  StrategyError,
  evaluateCustomCombo,
  type CustomComboEvaluation,
  type CustomLegInput,
  type CustomRiskType,
  type Estimates,
  type Side,
} from './strategy.ts';
import { buildAiPrompt, type BuildContextInput, type TrackedGroupContext } from './ai-context.ts';
import { createAgyCliRunner, type AiRunner } from './ai-runner.ts';
import {
  AI_PROPOSAL_JSON_SCHEMA,
  okAiAuth,
  parseAiModelOutput,
  parseAiSettingsInput,
  proposalFingerprint,
  type AiAuthStatus,
  type AiMemory,
  type AiModelOutput,
  type AiProposalRecord,
  type AiRunRecord,
  type AiSettings,
  type AiTrigger,
} from './ai-schema.ts';
import type { OptionsAiStore } from './ai-store.ts';
import { join } from 'node:path';

export const AI_TICK_MS = 15_000;
const MANUAL_COOLDOWN_MS = 15_000;
const KLINE_CACHE_MS = 15 * 60_000;
const NEWS_READ_TIMEOUT_MS = 3_000;
const KLINE_READ_TIMEOUT_MS = 10_000;
const NOTIFY_DEDUP_MS = 6 * 3_600_000;
const PROPOSAL_MIN_TTL_MS = 24 * 3_600_000;
const MAX_EXPIRY_DAYS = Math.floor(CUSTOM_MAX_EXPIRY_MS / 86_400_000);
const STATUS_LABELS: Record<AiProposalRecord['status'], string> = {
  active: '待确认',
  invalid: '风控拦截',
  ignored: '已忽略',
  executed: '已提交执行',
  superseded: '已被新提案替代',
  expired: '已过期',
};

export interface OptionsAiStateReader {
  stateView(): {
    account: string;
    busy: boolean;
    rfqActive: boolean;
    tracked: { groupId: string | null; mode: string | null; legs: { symbol: string; side: string; size: string }[] };
    trackedGroups?: TrackedGroupView[];
    positions: { rows: Position[]; at: number } | null;
    greeks: GreeksSummary;
    health: AccountHealth | null;
    reconciliation: { pendingOrders: number };
    settings: { maxRiskUsd: number; maxMarginUsd: number; legQty: string; orderTimeoutSeconds: number; feeRate: number; marginBufferPct: number; marginMode: Estimates['marginMode'] };
  };
}

export interface OptionsAiServiceOptions {
  store: OptionsAiStore;
  market: OptionMarket;
  client: Pick<OptionsClient, 'indexKline'>;
  engine: OptionsAiStateReader;
  estimates: Estimates;
  hardLimits: { maxRiskUsd: number; maxMarginUsd: number };
  orderTimeoutMs: number;
  dir: string;
  runner?: AiRunner;
  readNewsFlash?: () => Promise<FlashView | null>;
  notify?: (text: string) => void;
  log?: (line: string) => void;
  now?: () => number;
  newId?: () => string;
  manualCooldownMs?: number;
}

export interface LiveProposalEvaluation {
  executable: boolean;
  blockers: string[];
  evaluation: CustomComboEvaluation | null;
  effectiveLimits: { maxRiskUsd: number; maxMarginUsd: number; allowNakedShort: boolean };
}

export function createOptionsAiService(options: OptionsAiServiceOptions) {
  const {
    store, market, client, engine, estimates, hardLimits, orderTimeoutMs, dir,
    readNewsFlash, notify = () => undefined, log = () => undefined,
    now = Date.now, newId = () => randomUUID().replaceAll('-', ''),
    manualCooldownMs = MANUAL_COOLDOWN_MS,
  } = options;
  const runner: AiRunner = options.runner ?? createAgyCliRunner({ workDir: join(dir, 'options-ai-work'), now });

  let shutdown = false;
  let activeRun: { runId: string; trigger: AiTrigger; startedAt: number; controller: AbortController; promise: Promise<void> } | null = null;
  let lastManualAt = -Infinity;
  let lastScheduledStartedAt = -Infinity;
  let klineCache: { rows: unknown[]; at: number } | null = null;
  let lastNewsAvailable: boolean | null = null;

  const minExpiryMs = () => Math.max(CUSTOM_MIN_EXPIRY_MS, orderTimeoutMs);

  function effectiveLimits(settings: AiSettings): { maxRiskUsd: number; maxMarginUsd: number; allowNakedShort: boolean } {
    return {
      maxRiskUsd: settings.maxRiskUsd !== null ? Math.min(hardLimits.maxRiskUsd, settings.maxRiskUsd) : hardLimits.maxRiskUsd,
      maxMarginUsd: settings.maxMarginUsd !== null ? Math.min(hardLimits.maxMarginUsd, settings.maxMarginUsd) : hardLimits.maxMarginUsd,
      allowNakedShort: settings.allowNakedShort,
    };
  }

  function validateLot(row: OptionRow, qty: string): string | null {
    let value: string;
    try { value = decimal(qty, 'positive'); } catch { return `${row.symbol} 数量无效`; }
    if (cmp(value, row.minQty) < 0 || cmp(value, row.maxQty) > 0) return `${row.symbol} 数量须在 ${row.minQty} 到 ${row.maxQty} 之间`;
    if (!isMultiple(sub(value, row.minQty), row.qtyStep)) return `${row.symbol} 数量 ${value} 不符合步长 ${row.qtyStep}`;
    return null;
  }

  function readTrackedGroups(state: ReturnType<OptionsAiStateReader['stateView']>): TrackedGroupView[] {
    if (Array.isArray(state.trackedGroups)) return state.trackedGroups;
    if (state.tracked.groupId && state.tracked.legs.length) {
      return [{
        groupId: state.tracked.groupId,
        mode: state.tracked.mode as TrackedGroupView['mode'],
        acceptedAt: null,
        aiProposalId: null,
        riskType: null,
        reservedMarginUsd: null,
        reservedLossUsd: null,
        legs: state.tracked.legs.map(leg => ({
          symbol: leg.symbol,
          side: leg.side as Side,
          size: leg.size,
          expiry: null,
        })),
      }];
    }
    return [];
  }

  function lookupOriginProposal(proposalId: string | null): AiProposalRecord | null {
    if (!proposalId || !store.available) return null;
    try { return store.getProposal(proposalId); }
    catch { return null; }
  }

  function buildTrackedGroupContexts(state: ReturnType<OptionsAiStateReader['stateView']>): TrackedGroupContext[] {
    const groups = readTrackedGroups(state);
    const posByLeg = new Map((state.positions?.rows ?? []).map(pos => [`${pos.symbol}|${pos.side}`, pos]));
    return groups.map(group => {
      const origin = lookupOriginProposal(group.aiProposalId);
      return {
        groupId: group.groupId,
        mode: group.mode,
        acceptedAt: group.acceptedAt,
        aiProposalId: group.aiProposalId,
        riskType: group.riskType,
        reservedMarginUsd: group.reservedMarginUsd,
        reservedLossUsd: group.reservedLossUsd,
        legs: group.legs.map(leg => {
          const pos = posByLeg.get(`${leg.symbol}|${leg.side}`);
          return {
            symbol: leg.symbol,
            side: leg.side,
            size: leg.size,
            expiry: leg.expiry,
            avgPrice: pos?.avgPrice ?? null,
            markPrice: pos?.markPrice ?? null,
            unrealisedPnl: pos?.unrealisedPnl ?? null,
          };
        }),
        originProposal: origin ? {
          id: origin.id,
          title: origin.output.title,
          strategyLabel: origin.output.strategyLabel,
          thesis: origin.output.thesis,
          takeProfitCondition: origin.output.takeProfitCondition,
          invalidationCondition: origin.output.invalidationCondition,
        } : null,
      };
    });
  }

  function checkSymbolOverlap(
    legs: readonly Pick<CustomLegInput, 'symbol'>[],
    groups: readonly TrackedGroupView[],
    positions: readonly Position[],
  ): string[] {
    const errors: string[] = [];
    const trackedOwner = new Map<string, string>();
    for (const group of groups) {
      for (const leg of group.legs) {
        if (!trackedOwner.has(leg.symbol)) trackedOwner.set(leg.symbol, group.groupId);
      }
    }
    const exchangeSymbols = new Set(positions.map(pos => pos.symbol));
    for (const leg of legs) {
      const owner = trackedOwner.get(leg.symbol);
      if (owner) {
        errors.push(`合约 ${leg.symbol} 已在跟踪组合 ${owner} 中，同合约不允许跨组复用`);
      } else if (exchangeSymbols.has(leg.symbol)) {
        errors.push(`合约 ${leg.symbol} 交易所已有持仓，为防仓位合并冲突暂不允许开仓`);
      }
    }
    return errors;
  }

  /** Evaluates a proposal against the latest Bybit chain, lot rules, expiries, account busy state and risk budgets. */
  function evaluateProposalLive(proposal: AiProposalRecord, settings: AiSettings, at = now()): LiveProposalEvaluation {
    const limits = effectiveLimits(settings);
    const blockers: string[] = [];
    const state = engine.stateView();
    const groups = readTrackedGroups(state);
    const snapshot = market.snapshot();
    const stale = !snapshot || at < snapshot.at || at - snapshot.at > QUOTE_STALE_MS;

    if (proposal.status !== 'active') blockers.push(`提案状态为「${STATUS_LABELS[proposal.status]}」`);
    if (at >= proposal.expiresAt) blockers.push('提案已过期，请重新分析');
    if (state.busy || state.reconciliation.pendingOrders > 0) blockers.push('有进行中的期权任务、未确认委托或询价');
    if (stale) blockers.push('Bybit 期权行情已过期，等待行情刷新');

    if (proposal.output.action === 'hold' || proposal.output.action === 'wait') {
      return { executable: false, blockers: ['当前建议为持有或观望，无需下单'], evaluation: null, effectiveLimits: limits };
    }
    if (proposal.output.action === 'close') {
      if (!groups.length) {
        blockers.push('当前没有可平仓的跟踪策略持仓');
      } else {
        const target = proposal.output.closeGroupId ?? (groups.length === 1 ? groups[0]!.groupId : null);
        if (!target) {
          blockers.push('当前有多组跟踪持仓，该平仓提案未指定目标组合');
        } else if (target !== 'all' && !groups.some(group => group.groupId === target)) {
          blockers.push(`目标组合 ${target} 已不在当前跟踪组合中`);
        }
      }
      return { executable: blockers.length === 0, blockers, evaluation: null, effectiveLimits: limits };
    }

    // action === 'open': concurrent groups allowed as long as no contract symbol overlaps tracked or exchange positions.
    blockers.push(...checkSymbolOverlap(proposal.output.legs, groups, state.positions?.rows ?? []));
    let evaluation: CustomComboEvaluation | null = null;
    if (snapshot) {
      const bySymbol = new Map(snapshot.rows.map(row => [row.symbol, row]));
      const minLeft = minExpiryMs();
      for (const leg of proposal.output.legs) {
        const row = bySymbol.get(leg.symbol);
        if (!row) { blockers.push(`合约 ${leg.symbol} 不在当前 Bybit 期权链中`); continue; }
        const lotProblem = validateLot(row, leg.qty);
        if (lotProblem) blockers.push(lotProblem);
        if (row.expiry - at < minLeft) blockers.push(`${leg.symbol} 距离到期不足 ${Math.ceil(minLeft / 3_600_000)} 小时`);
        if (row.expiry - at > CUSTOM_MAX_EXPIRY_MS) blockers.push(`${leg.symbol} 距离到期超过 ${MAX_EXPIRY_DAYS} 天上限`);
      }
      try {
        evaluation = evaluateCustomCombo(snapshot.rows, {
          legs: proposal.output.legs.map(leg => ({ symbol: leg.symbol, side: leg.side, qty: leg.qty })),
          index: snapshot.index,
          estimates,
          marketAt: snapshot.at,
        });
        if (!limits.allowNakedShort && evaluation.hasNakedShort) {
          blockers.push('当前设置禁止包含未对冲卖出腿的组合');
        }
        if (evaluation.estimatedMarginUsd > limits.maxMarginUsd) {
          blockers.push(`预留保证金 ${evaluation.estimatedMarginUsd.toFixed(2)} USD 超过上限 ${limits.maxMarginUsd} USD`);
        }
        if (!evaluation.hasNakedShort && evaluation.maxLossUsd !== null && evaluation.maxLossUsd > limits.maxRiskUsd) {
          blockers.push(`保守最大亏损 ${evaluation.maxLossUsd.toFixed(2)} USD 超过上限 ${limits.maxRiskUsd} USD`);
        }
      } catch (error) {
        blockers.push(error instanceof StrategyError ? error.message : describe(error));
      }
    }
    return { executable: blockers.length === 0 && evaluation !== null, blockers: [...new Set(blockers)], evaluation, effectiveLimits: limits };
  }

  /** Re-validates a proposal structurally (ignores account busy/stale so freshly generated invalid proposals are marked). */
  function validateProposalStructure(outputLegs: readonly CustomLegInput[], snapshot: ChainSnapshot, settings: AiSettings, at: number): {
    errors: string[];
    riskType: CustomRiskType | null;
    crossExpiry: boolean;
  } {
    const limits = effectiveLimits(settings);
    const errors: string[] = [];
    const bySymbol = new Map(snapshot.rows.map(row => [row.symbol, row]));
    const minLeft = minExpiryMs();
    for (const leg of outputLegs) {
      const row = bySymbol.get(leg.symbol);
      if (!row) { errors.push(`合约 ${leg.symbol} 不在当前 Bybit 期权链中`); continue; }
      const lotProblem = validateLot(row, leg.qty);
      if (lotProblem) errors.push(lotProblem);
      if (row.expiry - at < minLeft) errors.push(`${leg.symbol} 距离到期不足 ${Math.ceil(minLeft / 3_600_000)} 小时`);
      if (row.expiry - at > CUSTOM_MAX_EXPIRY_MS) errors.push(`${leg.symbol} 距离到期超过 ${MAX_EXPIRY_DAYS} 天上限`);
    }
    let riskType: CustomRiskType | null = null;
    let crossExpiry = false;
    try {
      const evaluation = evaluateCustomCombo(snapshot.rows, { legs: outputLegs, index: snapshot.index, estimates, marketAt: snapshot.at });
      riskType = evaluation.riskType;
      crossExpiry = evaluation.crossExpiry;
      if (!limits.allowNakedShort && evaluation.hasNakedShort) errors.push('当前设置禁止包含未对冲卖出腿的组合');
      if (evaluation.estimatedMarginUsd > limits.maxMarginUsd) errors.push(`预留保证金 ${evaluation.estimatedMarginUsd.toFixed(2)} USD 超过上限 ${limits.maxMarginUsd} USD`);
      if (!evaluation.hasNakedShort && evaluation.maxLossUsd !== null && evaluation.maxLossUsd > limits.maxRiskUsd) errors.push(`保守最大亏损 ${evaluation.maxLossUsd.toFixed(2)} USD 超过上限 ${limits.maxRiskUsd} USD`);
    } catch (error) {
      errors.push(error instanceof StrategyError ? error.message : describe(error));
    }
    return { errors: [...new Set(errors)], riskType, crossExpiry };
  }

  async function readKlines(signal: AbortSignal): Promise<unknown[] | null> {
    const at = now();
    if (klineCache && at - klineCache.at < KLINE_CACHE_MS) return klineCache.rows;
    if (!client.indexKline || signal.aborted) return null;
    try {
      const reply = await client.indexKline(anySignal([signal], KLINE_READ_TIMEOUT_MS));
      if (Array.isArray(reply.list) && reply.list.length) {
        klineCache = { rows: reply.list, at };
        return reply.list;
      }
    } catch (error) {
      if (!signal.aborted) log(`期权 AI：读取 BTC 指数日线失败，降级忽略 RV：${describe(error)}`);
    }
    return klineCache?.rows ?? null;
  }

  async function readNews(signal: AbortSignal): Promise<FlashView | null> {
    if (!readNewsFlash || signal.aborted) return null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    try {
      const result = await Promise.race([
        readNewsFlash(),
        new Promise<null>(resolve => {
          timer = setTimeout(() => resolve(null), NEWS_READ_TIMEOUT_MS);
          timer.unref?.();
          onAbort = () => resolve(null);
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
      if (!signal.aborted) lastNewsAvailable = result !== null;
      return signal.aborted ? null : result;
    } catch (error) {
      if (!signal.aborted) {
        lastNewsAvailable = false;
        log(`期权 AI：读取 EQN 快讯失败，降级继续：${describe(error)}`);
      }
      return null;
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  /** Wraps non-fatal SQLite writes inside background runs so a runtime disk/DB fault never crashes the main service. */
  function safeStoreWrite(what: string, write: () => void): boolean {
    try {
      write();
      return true;
    } catch (error) {
      log(`期权 AI ${what}失败：${describe(error)}`);
      return false;
    }
  }

  function updateMemoryWith(proposal: AiProposalRecord, outcomeNote: string | null = null): void {
    if (!store.available) return;
    safeStoreWrite('记忆保存', () => {
      const current = store.loadMemory();
      const entry = {
        proposalId: proposal.id,
        createdAt: proposal.createdAt,
        action: proposal.output.action,
        ...(proposal.output.closeGroupId ? { closeGroupId: proposal.output.closeGroupId } : {}),
        status: proposal.status,
        title: proposal.output.title,
        strategyLabel: proposal.output.strategyLabel,
        legs: proposal.output.legs.map(leg => `${leg.side} ${leg.qty} ${leg.symbol}`),
        takeProfitCondition: proposal.output.takeProfitCondition,
        invalidationCondition: proposal.output.invalidationCondition,
        outcomeNote,
      };
      const recent = [entry, ...current.recent.filter(item => item.proposalId !== proposal.id)].slice(0, 5);
      // Only active/executed proposals refresh the active thesis/TP/invalidation anchors so ignored/invalid runs do not clobber open-position memory.
      const keepActiveAnchors = proposal.status === 'active' || proposal.status === 'executed';
      const next: AiMemory = {
        updatedAt: now(),
        lastThesis: keepActiveAnchors ? proposal.output.thesis : current.lastThesis,
        lastTakeProfit: keepActiveAnchors ? proposal.output.takeProfitCondition : current.lastTakeProfit,
        lastInvalidation: keepActiveAnchors ? proposal.output.invalidationCondition : current.lastInvalidation,
        recent,
      };
      store.saveMemory(next, now());
    });
  }

  function postNotice(text: string): void {
    try { notify(text); } catch (error) { log(`期权 AI 飞书通知未能写入：${describe(error)}`); }
  }

  function maybeNotifyProposal(proposal: AiProposalRecord, settings: AiSettings, at: number): void {
    if (!settings.notifyFeishu || proposal.status !== 'active') return;
    if (proposal.output.action !== 'open' && proposal.output.action !== 'close') return;
    let state = { lastFingerprint: null as string | null, lastAt: null as number | null, lastAuthAlertEpisode: 0 };
    try { state = store.loadNotifyState(); } catch (error) { log(`期权 AI 通知状态读取失败：${describe(error)}`); }
    if (state.lastFingerprint === proposal.fingerprint && state.lastAt !== null && at - state.lastAt < NOTIFY_DEDUP_MS) return;
    const legsText = proposal.output.action === 'open'
      ? proposal.output.legs.map(leg => `${leg.side === 'Buy' ? '买' : '卖'} ${leg.qty} ${leg.symbol}`).join('、')
      : proposal.output.closeGroupId === 'all'
        ? '平掉全部跟踪持仓（逐组确认）'
        : proposal.output.closeGroupId
          ? `平掉组合 #${proposal.output.closeGroupId}`
          : '平掉当前跟踪持仓';
    const rawTitle = proposal.output.title.trim();
    const shortTitle = rawTitle.length > 48 ? `${rawTitle.slice(0, 47)}…` : rawTitle;
    const strategy = proposal.output.strategyLabel.trim();
    const headline = !shortTitle || shortTitle === strategy
      ? strategy
      : shortTitle.includes(strategy)
        ? shortTitle
        : `${strategy} · ${shortTitle}`;
    postNotice(`期权 AI 提案：${proposal.output.action === 'open' ? '建议开仓' : '建议平仓'}（${headline}｜${legsText}），请到期权「AI 提案」页核对确认`);
    safeStoreWrite('通知状态写入', () => store.saveNotifyState({ ...state, lastFingerprint: proposal.fingerprint, lastAt: at }));
  }

  function recordAuthExpired(message: string, at: number): void {
    let episode = 1;
    let since = at;
    safeStoreWrite('凭据状态更新', () => {
      const prior = store.loadAuthStatus();
      episode = prior.ok ? prior.episode + 1 : Math.max(1, prior.episode);
      since = prior.ok ? at : (prior.since ?? at);
      const next: AiAuthStatus = { ok: false, since, message, episode };
      store.saveAuthStatus(next);
    });
    safeStoreWrite('暂停定时分析', () => store.forceDisableSchedule(at));
    let lastAuthAlertEpisode = 0;
    let notifyState = { lastFingerprint: null as string | null, lastAt: null as number | null, lastAuthAlertEpisode: 0 };
    try {
      notifyState = store.loadNotifyState();
      lastAuthAlertEpisode = notifyState.lastAuthAlertEpisode;
    } catch (error) {
      log(`期权 AI 凭据告警状态读取失败：${describe(error)}`);
    }
    if (lastAuthAlertEpisode < episode) {
      postNotice(`期权 AI 异常：agy 登录凭据已过期或未登录，定时分析已自动暂停（${message}）；请在服务器执行 agy acp --login 后到期权「AI 提案」页手动点击「立即分析」恢复`);
      safeStoreWrite('凭据告警状态写入', () => store.saveNotifyState({ ...notifyState, lastAuthAlertEpisode: episode }));
    }
  }

  function clearAuthExpired(at: number): void {
    let wasExpired = false;
    safeStoreWrite('凭据恢复写入', () => {
      const prior = store.loadAuthStatus();
      if (prior.ok) return;
      wasExpired = true;
      store.saveAuthStatus(okAiAuth(prior.episode));
    });
    if (!wasExpired) return;
    postNotice('期权 AI 提案：agy 登录凭据已恢复，提案分析恢复正常（若需定时分析请在页面重新打开）');
    log(`期权 AI 凭据于 ${new Date(at).toISOString()} 恢复正常`);
  }

  async function executeRun(runId: string, trigger: AiTrigger, controller: AbortController, startedAt: number): Promise<void> {
    const runRecord: AiRunRecord = {
      id: runId, trigger, startedAt, finishedAt: null, status: 'running', durationMs: null,
      provider: runner.provider, model: null, proposalId: null, error: null, newsCount: 0, chainExpiries: 0,
    };
    try {
      const { settings } = store.loadSettings();
      runRecord.model = settings.model;
      safeStoreWrite('运行记录写入', () => store.saveRun(runRecord));
      const snapshot = market.snapshot();
      if (!snapshot || now() - snapshot.at > QUOTE_STALE_MS || !(snapshot.index && snapshot.index > 0)) {
        throw new Error('Bybit 期权行情不可用或已过期');
      }
      const [klines, news] = await Promise.all([readKlines(controller.signal), readNews(controller.signal)]);
      if (controller.signal.aborted || shutdown) {
        Object.assign(runRecord, { status: 'cancelled' as const, finishedAt: now(), durationMs: Math.max(0, now() - startedAt), error: '分析已取消' });
        safeStoreWrite('运行记录写入', () => store.saveRun(runRecord));
        return;
      }
      const state = engine.stateView();
      const buildInput: BuildContextInput = {
        snapshot,
        klines,
        positions: state.positions?.rows ?? null,
        greeks: state.greeks,
        health: state.health,
        tracked: state.tracked,
        trackedGroups: buildTrackedGroupContexts(state),
        news,
        memory: store.loadMemory(),
        settings,
        hardLimits,
        minExpiryMs: minExpiryMs(),
        now: now(),
      };
      const { context, prompt } = buildAiPrompt(buildInput);
      runRecord.newsCount = context.news.items.length;
      runRecord.chainExpiries = context.termStructure.length;
      if (!context.candidates.length) throw new Error('当前 Bybit 期权链缺少可成交的候选合约');

      const result = await runner.run({
        runId,
        prompt,
        schema: AI_PROPOSAL_JSON_SCHEMA,
        timeoutMs: settings.timeoutSeconds * 1000,
        model: settings.model,
        effort: settings.effort,
        signal: controller.signal,
      });

      const finishedAt = now();
      if (controller.signal.aborted || shutdown) {
        Object.assign(runRecord, { status: 'cancelled' as const, finishedAt, durationMs: Math.max(0, finishedAt - startedAt), error: '分析已取消' });
        safeStoreWrite('运行记录写入', () => store.saveRun(runRecord));
        return;
      }
      if (!result.ok) {
        const status = result.kind === 'cancelled' ? 'cancelled' : result.kind === 'auth_expired' ? 'auth_expired' : 'failed';
        Object.assign(runRecord, { status, finishedAt, durationMs: result.durationMs, error: result.message });
        safeStoreWrite('运行记录写入', () => store.saveRun(runRecord));
        if (result.kind === 'auth_expired') recordAuthExpired(result.message, finishedAt);
        log(`期权 AI 分析失败（${result.kind}）：${result.message}`);
        return;
      }

      clearAuthExpired(finishedAt);
      let output: AiModelOutput;
      try { output = parseAiModelOutput(result.output); }
      catch (error) {
        const message = describe(error);
        Object.assign(runRecord, { status: 'failed' as const, finishedAt, durationMs: result.durationMs, error: message });
        safeStoreWrite('运行记录写入', () => store.saveRun(runRecord));
        log(`期权 AI 输出校验失败：${message}`);
        return;
      }

      // Re-read the latest persisted settings after the long runner call (L089/L091) so tighter limits or muted Feishu apply immediately.
      if (!store.available) {
        log('期权 AI 存储已不可用，丢弃未持久化提案且不发飞书通知');
        return;
      }
      const latestSettings = store.loadSettings().settings;
      const fresh = market.snapshot() ?? snapshot;
      const latestState = engine.stateView();
      const latestGroups = readTrackedGroups(latestState);
      let validationErrors: string[] = [];
      let riskType: CustomRiskType | null = null;
      let crossExpiry = false;
      if (output.action === 'open') {
        const checked = validateProposalStructure(output.legs, fresh, latestSettings, finishedAt);
        validationErrors = [
          ...new Set([
            ...checked.errors,
            ...checkSymbolOverlap(output.legs, latestGroups, latestState.positions?.rows ?? []),
          ]),
        ];
        riskType = checked.riskType;
        crossExpiry = checked.crossExpiry;
      } else if (output.action === 'close') {
        if (!latestGroups.length) {
          validationErrors = ['当前没有可平仓的跟踪策略持仓'];
        } else if (!output.closeGroupId) {
          if (latestGroups.length === 1) {
            output = { ...output, closeGroupId: latestGroups[0]!.groupId };
          } else {
            validationErrors = ['当前有多组跟踪持仓，平仓提案须指定目标组合编号或 all'];
          }
        } else if (output.closeGroupId !== 'all' && !latestGroups.some(group => group.groupId === output.closeGroupId)) {
          validationErrors = [`平仓目标组合 ${output.closeGroupId} 不在当前跟踪组合中`];
        }
      }

      const proposalId = newId().slice(0, 16);
      const ttlMs = Math.max(PROPOSAL_MIN_TTL_MS, latestSettings.intervalMinutes * 2 * 60_000);
      const proposal: AiProposalRecord = {
        id: proposalId,
        runId,
        createdAt: finishedAt,
        expiresAt: finishedAt + ttlMs,
        trigger,
        status: validationErrors.length ? 'invalid' : 'active',
        fingerprint: proposalFingerprint(output.action, output.legs, output.closeGroupId),
        output,
        snapshotIndex: fresh.index,
        snapshotAt: fresh.at,
        riskType,
        crossExpiry,
        validationErrors,
        taskId: null,
        ignoredAt: null,
        executedAt: null,
      };
      if (!safeStoreWrite('提案写入', () => store.saveProposal(proposal, { supersedeOthers: proposal.status === 'active' }))) {
        Object.assign(runRecord, { status: 'failed' as const, finishedAt, durationMs: result.durationMs, error: '提案写入 options-ai.sqlite 失败' });
        safeStoreWrite('运行记录写入', () => store.saveRun(runRecord));
        return;
      }
      updateMemoryWith(proposal, validationErrors.length ? `服务端风控拒绝：${validationErrors.join('；')}` : null);
      maybeNotifyProposal(proposal, latestSettings, finishedAt);

      Object.assign(runRecord, { status: 'succeeded' as const, finishedAt, durationMs: result.durationMs, proposalId });
      safeStoreWrite('运行记录写入', () => store.saveRun(runRecord));
      log(`期权 AI 提案完成（${proposal.id}）：${output.action} / ${output.strategyLabel}${validationErrors.length ? ` [被拦截: ${validationErrors.join('；')}]` : ''}`);
    } catch (error) {
      const finishedAt = now();
      const message = describe(error);
      Object.assign(runRecord, { status: controller.signal.aborted ? 'cancelled' as const : 'failed' as const, finishedAt, durationMs: Math.max(0, finishedAt - startedAt), error: message });
      safeStoreWrite('运行记录写入', () => store.saveRun(runRecord));
      log(`期权 AI 分析出错：${message}`);
    } finally {
      if (activeRun?.runId === runId) activeRun = null;
    }
  }

  function startRun(trigger: AiTrigger): { started: true; runId: string } {
    if (shutdown) throw new ContractError(409, 'shutting_down', '服务正在停止');
    if (activeRun) throw new ContractError(409, 'ai_busy', '已有正在进行的 AI 分析，请等待完成或先中止');
    if (!store.available) throw new ContractError(503, 'ai_store_unavailable', store.error ?? 'AI 提案存储不可用');
    const at = now();
    if (trigger === 'manual' && at - lastManualAt < manualCooldownMs) {
      const waitSec = Math.ceil((manualCooldownMs - (at - lastManualAt)) / 1000);
      throw new ContractError(409, 'ai_cooldown', `请等待 ${waitSec} 秒后再手动触发分析`);
    }
    const snapshot = market.snapshot();
    if (!snapshot || at < snapshot.at || at - snapshot.at > QUOTE_STALE_MS || !(snapshot.index && snapshot.index > 0)) {
      throw new ContractError(409, 'market_stale', 'Bybit 期权行情已过期，请稍后重试');
    }
    const runId = newId().slice(0, 16);
    const controller = new AbortController();
    if (trigger === 'manual') lastManualAt = at;
    else lastScheduledStartedAt = at;
    const entry = { runId, trigger, startedAt: at, controller, promise: Promise.resolve() };
    activeRun = entry;
    entry.promise = executeRun(runId, trigger, controller, at).catch(error => {
      if (activeRun?.runId === runId) activeRun = null;
      log(`期权 AI 分析异常中止：${describe(error)}`);
    });
    return { started: true, runId };
  }

  function cancelRun(runId: string): { cancelled: true; runId: string } {
    if (!activeRun) throw new ContractError(409, 'ai_idle', '当前没有正在运行的 AI 分析');
    if (activeRun.runId !== runId) throw new ContractError(409, 'run_mismatch', '要中止的分析编号与当前运行的不一致，请刷新后核对');
    activeRun.controller.abort();
    return { cancelled: true, runId };
  }

  function saveSettings(body: unknown) {
    const parsed = parseAiSettingsInput(body, hardLimits);
    const saved = store.saveSettings(parsed.settings, parsed.expectedRevision, now());
    return { revision: saved.revision, settings: saved.settings };
  }

  function ignoreProposal(proposalId: string) {
    if (!store.available) throw new ContractError(503, 'ai_store_unavailable', store.error ?? 'AI 提案存储不可用');
    const record = store.getProposal(proposalId);
    if (!record) throw new ContractError(404, 'proposal_missing', 'AI 提案不存在');
    if (record.status === 'ignored') return record;
    if (record.status !== 'active' && record.status !== 'invalid') {
      throw new ContractError(409, 'proposal_closed', `该提案当前状态为「${STATUS_LABELS[record.status]}」，不能忽略`);
    }
    const updated: AiProposalRecord = { ...record, status: 'ignored', ignoredAt: now() };
    store.saveProposal(updated);
    updateMemoryWith(updated, '用户已忽略此提案');
    return updated;
  }

  /** Resolves an active open proposal server-side for POST /api/options/plans (client never supplies legs). */
  function resolveOpenProposal(proposalId: string): {
    proposalId: string;
    customLegs: CustomLegInput[];
    customLimits: { maxRiskUsd: number; maxMarginUsd: number; allowNakedShort: boolean };
  } {
    if (!store.available) throw new ContractError(503, 'ai_store_unavailable', store.error ?? 'AI 提案存储不可用');
    const record = store.getProposal(proposalId);
    if (!record) throw new ContractError(404, 'proposal_missing', 'AI 提案不存在');
    if (record.status !== 'active') throw new ContractError(409, 'proposal_inactive', `该提案已不可执行（状态：${STATUS_LABELS[record.status]}）`);
    if (now() >= record.expiresAt) throw new ContractError(409, 'proposal_expired', 'AI 提案已过期，请重新分析');
    if (record.output.action !== 'open' || !record.output.legs.length) {
      throw new ContractError(409, 'proposal_not_open', '该提案不是开仓建议');
    }
    const { settings } = store.loadSettings();
    const limits = effectiveLimits(settings);
    return {
      proposalId: record.id,
      customLegs: record.output.legs.map(leg => ({ symbol: leg.symbol, side: leg.side, qty: leg.qty })),
      customLimits: limits,
    };
  }

  /** Marks an active proposal as executed when its manual confirmation task is admitted by the options engine. */
  function markExecuted(proposalId: string, taskId: string): void {
    if (!store.available) return;
    const record = store.getProposal(proposalId);
    if (!record || record.status !== 'active') return;
    const updated: AiProposalRecord = { ...record, status: 'executed', taskId, executedAt: now() };
    safeStoreWrite('提案执行标记', () => store.saveProposal(updated));
    updateMemoryWith(updated, `用户已手动确认执行（任务 ${taskId}）`);
  }

  /**
   * A task that ended without a single fill never used its proposal: the proposal becomes active again so the user can
   * bring it into a new plan. A later analysis replaces it: it is reopened only while every newer proposal is invalid
   * (those never superseded it either). Its expiry and the live re-evaluation still apply. The caller vouches that the
   * task ended failed or stopped with nothing filled. Never throws: it runs from the engine's end-of-task path.
   */
  function reopenUnfilled(taskId: string): void {
    if (!store.available) return;
    safeStoreWrite('提案恢复可执行', () => {
      const recent = store.listProposals(5);
      const at = recent.findIndex(item => item.status === 'executed' && item.taskId === taskId);
      const record = recent[at];
      if (!record || recent.slice(0, at).some(item => item.status !== 'invalid')) return;
      const updated: AiProposalRecord = { ...record, status: 'active', taskId: null, executedAt: null };
      store.saveProposal(updated);
      updateMemoryWith(updated, `任务 ${taskId} 未成交即结束，提案恢复为可重新带入下单`);
      log(`期权 AI 提案 ${record.id}：任务 ${taskId} 未成交即结束，已恢复为可执行`);
    });
  }

  /** Marks an active close proposal as executed when the user confirms a manual close task for its target group(s). */
  function markCloseExecuted(taskId: string, openingGroup?: string | null): void {
    if (!store.available) return;
    const active = store.listProposals(5).find(item => item.status === 'active' && item.output.action === 'close');
    if (!active) return;
    const groups = readTrackedGroups(engine.stateView());
    const target = active.output.closeGroupId ?? (groups.length === 1 ? groups[0]!.groupId : null);
    if (target === 'all') {
      const remaining = openingGroup ? groups.filter(group => group.groupId !== openingGroup) : [];
      if (remaining.length === 0) {
        markExecuted(active.id, taskId);
      } else {
        updateMemoryWith(active, `已提交平仓组合 ${openingGroup}（任务 ${taskId}），仍有 ${remaining.length} 组待平`);
      }
      return;
    }
    if (target && (!openingGroup || openingGroup === target)) {
      markExecuted(active.id, taskId);
    }
  }

  async function tick(): Promise<void> {
    if (shutdown || activeRun || !store.available) return;
    const { settings } = store.loadSettings();
    if (!settings.enabled) return;
    const auth = store.loadAuthStatus();
    if (!auth.ok) return;
    const at = now();
    const lastRun = store.listRuns(1)[0];
    const lastStart = Math.max(lastScheduledStartedAt, lastRun?.startedAt ?? -Infinity);
    if (at - lastStart < settings.intervalMinutes * 60_000) return;
    try { startRun('scheduled'); }
    catch (error) { log(`期权 AI 定时分析跳过：${describe(error)}`); }
  }

  function view() {
    const at = now();
    const { revision, settings } = store.loadSettings();
    const auth = store.loadAuthStatus();
    const proposals = store.listProposals(20);
    const runs = store.listRuns(15);
    const memory = store.loadMemory();
    const latest = proposals.find(item => item.status === 'active') ?? proposals[0] ?? null;
    const live = latest ? evaluateProposalLive(latest, settings, at) : null;
    const state = engine.stateView();
    const snapshot = market.snapshot();
    const lastRun = runs[0] ?? null;
    const nextRunAt = settings.enabled && auth.ok
      ? (lastRun ? lastRun.startedAt + settings.intervalMinutes * 60_000 : at)
      : null;
    return {
      available: store.available,
      storeError: store.error,
      provider: runner.provider,
      bin: runner.bin,
      revision,
      settings,
      hardLimits,
      effectiveLimits: effectiveLimits(settings),
      auth,
      running: activeRun ? { runId: activeRun.runId, trigger: activeRun.trigger, startedAt: activeRun.startedAt } : null,
      nextRunAt,
      news: { configured: readNewsFlash !== undefined, available: lastNewsAvailable },
      account: {
        account: state.account,
        tracked: state.tracked,
        trackedGroups: readTrackedGroups(state).map(group => {
          const origin = lookupOriginProposal(group.aiProposalId);
          return {
            ...group,
            originProposal: origin ? { id: origin.id, title: origin.output.title, strategyLabel: origin.output.strategyLabel } : null,
          };
        }),
        positionCount: state.positions?.rows.length ?? 0,
        greeks: state.greeks,
        health: state.health,
        busy: state.busy,
      },
      market: {
        index: snapshot?.index ?? null,
        at: snapshot?.at ?? null,
        stale: !snapshot || at < snapshot.at || at - snapshot.at > QUOTE_STALE_MS,
      },
      latest: latest ? { proposal: latest, live } : null,
      proposals,
      runs,
      memory,
      now: at,
    };
  }

  /**
   * What the navigation flags (GET /api/options/ai/notice): the active, unexpired proposal that asks for something the
   * tracked holdings are not. A close counts while its target is still tracked (the target evaluateProposalLive
   * resolves: the named group, 'all', or the only group); an opening counts unless every one of its legs is already
   * tracked on the same side. Hold and wait agree with the holdings and never count. It says a proposal is waiting,
   * not that it can be executed: the AI tab shows the live blockers.
   */
  function notice(): { pending: { id: string; action: 'open' | 'close'; title: string; strategyLabel: string; createdAt: number } | null } {
    if (!store.available) return { pending: null };
    const proposal = store.listProposals(20).find(item => item.status === 'active');
    if (!proposal || now() >= proposal.expiresAt) return { pending: null };
    const { action, title, strategyLabel, legs, closeGroupId } = proposal.output;
    if (action !== 'open' && action !== 'close') return { pending: null };
    const groups = readTrackedGroups(engine.stateView());
    if (action === 'close') {
      const target = closeGroupId ?? (groups.length === 1 ? groups[0]!.groupId : null);
      if (!groups.length || !target || (target !== 'all' && !groups.some(group => group.groupId === target))) return { pending: null };
    }
    if (action === 'open') {
      const held = new Set(groups.flatMap(group => group.legs.map(leg => `${leg.symbol}|${leg.side}`)));
      if (legs.every(leg => held.has(`${leg.symbol}|${leg.side}`))) return { pending: null };
    }
    return { pending: { id: proposal.id, action, title, strategyLabel, createdAt: proposal.createdAt } };
  }

  function abort(): void {
    shutdown = true;
    activeRun?.controller.abort();
  }

  async function close(): Promise<void> {
    abort();
    if (activeRun) {
      const running = activeRun;
      await running.promise.catch(() => undefined);
    }
    store.close();
  }

  return {
    view,
    notice,
    refresh: () => startRun('manual'),
    cancel: cancelRun,
    saveSettings,
    ignoreProposal,
    resolveOpenProposal,
    markExecuted,
    markCloseExecuted,
    reopenUnfilled,
    tick,
    abort,
    close,
  };
}

export type OptionsAiService = ReturnType<typeof createOptionsAiService>;
