import { randomUUID } from 'node:crypto';
import { ContractError, exactSecretKeys } from '../contracts.ts';
import type { RunContext } from '../executor-module.ts';
import { holdAccountLocks } from '../live/setup.ts';
import { validTradeRequestId } from '../trade-request.ts';
import { createClient, OrderRejected } from './client.ts';
import { readCredentials, saveCredentials, validateCredentials } from './credentials.ts';
import { absentAfter, executeBatch, markRestart, reconcile, transition, verifyHandoff, verifyMissing, verifyLeverage, type Runtime } from './execution.ts';
import { privateReads, rememberEvidence, watchEvidence } from './evidence.ts';
import { active, D, isFlat, parsePlan, requireCurrent, requireLeverageReady, requirePlan } from './guards.ts';
import { conflict, digest, openLedger, venues, type Command, type Ledger } from './ledger.ts';
import { createMarket, type MarketFeed } from './market.ts';
import { leverageCheck, pricePlan } from './pricing.ts';
import type { Credentials, Preview, Receipt, ShortVenue, State } from './types.ts';

const fingerprint = ({ key, secret }: Credentials) => digest(JSON.stringify([key, secret]));
const sessionScope = (subject: string) => digest('crossex:page:' + subject);
const reason = (error: unknown) => error instanceof Error && /^(CrossEx|请先在 CrossEx|同一 CrossEx|持仓与实时杠杆)/.test(error.message)
  ? error.message : 'CrossEx 请求失败，请核对账户、权限与网络';
