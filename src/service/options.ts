import type { MarketClient } from '../market/ipc.ts';
// The options module inside the service (docs/options.md §3): started only when config.json has `options`; without it
// the service runs exactly as before. Before anything is opened the Bybit account is locked on this host and its key
// passes the start check (read-write, IP bound, options trading on, nothing else risky; unified account; UID as
// configured). A failed start (a bad key, Bybit unreachable, another process on the account, a state that cannot be
// restored) disables options only: the rest of the service runs, /api/options answers 503 with the reason and the start
// is retried every 60 s (createOptionsSupervisor). Only config.json / secrets.json that do not parse refuse start.
import { join } from 'node:path';
import { ContractError, exactKeys, reject } from '../contracts.ts';
import { add, cmp, decimal } from '../decimal.ts';
import type { FlashView } from '../news/feed.ts';
import { domainRequest, preflightRefusal, type DomainRequestEditor } from './domain-request-journal.ts';
import { TRADE_REQUEST_CONFLICT_CODE } from '../trade-request.ts';
import { holdAccountLocks } from '../live/setup.ts';
import type { FetchLike } from '../live/http.ts';
import { bybitAccountProblem, bybitIpProblem, bybitPermissionProblem } from '../live/permissions.ts';
import { describe, type LiveCredentials } from '../live/values.ts';
import type { AiRunner } from '../options/ai-runner.ts';
import { CLOSE_GROUP_ID_RE } from '../options/ai-schema.ts';
import { AI_TICK_MS, createOptionsAiService, type OptionsAiService } from '../options/ai-service.ts';
import { OPTIONS_AI_DATABASE, openOptionsAiStore } from '../options/ai-store.ts';
import { createOptionsClient, type OptionsClient } from '../options/client.ts';
import { HEDGE_MAX_PCT, HEDGE_MIN_PCT, validHedgeRatio } from '../options/hedge.ts';
import { SCHEDULE_TICK_MS, createOptionsEngine, type CustomHedgeInput, type EngineOptions, type OptionsEngine, type OptionsL205OrderCheck, type Task } from '../options/engine.ts';
import { MARKET_REFRESH_MS, createOptionMarket, type OptionMarket } from '../options/market.ts';
import { openOptionsStore, type OptionsStore } from '../options/store.ts';
import { CUSTOM_MAX_LEGS, DEFAULT_ESTIMATES, OPTION_SYMBOL_RE, STRATEGY_MODES, type CustomLegInput, type Side, type StrategyMode, type TaskStrategyMode } from '../options/strategy.ts';
import type { OpenGate } from './loss-breaker.ts';
import type { OptionsConfig } from './options-config.ts';
import { anySignal } from '../any-signal.mjs';

export const OPTIONS_DATABASE = 'options.sqlite';
const PREFLIGHT_MS = 30_000;
export const OPTIONS_RECONCILE_MS = 15_000;
const RECONCILE_MS = OPTIONS_RECONCILE_MS;
const HEALTH_MS = 15_000;
const PERFORMANCE_TICK_MS = 15_000;
/** An unfinished RFQ (G2c) is read every 3 s, as the workbench page polls it. */
const RFQ_TICK_MS = 3_000;
/** The shortest gap between two rounds, so a round that took its whole timeout does not start the next at once. */
const MIN_GAP_MS = 500;
/** How long a stopping service waits between looks at shutdown; the pause is woken by the stop itself. */
const IDLE_MS = 60_000;
/** An options start that failed is tried again this often until it passes or the service stops. */
export const OPTIONS_RETRY_MS = 60_000;

export type OptionsStartReason = 'locked' | 'unreachable' | 'key' | 'state' | 'other';
/** Said on the page (503) and in Feishu; the detail goes to the log only. */
export const OPTIONS_START_REASONS: Readonly<Record<OptionsStartReason, string>> = {
  locked: '本机另一个进程正占用此 Bybit 期权账户（同一 UID 只能由一个服务运行）',
  unreachable: '读不到 Bybit 账户信息（网络不通、Bybit 未在 30 秒内应答，或密钥无效、本服务器 IP 不在密钥白名单内），详见服务日志',
  key: 'Bybit 期权密钥没有通过启动检查（权限、IP 绑定、统一账户，或 UID 与 config.json options.accountId 不符），详见服务日志',
  state: 'options.sqlite 无法打开或期权状态无法恢复（例如属于另一个账户），详见服务日志',
  other: '期权模块启动失败，详见服务日志',
};
export class OptionsStartError extends Error {
  readonly reason: OptionsStartReason;
  readonly detail: string;
  constructor(reason: OptionsStartReason, detail: string) { super(`期权未启动：${OPTIONS_START_REASONS[reason]}（${detail}）`); this.reason = reason; this.detail = detail; }
}
/** What the key or account itself fails (as opposed to a read that did not get an answer). */
class OptionsKeyProblem extends Error {}

