import { randomUUID } from 'node:crypto';
import { ContractError, exactSecretKeys } from '../contracts.ts';
import type { RunContext } from '../executor-module.ts';
import { holdAccountLocks } from '../live/setup.ts';
import { validTradeRequestId } from '../trade-request.ts';
import { createClient, OrderRejected } from './client.ts';
import { readCredentials, saveCredentials, validateCredentials } from './credentials.ts';
import { executeBatch, markRestart, reconcile, transition, verifyHandoff, type Runtime } from './execution.ts';
import { D, isFlat, parsePlan, requireCurrent, requireOwned, requirePlan } from './guards.ts';
import { conflict, digest, openLedger, venues, type Command, type Ledger } from './ledger.ts';
import { createMarket, type MarketFeed } from './market.ts';
import { pricePlan } from './pricing.ts';
import type { Credentials, Preview, Receipt, ShortVenue, State } from './types.ts';

const fingerprint = ({ key, secret }: Credentials) => digest(JSON.stringify([key, secret]));
const active = (s: Ledger) => s.inBatch || ['running', 'review', 'paused'].includes(s.job?.status ?? '');
const reason = (error: unknown) => error instanceof Error && /^(CrossEx|请先在 CrossEx|同一 CrossEx|持仓与实时杠杆)/.test(error.message)
  ? error.message : 'CrossEx 请求失败，请核对账户、权限与网络';
