// 平台级当日亏损熔断（docs/loss-breaker.md）：开仓闸门只读内存；触发先锁内存再落盘，解除必须落盘成功。
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { ContractError, exactKeys } from '../contracts.ts';
import { openManagedSqlite, type ManagedSqlite } from '../core/sqlite-base.ts';
import { redactDiagnostic } from '../redact-diagnostic.ts';
import type { DailyLossReport, DailyLossSource } from './analytics/daily-loss.ts';
import { RISK_CONTROL_DB_FILE } from './kill-switch.ts';
import type { LossGatePush } from '../shared/loss-gate-lease.ts';

const DAY_MS = 86_400_000;
const BEIJING_OFFSET_MS = 8 * 3_600_000;
export const LOSS_BREAKER_INTERVAL_MS = 30_000;
const STALE_MS = 5 * 60_000;
const MAX_LIMIT_USD = 10_000_000;
const MAX_EVENTS = 500;

export type LossBreakerStatus = 'disabled' | 'monitoring' | 'partial' | 'tripped' | 'unknown';
export type LossBreakerCode = 'loss_breaker_open' | 'loss_breaker_unknown';

interface Trip {
  id: string;
  at: number;
  day: string;
  lossUsd: number;
  thresholdUsd: number;
  alerted: boolean;
}

interface StoredState {
  revision: number;
  enabled: boolean;
  limitUsd: number | null;
  trip: Trip | null;
  /** 当日解除时的已知亏损，次日失效。 */
  baseline: { day: string; lossUsd: number } | null;
  /** 当日各来源最后有效净额，来源中断时沿用。 */
  known: { day: string; nets: Record<string, { netUsd: number; at: number }> };
}

export interface LossBreakerEvent {
  id: string;
  at: number;
  kind: 'enabled' | 'disabled' | 'limit' | 'tripped' | 'released';
  detail: string;
}

export interface LossBreakerSourceView extends DailyLossSource {
  /** 沿用的是当日较早的有效值。 */
  stale: boolean;
  asOf: number | null;
}

export type LossGateLinkStatus = 'controlled' | 'expired' | 'uncontrolled' | 'disconnected' | 'disabled';

export interface LossBreakerView {
  status: LossBreakerStatus;
  receivers?: { dex: LossGateLinkStatus; mev: LossGateLinkStatus };
  revision: number;
  limitUsd: number | null;
  /** 正数为亏损，负数为盈利；没有任何已知来源时为 null。 */
  lossUsd: number | null;
  thresholdUsd: number | null;
  day: string;
  evaluatedAt: number | null;
  /** 超过 5 分钟没有完成统计。 */
  stale: boolean;
  covered: number;
  total: number;
  sources: LossBreakerSourceView[];
  trip: { id: string; at: number; lossUsd: number; thresholdUsd: number } | null;
  baselineUsd: number | null;
  error: string | null;
  events: LossBreakerEvent[];
}

/** 新开仓前同步核对；允许时返回 null。只用于会新增敞口的动作，对冲、恢复和减险不得调用。 */
export type OpenGate = () => { code: LossBreakerCode; message: string } | null;

export interface LossBreaker {
  openBlock: OpenGate;
  assertOpenAllowed(): void;
  gateSnapshot(): LossGatePush;
  onGateChange(listener: (push: LossGatePush) => void): void;
  bindReceivers(read: () => { dex: LossGateLinkStatus; mev: LossGateLinkStatus }): void;
  view(): LossBreakerView;
  configure(body: unknown): LossBreakerView;
  release(body: unknown): LossBreakerView;
  /** 当日盈亏读取在各领域装配完成后才可用。 */
  bindCollector(collect: (dayStartMs: number, now: number, signal: AbortSignal) => Promise<DailyLossReport>): void;
  bindAlert(notify: (key: string, text: string) => void): void;
  evaluate(): Promise<void>;
  start(): void;
  close(): void;
}

export function beijingDay(at: number): { key: string; startMs: number } {
  const startMs = Math.floor((at + BEIJING_OFFSET_MS) / DAY_MS) * DAY_MS - BEIJING_OFFSET_MS;
  return { key: new Date(startMs + BEIJING_OFFSET_MS).toISOString().slice(0, 10), startMs };
}