export interface OptionsRuntime {
  config: OptionsConfig;
  client: OptionsClient;
  market: OptionMarket;
  store: OptionsStore;
  locks: { release(): void };
}

/**
 * query-api and account/info: the key's permissions and IP binding and the account kind; returns the UID. Throws what to
 * change. The start check and the workbench import (import-options.ts) share it.
 */
export async function readOptionsAccount(client: OptionsClient, timeoutMs = PREFLIGHT_MS, stop?: AbortSignal): Promise<string> {
  const signal = anySignal([stop], timeoutMs);
  await client.syncClock(signal);
  const info = await client.queryApi(signal);
  const problem = bybitPermissionProblem(info, { options: true }) ?? bybitIpProblem(info);
  if (problem) throw new OptionsKeyProblem(problem);
  const uid = typeof info.userID === 'number' || typeof info.userID === 'string' ? String(info.userID) : '';
  const accountProblem = bybitAccountProblem((await client.accountInfo(signal)).unifiedMarginStatus);
  if (accountProblem) throw new OptionsKeyProblem(accountProblem);
  if (!/^[1-9]\d{0,19}$/.test(uid)) throw new OptionsKeyProblem('Bybit 没有返回有效的账户 UID');
  return uid;
}

/** The start check: readOptionsAccount, and the key must belong to the configured UID. */
export async function preflightOptions(client: OptionsClient, config: OptionsConfig, timeoutMs = PREFLIGHT_MS, stop?: AbortSignal): Promise<void> {
  const uid = await readOptionsAccount(client, timeoutMs, stop);
  if (uid !== config.accountId) throw new OptionsKeyProblem(`密钥属于 Bybit 账户 ***${uid.slice(-4) || '?'}，与配置的 ***${config.accountId.slice(-4)} 不符`);
}

/**
 * Locks pa-options/bybit/<UID>, runs the start check (30 s, no retry; `signal` gives up at once) and opens options.sqlite.
 * Any failure releases the lock and throws an OptionsStartError.
 */
export async function prepareOptions(config: OptionsConfig, credentials: LiveCredentials | undefined, dir: string, { fetchImpl, now = Date.now, preflightTimeoutMs, host, signal, marketClient }: { marketClient?: MarketClient; fetchImpl?: FetchLike; now?: () => number; preflightTimeoutMs?: number; host?: string; signal?: AbortSignal } = {}): Promise<OptionsRuntime> {
  if (!credentials) throw new Error('配置了 options，但密钥文件里没有 bybitOptions');
  let locks: { release(): void };
  try { locks = await holdAccountLocks([{ venue: 'bybit', accountId: config.accountId }], 'pa-options'); }
  catch (error) { throw new OptionsStartError(describe(error).includes('已被本机另一个实盘执行器占用') ? 'locked' : 'other', describe(error)); }
  try {
    const client = createOptionsClient({ credentials, now, marketClient, ...(fetchImpl ? { fetchImpl } : {}), ...(host ? { host } : {}) });
    try { await preflightOptions(client, config, preflightTimeoutMs, signal); }
    catch (error) { throw new OptionsStartError(error instanceof OptionsKeyProblem ? 'key' : 'unreachable', signal?.aborted ? '服务正在停止' : describe(error)); }
    if (signal?.aborted) throw new OptionsStartError('unreachable', '服务正在停止');
    let store: OptionsStore;
    try { store = openOptionsStore(join(dir, OPTIONS_DATABASE)); } catch (error) { throw new OptionsStartError('state', describe(error)); }
    return { config, client, market: createOptionMarket(client, { now, log: line => process.stderr.write(`${line}\n`) }), store, locks };
  } catch (error) { locks.release(); throw error; }
}

/** failed and stopped are the engine's end states for a task none of whose orders filled (see finishTask). */
export const endedUnfilled = (task: Pick<Task, 'status'>): boolean => task.status === 'failed' || task.status === 'stopped';

/** The engine's hooks into the AI proposals. `ai` answers null until the AI service exists: it is built after the engine it needs. */
export function optionsAiHooks(ai: () => OptionsAiService | null): Required<Pick<EngineOptions, 'onTaskAccepted' | 'onTaskFinished' | 'recheckCustomProposal'>> {
  return {
    onTaskAccepted: task => {
      if (task.type === 'open' && task.aiProposalId) ai()?.markExecuted(task.aiProposalId, task.id);
      else if (task.type === 'close') ai()?.markCloseExecuted(task.id, task.openingGroup);
    },
    onTaskFinished: task => { if (endedUnfilled(task) && !(task.type === 'open' && task.mode === 'manual_custom')) ai()?.reopenUnfilled(task.id); },
    recheckCustomProposal: proposalId => {
      const service = ai();
      if (!service) throw new ContractError(404, 'not_found', '未启用期权 AI 提案');
      return service.resolveOpenProposal(proposalId);
    },
  };
}

