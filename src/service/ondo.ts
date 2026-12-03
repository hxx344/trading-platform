// The Ondo maker-reward module (docs/ondo.md): the workbench's quoting module (vendor/ondo/mm.mjs) plus the reward-market
// collector (ondo/rewards.ts). The routes call `views`; `loop` keeps the collector sampling and, when the service stops,
// withdraws a live session's quotes inside the shutdown's drain. With a key it holds the host lock for that key first,
// so a second process here can neither quote on it nor withdraw this one's quotes as "left over" (docs/ondo.md §3).
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { domainRequest, openDomainRequestJournal, preflightRefusal } from './domain-request-journal.ts';
import type { TradeRequestResolution } from '../trade-request.ts';
import { holdAccountLocks } from '../live/setup.ts';
import { createOndoMarketMaker, HttpError, type OndoMarketMaker } from '../vendor/ondo/mm.mjs';
import { ONDO_MARKET, type OndoClient } from '../vendor/ondo/client.mjs';
import { createOndoStream, type OndoStreamFactory } from '../vendor/ondo/stream.mjs';
import { createOndoRewards, RewardInputError, type OndoRewards } from '../ondo/rewards.ts';
import { OBSERVATION_WINDOW_MIN, observationEarnings } from '../ondo/observation-earnings.ts';
import type { OndoCredentials, OndoServiceConfig } from './ondo-config.ts';
import type { MarketClient } from '../market/ipc.ts';
import { remoteOndoClient, remoteOndoStream, remoteOndoTopStream } from './remote-venue-feeds.ts';

/** How long a stop waits for a live session's quotes to be withdrawn; inside the 20 s drain (main.ts DRAIN_MS). */
export const ONDO_CLOSE_WAIT_MS = 15_000;

export interface OndoViews {
  state(): unknown;
  save(body: unknown): unknown;
  start(body: unknown, subject?: string): Promise<unknown>;
  stop(body: unknown, subject?: string): Promise<unknown>;
  cleanup(body: unknown, subject?: string): Promise<unknown>;
  discardRecovery(body: unknown, subject?: string): unknown;
  tradeRequestStatus(operation: string, requestId: string, subject: string): TradeRequestResolution;
  rewards(windowMin: number | undefined): unknown;
  saveRewards(body: unknown): unknown;
  book(market: string): Promise<unknown>;
  /** The answer for an error a view threw: the module's own refusals keep their text, anything else is fixed. */
  failure(error: unknown): { status: number; body: { code: string; message: string }; internal: boolean };
}

export interface OndoModule {
  views: OndoViews;
  switchBlockers(): string[];
  loop(context: { stopped(): boolean; pause(ms: number): Promise<void> }): Promise<void>;
  /** Stops the quoting timer without waiting (a start that failed later in main.ts) and releases the key's host lock. */
  close(): Promise<void>;
}

type Log = (line: string) => void;

function only(body: unknown, ...keys: string[]): Record<string, unknown> {
  // stop, cleanup and recovery/discard take nothing: an empty body is the same as {}.
  if (body === null && keys.length === 0) return {};
  if (body === null || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !keys.includes(key))) throw new HttpError(400, '请求包含未知字段');
  return body as Record<string, unknown>;
}

/** The host lock's name for a key: a digest of the key id, which then never shows in /proc/net/unix. */
export const ondoLockId = (keyId: string): string => createHash('sha256').update(keyId).digest('hex').slice(0, 16);