const cents = (value: number): number => Math.round(value * 100) / 100;
const errorText = (error: unknown): string => redactDiagnostic(error instanceof Error ? error.message : String(error)).slice(0, 180);
const isObj = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const num = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function initialState(): StoredState {
  return { revision: 0, enabled: false, limitUsd: null, trip: null, baseline: null, known: { day: '', nets: {} } };
}

/** 任何字段不合法都抛错，由调用方转为「状态未知」，不能降级成未启用。 */
function parseState(text: string): StoredState {
  const raw: unknown = JSON.parse(text);
  assertState(raw);
  return raw;
}

function assertState(raw: unknown): asserts raw is StoredState {
  const bad = (field: string): never => { throw new Error(`熔断状态记录损坏（${field}）`); };
  if (!isObj(raw)) return bad('state');
  if (!Number.isSafeInteger(raw.revision) || Number(raw.revision) < 0) bad('revision');
  if (typeof raw.enabled !== 'boolean') bad('enabled');
  if (raw.limitUsd !== null && !(num(raw.limitUsd) && raw.limitUsd > 0)) bad('limitUsd');
  if (raw.enabled && raw.limitUsd === null) bad('limitUsd');
  const { trip, baseline, known } = raw;
  if (trip !== null && !(isObj(trip) && typeof trip.id === 'string' && num(trip.at) && typeof trip.day === 'string'
    && num(trip.lossUsd) && num(trip.thresholdUsd) && typeof trip.alerted === 'boolean')) bad('trip');
  if (baseline !== null && !(isObj(baseline) && typeof baseline.day === 'string' && num(baseline.lossUsd))) bad('baseline');
  if (!isObj(known) || typeof known.day !== 'string' || !isObj(known.nets)
    || !Object.values(known.nets).every(item => isObj(item) && num(item.netUsd) && num(item.at))) bad('known');
}