/** A task that ended while the AI service was not up yet (a restart's reconciliation) is caught up here. */
export function reopenUnfilledProposals(engine: Pick<OptionsEngine, 'state'>, ai: Pick<OptionsAiService, 'reopenUnfilled'>): void {
  for (const task of Object.values(engine.state().tasks)) if (endedUnfilled(task)) ai.reopenUnfilled(task.id);
}

export function createEngineFor(runtime: OptionsRuntime, { notify, log, now = Date.now, sleep, onTaskAccepted, onTaskFinished, recheckCustomProposal, checkL205Order, openGate }: { notify: (text: string) => void; log: (line: string) => void; now?: () => number; sleep?: (ms: number) => Promise<void>; onTaskAccepted?: (task: Task) => void; onTaskFinished?: (task: Task) => void; recheckCustomProposal?: (proposalId: string) => { customLimits?: { maxRiskUsd?: number; maxMarginUsd?: number; allowNakedShort?: boolean } }; checkL205Order?: (input: OptionsL205OrderCheck) => (() => void) | void; openGate?: OpenGate }): OptionsEngine {
  const { config } = runtime;
  return createOptionsEngine({
    client: runtime.client, market: runtime.market, store: runtime.store, uid: config.accountId, now, log, notify, ...(sleep ? { sleep } : {}), ...(onTaskAccepted ? { onTaskAccepted } : {}), ...(onTaskFinished ? { onTaskFinished } : {}), ...(recheckCustomProposal ? { recheckCustomProposal } : {}), ...(checkL205Order ? { checkL205Order } : {}), ...(openGate ? { openGate } : {}),
    settings: {
      maxRiskUsd: config.limits.maxRiskUsd, maxMarginUsd: config.limits.maxMarginUsd, legQty: config.legQty, strategyMode: config.strategyMode,
      orderTimeoutMs: config.orderTimeoutSeconds * 1000, estimates: { ...DEFAULT_ESTIMATES, feeRate: config.feeRate, marginBufferPct: config.marginBufferPct, marginMode: config.marginMode },
      autoOpen: { enabled: config.autoOpen, hourUtc: config.openHourUtc, minuteUtc: config.openMinuteUtc, windowSeconds: config.openWindowSeconds },
      marketFallback: config.marketFallback,
    },
  });
}

const QUANTITY = /^\d{1,4}(\.\d{1,8})?$/;
const OPTIONS_REQUEST_ID = /^[\w-]{8,80}$/;
const mode = (value: unknown, name = 'mode'): StrategyMode | undefined => {
  if (value === undefined || value === null) return undefined;
  if (!STRATEGY_MODES.includes(value as StrategyMode)) reject('invalid_value', `${name}须为 iron_condor、short_strangle 或 trend_m50`);
  return value as StrategyMode;
};
const quantity = (value: unknown): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !QUANTITY.test(value) || !(Number(value) > 0)) return reject('invalid_value', '数量须为正数（最多 8 位小数）');
  return value;
};
const usd = (value: unknown, name: string): number | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 10_000_000) return reject('invalid_value', `${name}须为有限数字`);
  return value;
};

const PROPOSAL_ID = /^[0-9a-f]{16}$/;
const RUN_ID = /^[0-9a-f]{16}$/;
const planMode = (value: unknown): TaskStrategyMode | undefined => {
  if (value === undefined || value === null) return undefined;
  if (value === 'ai_custom' || value === 'manual_custom') return value;
  return mode(value);
};

function parseCustomLegsInput(raw: unknown): CustomLegInput[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > CUSTOM_MAX_LEGS) {
    reject('invalid_value', `legs 须为 1 到 ${CUSTOM_MAX_LEGS} 条合约腿的数组`);
  }
  const legs = raw as unknown[];
  const seen = new Set<string>();
  return legs.map((item, index) => {
    const row = exactKeys(item, ['symbol', 'side', 'qty']);
    const symbol = typeof row.symbol === 'string' ? row.symbol.trim().toUpperCase() : '';
    if (!OPTION_SYMBOL_RE.test(symbol)) reject('invalid_value', `第 ${index + 1} 条腿合约格式无效`);
    if (seen.has(symbol)) reject('invalid_value', `legs 包含重复合约 ${symbol}`);
    seen.add(symbol);
    if (row.side !== 'Buy' && row.side !== 'Sell') reject('invalid_value', `第 ${index + 1} 条腿 side 须为 Buy 或 Sell`);
    const qty = quantity(row.qty);
    if (qty === undefined) reject('invalid_value', `第 ${index + 1} 条腿 qty 须为正数（最多 8 位小数）`);
    return { symbol, side: row.side as Side, qty: decimal(qty!, 'positive') };
  });
}