const options = {
  setup: ['credentials'], leverage: ['venue', 'leverage', 'uid'], start: ['previewId'], control: ['jobId', 'action'],
};
export type Operation = keyof typeof options;
export interface ServiceOptions {
  dir: string;
  assertWriter: () => void;
  market?: MarketFeed;
  now?: () => number;
  clientFactory?: typeof createClient;
  holdLocks?: typeof holdAccountLocks;
}
export function openCrossEx({ dir, assertWriter, now = Date.now, market = createMarket(), clientFactory = createClient, holdLocks = holdAccountLocks }: ServiceOptions) {
  const book = openLedger(dir, assertWriter);
  let stopping = false, working = false, commanding = false, context: RunContext | undefined;
  const previews = new Map<string, { subject: string; revision: number; view: Preview }>();
  let automaticCheck = book.state.inBatch;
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
      if (!guard || fingerprint(connected()) !== fingerprint(credentials)) throw conflict('连接或执行授权已变化');
      guard();
    }, book.state.binding!.uid);
  }
  const runtime: Runtime = {
    book, market, client, now,
    pause: ms => context ? context.pause(ms) : new Promise(resolve => setTimeout(resolve, ms)),
  };

  async function state(short: ShortVenue): Promise<State> {
    await ready;
    const binding = book.state.binding;
    let account: State['account'] = null, accountError: string | null = null, historyError: string | null = null;
    let orders: State['orders'] = [], trades: State['trades'] = [];
    async function privateView() {
      try {
        if (!binding && !readCredentials(dir)) return;
        const api = client();
        const [balance, history] = await Promise.allSettled([api.account(), api.history()]);
        if (balance.status === 'fulfilled') account = balance.value;
        else accountError = reason(balance.reason);
        if (history.status === 'fulfilled') ({ orders, trades } = history.value);
        else historyError = reason(history.reason);
      } catch (error) { accountError = error instanceof ContractError ? error.message : reason(error); }
    }
    const [quotes] = await Promise.all([market.read(short, false), privateView()]);
    const s = book.state;
    if (binding?.fingerprint !== s.binding?.fingerprint) throw conflict('连接已变化，请刷新');
    return {
      now: now(), configured: Boolean(binding), market: quotes, account, accountError,
      historyError, orders, trades, owned: s.owned, job: s.job, notice: s.notice,
    };
  }

  async function preview(raw: unknown, subject: string): Promise<Preview> {
    await ready;
    if (active(book.state) || commanding || working) throw conflict('请先停止或核对当前任务');
    const revision = book.revision, plan = parsePlan(raw);
    const [quotes, account] = await Promise.all([market.read(plan.short, true), client().account()]);
    if (book.revision !== revision || commanding || working) throw conflict('账户或任务有变更，请重新预览');
    requirePlan(book.state, account, plan, now());
    plan.capital = account.available;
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
    requireOwned(book.state, account, now());
    if (new D(account.leverage[pending.venue]).eq(pending.target)) {
      book.update(s => {
        s.leverage = null;
        s.notice = pending.venue + ' 杠杆已核实为 ' + pending.target + ' 倍，其他场所未调整';
      });
    }
  }

  async function command(operation: Operation, raw: unknown, subject: string): Promise<Receipt> {
    await ready;
    const body = exactSecretKeys(raw, ['requestId', 'confirm', ...options[operation]]);
    if (!validTradeRequestId(body.requestId) || !subject || body.confirm !== true) throw conflict('须携带请求编号并明确确认操作');
    const cmd: Command = { requestId: body.requestId, subject: digest(subject), hash: digest(JSON.stringify(body)), operation };
    const prior = book.replay(cmd);
    if (prior) return prior;
    if (commanding) throw new ContractError(503, 'busy', '其他操作正在处理中，请按原编号核对');
    assertActive();
    commanding = true;
    let accepted: Receipt | undefined;
    const accept = (receipt: Receipt, change: (s: Ledger) => void) => {
      assertActive();
      book.update(change, { ...cmd, at: now(), receipt, rejection: null });
      accepted = receipt;
      return receipt;
    };
    try {
      const s = book.state;
      if (operation === 'control') {
        const { action, jobId } = body, job = s.job;
        if (!job || job.id !== jobId) throw conflict('任务已变化，请刷新');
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
      if (operation === 'setup' && body.credentials !== null && s.binding) {
        if (s.job?.status === 'running') throw conflict('请先暂停计划');
        const credentials = validateCredentials(body.credentials);
        const account = await clientFactory(credentials).account();
        if (account.uid !== s.binding.uid) throw conflict('仅可更换同一 UID 的凭据');
        await acquire(account.uid);
        assertActive();
        saveCredentials(dir, credentials);
        return accept({ message: '已核实同一 UID 并更换凭据，持仓归属和计划不变' }, draft => {
          draft.binding = { uid: account.uid, fingerprint: fingerprint(credentials) };
        });
      }
      if (active(s)) throw conflict('请先处理当前任务');
      if (operation === 'start') {
        const item = typeof body.previewId === 'string' && previews.get(body.previewId);
        if (!item || item.subject !== subject || item.revision !== book.revision || item.view.expiresAt <= now()) {
          throw conflict('预览失效，请重新核对账户和计划');
        }
        connected();
        const jobId = randomUUID(), at = now();
        return accept({ message: '已受理，将在每批发送前重新核对', jobId }, draft => {
          draft.job = {
            id: jobId, plan: item.view.plan, status: 'running', message: '等待首批检查',
            done: '0', batches: 0, nextAt: at, createdAt: at, validUntil: at + 86_400_000, updatedAt: at, pending: null, lastOrders: [],
          };
        });
      }
      if (!isFlat(s.owned)) throw conflict('仍有归属持仓，不能变更账户或杠杆');
      if (operation === 'setup') {
        if (body.credentials === null) {
          const receipt = accept({ message: '已停用专用连接' }, draft => {
            draft.binding = null; draft.job = null; draft.notice = null; draft.leverage = null;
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
        await acquire(account.uid);
        assertActive();
        saveCredentials(dir, credentials);
        return accept({ message: '已核实并连接 CrossEx 专用账户' }, draft => {
          draft.binding = { uid: account.uid, fingerprint: fingerprint(credentials) };
          draft.notice = null;
        });
      }
      const venue = venues.find(v => v === body.venue), target = body.leverage;
      if (!venue || typeof target !== 'string' || !/^[1-9]\d{0,2}$/.test(target) || !s.binding || body.uid !== s.binding.uid) {
        throw conflict('杠杆参数或账户身份无效');
      }
      const [quotes, account] = await Promise.all([market.read(venue === 'OKX' ? 'OKX' : 'BINANCE', true), client().account()]);
      requireOwned(s, account, now());
      const quote = venue === 'GATE' ? quotes.gate : quotes.short;
      const limit = quote.rule?.tiers[0]?.leverage;
      if (!limit || now() - quote.ruleAt > 30_000 || new D(target).gt(limit)) throw conflict('无有效档位或目标杠杆超过首档上限');
      if (s.leverage && (s.leverage.venue !== venue || s.leverage.target !== target)) throw conflict('上次调整结果待核实，请先核对该腿');
      if (new D(account.leverage[venue]).eq(target)) {
        return accept({ message: '已核实当前杠杆，无需调整' }, draft => { draft.leverage = null; draft.notice = null; });
      }
      const notice = venue + ' 调整至 ' + target + ' 倍已受理，结果待核对。未调整其他场所';
      const receipt = accept({ message: notice }, draft => { draft.leverage = { venue, target }; draft.notice = notice; });
      try { await client(() => requireOwned(book.state, account, now())).setLeverage(venue, target); }
      catch (error) {
        if (error instanceof OrderRejected && !s.leverage) {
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
      book.update(() => {}, { ...cmd, at: now(), receipt: null, rejection: message });
      throw conflict(message);
    } finally { commanding = false; }
  }

  async function tick() {
    await ready;
    if (stopping || commanding || working) return;
    const { job, leverage } = book.state;
    working = true;
    try {
      if (automaticCheck && job?.status === 'review') {
        automaticCheck = false;
        try { await reconcile(runtime); }
        catch { book.update(s => transition(s, 'review', '重启后未能结清，请核对委托和残腿', now())); }
      } else if (leverage && now() >= nextCheck) {
        nextCheck = now() + 30_000;
        try { await refreshLeverage(); } catch { /* Only a matching read-back clears the hold. */ }
      } else if (job?.status === 'running' && job.nextAt !== null && job.nextAt <= now()) {
        await executeBatch(runtime);
      }
    } finally { working = false; }
  }
  return {
    state, preview, command, status: book.status, tick,
    busy: () => working || commanding || active(book.state) || book.state.leverage || !isFlat(book.state.owned)
      ? ['CrossEx 有计划、未核实操作或持仓'] : [],
    async run(ctx: RunContext) {
      context = ctx;
      while (!ctx.stopped() && !stopping) {
        await tick();
        await ctx.pause(500);
      }
    },
    beginStop() { stopping = true; },
    close() { stopping = true; release(); book.close(); },
  };
}
export type CrossExService = ReturnType<typeof openCrossEx>;