export function createLossBreaker({ dir, now = Date.now, log = () => undefined }: {
  dir: string;
  now?: () => number;
  log?: (line: string) => void;
}): LossBreaker {
  let managed: ManagedSqlite | null = null;
  let state: StoredState | null = null;
  let storeError: string | null = null;
  let pendingPersist = false;
  /** 触发事件还没落盘；落盘失败时下一轮补写。 */
  let unsavedTrip: Trip | null = null;
  let collect: Parameters<LossBreaker['bindCollector']>[0] | null = null;
  let notify: ((key: string, text: string) => void) | null = null;
  let report: DailyLossReport | null = null;
  let evaluatedAt: number | null = null;
  let evaluateError: string | null = null;
  let running: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let closed = false;
  const gateInstanceId = randomUUID();
  let gateSeq = 0;
  let gateSignature = '';
  const gateListeners = new Set<(push: LossGatePush) => void>();
  let readReceivers: (() => { dex: LossGateLinkStatus; mev: LossGateLinkStatus }) | null = null;
  const stop = new AbortController();

  function gateSnapshot(): LossGatePush {
    const enabled = state?.enabled ?? true;
    const status = !state ? 'unknown' : state.trip ? 'tripped' : 'clear';
    const content = { enabled, status, tripId: state?.trip?.id ?? null } as const;
    const nextSignature = JSON.stringify(content);
    if (nextSignature !== gateSignature) {
      gateSeq++;
      gateSignature = nextSignature;
    }
    return { instanceId: gateInstanceId, seq: gateSeq, ...content };
  }

  function emitGate(): void {
    const push = gateSnapshot();
    for (const listener of gateListeners) {
      try { listener(push); } catch (error) { log(`亏损熔断：状态推送失败：${errorText(error)}`); }
    }
  }

  function open(): void {
    if (closed || state) return;
    try {
      managed ??= openManagedSqlite(join(dir, RISK_CONTROL_DB_FILE), {
        busyTimeoutMs: 5_000,
        initSql: `
        CREATE TABLE IF NOT EXISTS loss_breaker_state (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS loss_breaker_events (
          id TEXT PRIMARY KEY, request_id TEXT UNIQUE, payload_hash TEXT, at INTEGER NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_loss_breaker_events_at ON loss_breaker_events(at DESC);`,
      });
      const row = managed.db.prepare('SELECT json FROM loss_breaker_state WHERE id = 1').get() as { json?: unknown } | undefined;
      if (row && typeof row.json !== 'string') throw new Error('熔断状态记录损坏');
      state = row ? parseState(row.json as string) : initialState();
      storeError = null;
    } catch (error) {
      storeError = errorText(error);
      managed?.close();
      managed = null;
      log(`亏损熔断：状态库不可用，已暂停新开仓：${storeError}`);
    }
    emitGate();
  }

  function persist(next: StoredState, event?: Omit<LossBreakerEvent, 'id' | 'at'> & { requestId?: string; payloadHash?: string }): void {
    if (!managed) throw new Error(storeError ?? '状态库未打开');
    const { db } = managed;
    const at = now();
    managed.withImmediateTransaction(() => {
      db.prepare('INSERT INTO loss_breaker_state(id, json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at')
        .run(JSON.stringify(next), at);
      if (!event) return;
      db.prepare('INSERT INTO loss_breaker_events(id, request_id, payload_hash, at, kind, detail) VALUES (?, ?, ?, ?, ?, ?)')
        .run(randomUUID(), event.requestId ?? null, event.payloadHash ?? null, at, event.kind, event.detail);
      db.prepare('DELETE FROM loss_breaker_events WHERE id NOT IN (SELECT id FROM loss_breaker_events ORDER BY at DESC LIMIT ?)').run(MAX_EVENTS);
    });
  }

  function tripEvent(trip: Trip): Omit<LossBreakerEvent, 'id' | 'at'> {
    return { kind: 'tripped', detail: `${trip.day} 已知亏损 ${trip.lossUsd} 美元，达到触发线 ${trip.thresholdUsd} 美元` };
  }

  const knownToday = (day: string) => state && state.known.day === day ? state.known.nets : {};
  function lossOf(day: string): number | null {
    const nets = Object.values(knownToday(day));
    return nets.length === 0 ? null : cents(-nets.reduce((sum, item) => sum + item.netUsd, 0));
  }
  function thresholdOf(day: string): number | null {
    if (!state || state.limitUsd === null) return null;
    return state.baseline?.day === day ? cents(Math.max(state.limitUsd, state.baseline.lossUsd + state.limitUsd)) : state.limitUsd;
  }

  function sendAlert(): void {
    if (!state?.trip || state.trip.alerted || !notify) return;
    const { trip } = state;
    try {
      notify(`loss-breaker:trip:${trip.id}`, `【当日亏损熔断】${trip.day} 已知净亏损 ${trip.lossUsd} 美元，达到触发线 ${trip.thresholdUsd} 美元。已暂停受控策略的新开仓，平仓、减仓和对冲照常。请到总览页核对后手动解除。`);
      trip.alerted = true;
      pendingPersist = true;
    } catch (error) {
      log(`亏损熔断：告警入队失败，下一轮重试：${errorText(error)}`);
    }
  }

  async function runEvaluate(): Promise<void> {
    open();
    if (!state) return;
    if (state.enabled && collect) {
      const { revision } = state;
      const startedAt = now();
      const day = beijingDay(startedAt);
      let next: DailyLossReport | null = null;
      try {
        next = await collect(day.startMs, startedAt, stop.signal);
        evaluateError = null;
      } catch (error) {
        evaluateError = errorText(error);
        log(`亏损熔断：当日盈亏统计失败：${evaluateError}`);
      }
      // 统计期间配置或日期已变，结果对不上新的上限和统计日。
      if (closed || !state || state.revision !== revision || beijingDay(now()).key !== day.key) return;
      if (next) {
        const nets = { ...knownToday(day.key) };
        for (const source of next.sources) if (source.netUsd !== null) nets[source.module] = { netUsd: source.netUsd, at: startedAt };
        const changed = state.known.day !== day.key || JSON.stringify(Object.entries(nets).map(([key, item]) => [key, item.netUsd]))
          !== JSON.stringify(Object.entries(state.known.nets).map(([key, item]) => [key, item.netUsd]));
        state.known = { day: day.key, nets };
        report = next;
        evaluatedAt = startedAt;
        pendingPersist ||= changed;
        const lossUsd = lossOf(day.key);
        const thresholdUsd = thresholdOf(day.key);
        if (!state.trip && lossUsd !== null && thresholdUsd !== null && lossUsd >= thresholdUsd) {
          unsavedTrip = { id: randomUUID(), at: startedAt, day: day.key, lossUsd, thresholdUsd, alerted: false };
          state.trip = unsavedTrip;
          state.revision++;
          pendingPersist = true;
          log(`亏损熔断：已触发，已知亏损 ${lossUsd}，触发线 ${thresholdUsd}`);
          emitGate();
        }
      }
    }
    sendAlert();
    if (!pendingPersist) return;
    try {
      persist(state, unsavedTrip ? tripEvent(unsavedTrip) : undefined);
      pendingPersist = false;
      unsavedTrip = null;
      storeError = null;
    } catch (error) {
      storeError = errorText(error);
      log(`亏损熔断：状态落盘失败，内存状态继续生效并在下一轮重试：${storeError}`);
    }
  }

  function requestOf(body: Record<string, unknown>, kind: string): { requestId: string; payloadHash: string; replay: boolean } {
    const { requestId } = body;
    if (typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)) {
      throw new ContractError(400, 'invalid_input', 'requestId 须为 UUID');
    }
    const payloadHash = createHash('sha256').update(JSON.stringify([kind, Object.entries(body).sort(([a], [b]) => a < b ? -1 : 1)])).digest('hex');
    const row = managed!.db.prepare('SELECT payload_hash FROM loss_breaker_events WHERE request_id = ?').get(requestId) as { payload_hash?: unknown } | undefined;
    if (row && row.payload_hash !== payloadHash) throw new ContractError(409, 'request_conflict', '同一请求编号的内容不同，请刷新后重试');
    return { requestId, payloadHash, replay: Boolean(row) };
  }

  function writable(): StoredState {
    open();
    if (!state) throw new ContractError(503, 'loss_breaker_store_unavailable', `熔断状态库不可用，未保存：${storeError ?? '未打开'}`);
    return state;
  }

  function commit(next: StoredState, event: Parameters<typeof persist>[1]): void {
    try {
      if (unsavedTrip && state) persist(state, tripEvent(unsavedTrip));
      unsavedTrip = null;
      persist(next, event);
    } catch (error) {
      storeError = errorText(error);
      throw new ContractError(503, 'loss_breaker_store_unavailable', `熔断设置没有保存，原状态继续生效：${storeError}`);
    }
    state = next;
    pendingPersist = false;
    storeError = null;
    emitGate();
  }

  function openBlock(): ReturnType<OpenGate> {
    if (!state) return { code: 'loss_breaker_unknown', message: '当日亏损熔断状态无法读取，已暂停新开仓，平仓和减仓不受影响' };
    if (state.trip) return { code: 'loss_breaker_open', message: '当日亏损熔断已触发，已暂停新开仓，请到总览页核对后手动解除' };
    return null;
  }

  function view(): LossBreakerView {
    const at = now();
    const day = beijingDay(at).key;
    const nets = knownToday(day);
    const sameDayReport = report && state?.known.day === day ? report.sources : [];
    const sources: LossBreakerSourceView[] = sameDayReport.map(source => {
      const last = nets[source.module];
      const carried = source.netUsd === null && last !== undefined;
      return { ...source, netUsd: source.netUsd ?? last?.netUsd ?? null, stale: carried, asOf: last?.at ?? null };
    });
    const covered = sources.filter(source => source.coverage === 'complete' && !source.stale).length;
    const stale = Boolean(state?.enabled) && evaluatedAt !== null && at - evaluatedAt > STALE_MS;
    let events: LossBreakerEvent[] = [];
    let error = storeError ?? evaluateError;
    if (managed) {
      try {
        events = managed.db.prepare('SELECT id, at, kind, detail FROM loss_breaker_events ORDER BY at DESC, rowid DESC LIMIT 20').all().map(row => ({ id: String(row.id), at: Number(row.at), kind: row.kind as LossBreakerEvent['kind'], detail: String(row.detail) }));
      } catch (failure) { error ??= errorText(failure); }
    }
    const status: LossBreakerStatus = !state ? 'unknown'
      : state.trip ? 'tripped'
        : !state.enabled ? 'disabled'
          : evaluatedAt === null || stale || evaluateError || storeError || covered < sources.length || sources.length === 0 ? 'partial' : 'monitoring';
    return {
      status,
      revision: state?.revision ?? 0,
      limitUsd: state?.limitUsd ?? null,
      lossUsd: state?.enabled ? lossOf(day) : null,
      thresholdUsd: thresholdOf(day),
      day,
      evaluatedAt,
      stale,
      covered,
      total: sources.length,
      sources,
      trip: state?.trip ? { id: state.trip.id, at: state.trip.at, lossUsd: state.trip.lossUsd, thresholdUsd: state.trip.thresholdUsd } : null,
      baselineUsd: state?.baseline?.day === day ? state.baseline.lossUsd : null,
      error,
      events,
      ...(readReceivers ? { receivers: readReceivers() } : {}),
    };
  }

  const evaluate = (): Promise<void> => {
    if (closed) return Promise.resolve();
    running ??= runEvaluate().finally(() => { running = null; });
    return running;
  };

  open();
  return {
    openBlock,
    gateSnapshot,
    onGateChange(listener) { gateListeners.add(listener); },
    bindReceivers(read) { readReceivers = read; },
    assertOpenAllowed() {
      const block = openBlock();
      if (block) throw new ContractError(409, block.code, block.message);
    },
    view,
    configure(input) {
      const body = exactKeys(input, ['enabled', 'limitUsd', 'revision', 'requestId']);
      const current = writable();
      const { enabled, limitUsd } = body;
      if (typeof enabled !== 'boolean') throw new ContractError(400, 'invalid_input', 'enabled 须为布尔值');
      if (!num(limitUsd) || limitUsd < 1 || limitUsd > MAX_LIMIT_USD || cents(limitUsd) !== limitUsd) {
        throw new ContractError(400, 'invalid_input', `当日亏损上限须为 1 到 ${MAX_LIMIT_USD} 美元，最多两位小数`);
      }
      const request = requestOf(body, 'config');
      if (request.replay) return view();
      if (body.revision !== current.revision) throw new ContractError(409, 'config_changed', '熔断设置或状态已变化，请按最新状态重试');
      if (current.trip && !enabled) throw new ContractError(409, 'loss_breaker_open', '熔断期间不能关闭，请先手动解除');
      const kind = enabled === current.enabled ? 'limit' : enabled ? 'enabled' : 'disabled';
      commit({ ...current, revision: current.revision + 1, enabled, limitUsd },
        { kind, detail: enabled ? `当日亏损上限 ${limitUsd} 美元` : '已关闭当日亏损熔断', ...request });
      void evaluate();
      return view();
    },
    release(input) {
      const body = exactKeys(input, ['tripId', 'revision', 'requestId', 'confirm']);
      const current = writable();
      if (body.confirm !== true) throw new ContractError(400, 'confirm_required', '解除熔断须再次确认');
      const request = requestOf(body, 'release');
      if (request.replay) return view();
      if (!current.trip || body.tripId !== current.trip.id || body.revision !== current.revision) {
        throw new ContractError(409, 'config_changed', '熔断状态已变化，请按最新状态重试');
      }
      const day = beijingDay(now()).key;
      const lossUsd = Math.max(0, lossOf(day) ?? 0);
      commit({ ...current, revision: current.revision + 1, trip: null, baseline: { day, lossUsd } },
        { kind: 'released', detail: `手动解除，当日已知亏损 ${lossUsd} 美元`, ...request });
      return view();
    },
    bindCollector(next) { collect = next; },
    bindAlert(next) { notify = next; },
    evaluate,
    start() {
      if (timer || closed) return;
      timer = setInterval(() => { void evaluate(); }, LOSS_BREAKER_INTERVAL_MS);
      timer.unref();
      void evaluate();
    },
    close() {
      if (closed) return;
      closed = true;
      if (timer) clearInterval(timer);
      stop.abort();
      managed?.close();
      managed = null;
    },
  };
}