function parseCustomHedgeInput(raw: unknown, legs: readonly CustomLegInput[]): CustomHedgeInput | undefined {
  if (raw === undefined) return undefined;
  const row = exactKeys(raw, ['side', 'qty']);
  if (row.side !== 'Buy' && row.side !== 'Sell') reject('invalid_value', 'hedge.side 须为 Buy 或 Sell');
  const qty = quantity(row.qty);
  if (qty === undefined) reject('invalid_value', 'hedge.qty 须为正数（最多 8 位小数）');
  const normalized = decimal(qty!, 'positive');
  let plannedOptionQty = '0';
  for (const leg of legs) plannedOptionQty = add(plannedOptionQty, leg.qty);
  if (cmp(normalized, plannedOptionQty) > 0) {
    reject('invalid_value', `hedge.qty（${normalized}）不能超过期权各腿计划数量之和（${plannedOptionQty}）`);
  }
  return { side: row.side as Side, qty: normalized };
}

/** The page's reads and writes; request bodies are checked here, the engine answers ContractError on a refusal. */
export function optionsViews(engine: OptionsEngine, ai?: OptionsAiService) {
  function run<T>(operation: string, id: unknown, subject: string | undefined, intent: unknown,
    perform: (editor?: DomainRequestEditor) => T | Promise<T>, allowWithoutReceipt = false): T | Promise<T> {
    const request = domainRequest(id, subject, OPTIONS_REQUEST_ID);
    if (!request) return perform();
    if (operation !== 'rfq-cancel') {
      let nativeCancel = false;
      try { nativeCancel = engine.hasRfqCancelRequest(request.requestId); }
      catch (error) { if (!allowWithoutReceipt) throw error; }
      if (nativeCancel) throw new ContractError(409, TRADE_REQUEST_CONFLICT_CODE, '请求编号已被用于其他操作');
    }
    const state = engine.state();
    const currentRfq = state.rfq?.requestId === request.requestId;
    const task = Object.values(state.tasks).find(task => task.requestId === request.requestId);
    const nativeOperation = currentRfq || task?.rfq ? 'rfq-create' : task ? 'task-start' : undefined;
    if (nativeOperation && nativeOperation !== operation) throw new ContractError(409, TRADE_REQUEST_CONFLICT_CODE, '请求编号已被用于其他操作');
    if (nativeOperation && !engine.requests.has(request.requestId)) {
      // Legacy data has no authenticated owner. Let the current native object check the payload.
      if (currentRfq || !task?.rfq) return perform();
      throw new ContractError(409, TRADE_REQUEST_CONFLICT_CODE, '请求编号已被用于其他操作');
    }
    return engine.requests.run(request, operation, intent, perform, {
      allowWithoutReceipt,
      refusal: error => error instanceof ContractError ? preflightRefusal(error.status, error.code, error.message) : undefined,
    });
  }
  return {
    tradeRequestStatus: (operation: string, requestId: string, subject: string) => engine.tradeRequestStatus(operation, requestId, subject),
    market: (expiry: string | null) => engine.marketView(expiry !== null && /^\d{13}$/.test(expiry) ? Number(expiry) : null),
    preview: (qty: string | null, strategy: string | null, signal?: string | null) => engine.previewView(quantity(qty ?? undefined) ?? null, mode(strategy ?? undefined) ?? null, signal),
    customPreview: async (body: unknown) => {
      const value = exactKeys(body, ['legs'], ['hedge']);
      const legs = parseCustomLegsInput(value.legs);
      const hedge = parseCustomHedgeInput(value.hedge, legs);
      return engine.customPreview({ legs, ...(hedge ? { hedge } : {}) });
    },
    state: () => engine.stateView(),
    performance: () => engine.performanceView(),
    dailyRealized: (from: number, until: number) => engine.dailyRealizedView(from, until),
    plan: async (body: unknown) => {
      const value = exactKeys(body, ['operation'], ['quantity', 'mode', 'hedgeRatioPct', 'proposalId', 'groupId', 'legs', 'hedge']);
      if (value.operation !== 'open' && value.operation !== 'close') reject('invalid_value', 'operation 须为 open 或 close');
      if (value.operation === 'close') {
        if (value.quantity !== undefined || value.mode !== undefined || value.hedgeRatioPct !== undefined || value.proposalId !== undefined || value.legs !== undefined || value.hedge !== undefined) {
          reject('invalid_value', '平仓计划不接受数量、策略、提案编号、自定义腿或永续参数');
        }
        let groupId: string | undefined;
        if (value.groupId !== undefined && value.groupId !== null) {
          if (typeof value.groupId !== 'string' || !CLOSE_GROUP_ID_RE.test(value.groupId)) return reject('invalid_value', 'groupId 无效');
          groupId = value.groupId;
        }
        return engine.createPlan({ operation: 'close', ...(groupId ? { groupId } : {}) });
      }
      if (value.groupId !== undefined) reject('invalid_value', '开仓计划不接受 groupId');
      const strategy = planMode(value.mode);
      if (strategy === 'ai_custom') {
        if (!ai) throw new ContractError(404, 'not_found', '未启用期权 AI 提案');
        if (value.quantity !== undefined || value.hedgeRatioPct !== undefined || value.legs !== undefined || value.hedge !== undefined) reject('invalid_value', 'AI 提案方案不接受自定义数量、腿、提案外永续参数');
        if (typeof value.proposalId !== 'string' || !PROPOSAL_ID.test(value.proposalId)) return reject('invalid_value', 'proposalId 无效');
        const resolved = ai.resolveOpenProposal(value.proposalId);
        return engine.createPlan({ operation: 'open', mode: 'ai_custom', proposalId: resolved.proposalId, customLegs: resolved.customLegs, customLimits: resolved.customLimits });
      }
      if (strategy === 'manual_custom') {
        if (value.quantity !== undefined || value.hedgeRatioPct !== undefined || value.proposalId !== undefined) {
          reject('invalid_value', '自定义组合方案不接受 quantity、hedgeRatioPct 或 proposalId');
        }
        const customLegs = parseCustomLegsInput(value.legs);
        const customHedge = parseCustomHedgeInput(value.hedge, customLegs);
        return engine.createPlan({
          operation: 'open',
          mode: 'manual_custom',
          customLegs,
          ...(customHedge ? { customHedge } : {}),
        });
      }
      if (value.proposalId !== undefined || value.legs !== undefined || value.hedge !== undefined) {
        reject('invalid_value', 'proposalId、legs 和 hedge 仅用于自定义组合方案');
      }
      if (value.hedgeRatioPct !== undefined && !validHedgeRatio(value.hedgeRatioPct)) reject('invalid_value', `BTC 永续比例须为 ${HEDGE_MIN_PCT} 到 ${HEDGE_MAX_PCT} 的整数（百分比）`);
      const qty = quantity(value.quantity);
      return engine.createPlan({ operation: 'open', ...(qty ? { quantity: qty } : {}), ...(strategy ? { mode: strategy } : {}), ...(value.hedgeRatioPct === undefined ? {} : { hedgeRatioPct: value.hedgeRatioPct as number }) });
    },
    start: async (body: unknown, subject?: string) => {
      const value = exactKeys(body, ['planId', 'requestId', 'confirmLive'], ['minNetIncomeUsd', 'maxNetCostUsd', 'execution']);
      if (typeof value.planId !== 'string' || !/^[0-9a-f]{32}$/.test(value.planId)) reject('invalid_value', 'planId 无效');
      if (typeof value.requestId !== 'string' || !/^[\w-]{8,80}$/.test(value.requestId)) reject('invalid_value', 'requestId 无效');
      if (typeof value.confirmLive !== 'boolean') reject('invalid_value', 'confirmLive 须为 true / false');
      if (value.execution !== undefined && value.execution !== 'taker') reject('invalid_value', 'execution 只能是 taker');
      const min = usd(value.minNetIncomeUsd, '最低净收入'), max = usd(value.maxNetCostUsd, '最高净支出');
      const input = { planId: value.planId as string, requestId: value.requestId as string, confirmLive: value.confirmLive as boolean, ...(min === undefined ? {} : { minNetIncomeUsd: min }), ...(max === undefined ? {} : { maxNetCostUsd: max }), ...(value.execution === 'taker' ? { execution: 'taker' as const } : {}) };
      // The execution joins the intent only when asked for, so requests recorded before the field existed still match.
      return run('task-start', input.requestId, subject, [input.planId, input.confirmLive, min, max, ...(input.execution ? [input.execution] : [])],
        editor => editor ? engine.startTask(input, { editor }) : engine.startTask(input));
    },
    stop: (taskId: string, body: unknown, subject?: string) => {
      const { requestId } = exactKeys(body ?? {}, [], ['requestId']);
      return run('task-stop', requestId, subject, [taskId], editor => engine.stopTask(taskId, editor), true);
    },
    review: async (body: unknown, subject?: string) => {
      if (!subject) throw new ContractError(403, 'read_only', '仅登录会话可以发起原单复核');
      const { kind, id, link, requestId } = exactKeys(body, ['kind', 'id', 'link', 'requestId']);
      if ((kind !== 'hedge' && kind !== 'rfq') || typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id)
        || typeof link !== 'string' || !/^(?:tph-|tporfq)[a-z0-9]{8,16}$/i.test(link)) {
        return reject('invalid_value', '原单类型、任务或询价编号、关联号无效');
      }
      return run('evidence-review', requestId, subject, [kind, id, link], editor => {
        if (!editor) return reject('invalid_value', '复核需要请求编号');
        return engine.reviewEvidence(kind, id, link, editor);
      });
    },
    autoOpen: (body: unknown, subject?: string) => {
      const value = exactKeys(body, ['enabled'], ['requestId']);
      if (typeof value.enabled !== 'boolean') reject('invalid_value', 'enabled 须为 true / false');
      return run('auto-open', value.requestId, subject, [value.enabled], editor => engine.setAutoOpen(value.enabled as boolean, editor), !value.enabled);
    },
    // 组合询价 (G2c)
    rfq: () => engine.rfqView(),
    rfqCreate: async (body: unknown, subject?: string) => {
      const value = exactKeys(body, ['requestId', 'confirmLive'], ['quantity', 'mode']);
      if (typeof value.requestId !== 'string' || !/^[\w-]{8,80}$/.test(value.requestId)) reject('invalid_value', 'requestId 无效');
      if (typeof value.confirmLive !== 'boolean') reject('invalid_value', 'confirmLive 须为 true / false');
      const qty = quantity(value.quantity), strategy = mode(value.mode);
      const input = { requestId: value.requestId as string, confirmLive: value.confirmLive as boolean, ...(qty ? { quantity: qty } : {}), ...(strategy ? { mode: strategy } : {}) };
      return run('rfq-create', input.requestId, subject, [input.confirmLive, qty === undefined ? null : Number(qty), strategy],
        editor => engine.createRfq(input, editor));
    },
    rfqExecute: async (body: unknown, subject?: string) => {
      const value = exactKeys(body, ['rfqId', 'quoteId', 'confirmLive'], ['requestId']);
      for (const key of ['rfqId', 'quoteId'] as const) if (typeof value[key] !== 'string' || !/^[\w-]{1,80}$/.test(value[key] as string)) reject('invalid_value', `${key} 无效`);
      if (typeof value.confirmLive !== 'boolean') reject('invalid_value', 'confirmLive 须为 true / false');
      const input = { rfqId: value.rfqId as string, quoteId: value.quoteId as string, confirmLive: value.confirmLive as boolean };
      return run('rfq-execute', value.requestId, subject, [input.rfqId, input.quoteId, input.confirmLive], editor => engine.executeQuote(input, editor));
    },
    rfqCancel: async (body: unknown, subject?: string) => {
      const value = exactKeys(body, ['rfqId'], ['requestId']);
      if (typeof value.rfqId !== 'string' || !/^[\w-]{1,80}$/.test(value.rfqId)) reject('invalid_value', 'rfqId 无效');
      const rfqId = value.rfqId as string;
      const original = domainRequest(value.requestId, subject, OPTIONS_REQUEST_ID);
      const replay = original && engine.replayRfqCancel(original, rfqId);
      return replay ?? run('rfq-cancel', value.requestId, subject, [rfqId], editor => engine.cancelRfq({ rfqId }, editor, original), true);
    },
    ai: () => {
      if (!ai) throw new ContractError(404, 'not_found', '未启用期权 AI 提案');
      return ai.view();
    },
    // Read by the navigation on every page, so a service without AI proposals answers "nothing pending", not 404.
    aiNotice: () => ai ? ai.notice() : { pending: null },
    aiRefresh: () => {
      if (!ai) throw new ContractError(404, 'not_found', '未启用期权 AI 提案');
      return ai.refresh();
    },
    aiCancel: (body: unknown) => {
      if (!ai) throw new ContractError(404, 'not_found', '未启用期权 AI 提案');
      const value = exactKeys(body, ['runId']);
      if (typeof value.runId !== 'string' || !RUN_ID.test(value.runId)) return reject('invalid_value', 'runId 无效');
      return ai.cancel(value.runId);
    },
    aiSettings: (body: unknown) => {
      if (!ai) throw new ContractError(404, 'not_found', '未启用期权 AI 提案');
      return ai.saveSettings(body);
    },
    aiIgnore: (proposalId: string) => {
      if (!ai) throw new ContractError(404, 'not_found', '未启用期权 AI 提案');
      if (!PROPOSAL_ID.test(proposalId)) reject('invalid_value', 'proposalId 无效');
      return ai.ignoreProposal(proposalId);
    },
  };
}
export type OptionsViews = ReturnType<typeof optionsViews>;