const options = {
  setup: ['credentials', 'bindingVersion'], leverage: ['venue', 'leverage', 'uid', 'expectedLeverage'],
  'settle-leverage': ['pendingRequestId', 'uid', 'observed'], start: ['previewId'], control: ['jobId', 'action'],
};
export type Operation = keyof typeof options;
export interface ServiceOptions {
  dir: string;
  assertWriter: () => void;
  market?: MarketFeed;
  now?: () => number;
  clientFactory?: typeof createClient;
  holdLocks?: typeof holdAccountLocks;
  pause?: Runtime['pause'];
}
export function openCrossEx({ dir, assertWriter, now = Date.now, market = createMarket(), clientFactory = createClient, holdLocks = holdAccountLocks, pause }: ServiceOptions) {
  const book = openLedger(dir, assertWriter);
  let stopping = false, working = false, commanding: Command | undefined, context: RunContext | undefined;
  const previews = new Map<string, { subject: string; revision: number; view: Preview }>();
  let automaticCheck = book.state.inBatch, halted = false;
  const blocked = () => halted || book.blocked;
  let nextCheck = 0;
  try { markRestart(book, now()); } catch (error) { book.close(); throw error; }

  let held: { uid: string; release(): void } | undefined;
  function release() {
    held?.release();
    held = undefined;
  }
  async function acquire(uid: string) {
    if (held?.uid === uid) return;
    if (held) throw conflict('已有其他 CrossEx 账户占用');
    let lock: Awaited<ReturnType<typeof holdLocks>>;
    try { lock = await holdLocks([{ venue: 'gate-crossex', accountId: uid }]); }
    catch { throw conflict('无法取得本机 CrossEx 账户锁，请检查 Linux 环境及同一 UID 的其他服务'); }
    try { assertActive(); }
    catch (error) { lock.release(); throw error; }
    held = { uid, release: () => lock.release() };
  }
  // Lock the persisted UID before recovery. A conflict disables CrossEx writes only.
  const ready = book.state.binding ? acquire(book.state.binding.uid).catch(() => {}) : Promise.resolve();

  function assertActive() {
    assertWriter();
    if (stopping || context?.stopped()) throw conflict('服务正在停止，禁止追加委托');
  }
  function connected() {
    if (!held || held.uid !== book.state.binding?.uid) throw conflict('未取得本机 CrossEx 账户锁，请核查同 UID 服务后重新验证连接');
    const creds = readCredentials(dir);
    if (!creds || fingerprint(creds) !== book.state.binding?.fingerprint) throw conflict('请重新核对 CrossEx 专用凭据，连接已失效');
    return creds;
  }
  function client(guard?: () => void) {
    const credentials = connected();
    return clientFactory(credentials, undefined, () => {
      assertActive();
      if (blocked() || !guard || fingerprint(connected()) !== fingerprint(credentials)) throw conflict('连接或执行授权已变化');
      guard();
    }, book.state.binding!.uid);
  }
  const reads = privateReads(book);
  const runtime: Runtime = {
    book, market, client, now, reads,
    pause: pause ?? (ms => context ? context.pause(ms) : new Promise(resolve => setTimeout(resolve, ms))),
  };

  async function state(short: ShortVenue, subject = '', retry = true): Promise<State> {
    await ready;
    const revision = book.revision;
    const { binding, bindingVersion } = book.state;
    let accountError: string | null = null, historyError: string | null = null;
    let orders: State['orders'] = [], trades: State['trades'] = [];
    async function privateView(): Promise<State['account']> {
      try {
        if (!binding && !readCredentials(dir)) return null;
        const api = client(), read = reads.begin(), watch = read?.watch;
        try {
          const [balance, history] = await Promise.allSettled([
            api.account(watch).then(value => {
              if (value.uid === binding?.uid) rememberEvidence(watch, value.openOrders);
              return value;
            }).finally(watch?.openOrdersDone),
            api.history(watch).then(value => {
              rememberEvidence(watch, value.orders, value.trades);
              return value;
            }).finally(read?.historyDone),
          ]);
          if (balance.status === 'rejected') accountError = reason(balance.reason);
          if (history.status === 'fulfilled') ({ orders, trades } = history.value);
          else historyError = reason(history.reason);
          return balance.status === 'fulfilled' ? balance.value : null;
        } finally { read?.finish(); }
      } catch (error) {
        accountError = error instanceof ContractError ? error.message : reason(error);
        return null;
      }
    }
    const [quotes, snapshot] = await Promise.all([market.read(short, false), privateView()]);
    let account = snapshot;
    if (revision !== book.revision) {
      if (retry) return state(short, subject, false);
      account = null;
      orders = [];
      trades = [];
      accountError = historyError = '任务或账户正在变化，等待最新现场';
    } else if (snapshot && (snapshot.at > now() || now() - snapshot.at >= 6000)) {
      account = null;
      accountError = '账户现场已过期，请刷新';
    }
    const s = book.state, evidence = book.evidence;
    if (bindingVersion !== s.bindingVersion) throw conflict('连接已变化，请刷新');
    let leverageBlocked = blocked() ? '执行账本暂不可写' : accountError;
    if (account && !leverageBlocked) {
      try { requireLeverageReady(s, account, now()); }
      catch (error) { leverageBlocked = error instanceof ContractError ? error.message : '无法核实持仓归属'; }
    }
    return {
      sessionScope: sessionScope(subject), revision: book.revision,
      bindingVersion, leverageBlocked, pendingLeverage: s.leverage, absentAfter: blocked() ? null : absentAfter(s),
      pendingId: evidence.pendingId, pendingFill: evidence.pendingFill,
      pendingPositive: evidence.pendingPositive, pendingConflict: evidence.pendingConflict,
      now: now(), configured: Boolean(binding), market: quotes, account, accountError,
      historyError, orders, trades, owned: s.owned, job: s.job,
      notice: blocked() ? '执行账本暂不可写，已拦截所有新委托，恢复后须人工核对' : s.notice,
    };
  }

  async function preview(raw: unknown, subject: string): Promise<Preview> {
    await ready;
    if (blocked() || active(book.state) || commanding || working) throw conflict('请先停止或核对当前任务');
    const revision = book.revision, plan = parsePlan(raw);
    const [quotes, account] = await Promise.all([market.read(plan.short, true), client().account()]);
    if (book.revision !== revision || commanding || working) throw conflict('账户或任务有变更，请重新预览');
    requirePlan(book.state, account, plan, now());
    plan.capital = account.available;
    if (plan.action === 'close') {
      // 只减按实仓与归属授权，旧草稿的倍数既不能阻止退出，也不能作为当前杠杆显示。
      plan.gateLeverage = account.leverage.GATE;
      plan.shortLeverage = account.leverage[plan.short];
    }
    const pricing = pricePlan(quotes, plan, now(), account);
    if (pricing.errors.length && !pricing.waitForSpread) throw conflict(pricing.errors.join('；'));
    const view: Preview = { plan, pricing, account, previewId: randomUUID(), expiresAt: now() + 30_000 };
    for (const [id, item] of previews) if (item.subject === subject || item.view.expiresAt <= now()) previews.delete(id);
    if (previews.size >= 32) throw conflict('预览较多，请稍后重试');
    previews.set(view.previewId, { subject, revision, view: structuredClone(view) });
    return view;
  }

  async function refreshLeverage() {
    const pending = book.state.leverage;
    if (!pending) return;
    const account = await client().account();
    requireLeverageReady(book.state, account, now());
    if (book.state.leverage?.requestId === pending.requestId && account.at >= pending.requestedAt &&
        new D(account.leverage[pending.venue]).eq(pending.target)) {
      book.update(s => {
        s.leverage = null;
        s.notice = pending.venue + ' 杠杆已核实为 ' + pending.target + ' 倍，其他场所未调整';
      });
    }
  }

  function status(operation: string, requestId: string, subject: string) {
    try { return book.status(operation, requestId, subject); }
    catch { return { state: 'unavailable' } as const; }
  }

  // A lost request may still arrive at the executor after the browser times out. Occupy its ID
  // before acknowledging absence. An existing decision (or an in-flight write) always wins.
  function seal(raw: unknown, subject: string) {
    const { operation, requestId, confirm, sessionScope: scope } = exactSecretKeys(raw, ['operation', 'requestId', 'confirm'], ['sessionScope']);
    if (scope !== undefined && scope !== sessionScope(subject)) throw conflict('登录会话已变化，请重新确认');
    if (typeof operation !== 'string' || !Object.hasOwn(options, operation) || !validTradeRequestId(requestId)
      || !subject || confirm !== true) throw conflict('须确认封存的原请求操作及编号');
    assertActive();
    const record = book.decision(requestId);
    if (record) {
      if (record.subject !== digest(subject) || record.operation !== operation) throw conflict('不可核对其他会话或操作');
      return { state: record.rejection ? 'rejected' : 'accepted' } as const;
    }
    if (commanding?.requestId === requestId) throw conflict('原请求仍在处理中，暂不能封存');
    book.refuse({ requestId, subject: digest(subject), operation, hash: 'sealed' }, '原请求已封存，不得派发', now());
    return { state: 'rejected' } as const;
  }

  async function command(operation: Operation, raw: unknown, subject: string): Promise<Receipt> {
    await ready;
    const action = operation === 'control' && (raw as { action?: unknown } | null)?.action;
    const extra = action === 'archive-missing' ? ['pendingText'] : action === 'resume' ? ['uid', 'remaining', 'revision'] : [];
    // Keep old, flat-only commands replayable with their original digest.
    const scope = operation === 'leverage' ? ['revision', 'expectedPosition', 'positionVersion']
      : operation === 'settle-leverage' ? ['revision', 'positionVersion'] : [];
    const body = exactSecretKeys(raw, ['requestId', 'confirm', ...options[operation], ...extra], ['sessionScope', ...scope]);
    if (body.sessionScope !== undefined && body.sessionScope !== sessionScope(subject)) throw conflict('登录会话已变化，请重新确认');
    if (!validTradeRequestId(body.requestId) || !subject || body.confirm !== true) throw conflict('须携带请求编号并明确确认操作');
    const fields = [...Object.keys(body), 'key', 'secret'].sort();
    const cmd: Command = { requestId: body.requestId, subject: digest(subject), hash: digest(JSON.stringify(body, fields)), operation };
    const prior = book.replay(cmd);
    if (prior) return prior;
    assertActive();
    if (commanding) {
      if (commanding.requestId === cmd.requestId) throw new ContractError(503, 'busy', '原请求仍在处理中，请按原编号核对');
      const refusal = '其他操作正在处理中，本次未派发';
      book.refuse(cmd, refusal, now());
      throw conflict(refusal);
    }
    commanding = cmd;
    let accepted: Receipt | undefined;
    const accept = (receipt: Receipt, change: (s: Ledger) => void) => {
      assertActive();
      book.update(change, { ...cmd, at: now(), receipt, rejection: null });
      accepted = receipt;
      return receipt;
    };
    // Commit intent, generation and receipt together before changing the credential file.
    // A crash in the gap leaves a fingerprint mismatch, never an active unrecorded key.
    const bind = async (uid: string, credentials: Credentials) => {
      await acquire(uid);
      const receipt = accept({ message: '已核实账户并受理连接变更，请以最新账户读数为准' }, draft => {
        draft.bindingVersion = randomUUID();
        draft.binding = { uid, fingerprint: fingerprint(credentials) };
        if (!draft.leverage) draft.notice = null;
      });
      assertActive();
      try { saveCredentials(dir, credentials); }
      catch {
        const message = '凭据写入未确认，请核对账户并使用同一 UID 重新验证连接';
        book.update(draft => { draft.notice = message; });
        return { message };
      }
      return receipt;
    };
    try {
      const s = book.state;
      if (blocked()) throw conflict('账本故障尚未恢复，不能启动或变更任务');
      if (operation === 'control') {
        const { action, jobId } = body, job = s.job;
        if (!job || job.id !== jobId) throw conflict('任务已变化，请刷新');
        if (action === 'archive-missing') {
          if (working) throw conflict('等待当前批次完成');
          const { change, message } = await verifyMissing(runtime, body.pendingText);
          return await reads.settle(job.pending!.text, () => accept({ message, jobId: job.id }, change));
        }
        if (action === 'handoff') {
          if (working) throw conflict('等待当前批次完成');
          const change = await verifyHandoff(runtime);
          return accept({ message: '已记录人工交接并停止原计划', jobId: job.id }, change);
        }
        if (action === 'reconcile') {
          if (working || job.status === 'running') throw conflict('请先暂停，等待当前批次完成');
          await reconcile(runtime);
          automaticCheck = false;
          return accept({ message: '已核对持仓与委托', jobId: job.id }, () => {});
        }
        const resume = action === 'resume';
        if (resume ? (working || s.inBatch || job.status !== 'paused')
          : action === 'pause' ? job.status !== 'running'
            : action !== 'stop' || !['running', 'paused'].includes(job.status)) throw conflict('当前状态不能执行此操作');
        if (resume) {
          const account = await client().account();
          if (body.uid !== account.uid || body.remaining !== new D(job.plan.qty).minus(job.done).toFixed()) {
            throw conflict('账户或剩余股数已变化，请重新核对');
          }
          if (body.revision !== book.revision) throw conflict('暂停后任务已变化，请重新确认继续执行');
          requirePlan(s, account, job.plan, now(), job.done);
        }
        const status = resume ? 'running' : action === 'pause' ? 'paused' : 'stopped';
        const message = resume ? '已恢复，将重新检查两腿' : (action === 'pause' ? '已暂停' : '已停止') + '，在途批次仍须核对';
        return accept({ message, jobId: job.id }, draft => {
          transition(draft, status, message, now());
          if (resume) {
            draft.job!.nextAt = now();
            draft.job!.validUntil = now() + 86_400_000;
          }
        });
      }
      if (working) throw conflict('请先等待当前批次完成');
      if (operation === 'setup' && body.bindingVersion !== s.bindingVersion) throw conflict('账户连接版本已变化，请刷新后重新确认');
      if (operation === 'setup' && body.credentials !== null && s.binding) {
        if (s.job?.status === 'running') throw conflict('请先暂停计划');
        const credentials = validateCredentials(body.credentials);
        const watch = watchEvidence(book);
        const account = await clientFactory(credentials).account(watch);
        if (account.uid !== s.binding.uid) throw conflict('仅可更换同一 UID 的凭据');
        rememberEvidence(watch, account.openOrders);
        return await bind(account.uid, credentials);
      }
      if (active(s)) throw conflict('请先处理当前任务');
      if (operation === 'settle-leverage') {
        const message = await verifyLeverage(runtime, body);
        return accept({ message }, draft => { draft.leverage = null; draft.notice = message; });
      }
      if (operation === 'start') {
        const item = typeof body.previewId === 'string' && previews.get(body.previewId);
        if (!item || item.subject !== subject || item.revision !== book.revision || item.view.expiresAt <= now()) {
          throw conflict('预览失效，请重新核对账户和计划');
        }
        if (s.leverage && item.view.plan.action !== 'close') throw conflict('杠杆变更结果待核对，暂不能开仓');
        connected();
        const jobId = randomUUID(), at = now();
        return accept({ message: '已受理，将在每批发送前重新核对', jobId }, draft => {
          draft.job = {
            id: jobId, plan: item.view.plan, status: 'running', message: '等待首批检查',
            done: '0', batches: 0, nextAt: at, createdAt: at, validUntil: at + 86_400_000, updatedAt: at, pending: null, lastOrders: [],
          };
        });
      }
      if (s.leverage) throw conflict('上次杠杆变更结果待核实，暂不能解绑或再次调整');
      if (operation === 'setup') {
        if (!isFlat(s.owned)) throw conflict('仍有归属持仓，不能移除连接或变更账户');
        if (body.credentials === null) {
          const receipt = accept({ message: '已停用专用连接' }, draft => {
            draft.bindingVersion = randomUUID();
            draft.binding = null; draft.job = null; draft.notice = null;
          });
          release();
          try { saveCredentials(dir, null); }
          catch { book.update(draft => { draft.notice = '连接已停用，未能确认原凭据文件已删除，请核查'; }); }
          return receipt;
        }
        if (s.binding) throw conflict('请先移除原连接');
        const credentials = validateCredentials(body.credentials);
        const account = await clientFactory(credentials).account();
        requireCurrent(account, now());
        if (!isFlat(account.positions)) throw conflict('专用账户须无 KORU 持仓');
        return await bind(account.uid, credentials);
      }
      const venue = venues.find(v => v === body.venue), target = body.leverage;
      if (!venue || typeof target !== 'string' || !/^[1-9]\d{0,2}$/.test(target) || !s.binding || body.uid !== s.binding.uid) {
        throw conflict('杠杆参数或账户身份无效');
      }
      const revision = book.revision;
      const legacyFlat = body.revision === undefined && body.expectedPosition === undefined && isFlat(s.owned);
      const quotes = await market.read(venue === 'OKX' ? 'OKX' : 'BINANCE', true);
      const account = await client().account();
      const checkLeverage = (dispatch: boolean) => {
        const at = now();
        requireLeverageReady(book.state, account, at);
        // The sole permitted change between confirmation and dispatch is our own durable intent.
        if ((!legacyFlat && (body.revision !== revision || body.expectedPosition !== account.positions[venue])) ||
            body.positionVersion !== account.positionVersion || book.revision !== revision + Number(dispatch) ||
            (dispatch && book.state.leverage?.requestId !== cmd.requestId)) {
          throw conflict('账户、任务或持仓已变化，请重新确认杠杆');
        }
        if (body.expectedLeverage !== account.leverage[venue]) throw conflict('当前杠杆已变化，请重新核对');
        const { error } = leverageCheck(quotes, account, venue, target, at);
        if (error) throw conflict(error);
      };
      checkLeverage(false);
      if (new D(account.leverage[venue]).eq(target)) {
        return accept({ message: '已核实当前杠杆，无需调整' }, draft => { draft.leverage = null; draft.notice = null; });
      }
      const notice = venue + ' 调整至 ' + target + ' 倍已受理，结果待核对。未调整其他场所';
      const receipt = accept({ message: notice }, draft => {
        draft.leverage = { venue, target, requestedAt: now(), requestId: cmd.requestId };
        draft.notice = notice;
      });
      try { await client(() => checkLeverage(true)).setLeverage(venue, target); }
      catch (error) {
        if (error instanceof OrderRejected) {
          book.update(draft => { draft.leverage = null; draft.notice = venue + ' 杠杆未调整，' + error.message; });
          return { message: book.state.notice! };
        }
        return receipt;
      }
      await refreshLeverage();
      return { ...receipt, message: book.state.notice ?? notice };
    } catch (error) {
      if (accepted) return accepted;
      if (!book.state.binding) release();
      const message = error instanceof ContractError ? error.message : reason(error);
      book.refuse(cmd, message, now());
      throw conflict(message);
    } finally { commanding = undefined; }
  }

  async function tick() {
    await ready;
    if (stopping || commanding || working) return;
    const { job, leverage } = book.state;
    working = true;
    try {
      if (blocked()) {
        // Never automatically return to the running state, even if storage starts working again.
        book.recover(s => {
          if (s.inBatch || s.job?.status === 'running') {
            transition(s, s.inBatch ? 'review' : 'paused', '执行账本已恢复，请核对现场后再操作', now());
          }
        });
        automaticCheck = false;
        halted = false;
      } else if (automaticCheck && job?.status === 'review') {
        automaticCheck = false;
        try { await reconcile(runtime); }
        catch { book.update(s => transition(s, 'review', '重启后未能结清，请核对委托和残腿', now())); }
      } else if (leverage && !active(book.state) && now() >= nextCheck) {
        nextCheck = now() + 30_000;
        try { await refreshLeverage(); } catch { /* Only a matching read-back clears the hold. */ }
      } else if (job?.status === 'running' && job.nextAt !== null && job.nextAt <= now()) {
        await executeBatch(runtime);
      }
    } catch {
      // The scheduler must outlive a transient SQLite failure. Fence dispatch in memory
      // until the protective transition itself has committed successfully.
      halted = true;
    } finally { working = false; }
  }
  return {
    state, preview, command, status, seal, tick,
    busy: () => blocked() || working || commanding || active(book.state) || book.state.leverage || !isFlat(book.state.owned)
      ? ['CrossEx 有计划、未核实操作或持仓'] : [],
    async run(ctx: RunContext) {
      context = ctx;
      while (!ctx.stopped() && !stopping) {
        await tick();
        await ctx.pause(blocked() ? 3000 : 500);
      }
    },
    beginStop() { stopping = true; },
    close() { stopping = true; release(); book.close(); },
  };
}
export type CrossExService = ReturnType<typeof openCrossEx>;
