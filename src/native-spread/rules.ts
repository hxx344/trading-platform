import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ContractError, parseConfirm, reject, type Action, type Confirm } from '../contracts.ts';
import { cmp, mul, sub } from '../decimal.ts';
import type { PairPreview } from '../executor.ts';
import { meetsThreshold, parseNativeTicket, sameNativePair, spreadPercent, spreadPrices, type NativeBooks, type NativePair, type NativeTicket } from '../native-contracts.ts';
import { decideNativeOpen } from './strategy.ts';

type Phase = 'waiting' | 'holding' | 'working' | 'review' | 'ended';
interface Pending { action: Action; jobId: string }
interface Principal { accountKey: string; credentialVersion: number; accountMode: string; contractSize: string }
interface Rule {
  id: string; ticket: NativeTicket; principals: Principal[]; phase: Phase; held: string; positionVerified: boolean; completed: number;
  stopping: boolean; pending: Pending | null; lastJob: string | null; note: string; createdAt: number;
}
interface ResultLeg { venue: string; symbol: string; side: string; filledBarrels: string }
interface Hooks {
  now(): number;
  fence<T>(work: () => T): T;
  books(pair: NativePair, quantity: string): Promise<NativeBooks>;
  preview(ticket: NativeTicket, session: string, bounds: [string, string], openCap?: string): Promise<PairPreview>;
  confirmInTransaction(body: Confirm, session: string): { job: { id: string } };
  job(id: string): { status: string; reason: string | null; endCode?: string | null; legs: ResultLeg[] };
}
const ruleSession = (id: string) => 'native-rule:' + id;
const inFlight = (phase: Phase) => phase === 'working';
const principal = (leg: PairPreview['legs'][number]): Principal => ({
  accountKey: leg.accountKey, credentialVersion: leg.credentialVersion, accountMode: leg.accountMode, contractSize: leg.instrument.contractSize,
});
function validatePlan(rule: Pick<Rule, 'principals' | 'held' | 'ticket'>, plan: PairPreview, action: Action): void {
  for (const [i, leg] of plan.legs.entries()) {
    const binding = rule.principals[i];
    if (!binding || binding.accountKey !== leg.accountKey || binding.credentialVersion !== leg.credentialVersion || binding.accountMode !== leg.accountMode
      || binding.contractSize !== leg.instrument.contractSize || leg.venue !== (i === 0 ? rule.ticket.longVenue : rule.ticket.shortVenue) || leg.symbol !== rule.ticket.symbol) {
      reject('native_binding', '原生规则的账户、合约或面值已变化，请核对', 409);
    }
    if (cmp(mul(leg.baseline, leg.instrument.contractSize), rule.held) !== 0) reject('native_position', '交易所同方向持仓与规则持有数量不符，请核对', 409);
  }
  if (action === 'open' && cmp(plan.notional, rule.ticket.automation!.maxLegUsdt) > 0) reject('native_budget', '预览每腿名义额超过规则上限', 409);
}
export function createNativeRules(db: DatabaseSync, hooks: Hooks) {
  // A feature-local additive schema. Earlier releases ignore it and keep opening the same executor database.
  db.exec(`CREATE TABLE IF NOT EXISTS native_spread_rules (
      id TEXT PRIMARY KEY, request TEXT NOT NULL UNIQUE, session TEXT NOT NULL,
      ended INTEGER NOT NULL CHECK (ended IN (0,1)), json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS native_spread_rules_ended ON native_spread_rules(ended);`);
  const active = () => (db.prepare('SELECT json FROM native_spread_rules WHERE ended=0 ORDER BY rowid').all() as { json: string }[]).map(row => JSON.parse(row.json) as Rule);
  const read = (id: string): Rule => {
    const row = db.prepare('SELECT json FROM native_spread_rules WHERE id=?').get(id) as { json: string } | undefined;
    return row ? JSON.parse(row.json) as Rule : reject('native_rule', '找不到这条原生规则', 404);
  };
  const update = (rule: Rule) => db.prepare('UPDATE native_spread_rules SET ended=?,json=? WHERE id=?').run(rule.phase === 'ended' ? 1 : 0, JSON.stringify(rule), rule.id);
  const save = (rule: Rule) => hooks.fence(() => update(rule));
  const observations = new Map<string, { percent: string; at: number; action: Action }>();
  const view = ({ principals: _principals, pending, ...rule }: Rule) => ({
    ...rule, positionVerified: rule.positionVerified && !inFlight(rule.phase), jobId: pending?.jobId ?? rule.lastJob, observation: observations.get(rule.id) ?? null,
  });
  /** Called again inside the executor's confirm transaction, including for manual previews issued before the rule started. */
  function guard(pair: NativePair, session: string) {
    if (active().some(rule => sameNativePair(pair, rule.ticket) && ruleSession(rule.id) !== session)) reject('native_owned', '该账户合约由自动规则占用，请先结束规则', 409);
  }
  function start(input: unknown, session: string, takePlan: (id: string) => PairPreview) {
    const body = parseConfirm(input);
    return hooks.fence(() => {
      const prior = db.prepare('SELECT id, request, session FROM native_spread_rules WHERE id=? OR request=?').all(body.previewId, body.requestId);
      if (prior.length) {
        if (prior.length !== 1 || prior[0]!.id !== body.previewId || prior[0]!.request !== body.requestId || prior[0]!.session !== session) reject('request_reused', '规则预览或请求编号已被使用', 409);
        return { rule: view(read(body.previewId)), duplicate: true };
      }
      const plan = takePlan(body.previewId), ticket = plan.intent.native;
      if (!ticket?.automation) return reject('native_preview', '需要自动规则预览', 409);
      guard(ticket, session);
      if (active().length >= 12) reject('native_limit', '最多同时管理 12 条原生规则', 409);
      const rule: Rule = { id: plan.id, ticket, principals: plan.legs.map(principal), positionVerified: true, held: '0', completed: 0, phase: 'waiting',
        stopping: false, pending: null, lastJob: null, note: '等待开仓阈值', createdAt: hooks.now() };
      validatePlan(rule, plan, 'open');
      db.prepare('INSERT INTO native_spread_rules(id,request,session,ended,json) VALUES (?,?,?,0,?)').run(rule.id, body.requestId, session, JSON.stringify(rule));
      return { rule: view(rule), duplicate: false };
    });
  }
  function end(rule: Rule) {
    const reviewNote = rule.phase === 'review' ? rule.note : '';
    rule.phase = 'ended'; observations.delete(rule.id);
    // Stop does not read exchange accounts. The user may have changed a leg since the last fill.
    if (rule.stopping) rule.positionVerified = false;
    rule.note = rule.positionVerified ? '已完成设定轮数' : '已停止自动触发，请在两家交易所核对持仓。' + reviewNote;
  }
  function stop(id: string) {
    const rule = read(id);
    if (rule.phase === 'ended' || rule.stopping) return view(rule);
    rule.stopping = true;
    if (inFlight(rule.phase)) rule.note = '等待在途任务结清后停止';
    else end(rule);
    save(rule);
    return view(rule);
  }
  function review(rule: Rule, reason: string) {
    rule.phase = 'review'; rule.positionVerified = false; rule.stopping = false; rule.note = reason;
    save(rule);
  }
  function reconcile(rule: Rule) {
    const pending = rule.pending!;
    const jobId = pending.jobId, job = hooks.job(jobId);
    if (job.status === 'accepted' || job.status === 'running') return;
    const [long, short] = job.legs;
    rule.lastJob = jobId; rule.pending = null;
    if (!long || !short || long.venue !== rule.ticket.longVenue || short.venue !== rule.ticket.shortVenue || long.side !== 'long' || short.side !== 'short'
      || long.symbol !== rule.ticket.symbol || short.symbol !== rule.ticket.symbol || job.status === 'attention' || cmp(long.filledBarrels, short.filledBarrels) !== 0) {
      review(rule, job.reason ?? '成交或合约身份需要人工核对'); return;
    }
    const empty = job.status === 'failed' && cmp(long.filledBarrels, '0') === 0
      && ['price_moved', 'lead_unfilled', 'native_budget'].includes(job.endCode ?? '');
    if (!empty) {
      if (job.status !== 'completed' || cmp(long.filledBarrels, '0') <= 0) {
        review(rule, job.reason ?? '任务未完成，请在两家交易所核对'); return;
      }
      if (pending.action === 'close' && cmp(long.filledBarrels, rule.held) > 0) {
        review(rule, '规则平仓量超过记录持仓，请核对两腿'); return;
      }
      rule.held = pending.action === 'open' ? long.filledBarrels : sub(rule.held, long.filledBarrels);
      if (pending.action === 'close' && rule.held === '0') rule.completed++;
    }
    rule.positionVerified = true;
    rule.phase = rule.held === '0' ? 'waiting' : 'holding';
    if (rule.stopping || rule.completed >= rule.ticket.automation!.rounds) end(rule);
    else rule.note = rule.phase === 'holding' ? '等待平仓阈值' : '等待开仓阈值';
    save(rule);
  }
  let flight: Promise<void> | null = null, closed = false;
  const lastVarPollAt = new Map<string, number>();
  const VAR_POLL_INTERVAL_MS = 4_000;
  async function evaluate(rule: Rule) {
    if (inFlight(rule.phase)) { reconcile(rule); return; }
    if (rule.phase === 'review') return;
    if (rule.ticket.longVenue === 'variational' || rule.ticket.shortVenue === 'variational') {
      const currentAt = hooks.now();
      const prevAt = lastVarPollAt.get(rule.id) ?? -Infinity;
      if (currentAt - prevAt < VAR_POLL_INTERVAL_MS) return;
      lastVarPollAt.set(rule.id, currentAt);
    }
    const action: Action = rule.phase === 'holding' ? 'close' : 'open', spec = rule.ticket.automation!;
    const current = () => {
      if (closed) return false;
      const latest = read(rule.id);
      return !latest.stopping && latest.phase === rule.phase;
    };
    const obsQuantity = action === 'open' ? rule.ticket.quantity : rule.held;
    const books = await hooks.books(rule.ticket, obsQuantity);
    if (!current()) return;
    observations.set(rule.id, { percent: spreadPercent(action, books), at: hooks.now(), action });
    let bounds: [string, string];
    if (action === 'open') {
      const intent = decideNativeOpen(books, spec.openPercent);
      if (!intent) return;
      bounds = intent.bounds;
    } else {
      if (!meetsThreshold(action, books, spec.closePercent)) return;
      bounds = spreadPrices(action, books);
    }
    const { automation: _spec, ...fixed } = rule.ticket;
    const ticket = { ...fixed, action, quantity: action === 'open' ? fixed.quantity : rule.held };
    const session = ruleSession(rule.id);
    const plan = await hooks.preview(ticket, session, bounds, action === 'open' ? spec.maxLegUsdt : undefined);
    if (!current()) return;
    validatePlan(rule, plan, action);
    hooks.fence(() => {
      if (!current()) return;
      const { job } = hooks.confirmInTransaction({ previewId: plan.id, requestId: randomUUID(), confirmLive: true }, session);
      rule.pending = { jobId: job.id, action }; rule.lastJob = job.id;
      rule.phase = 'working'; rule.note = action === 'open' ? '开仓执行中' : '平仓执行中';
      // A job cannot survive without its owning rule's progress, or vice versa.
      update(rule);
    });
  }
  async function pass() {
    for (const row of active()) {
      if (closed) return;
      const rule = read(row.id);
      if (rule.phase === 'ended') continue;
      try {
        parseNativeTicket(rule.ticket);
        await evaluate(rule);
      } catch (error) {
        if (closed) return;
        const latest = read(rule.id);
        if (latest.phase === 'ended') continue;
        const note = error instanceof Error ? error.message.slice(0, 200) : '规则核验失败';
        if (error instanceof ContractError && error.code === 'job_missing') {
          review(latest, '执行账本缺少已受理任务，请核对两家交易所及恢复的账本');
          continue;
        }
        if (inFlight(latest.phase)) {
          // Journal reads may themselves be unavailable. Keep the accepted job ID for the next pass.
          if (latest.note !== note) { latest.note = note; save(latest); }
          continue;
        }
        const transient = error instanceof ContractError && ['quote_window', 'quote_stale', 'quote_incomplete', 'quote_future', 'price_moved', 'native_budget', 'venue_read_failed'].includes(error.code);
        if (!transient) review(latest, note);
        else if (latest.note !== note) { latest.note = note; save(latest); }
      }
    }
  }
  return { guard, start, stop,
    requestStatus(previewId: string, requestId: string, session: string) {
      const rows = db.prepare('SELECT id,request,session FROM native_spread_rules WHERE id=? OR request=?').all(previewId, requestId);
      if (!rows.length) return null;
      return rows.length === 1 && rows[0]!.id === previewId && rows[0]!.request === requestId && rows[0]!.session === session
        ? { state: 'accepted', id: previewId } : { state: 'unknown' };
    },
    view: () => [...active(), ...(db.prepare('SELECT json FROM native_spread_rules WHERE ended=1 ORDER BY rowid DESC LIMIT 20').all() as { json: string }[]).map(row => JSON.parse(row.json) as Rule)].map(view),
    tick: () => flight ??= pass().finally(() => { flight = null; }),
    close() { closed = true; observations.clear(); },
  };
}