/**
 * The chain every 10 s, reconciliation every 15 s, account health every 15 s, the Friday scheduler every 5 s, the 收益 ledger and samples every 15 s and an unfinished RFQ every 3 s; each round's reads carry their own
 * timeout and a failure only marks the view. On stop, running tasks are stopped and their orders cancelled and read back.
 */
export function optionsLoops(runtime: OptionsRuntime, engine: OptionsEngine, context: { stopped(): boolean; pause(ms: number): Promise<void> }, log: (line: string) => void, ai?: OptionsAiService): Promise<void>[] {
  const every = (spacingMs: number, name: string, round: () => Promise<unknown>) => (async () => {
    while (!context.stopped()) {
      const started = Date.now();
      try { await round(); } catch (error) { log(`期权${name}失败：${describe(error)}`); }
      if (context.stopped()) break;
      await context.pause(Math.max(MIN_GAP_MS, spacingMs - (Date.now() - started)));
    }
  })();
  return [
    every(MARKET_REFRESH_MS, '行情刷新', () => runtime.market.refresh()),
    every(RECONCILE_MS, '对账', engine.reconcileOnce),
    every(HEALTH_MS, '账户健康度读取', engine.refreshHealth),
    every(SCHEDULE_TICK_MS, '定时开仓', engine.autoOpenTick),
    every(SCHEDULE_TICK_MS, 'M50 信号', engine.trendTick),
    every(PERFORMANCE_TICK_MS, '收益采样', engine.performanceTick),
    every(RFQ_TICK_MS, '询价核对', engine.rfqTick),
    ...(ai ? [every(AI_TICK_MS, 'AI 提案巡检', ai.tick)] : []),
    (async () => {
      while (!context.stopped()) await context.pause(IDLE_MS);
      await Promise.allSettled([engine.close(), ai?.close()]);
    })(),
  ];
}