export async function createOndoModule(config: OndoServiceConfig, key: OndoCredentials | undefined, dataDir: string, options: {
  log?: Log; fetchImpl?: typeof fetch; WebSocketImpl?: unknown; rewardsClient?: () => OndoClient; rewardsStream?: OndoStreamFactory; mmIntervalMs?: number;
  notifyRisk?: (key: string, text: string) => void;
  marketClient?: MarketClient;
  /** Simulator for the local preview. Only used when the entire module has no credentials. */
  observeFeed?: { client: () => OndoClient; stream: OndoStreamFactory };
  locks?: typeof holdAccountLocks;
} = {}): Promise<OndoModule> {
  const log = options.log ?? (line => process.stderr.write(`${line}\n`));
  // Before initialize: it withdraws every tpo- order it finds when a session record is left.
  let lock: { release(): void } | null = null;
  if (key) {
    try { lock = await (options.locks ?? holdAccountLocks)([{ venue: 'ondo', accountId: ondoLockId(key.keyId) }]); }
    catch (error) {
      const why = error instanceof Error && error.message.includes('已被本机另一个实盘执行器占用') ? '已被本机另一个服务进程使用' : `无法加进程锁（${error instanceof Error ? error.message : String(error)}）`;
      throw new Error(`Ondo API Key ***${key.keyId.slice(-4)} ${why}；同一个 Key 在本机只能由一个进程挂单`);
    }
  }
  const say = (level: string) => (detail: unknown, message?: unknown) => {
    const text = typeof message === 'string' ? message : typeof detail === 'string' ? detail : '';
    const err = detail && typeof detail === 'object' && 'err' in detail ? (detail as { err?: unknown }).err : null;
    if (level !== 'debug' && text) log(`Ondo：${text}${err instanceof Error ? `（${err.message.slice(0, 160)}）` : ''}`);
  };
  let made: OndoMarketMaker | null = null;
  let mm: OndoMarketMaker, rewards: OndoRewards;
  let requestDb: DatabaseSync | undefined;
  let requests: ReturnType<typeof journal> | undefined;
  function journal() {
    const db = new DatabaseSync(join(dataDir, 'ondo-mm', 'commands.sqlite'));
    try {
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=2000;');
      const authority = openDomainRequestJournal(db);
      requestDb = db;
      return authority;
    } catch (error) { db.close(); throw error; }
  }
  const commands = () => requests ??= journal();
  const notStarted = (id: string) => ({ phase: 'not-started', sessionId: id, live: false });
  const isStarting = (value: unknown, id: string): boolean => {
    const result = value as { phase?: unknown; sessionId?: unknown } | null;
    return result?.phase === 'starting' && result.sessionId === id;
  };
  try {
    const market = options.marketClient;
    const publicStream: OndoStreamFactory | undefined = market ? feed => remoteOndoStream(market, feed) : undefined;
    mm = made = createOndoMarketMaker({
      dataDir, readCredentials: () => key ?? null, ...(config.initial ? { initialConfig: config.initial } : {}), closeWaitMs: ONDO_CLOSE_WAIT_MS,
      confirmBeforeDispatch: id => {
        commands().revise(id, (operation, value) => operation === 'start' && isStarting(value, id) ? notStarted(id) : undefined);
      },
      createObservationEstimator: quote => {
        const pool = rewards.config();
        return (observation, status, at) => observationEarnings(quote, pool, observation, status, rewards.state(OBSERVATION_WINDOW_MIN).markets, at);
      },
      log: { info: say('info'), warn: say('warn'), error: say('error'), debug: say('debug') },
      ...(options.notifyRisk ? { notifyRisk: options.notifyRisk } : {}),
      ...(!key && options.observeFeed ? { clientFactory: options.observeFeed.client, streamFactory: options.observeFeed.stream } : {}),
      ...(market ? { clientFactory: input => remoteOndoClient(market, input), streamFactory: publicStream,
        topStreamFactory: feed => remoteOndoTopStream(market, feed) } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}), ...(options.WebSocketImpl ? { WebSocketImpl: options.WebSocketImpl } : {}),
      ...(options.mmIntervalMs === undefined ? {} : { intervalMs: options.mmIntervalMs }),
    });
    rewards = createOndoRewards({ dataDir, restingOrders: () => mm.restingOrders(), log,
      clientFactory: market ? () => remoteOndoClient(market) : options.rewardsClient,
      streamFactory: publicStream ?? options.rewardsStream ?? (options.WebSocketImpl ? feed => createOndoStream({ ...feed, WebSocketImpl: options.WebSocketImpl }) : undefined) });
    mm.initialize();
    rewards.initialize();
  } catch (error) {
    // Nothing is left behind for a later start in this process: the quoting timer stops and the lock goes.
    void made?.close(0).catch(() => {});
    requestDb?.close();
    lock?.release();
    throw error;
  }

  try { commands(); }
  catch (error) { say('warn')({ err: error }, '交易回执库不可用'); }
  const receiptFailure = (error: unknown) => say('warn')({ err: error }, '无法保存减险操作回执，继续原操作');
  const refusal = (error: unknown) => error instanceof HttpError ? preflightRefusal(error.status, 'ondo', error.message) : undefined;
  const reduce = { replay: mm.state, allowWithoutReceipt: true, onStorageError: receiptFailure, refusal };
  const reductionJournal = () => {
    try { return commands(); }
    catch (error) { receiptFailure(error); return undefined; }
  };
  const snapshot = (state: ReturnType<typeof mm.state>, id: string) => ({
    phase: state.sessionId === id ? state.phase : 'stopped', sessionId: id,
    live: state.sessionId === id && state.live, recovery: state.recovery?.id === id ? state.recovery : null,
  });
  const recoveryTarget = (value: unknown): string => {
    if (typeof value !== 'string' || !/^[\w-]{8,80}$/.test(value)) throw new HttpError(400, '须提供页面所见的遗留会话编号');
    return value;
  };

  const views: OndoViews = {
    state: () => mm.state(),
    // A live start additionally requires acknowledgement of the venue's account-wide cancellation scope.
    save: body => mm.save(only(body, 'config').config),
    start(body, subject) {
      const { requestId, ...input } = only(body, 'revision', 'confirmLive', 'confirmAccountWide', 'adoptPositions', 'observeMarkets', 'requestId');
      const request = domainRequest(requestId, subject);
      if (!request) return mm.start(input);
      return commands().run(request, 'start', [input.revision, input.confirmLive, input.confirmAccountWide, input.adoptPositions ?? false, input.observeMarkets], async editor => {
        if (mm.state().config.mode !== 'live') throw new HttpError(409, '挂单模式已变化，请刷新后重新确认');
        let startedId: string | undefined;
        const result = await mm.start(input, {
          recordLive(id: string, at: number) {
            editor!.record({ kind: 'ondo-session', id }, { phase: 'starting', sessionId: id, live: true }, at);
            startedId = id;
          },
        });
        if (startedId) editor!.record({ kind: 'ondo-session', id: startedId }, snapshot(result, startedId));
        return result;
      }, { replay: mm.state, refusal });
    },
    stop(body, subject) {
      const { requestId, ...input } = only(body ?? {}, 'sessionId', 'live', 'requestId');
      const request = domainRequest(requestId, subject);
      if (!request) return mm.stop(input);
      if (input.live !== true || typeof input.sessionId !== 'string') throw new HttpError(400, '须提供页面所见的实盘会话');
      const id = input.sessionId;
      const authority = reductionJournal();
      if (!authority) return mm.stop(input);
      return authority.run(request, 'stop', [id, true], async editor => {
        const reference = { kind: 'ondo-session', id };
        const result = await mm.stop(input, editor && (() => {
          try { editor.record(reference, { phase: 'stopping', sessionId: id, live: true }); }
          catch (error) { receiptFailure(error); }
        }));
        try { editor?.record(reference, snapshot(result, id)); }
        catch (error) { receiptFailure(error); }
        return result;
      }, reduce);
    },
    cleanup(body, subject) {
      const { requestId, recoveryId } = only(body ?? {}, 'requestId', 'recoveryId');
      const request = domainRequest(requestId, subject);
      if (!request) return mm.cleanup();
      const id = recoveryTarget(recoveryId), reference = { kind: 'ondo-recovery', id };
      const authority = reductionJournal();
      if (!authority) return mm.cleanup(id);
      return authority.run(request, 'cleanup', [id], async editor => {
        const result = await mm.cleanup(id, editor && (() => {
          try { editor.record(reference, { phase: 'cleaning', recoveryId: id }); }
          catch (error) { receiptFailure(error); }
        }));
        try { editor?.record(reference, { phase: 'checked', recovery: result.recovery?.id === id ? result.recovery : null }); }
        catch (error) { receiptFailure(error); }
        return result;
      }, reduce);
    },
    discardRecovery(body, subject) {
      const { requestId, recoveryId } = only(body ?? {}, 'requestId', 'recoveryId');
      const request = domainRequest(requestId, subject);
      if (!request) return mm.discardRecovery();
      const id = recoveryTarget(recoveryId), reference = { kind: 'ondo-recovery', id };
      return commands().run(request, 'recovery-discard', [id], editor => {
        const result = mm.discardRecovery(id, () => editor!.record(reference, { phase: 'pending', recoveryId: id }));
        try { editor!.record(reference, { phase: 'discarded', recovery: null }); }
        catch (error) { say('warn')({ err: error }, '丢弃回执待核对原会话标记'); }
        return result;
      }, { replay: mm.state, refusal });
    },
    tradeRequestStatus(operation, requestId, subject) {
      const result = requests?.status(operation, requestId, subject) ?? { state: 'unavailable' as const };
      if (result.state !== 'accepted') return result;
      const { id, kind } = result.receipt.reference;
      if (kind === 'ondo-recovery') {
        const phase = mm.recoveryOutcome(id);
        if (phase) return { ...result, result: { state: 'available', value: { phase, recovery: null } } };
        return result;
      }
      const current = mm.state();
      if (current.recovery?.id === id) return { ...result, result: { state: 'available', value: { phase: 'recovery', sessionId: id, recovery: current.recovery } } };
      if (current.sessionId === id) return { ...result, result: { state: 'available', value: snapshot(current, id) } };
      if (operation === 'start' && result.result.state === 'available' && isStarting(result.result.value, id) && mm.beforeDispatchPending(id)) {
        return { ...result, result: { state: 'available', value: notStarted(id) } };
      }
      if (result.result.state === 'available' && ['stopped', 'not-started'].includes((result.result.value as { phase: string }).phase)) return result;
      return { ...result, result: { state: 'unavailable' } };
    },
    rewards: windowMin => rewards.state(windowMin),
    saveRewards: body => rewards.save(body),
    book: market => {
      if (!ONDO_MARKET.test(market)) throw new RewardInputError('市场代码无效');
      return rewards.book(market);
    },
    failure(error) {
      if (error instanceof HttpError || error instanceof RewardInputError) return { status: (error as { status: number }).status, body: { code: 'ondo', message: error.message }, internal: false };
      const status = (error as { status?: unknown } | null)?.status;
      if (error instanceof Error && error.constructor === Error && status === 503) return { status: 503, body: { code: 'ondo', message: error.message }, internal: false };
      return { status: 500, body: { code: 'internal', message: 'Ondo 模块内部错误' }, internal: true };
    },
  };

  let closing: Promise<void> | null = null;
  const close = (waitMs?: number) => closing ??= (async () => {
    rewards.close();
    try { await mm.close(waitMs); } catch (error) { log(`Ondo 挂单关闭出错：${error instanceof Error ? error.message : String(error)}`); }
    finally { requestDb?.close(); requestDb = undefined; requests = undefined; lock?.release(); lock = null; }
  })();

  return {
    views,
    switchBlockers() {
      const state = mm.state();
      return [
        state.live && state.phase !== 'stopped' ? '实盘挂单会话还在运行，请先在 Ondo 页停止' : '',
        state.recovery ? '上次会话的撤单与成交核对还没完成' : '',
      ].filter(Boolean);
    },
    async loop(context) {
      const collecting = rewards.run(context).catch(error => { log(`Ondo 奖励盘口采集异常退出：${error instanceof Error ? error.message : String(error)}`); });
      // The pause wakes as soon as the service stops.
      while (!context.stopped()) await context.pause(60_000);
      // The service is stopping: a live session withdraws its quotes before the process goes, without waiting for a book
      // read in flight (close() aborts it first).
      if (mm.state().live) log('服务停止：正在撤销 Ondo 挂单');
      await Promise.all([close(ONDO_CLOSE_WAIT_MS), collecting]);
    },
    close: () => close(0),
  };
}