export interface OptionsSupervisor {
  /** Configured Bybit UID (available even before preflight succeeds, for fail-closed L205 scoping). */
  readonly accountId: string;
  /** One start attempt (the first at service start, then the retries); never throws. */
  start(): Promise<void>;
  running(): { runtime: OptionsRuntime; engine: OptionsEngine } | undefined;
  /** Why options is not running; null once started (or before the first attempt ended). */
  problem(): OptionsStartError | null;
  /** The routes: the engine's while started, 503 options_unavailable with the reason until then. */
  views: OptionsViews;
  /** The background loop: retries the start every retryMs, then runs optionsLoops (whose last part closes the engine). */
  loop(context: { stopped(): boolean; pause(ms: number): Promise<void> }, deps: { notifyOnce(key: string, text: string): unknown; notify(text: string): unknown }): Promise<void>;
  /** Shutdown has begun: a start in flight gives up and no new one begins. */
  abort(): void;
  /** After the loops ended: aborts, waits for a start in flight, closes options.sqlite and releases the account lock; once. */
  stop(): Promise<void>;
}

export function optionsSwitchBlockers(options: Pick<OptionsSupervisor, 'running'>): string[] {
  // An engine retry supplies no evidence about tasks and orders still in its store.
  const state = options.running()?.engine.stateView();
  if (!state) return ['期权还没有启动成功，无法确认上次运行留下的任务与委托；启动后再关闭，或手工编辑 config.json 的 disabledModules'];
  return [state.busy ? '有进行中的任务、委托或 RFQ' : '', state.schedule.enabled ? '定时开仓仍开着，请先在期权页关闭' : ''].filter(Boolean);
}

/**
 * Options as one part of the service that may be down while the rest runs: a start that fails
 * (lock, start check, options.sqlite, the state document) is logged, posted to Feishu once per reason per process,
 * answered on /api/options as 503 and tried again every retryMs. A failed module holds no lock, has no engine and sends
 * nothing; each retry is a whole new start (lock, start check, state restored as at a service start). Throws only for what
 * the config parser should have refused (no bybitOptions key).
 */
export function createOptionsSupervisor(config: OptionsConfig, credentials: LiveCredentials | undefined, dir: string,
  { retryMs = OPTIONS_RETRY_MS, fetchImpl, preflightTimeoutMs, now, marketClient, aiRunner, readNewsFlash, checkL205Order, openGate }: { marketClient?: MarketClient; retryMs?: number; fetchImpl?: FetchLike; preflightTimeoutMs?: number; now?: () => number; aiRunner?: AiRunner; readNewsFlash?: () => Promise<FlashView | null>; checkL205Order?: (input: OptionsL205OrderCheck) => (() => void) | void; openGate?: OpenGate } = {},
  { notify, log }: { notify: (text: string) => void; log: (line: string) => void }): OptionsSupervisor {
  if (!credentials) throw new Error('配置了 options，但密钥文件里没有 bybitOptions');
  const aborter = new AbortController(), startedAt = Date.now(), every = retryMs >= 1000 ? `每 ${Math.round(retryMs / 1000)} 秒重试` : `每 ${retryMs} 毫秒重试`;
  let running: { runtime: OptionsRuntime; engine: OptionsEngine; ai: OptionsAiService; views: OptionsViews } | undefined, problem: OptionsStartError | null = null;
  let attempt: Promise<void> | null = null, closing: Promise<void> | undefined;
  const start = (): Promise<void> => {
    if (running || aborter.signal.aborted) return Promise.resolve();
    return attempt ??= (async () => {
      const previous = problem?.reason;
      try {
        const runtime = await prepareOptions(config, credentials, dir, { marketClient, ...(fetchImpl ? { fetchImpl } : {}), ...(now ? { now } : {}), ...(preflightTimeoutMs === undefined ? {} : { preflightTimeoutMs }), signal: aborter.signal });
        let engine: OptionsEngine;
        let aiRef: OptionsAiService | null = null;
        let aiStore: ReturnType<typeof openOptionsAiStore> | null = null;
        let views: OptionsViews;
        try {
          if (aborter.signal.aborted) throw new OptionsStartError('unreachable', '服务正在停止');
          try {
            engine = createEngineFor(runtime, { notify, log, ...(now ? { now } : {}), ...optionsAiHooks(() => aiRef), ...(checkL205Order ? { checkL205Order } : {}), ...(openGate ? { openGate } : {}) });
          } catch (error) { throw new OptionsStartError('state', describe(error)); }
          aiStore = openOptionsAiStore(join(dir, OPTIONS_AI_DATABASE), { defaultQty: config.legQty, log });
          aiRef = createOptionsAiService({
            store: aiStore,
            market: runtime.market,
            client: runtime.client,
            engine,
            estimates: { ...DEFAULT_ESTIMATES, feeRate: config.feeRate, marginBufferPct: config.marginBufferPct, marginMode: config.marginMode },
            hardLimits: config.limits,
            orderTimeoutMs: config.orderTimeoutSeconds * 1000,
            dir,
            ...(aiRunner ? { runner: aiRunner } : {}),
            ...(readNewsFlash ? { readNewsFlash } : {}),
            notify,
            log,
            ...(now ? { now } : {}),
          });
          reopenUnfilledProposals(engine, aiRef);
          views = optionsViews(engine, aiRef);
        } catch (error) {
          try { aiStore?.close(); } catch { /* best effort */ }
          try { runtime.store.close(); } catch { /* best effort */ }
          runtime.locks.release();
          throw error;
        }
        running = { runtime, engine, ai: aiRef, views };
        problem = null;
      } catch (error) {
        problem = error instanceof OptionsStartError ? error : new OptionsStartError('other', describe(error));
        // Logged when the reason first appears or changes, not on every retry.
        if (!aborter.signal.aborted && previous !== problem.reason) log(`${problem.message}；其他模块照常运行，${every}`);
      } finally { attempt = null; }
    })();
  };
  const current = (): OptionsViews => {
    if (running) return running.views;
    // Nothing was sent: a refused write is one the page may treat as not submitted.
    throw new ContractError(503, 'options_unavailable', `期权未启动：${problem ? OPTIONS_START_REASONS[problem.reason] : '正在启动'}（${every}）；其他模块照常运行`);
  };
  return {
    accountId: config.accountId,
    start,
    running: () => running && { runtime: running.runtime, engine: running.engine },
    problem: () => problem,
    views: {
      market: expiry => current().market(expiry),
      preview: (qty, strategy, signal) => current().preview(qty, strategy, signal),
      customPreview: body => current().customPreview(body),
      state: () => current().state(),
      performance: () => current().performance(),
      dailyRealized: (from, until) => current().dailyRealized(from, until),
      plan: async body => current().plan(body),
      start: async (body, subject) => current().start(body, subject),
      stop: (taskId, body, subject) => current().stop(taskId, body, subject),
      review: (body, subject) => current().review(body, subject),
      autoOpen: (body, subject) => current().autoOpen(body, subject),
      rfq: () => current().rfq(),
      rfqCreate: async (body, subject) => current().rfqCreate(body, subject),
      rfqExecute: async (body, subject) => current().rfqExecute(body, subject),
      rfqCancel: async (body, subject) => current().rfqCancel(body, subject),
      ai: () => current().ai(),
      aiNotice: () => current().aiNotice(),
      aiRefresh: () => current().aiRefresh(),
      aiCancel: body => current().aiCancel(body),
      aiSettings: body => current().aiSettings(body),
      aiIgnore: proposalId => current().aiIgnore(proposalId),
      tradeRequestStatus: (operation, id, subject) => current().tradeRequestStatus(operation, id, subject),
    },
    async loop(context, { notifyOnce, notify: post }) {
      // A message that cannot be queued (notify.sqlite full or busy) must not end the retries or keep the loops (and the
      // engine's close at stop) from running. A sender that turns async is caught too, never an unhandled rejection.
      const unqueued = (error: unknown) => log(`期权启动消息未能入队：${describe(error)}`);
      const tell = (send: () => unknown) => {
        try {
          const sent = send();
          if (sent && typeof (sent as PromiseLike<unknown>).then === 'function') (sent as PromiseLike<unknown>).then(undefined, unqueued);
        } catch (error) { unqueued(error); }
      };
      let failed = false;
      while (!context.stopped() && !running) {
        if (problem) {
          failed = true;
          // One message per reason per process start: a retry failing the same way every minute stays quiet.
          const reason = problem.reason;
          tell(() => notifyOnce(`options:start:${reason}:${startedAt}`, `【期权未启动】${OPTIONS_START_REASONS[reason]}；其他模块照常运行，${every}`));
        }
        await context.pause(retryMs);
        if (context.stopped()) break;
        await start();
      }
      if (!running) return;
      if (failed && !context.stopped()) { log('期权重试后已启动'); tell(() => post('【期权已启动】重试后通过启动检查，开始轮询账户')); }
      // Also when stopping: the loops end at once and the last one closes the engine (stops its tasks, cancels their orders).
      await Promise.all(optionsLoops(running.runtime, running.engine, context, log, running.ai));
    },
    abort: () => { aborter.abort(); running?.ai.abort(); },
    stop: () => closing ??= (async () => {
      aborter.abort();
      await attempt;
      if (running) {
        try { await running.ai.close(); } catch { /* best effort */ }
        try { running.runtime.store.close(); } catch { /* best effort */ }
        running.runtime.locks.release();
      }
    })(),
  };
}
