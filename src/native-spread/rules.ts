import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ContractError, isCexVenue, parseConfirm, reject, type Action, type Quote } from '../contracts.ts';
import { add, cmp, isMultiple, mul, sub, units } from '../decimal.ts';
import { applyStopCommand, commandDigest, decidePreviewCommand, replayedCommand, rethrowCommandWrite } from '../legs/command-receipts.ts';
import { meetsThreshold, nativeMakerLeadIsShort, parseNativeTicket, sameNativePair, spreadPercent, spreadPrices, type NativeBooks, type NativePair, type NativeTimed } from '../native-contracts.ts';
import { knownEquityTickerOf } from '../live/native-symbols.ts';
import { createQuoteClock, crossedClockStep, type QuoteClockBasis } from './clock.ts';
import { createRuleControls } from './rule-control.ts';
import { observeRule, ruleBlockCause, type RuleChecks } from './alerts.ts';
import { acceptNativeIntent, type NativeRuleBooks, type NativeRuleHooks, type NativeRulePreview } from './execution.ts';
import { advanceNegativeFundingStreak, detectFundingLegSwitchFromSignal, evaluateFundingPayback, evaluateSettlementCloseFreeze } from './funding-guard.ts';
import { decodeRule, encodeRule, gateReviewNote, unverifiedGateUnits, type Phase, type Principal, type Rule, type RuleTicket } from './records.ts';
import { closeCandidates, openCandidate, ladderTargets, quantityGrid, type LadderMove } from './ladder.ts';
import { timedInputs, timedOpenCap, timedQuantity, timedVarBound, type TimedGrid } from './timed.ts';
import { checkOpenSource, coversNextObservation, nativeOpenStrategy, type NativeOpenTime } from './strategy.ts';

type Strategy = ReturnType<typeof nativeOpenStrategy>;
type ObservationDeadlines = { monotonicValidUntil: number; observedValidUntil: number };
interface Source extends ObservationDeadlines {
  book: NonNullable<ReturnType<typeof checkOpenSource>>['book'];
  clockEpoch: number;
  latestReceivedAt: number;
}
interface SourceState {
  legs: [Source | undefined, Source | undefined];
  lastPair?: NativeOpenTime & ObservationDeadlines & { clockEpoch: number };
}
type WallCheck = Omit<NativeOpenTime, 'monotonicValidUntil'> & { monotonicBeforeCheck: number };
type StoredRow = { ended: number; json: string; generation: number | null };
const ruleSession = (id: string) => 'native-rule:' + id;
const inFlight = (phase: Phase) => phase === 'working';
const skipEvaluation = (rule: Rule) => rule.paused === 'all' || (rule.paused === 'open' && rule.phase === 'waiting');
const RULE_POLL_INTERVAL_MS = 5_000;
const oldestQuoteTime = (book: Quote) => Math.min(book.sourceTime ?? book.receivedAt, book.receivedAt);
const receivedOutOfOrder = (book: Quote, epoch: number, previous?: Source) => previous?.clockEpoch === epoch &&
  book.connectionGeneration === previous.book.connectionGeneration && book.receivedAt < previous.latestReceivedAt;
const onlyAnchorExpired = (at: number, deadlines: ObservationDeadlines) =>
  at >= deadlines.monotonicValidUntil && at < deadlines.observedValidUntil;
const freshSource = (next: Source, previous: Source | undefined) => previous !== undefined &&
  next.book.sourceTime > previous.book.sourceTime && next.latestReceivedAt > previous.latestReceivedAt;
const principal = (leg: NativeRulePreview['legs'][number]): Principal => ({
  ...(leg.venue === 'binance' && leg.binanceAutoLower && leg.binanceOpposite !== undefined
    ? { binanceAutoLower: true, binanceOpposite: leg.binanceOpposite, positionMode: leg.positionMode } : {}),
  accountKey: leg.accountKey, credentialVersion: leg.credentialVersion, accountMode: leg.accountMode, contractSize: leg.instrument.contractSize,
  ...(leg.nativeLead?.tif === 'fok' ? { requireFok: true } : {}),
  quantityStep: leg.instrument.quantityStep, assetClass: leg.instrument.assetClass ?? 'crypto',
  ...(leg.venue === 'gate' ? { gateQuantityUnit: 'base' } : {}),
});
const timedWaiting = (action: Action) => action === 'open' ? '等待开仓价差达标' : '等待平仓价差达标';
function timedBatchQuantity(timed: NativeTimed, liveGrid: TimedGrid, baselineGrid: TimedGrid, left: string, openBooks?: NativeBooks): string {
  try { return timedQuantity(timed, liveGrid, left, openBooks); }
  catch (error) {
    if (error instanceof ContractError && error.code === 'native_timed' && liveGrid !== baselineGrid) {
      // Only treat as transient if the confirmed baseline grid can still split the remainder; otherwise enter review.
      try { timedQuantity(timed, baselineGrid, left); }
      catch { throw error; }
      return reject('quantity_range', '交易所临时数量限制收紧，当前余量暂无法拆分，等待恢复', 409);
    }
    throw error;
  }
}
function fundingAssetClassAllowed(symbol: string, assetClass: string | undefined): boolean {
  const cls = assetClass ?? 'crypto';
  if (cls === 'crypto') return true;
  if (cls === 'equity') {
    const base = symbol.slice(0, -4);
    return knownEquityTickerOf(base) === base;
  }
  return false;
}
function validatePlan(rule: Rule, plan: NativeRulePreview, action: Action): void {
  const spec = rule.ticket.automation;
  const shortLead = nativeMakerLeadIsShort(rule.ticket);
  if (spec.timed) {
    const { grid } = timedInputs(rule.ticket, plan.legs);
    if (action !== rule.ticket.action || grid.step !== rule.timedGrid!.step) {
      reject('native_binding', '分时计划方向或两所步长变化，请重新核对', 409);
    }
  }
  for (const [i, leg] of plan.legs.entries()) {
    const binding = rule.principals[i];
    const expectedVenue = shortLead
      ? (i === 0 ? rule.ticket.shortVenue : rule.ticket.longVenue)
      : (i === 0 ? rule.ticket.longVenue : rule.ticket.shortVenue);
    if (!binding || binding.accountKey !== leg.accountKey || leg.credentialVersion < binding.credentialVersion || binding.accountMode !== leg.accountMode
      || binding.contractSize !== leg.instrument.contractSize || leg.venue !== expectedVenue || leg.symbol !== rule.ticket.symbol
      || (leg.venue === 'gate' && (binding.gateQuantityUnit !== 'base' || leg.instrument.contractSize !== '1'))
      || (rule.ticket.automation.funding && !fundingAssetClassAllowed(rule.ticket.symbol, binding.assetClass))
      || (binding.quantityStep !== undefined && binding.quantityStep !== leg.instrument.quantityStep)
      || (binding.requireFok && leg.nativeLead?.tif !== 'fok')
      || (rule.ticket.firstLegMaker && i === 0 && leg.nativeLead?.tif !== 'gtx')
      || (spec.timed && binding.positionMode !== leg.positionMode)
      || ((spec.timed || spec.ladder || spec.funding || leg.venue === 'gate') && (binding.quantityStep !== leg.instrument.quantityStep || binding.assetClass !== (leg.instrument.assetClass ?? 'crypto')))) {
      reject('native_binding', '原生规则的账户、合约或面值已变化，请核对', 409);
    }
    if (action === 'open' && leg.venue === 'binance' && (binding.binanceAutoLower || leg.binanceAutoLower) &&
        (binding.binanceAutoLower !== true || leg.binanceAutoLower !== true || binding.positionMode !== leg.positionMode ||
         binding.binanceOpposite === undefined || leg.binanceOpposite === undefined || cmp(binding.binanceOpposite, leg.binanceOpposite) !== 0)) {
      reject('native_binding', 'Binance 反向持仓、持仓模式或调档授权已变化，暂停开仓', 409);
    }
    const expected = spec.timed ? add(binding.offset!, rule.held) : rule.held;
    if (cmp(mul(leg.baseline, leg.instrument.contractSize), expected) !== 0) reject('native_position', '交易所同方向持仓与规则持有数量不符，请核对', 409);
  }
  if (!spec.timed && action === 'open' && cmp(plan.notional, spec.maxLegUsdt) > 0) reject('native_budget', '预览每腿名义额超过规则上限', 409);
}
export function createNativeRules(db: DatabaseSync, hooks: NativeRuleHooks) {
  db.exec(`CREATE TABLE IF NOT EXISTS native_spread_rules (
      id TEXT PRIMARY KEY, request TEXT NOT NULL UNIQUE, session TEXT NOT NULL,
      ended INTEGER NOT NULL CHECK (ended IN (0,1)), json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS native_spread_rules_ended ON native_spread_rules(ended);`);
  const ruleColumns = 'ended,json,(SELECT generation FROM writer WHERE id=1) AS generation';
  const decode = (row: StoredRow) => decodeRule(row.json, row.ended, row.generation);
  const active = () => (db.prepare(`SELECT ${ruleColumns} FROM native_spread_rules WHERE ended=0 ORDER BY rowid`).all() as StoredRow[]).map(decode);
  const read = (id: string): Rule => {
    const row = db.prepare(`SELECT ${ruleColumns} FROM native_spread_rules WHERE id=?`).get(id) as StoredRow | undefined;
    return row ? decode(row) : reject('native_rule', '找不到这条原生规则', 404);
  };
  const currentGeneration = () => (db.prepare('SELECT generation FROM writer WHERE id=1').get() as { generation: number } | undefined)?.generation;
  const update = (rule: Rule, control = false) => {
    const revision = rule.revision ?? 0;
    const next = control || revision ? { ...rule, revision: revision + 1 } : rule;
    const generation = (next.revision || rule.ticket.makerLeadSide ||
      (inFlight(rule.phase) && !rule.stopping && (rule.ticket.automation.timed || rule.ticket.automation.funding ||
        rule.ticket.automation.ladder || rule.ticket.automation.openStrategy === 'sustained-30s' || rule.ticket.firstLegMaker)))
      ? currentGeneration() : undefined;
    const result = db.prepare("UPDATE native_spread_rules SET ended=?,json=? WHERE id=? AND ended=0 AND coalesce(json_extract(json,'$.revision'),0)=?")
      .run(rule.phase === 'ended' ? 1 : 0, encodeRule(next, generation), rule.id, revision);
    if (result.changes !== 1) reject('native_revision', '规则版本已变化，请重新核对', 409);
    if (next.revision) rule.revision = next.revision;
  };
  const save = (rule: Rule) => hooks.fence(() => update(rule));
  const monotonicNow = hooks.monotonicNow ?? (() => performance.now());
  // nextAt survives a restart. A forward wall-clock step must not shorten a running interval.
  const timedDeadlines = new Map<string, number>();
  // In-memory live dynamic venue limits (min/max quantity, minNotional) for timed rules; persisted rule.timedGrid stays untouched.
  // An active book can notify every 20 ms. Reuse the last sizing grid for
  // observation only. Real previews and send guards still read both instruments.
  const previewAfter = new Map<string, number>();
  const liveTimedGrids = new Map<string, TimedGrid>();
  const observations = new Map<string, { percent: string; at: number; action: Action }>();
  const openChecks = new Map<string, { key: string; check: ReturnType<Strategy['create']> }>();
  const sources = new Map<string, SourceState>();
  const quoteClock = createQuoteClock(() => openChecks.clear());
  const sampleClock = () => {
    const monotonicAt = monotonicNow();
    return { wallAt: hooks.now(), monotonicAt };
  };
  const view = ({ principals: _principals, fundingIdentity: _identity, timedGrid: _grid, pending, renewContinuation: _renewContinuation, alert: _alert, ...rule }: Rule) => ({
    ...rule, revision: rule.revision ?? 0, positionVerified: rule.positionVerified && !inFlight(rule.phase), jobId: pending?.jobId ?? rule.lastJob, observation: observations.get(rule.id) ?? null,
  });
  /** Called again inside the executor's confirm transaction, including for manual previews issued before the rule started. */
  function guard(pair: NativePair, session: string) {
    const owners = active().filter(rule => sameNativePair(pair, rule.ticket));
    if (owners.some(rule => ruleSession(rule.id) !== session)) reject('native_owned', '该账户合约由自动规则占用，请先结束规则', 409);
    return owners[0];
  }
  function start(input: unknown, session: string, takePlan: (id: string) => NativeRulePreview) {
    const body = parseConfirm(input);
    const kind = 'native-start', digest = commandDigest({ kind, previewId: body.previewId, confirmLive: true });
    return decidePreviewCommand(db, hooks.fence, { requestId: body.requestId, kind, digest, session, target: body.previewId, acceptedAt: hooks.now() }, () => {
      replayedCommand(db, body.requestId, kind, digest, session);
      const prior = db.prepare('SELECT id, request, session FROM native_spread_rules WHERE id=? OR request=?').all(body.previewId, body.requestId);
      if (prior.length) {
        if (prior.length !== 1 || prior[0]!.id !== body.previewId || prior[0]!.request !== body.requestId || prior[0]!.session !== session) reject('request_reused', '规则预览或请求编号已被使用', 409);
        return { rule: view(read(body.previewId)), duplicate: true };
      }
      const plan = takePlan(body.previewId), native = plan.intent.native;
      if (!native?.automation) return reject('native_preview', '需要自动规则预览', 409);
      if (nativeOpenStrategy(native.automation.openStrategy).needsContinuity && !hooks.checkBooks) reject('native_strategy_unavailable', '执行器未启用持续开仓策略', 503);
      const ticket: RuleTicket = { ...native, automation: native.automation };
      if (ticket.automation.ladder && !ticket.automation.ladder.sizing) reject('native_preview', '请重新预览金额梯度', 409);
      guard(ticket, session);
      if (active().length >= 12) reject('native_limit', '最多同时管理 12 条原生规则', 409);
      const rule: Rule = { id: plan.id, ticket, principals: plan.legs.map(principal), positionVerified: true, held: '0', completed: 0, phase: 'waiting',
        stopping: false, pending: null, lastJob: null, note: '等待开仓阈值', createdAt: hooks.now() };
      const timed = ticket.automation.timed;
      if (timed) {
        if (ticket.quantity === '0') reject('native_preview', '请重新预览分时计划', 409);
        rule.held = ticket.action === 'close' ? timed.totalQuantity : '0';
        rule.phase = ticket.action === 'close' ? 'holding' : 'waiting';
        rule.note = timedWaiting(ticket.action);
        rule.nextAt = 0;
        rule.timedGrid = timedInputs(ticket, plan.legs).grid;
        rule.principals = plan.legs.map(leg => {
          const offset = sub(mul(leg.baseline, leg.instrument.contractSize), rule.held);
          if (cmp(offset, '0') < 0) reject('close_exceeds_position', '分时平仓总量超过可平持仓', 409);
          return { ...principal(leg), offset, positionMode: leg.positionMode };
        });
      }
      if (ticket.automation.funding && rule.principals.some(p => !fundingAssetClassAllowed(ticket.symbol, p.assetClass))) {
        return reject('native_preview', '资金费规则仅支持 1:1 加密或已核对股票/ETF 永续，请重新预览', 409);
      }
      validatePlan(rule, plan, ticket.action);
      if (ticket.automation.funding) {
        const signal = hooks.funding?.(ticket);
        if (!signal?.identity || !Number.isFinite(signal.gapPct)) return reject('native_preview', '请先启用合约行情监控并核实两腿 1:1 永续合约、周期和新鲜资金费', 409);
        rule.fundingIdentity = signal.identity;
      }
      try {
        db.prepare('INSERT INTO native_spread_rules(id,request,session,ended,json) VALUES (?,?,?,0,?)').run(rule.id, body.requestId, session, encodeRule(rule, rule.ticket.makerLeadSide ? currentGeneration() : undefined));
      } catch (error) { rethrowCommandWrite(error); }
      return { rule: view(rule), duplicate: false };
    });
  }
  function end(rule: Rule) {
    delete rule.paused;
    timedDeadlines.delete(rule.id);
    liveTimedGrids.delete(rule.id);
    previewAfter.delete(rule.id);
    lastVarPollAt.delete(rule.id);
    const reviewNote = rule.phase === 'review' ? rule.note : '';
    rule.phase = 'ended'; observations.delete(rule.id); openChecks.delete(rule.id); sources.delete(rule.id);
    // Stop does not read exchange accounts. The user may have changed a leg since the last fill.
    if (rule.stopping) rule.positionVerified = false;
    rule.note = rule.positionVerified ? (rule.ticket.automation.timed ? '分时计划已完成' : rule.closeOnly ? '只平不开已结束，规则持仓已清零' : '已完成设定轮数') : '已停止自动触发，请在两家交易所核对持仓。' + reviewNote;
  }
  function stop(id: string, request?: { requestId: string; session: string; closeOnly?: true }) {
    const apply = () => {
      const rule = read(id);
      if (rule.phase !== 'ended' && !rule.stopping) {
        if (request?.closeOnly) {
          rule.closeOnly = true;
          openChecks.delete(id);
          if (inFlight(rule.phase)) rule.note = '在途任务结清后只平不开';
          else if (rule.held === '0') end(rule);
          else rule.note = '只平不开，等待减仓价差';
        } else {
          rule.stopping = true;
          if (inFlight(rule.phase)) rule.note = '等待在途任务结清后停止';
          else end(rule);
        }
        update(rule);
      }
      return view(rule);
    };
    if (!request) return hooks.fence(apply);
    const kind = 'native-stop', digest = commandDigest({ kind, id, ...(request.closeOnly ? { closeOnly: true } : {}) });
    return applyStopCommand(db, hooks.fence, { ...request, kind, digest, target: id, acceptedAt: hooks.now() }, apply, () => view(read(id)),
      request.closeOnly ? () => {
        const rule = read(id);
        if (rule.stopping || rule.phase === 'ended') return new ContractError(409, 'native_stopping', '规则已停止或正在停止，请核对剩余仓位');
        if (!rule.ticket.automation.ladder || rule.phase === 'review') return new ContractError(409, 'native_rule', '仅运行中的金额梯度可切换只平不开');
      } : undefined);
  }
  function review(rule: Rule, reason: string) {
    delete rule.paused;
    rule.phase = 'review'; rule.positionVerified = false; rule.stopping = false; rule.note = reason;
    save(rule);
    observeRule(db, hooks.fence, rule, hooks.now);
    timedDeadlines.delete(rule.id);
    liveTimedGrids.delete(rule.id);
    previewAfter.delete(rule.id);
    lastVarPollAt.delete(rule.id);
    openChecks.delete(rule.id); sources.delete(rule.id);
  }
  function reconcile(rule: Rule) {
    const pending = rule.pending!;
    const jobId = pending.jobId, job = hooks.job(jobId);
    if (job.status === 'accepted' || job.status === 'running') {
      if (rule.renewContinuation) save(rule);
      return;
    }
    const long = job.legs.find(leg => leg.side === 'long') ?? job.legs[0];
    const short = job.legs.find(leg => leg.side === 'short') ?? job.legs[1];
    rule.lastJob = jobId; rule.pending = null;
    if (unverifiedGateUnits(rule)) { review(rule, gateReviewNote); return; }
    if (!long || !short || long.venue !== rule.ticket.longVenue || short.venue !== rule.ticket.shortVenue || long.side !== 'long' || short.side !== 'short'
      || long.symbol !== rule.ticket.symbol || short.symbol !== rule.ticket.symbol || job.status === 'attention' || cmp(long.filledBarrels, short.filledBarrels) !== 0) {
      review(rule, job.reason ?? '成交或合约身份需要人工核对'); return;
    }
    const spec = rule.ticket.automation, timed = spec.timed;
    if (timed && (!pending.quantity || pending.action !== rule.ticket.action || job.action !== pending.action ||
      job.legs.some(leg => cmp(leg.plannedBarrels, pending.quantity!) !== 0) ||
      cmp(long.filledBarrels, pending.quantity) > 0 || cmp(pending.quantity, timed.maxQuantity) > 0)) {
      review(rule, '分时任务方向或数量与原计划不符，请核对'); return;
    }
    const empty = job.status === 'failed' && cmp(long.filledBarrels, '0') === 0
      && ['price_moved', 'lead_unfilled', 'native_budget', 'native_price_rejected', 'native_not_created', 'native_quote', 'native_pre_send'].includes(job.endCode ?? '');
    if (!empty) {
      if (job.status !== 'completed' || cmp(long.filledBarrels, '0') <= 0) {
        review(rule, job.reason ?? '任务未完成，请在两家交易所核对'); return;
      }
      if (pending.action === 'close' && cmp(long.filledBarrels, rule.held) > 0) {
        review(rule, '规则平仓量超过记录持仓，请核对两腿'); return;
      }
      const ladder = rule.ticket.automation.ladder;
      const remaining = pending.action === 'open' ? add(rule.held, long.filledBarrels) : sub(rule.held, long.filledBarrels);
      if (ladder && (!pending.quantity || cmp(long.filledBarrels, pending.quantity) > 0 ||
        !isMultiple(remaining, ladder.sizing!.step) || cmp(remaining, ladderTargets(ladder).at(-1)!) > 0)) {
        review(rule, '梯度成交量超出委托、共同步长或目标上限，请核对两所持仓'); return;
      }
      if (timed && (!isMultiple(remaining, rule.timedGrid!.step) || cmp(remaining, timed.totalQuantity) > 0)) {
        review(rule, '分时成交量超出共同步长或计划总量，请核对'); return;
      }
      rule.held = remaining;
      if (timed || (pending.action === 'close' && rule.held === '0')) rule.completed++;
    }
    rule.positionVerified = true;
    if (timed) {
      const action = rule.ticket.action;
      const left = action === 'open' ? sub(timed.totalQuantity, rule.held) : rule.held;
      rule.phase = action === 'open' ? 'waiting' : 'holding';
      rule.nextAt = 0;
      if (rule.stopping || left === '0') end(rule);
      else {
        try { timedQuantity(timed, rule.timedGrid!, left); }
        catch { review(rule, '分时余量无法按两所最小数量和每批上限继续拆分，请核对'); return; }
        const delaySec = empty ? Math.min(timed.intervalSec, 15) : timed.intervalSec;
        rule.nextAt = hooks.now() + delaySec * 1000;
        timedDeadlines.set(rule.id, monotonicNow() + delaySec * 1000);
        const reason = job.endCode === 'native_price_rejected' ? '交易所因价格或即时成交条件拒单'
          : job.endCode === 'native_not_created' ? '原单已核实未创建'
          : job.endCode === 'price_moved' ? '盘口越过保护价，未发送'
          : job.endCode === 'native_quote' ? '盘口失效，未发送'
          : job.endCode === 'native_pre_send' ? '发送前条件暂未满足，未发送'
          : job.endCode === 'native_budget' ? '超出开仓额度，未发送' : '首腿零成交';
        rule.note = rule.paused ? '原任务已核清，后续批次已暂停' : (empty ? reason + '，' : '') + timedWaiting(action);
      }
      save(rule);
      return;
    }
    rule.phase = rule.held === '0' ? 'waiting' : 'holding';
    if (!empty && pending.action === 'close' && rule.held === '0') {
      rule.fundingExitStreak = { count: 0, lastPeriodKey: null };
    }
    const switchHint = rule.phase === 'waiting' && rule.fundingSwitch ? `（${rule.fundingSwitch.note}）` : '';
    if (rule.stopping || (rule.closeOnly && rule.held === '0') || (!spec.ladder?.repeat && rule.completed >= spec.rounds)) {
      end(rule);
      if (rule.fundingSwitch && rule.positionVerified) rule.note += ` · ${rule.fundingSwitch.note}`;
    } else {
      rule.note = rule.paused === 'all' ? '原任务已核清，规则仍暂停' : rule.paused === 'open' ? '已暂停开仓，保留平仓'
        : rule.phase === 'waiting' ? '等待开仓阈值' + switchHint : rule.closeOnly ? '只平不开，等待减仓价差'
        : spec.ladder ? '按实际成交量等待下一档开平条件' : '等待平仓阈值';
    }
    save(rule);
  }
  let flight: Promise<void> | null = null, closed = false, pollGeneration = 0;
  const lastVarPollAt = new Map<string, { wallAt: number; monotonicAt: number }>();
  const controls = createRuleControls(db, hooks, { read, ruleSession, update, monotonicNow, invalidate(id, delaySec) {
    if (delaySec) timedDeadlines.set(id, monotonicNow() + delaySec * 1000);
    observations.delete(id);
    openChecks.delete(id);
    sources.delete(id);
    previewAfter.delete(id);
    liveTimedGrids.delete(id);
  } });
  const VAR_POLL_INTERVAL_MS = 4_000;
  function resetOpenObservations() {
    pollGeneration++;
    openChecks.clear();
  }
  function checkWall(books: NativeRuleBooks): WallCheck {
    const monotonicBeforeCheck = monotonicNow();
    const { at, validUntil } = hooks.checkBooks?.(books) ?? reject('native_strategy_unavailable', '执行器未启用持续开仓策略', 503);
    if (at >= validUntil) reject('quote_stale', '用于持续开仓的两腿盘口已过期', 409);
    return { wallAt: at, wallValidUntil: validUntil, monotonicAt: monotonicNow(), monotonicBeforeCheck };
  }
  function checkSource(book: Quote, previous: Source | undefined, at: WallCheck, lifetimeMs: number, basis: QuoteClockBasis): (Source & { advanced: boolean }) | null {
    if (receivedOutOfOrder(book, basis.epoch, previous) || (previous && previous.clockEpoch !== basis.epoch &&
      (book.sourceTime === null || book.sourceTime <= previous.book.sourceTime))) return null;
    const next = checkOpenSource(book, previous?.book);
    if (!next) return null;
    // Only a new source can use a new clock basis. A repeated book inherits its original deadline.
    const source = { ...next, clockEpoch: basis.epoch, latestReceivedAt: book.receivedAt };
    if (!next.advanced && previous) return { ...source, monotonicValidUntil: previous.monotonicValidUntil, observedValidUntil: previous.observedValidUntil };
    const origin = basis.origin;
    const wallExpiry = oldestQuoteTime(book) + lifetimeMs;
    const observedValidUntil = at.monotonicBeforeCheck + Math.min(lifetimeMs, wallExpiry - at.wallAt);
    const monotonicValidUntil = Math.min(origin.monotonicAt + (wallExpiry - origin.wallAt), observedValidUntil);
    return { ...source, monotonicValidUntil, observedValidUntil };
  }
  function checkSources(id: string, incoming: NativeRuleBooks, allowClockRecovery = false) {
    quoteClock.observe(sampleClock());
    const timing = checkWall(incoming);
    const reading = { wallAt: timing.wallAt, monotonicAt: timing.monotonicBeforeCheck };
    const basis = quoteClock.observe(reading, true);
    if (reading.monotonicAt < basis.stableAfter || incoming.some(book => oldestQuoteTime(book) <= basis.quotesAfter)) {
      return reject('quote_incomplete', '持续开仓等待时钟稳定及校准后的两腿新盘口', 409);
    }
    // The execution hook returns the earliest wall deadline of the pair under its configured age limit.
    const lifetimeMs = timing.wallValidUntil - Math.min(oldestQuoteTime(incoming[0]), oldestQuoteTime(incoming[1]));
    const state: SourceState = sources.get(id) ?? { legs: [undefined, undefined] };
    const [lastLong, lastShort] = state.legs;
    const long = checkSource(incoming[0], lastLong, timing, lifetimeMs, basis);
    const short = checkSource(incoming[1], lastShort, timing, lifetimeMs, basis);
    const lastPair = state.lastPair;
    const lostCoverage = lastPair?.clockEpoch === basis.epoch && timing.wallAt >= lastPair.wallAt &&
      timing.wallAt < lastPair.wallValidUntil && onlyAnchorExpired(timing.monotonicAt, lastPair);
    state.legs = [long ?? lastLong, short ?? lastShort];
    sources.set(id, state);
    if (!long || !short) {
      if (receivedOutOfOrder(incoming[0], basis.epoch, lastLong) || receivedOutOfOrder(incoming[1], basis.epoch, lastShort)) {
        return reject('quote_incomplete', '持续开仓盘口收包时间倒退，请等待新盘口', 409);
      }
      const note = incoming.some(book => book.sourceTime === null) ? '持续开仓等待两腿可信的交易所来源时间' : '持续开仓盘口来源倒序或与已观察行情冲突';
      return reject('quote_incomplete', note, 409);
    }
    const books: NativeRuleBooks = [long.book, short.book];
    const receiveChanged = books.some((book, index) => book.receivedAt !== incoming[index]!.receivedAt);
    const { wallAt, wallValidUntil, monotonicAt } = receiveChanged ? checkWall(books) : timing;
    const monotonicValidUntil = Math.min(long.monotonicValidUntil, short.monotonicValidUntil);
    const observedValidUntil = Math.min(long.observedValidUntil, short.observedValidUntil);
    // The relative lifetime diagnoses a shortened window. It never makes a quote usable.
    if (allowClockRecovery && freshSource(long, lastLong) && freshSource(short, lastShort) &&
      (lostCoverage || onlyAnchorExpired(monotonicAt, { monotonicValidUntil, observedValidUntil })) && quoteClock.recover(reading)) {
      return reject('quote_incomplete', '持续开仓等待时钟稳定及校准后的两腿新盘口', 409);
    }
    if (monotonicAt >= monotonicValidUntil) return reject('quote_stale', '用于持续开仓的两腿盘口已过期', 409);
    const pairTiming = { wallAt, wallValidUntil, monotonicAt, monotonicValidUntil };
    state.lastPair = { ...pairTiming, clockEpoch: basis.epoch, observedValidUntil };
    quoteClock.confirm(basis, { wallAt, monotonicAt });
    return { books, advanced: long.advanced || short.advanced, timing: pairTiming };
  }
  function watchPreviewClock(timing: NativeOpenTime) {
    const epoch = quoteClock.observe(sampleClock())?.epoch;
    let valid = true;
    const observe = () => {
      const now = sampleClock();
      const basis = quoteClock.observe(now);
      valid &&= basis?.epoch === epoch && !crossedClockStep(timing, now);
      return valid ? now : null;
    };
    observe();
    return observe;
  }
  function continuousAcceptanceTime(id: string, books: NativeRuleBooks, timing: NativeOpenTime, observe: ReturnType<typeof watchPreviewClock>, evidence?: NativeRuleBooks) {
    const invalid = () => reject('quote_incomplete', '持续开仓观察在预览期间已失效，请等待新盘口', 409);
    if (!observe() || !evidence || !coversNextObservation(timing, checkWall(books)) || evidence.some((quote, i) =>
      quote.connectionGeneration !== books[i]!.connectionGeneration || quote.venue !== books[i]!.venue || quote.symbol !== books[i]!.symbol)) return invalid();
    const preview = checkSources(id, evidence).timing;
    if (!coversNextObservation(timing, preview)) return invalid();
    const wallValidUntil = Math.min(timing.wallValidUntil, preview.wallValidUntil);
    const monotonicValidUntil = Math.min(timing.monotonicValidUntil, preview.monotonicValidUntil);
    return () => {
      const now = observe();
      if (!now || now.wallAt >= wallValidUntil || now.monotonicAt >= monotonicValidUntil) return invalid();
      return now.wallAt;
    };
  }
  async function evaluate(rule: Rule, strategy: Strategy, running: () => boolean, targeted: boolean, scheduled: boolean, checks: RuleChecks) {
    // Only an actual evaluation can clear a blockage. Throttled, skipped and stale
    // passes below provide no evidence of recovery.
    if (inFlight(rule.phase)) { reconcile(rule); return true; }
    if (rule.phase === 'review') { observeRule(db, hooks.fence, rule, hooks.now); return; }
    // Only a new writer that understands this envelope may renew a waiting plan.
    if (rule.renewContinuation) save(rule);
    if (skipEvaluation(rule)) return;
    const venues = [rule.ticket.longVenue, rule.ticket.shortVenue];
    const throttle = scheduled && !strategy.needsContinuity && venues.includes('binance') && venues.includes('bybit');
    if (throttle && monotonicNow() < (previewAfter.get(rule.id) ?? 0)) return;
    const spec = rule.ticket.automation, ladder = spec.ladder, timed = spec.timed;
    if (timed && rule.nextAt) {
      const at = monotonicNow(), remaining = rule.nextAt - hooks.now();
      const deadline = timedDeadlines.get(rule.id) ?? at + Math.min(timed.intervalSec * 1000, Math.max(0, remaining));
      timedDeadlines.set(rule.id, deadline);
      if (at < deadline) return;
    }
    if (throttle) previewAfter.set(rule.id, monotonicNow() + 100);
    const observeOpen = !rule.paused && strategy.needsContinuity && (rule.phase === 'waiting' || (!!ladder && !rule.closeOnly));
    // Variational 的询价与 Hyperliquid、Aster、Bitget 的盘口都是逐次 REST 读取，按同一间隔节流。
    if ([rule.ticket.longVenue, rule.ticket.shortVenue].some(venue => !isCexVenue(venue))) {
      const currentAt = { wallAt: hooks.now(), monotonicAt: monotonicNow() };
      const prevAt = lastVarPollAt.get(rule.id);
      if (prevAt) {
        const monoElapsed = currentAt.monotonicAt - prevAt.monotonicAt;
        const elapsed = observeOpen ? monoElapsed : currentAt.wallAt - prevAt.wallAt;
        if (elapsed >= 0 && elapsed < VAR_POLL_INTERVAL_MS && monoElapsed >= 0 && monoElapsed < VAR_POLL_INTERVAL_MS) return;
      }
      lastVarPollAt.set(rule.id, currentAt);
    }
    const current = () => {
      if (!running()) return false;
      const latest = read(rule.id);
      return !latest.stopping && latest.phase === rule.phase && latest.closeOnly === rule.closeOnly && latest.revision === rule.revision;
    };
    function freshAfterResume(books: NativeRuleBooks) {
      if (rule.resumedAt !== undefined && books.some(book => book.receivedAt <= rule.resumedAt!)) {
        reject('quote_incomplete', '等待继续规则后收到的双腿新盘口', 409);
      }
    }
    const closes = ladder ? closeCandidates(ladder, rule.held) : [];
    const left = timed && rule.ticket.action === 'open' ? sub(timed.totalQuantity, rule.held) : rule.held;
    let timedGrid = rule.timedGrid!;
    if (timed) {
      if (hooks.instruments && (!targeted || !liveTimedGrids.has(rule.id))) {
        const liveInsts = await hooks.instruments(rule.ticket);
        if (!current()) return;
        const nextGrid = quantityGrid(liveInsts);
        if (nextGrid.step !== rule.timedGrid!.step) {
          reject('native_binding', '分时计划方向或两所步长变化，请重新核对', 409);
        }
        liveTimedGrids.set(rule.id, nextGrid);
        timedGrid = nextGrid;
      } else {
        timedGrid = liveTimedGrids.get(rule.id) ?? rule.timedGrid!;
      }
    }
    let obsQuantity = timed ? timedBatchQuantity(timed, timedGrid, rule.timedGrid!, left)
      : closes[0]?.quantity ?? (rule.held === '0' ? rule.ticket.quantity : rule.held);
    if (observeOpen) quoteClock.observe(sampleClock());
    let incoming = await hooks.books(rule.ticket, obsQuantity);
    if (!current()) return;
    freshAfterResume(incoming);
    if (timed && rule.ticket.action === 'open') {
      const tried = new Set<string>();
      for (;;) {
        tried.add(obsQuantity);
        const exact = timedBatchQuantity(timed, timedGrid, rule.timedGrid!, left, incoming);
        if (exact === obsQuantity) break;
        if (tried.has(exact) || tried.size >= 3) reject('quote_incomplete', '本批数量随报价变化，等待重新询价', 409);
        obsQuantity = exact;
        incoming = await hooks.books(rule.ticket, exact);
        if (!current()) return;
        freshAfterResume(incoming);
      }
    }
    let move: LadderMove | null = null;
    if (ladder) {
      const rfq = [rule.ticket.longVenue, rule.ticket.shortVenue].includes('variational');
      let quoted = obsQuantity;
      for (const candidate of closes) {
        if (rfq && candidate.quantity !== quoted) {
          quoted = candidate.quantity;
          incoming = await hooks.books(rule.ticket, quoted);
          if (!current()) return;
          freshAfterResume(incoming);
        }
        if (meetsThreshold('close', incoming, ladder.levels[candidate.index]!.closePercent)) {
          move = candidate;
          break;
        }
      }
      const closeBooks = incoming, closeObservedAt = hooks.now();
      // A full-sized RFQ can miss the threshold while the remaining clip qualifies.
      // Evaluate the largest eligible tier first, and never accept a different size's spread.
      for (let index = ladder.levels.length - 1; !move && !rule.closeOnly && !rule.paused && index >= 0; index--) {
        if (!rfq) {
          if (meetsThreshold('open', incoming, ladder.levels[index]!.openPercent)) move = openCandidate(ladder, rule.held, incoming, index);
          continue;
        }
        // Start at the confirmed remainder, not a quantity derived from another size's price.
        const tried = new Set<string>();
        let size = openCandidate(ladder, rule.held, null, index)?.quantity;
        while (size && tried.size < 3 && !tried.has(size)) {
          tried.add(size);
          if (quoted !== size) {
            quoted = size;
            incoming = await hooks.books(rule.ticket, quoted);
            if (!current()) return;
            freshAfterResume(incoming);
          }
          const exact = openCandidate(ladder, rule.held, incoming, index);
          if (!exact) break;
          if (exact.quantity !== size) { size = exact.quantity; continue; }
          if (meetsThreshold('open', incoming, ladder.levels[index]!.openPercent)) move = exact;
          break;
        }
      }
      if (!move) {
        openChecks.delete(rule.id);
        const action = rule.held === '0' ? 'open' : 'close';
        observations.set(rule.id, action === 'open' ? { percent: spreadPercent(action, incoming), at: hooks.now(), action }
          : { percent: spreadPercent(action, closeBooks), at: closeObservedAt, action });
        return true;
      }
    }
    const action = timed ? rule.ticket.action : move?.action ?? (rule.phase === 'holding' ? 'close' : 'open');
    const continuous = action === 'open' && strategy.needsContinuity;
    const level = timed ? { openPercent: timed.spreadPercent, closePercent: timed.spreadPercent }
      : move && ladder ? ladder.levels[move.index]! : spec;
    const { books, advanced, timing } = continuous ? checkSources(rule.id, incoming, true)
      : { books: incoming, advanced: true, timing: { wallAt: hooks.now(), wallValidUntil: Infinity, monotonicAt: 0, monotonicValidUntil: Infinity } };
    observations.set(rule.id, { percent: spreadPercent(action, books), at: timing.wallAt, action });
    if (timed && !meetsThreshold(action, books, timed.spreadPercent)) {
      const note = timedWaiting(action);
      if (rule.note !== note) { rule.note = note; save(rule); }
      return true;
    }
    const guard = spec.funding;
    const fundingExit = !!guard && action === 'close' && !meetsThreshold(action, books, level.closePercent);
    const updateFundingStreak = (nextStreak: { count: number; lastPeriodKey: string | null }, nextSwitch?: Rule['fundingSwitch']) => {
      const prev = rule.fundingExitStreak;
      const changed = (prev?.count ?? 0) !== nextStreak.count || (prev?.lastPeriodKey ?? null) !== nextStreak.lastPeriodKey
        || (nextSwitch !== undefined && JSON.stringify(rule.fundingSwitch ?? null) !== JSON.stringify(nextSwitch));
      if (changed) {
        rule.fundingExitStreak = nextStreak;
        if (nextSwitch !== undefined) rule.fundingSwitch = nextSwitch;
        save(rule);
      }
    };
    // Keep multi-period negative funding streak updated while holding, even before spread meets exitSpreadCapPercent.
    if (guard && action === 'close' && (guard.negativeExitPeriods ?? 1) > 1) {
      const liveSignal = hooks.funding?.(rule.ticket);
      if (liveSignal && liveSignal.identity === rule.fundingIdentity && Number.isFinite(liveSignal.gapPct) && liveSignal.gapPct > guard.closeAnnPct) {
        updateFundingStreak({ count: 0, lastPeriodKey: null }, null);
      }
    }
    // Regular price-based exits remain available if the funding feed is interrupted.
    const checkFunding = (advanceStreak = false) => {
      if (!guard) return;
      if (action === 'close') {
        if (guard.settlementFreeze) {
          const freeze = evaluateSettlementCloseFreeze({
            nowMs: hooks.now(),
            enabled: true,
            reason: 'normal',
            isPassiveMaker: Boolean(rule.ticket.firstLegMaker),
          });
          if (freeze.frozen) return reject('settlement_freeze', freeze.reason!, 409);
        }
        if (!fundingExit) return;
      }
      const signal = hooks.funding?.(rule.ticket);
      if (!signal?.identity || !Number.isFinite(signal.gapPct)) return reject('funding_missing', '等待双腿新鲜资金费与结算时间', 409);
      if (signal.identity !== rule.fundingIdentity) return reject('native_binding', '资金费合约身份已变化，请核对持仓', 409);
      checks.funding = true;
      if (action === 'open') {
        if (signal.gapPct < guard.openAnnPct) {
          return reject('funding_wait', '等待开仓资金费差达标', 409);
        }
        if (guard.maxPaybackHours !== undefined) {
          const payback = evaluateFundingPayback({
            openSpreadPercent: spreadPercent('open', books),
            netAnnPct: signal.gapPct,
            maxPaybackHours: guard.maxPaybackHours,
            roundTripFeeBps: guard.roundTripFeeBps,
          });
          if (!payback.allowed) {
            return reject('funding_payback', payback.reason ?? '预计回本周期超过上限，暂不建仓', 409);
          }
        }
        if (rule.fundingSwitch) { rule.fundingSwitch = null; }
        return;
      }
      const streak = advanceNegativeFundingStreak(rule.fundingExitStreak, {
        gapPct: signal.gapPct,
        closeAnnPct: guard.closeAnnPct,
        negativeExitPeriods: guard.negativeExitPeriods,
        periodKey: signal.periodKey,
      });
      if (advanceStreak) {
        const candidates = hooks.boundVenues?.();
        const switchCandidate = streak.shouldExit
          ? (hooks.fundingSwitch?.(rule.ticket, signal.gapPct)
            ?? (hooks.funding ? detectFundingLegSwitchFromSignal(rule.ticket, signal.gapPct, guard, hooks.funding, candidates) : null))
          : undefined;
        const switchInfo = switchCandidate ? {
          longVenue: switchCandidate.longVenue, shortVenue: switchCandidate.shortVenue,
          gapPct: switchCandidate.gapPct, note: switchCandidate.note, at: hooks.now(),
        } : (streak.belowExitThreshold ? rule.fundingSwitch : null);
        updateFundingStreak(streak.state, switchInfo);
      }
      if (!streak.belowExitThreshold) {
        return reject('funding_wait', '等待平仓价差或退出费差达标', 409);
      }
      if (!streak.shouldExit) {
        return reject('funding_exit_confirming', `净年化费差 ${signal.gapPct.toFixed(2)}% 低于退出阈值（连续 ${streak.state.count}/${streak.requiredPeriods} 次采样确认），等待下一次有效采样`, 409);
      }
    };
    let bounds: [string, string];
    if (action === 'open') {
      checkFunding(false);
      let activeCheck = openChecks.get(rule.id);
      const key = level.openPercent + '/' + (move?.quantity ?? obsQuantity);
      if (activeCheck?.key !== key) {
        activeCheck = { key, check: strategy.create(level.openPercent) };
        openChecks.set(rule.id, activeCheck);
      }
      const intent = activeCheck.check({ ...timing, books, advanced, generations: [books[0].connectionGeneration, books[1].connectionGeneration] });
      if (!intent) return true;
      openChecks.delete(rule.id);
      bounds = intent.bounds;
    } else {
      openChecks.delete(rule.id);
      if (guard?.settlementFreeze) {
        const freeze = evaluateSettlementCloseFreeze({
          nowMs: hooks.now(),
          enabled: true,
          reason: 'normal',
          isPassiveMaker: Boolean(rule.ticket.firstLegMaker),
        });
        if (freeze.frozen) return reject('settlement_freeze', freeze.reason!, 409);
      }
      if (!meetsThreshold(action, books, fundingExit ? guard!.exitSpreadCapPercent : level.closePercent)) {
        if (guard && fundingExit && (guard.negativeExitPeriods ?? 1) > 1) {
          const signal = hooks.funding?.(rule.ticket);
          if (signal && signal.identity === rule.fundingIdentity && Number.isFinite(signal.gapPct)) {
            const streak = advanceNegativeFundingStreak(rule.fundingExitStreak, {
              gapPct: signal.gapPct,
              closeAnnPct: guard.closeAnnPct,
              negativeExitPeriods: guard.negativeExitPeriods,
              periodKey: signal.periodKey,
            });
            updateFundingStreak(streak.state);
          }
        }
        return true;
      }
      checkFunding(true);
      bounds = spreadPrices(action, books);
    }
    const threshold = timed ? timed.spreadPercent
      : action === 'open' ? level.openPercent
      : fundingExit ? guard!.exitSpreadCapPercent : level.closePercent;
    if (rule.ticket.longVenue === 'variational') {
      bounds[0] = timedVarBound(action, bounds, threshold, rule.ticket.slippageBps);
    }
    const { automation: _spec, ...fixed } = rule.ticket;
    const ticket = { ...fixed, action, quantity: move?.quantity ?? obsQuantity };
    const session = ruleSession(rule.id);
    const observePreviewClock = continuous ? watchPreviewClock(timing) : undefined;
    const openCap = action === 'close' ? undefined : timed ? timedOpenCap(timed, ticket.quantity, add(rule.held, ticket.quantity)) : move?.openCap ?? spec.maxLegUsdt;
    if (throttle) previewAfter.set(rule.id, monotonicNow() + 1_000);
    checks.preview = true;
    const plan = await hooks.preview(ticket, session, bounds, openCap ? {
      cap: openCap, floor: timed ? '0' : ladder?.minOrderUsdt,
      ...(rule.principals.some(p => p.binanceAutoLower === true) ? { binanceAutoLower: true } : {}),
    } : undefined, observePreviewClock, threshold, rule.principals[0]?.requireFok);
    if (!current()) return;
    if (plan.quoteEvidence) freshAfterResume(plan.quoteEvidence);
    validatePlan(rule, plan, action);
    if (timed) {
      const { grid: planGrid, books: planBooks } = timedInputs(ticket, plan.legs, plan.quoteEvidence);
      liveTimedGrids.set(rule.id, planGrid);
      if (openCap && cmp(plan.notional, openCap) > 0) reject('native_budget', '当前价格超出分时计划开仓额度，等待新报价', 409);
      if (openCap && !plan.quoteEvidence) reject('quote_incomplete', '开仓最小下单量变化，等待重新询价', 409);
      if (timedBatchQuantity(timed, planGrid, rule.timedGrid!, left, openCap ? planBooks : undefined) !== ticket.quantity) {
        reject('quote_incomplete', '本批数量限制变化，等待重新询价', 409);
      }
    }
    if (ladder && openCap && (cmp(plan.notional, openCap) > 0 || !plan.quoteEvidence ||
      plan.quoteEvidence.some(quote => units(quote.bid) * units(ticket.quantity) < units(ladder.minOrderUsdt) * units('1')))) {
      reject('native_budget', '最新盘口下的梯度委托超出单笔金额范围或累计额度，等待下一次报价', 409);
    }
    return hooks.fence(() => {
      if (!current()) return;
      checkFunding();
      // Preview follows execution order. Continuous observations always follow long then short.
      const evidence = plan.quoteEvidence;
      const sampleAcceptanceTime = observePreviewClock && continuousAcceptanceTime(rule.id, books, timing, observePreviewClock,
        evidence && nativeMakerLeadIsShort(ticket) ? [evidence[1], evidence[0]] : evidence);
      const jobId = acceptNativeIntent(hooks, { previewId: plan.id, requestId: randomUUID(), confirmLive: true }, session, sampleAcceptanceTime);
      rule.pending = { jobId, action, ...(move || timed ? { quantity: ticket.quantity } : {}) }; rule.lastJob = jobId;
      for (const [i, leg] of plan.legs.entries()) {
        if (rule.principals[i] && leg.credentialVersion > rule.principals[i]!.credentialVersion) {
          rule.principals[i] = { ...rule.principals[i]!, credentialVersion: leg.credentialVersion };
        }
      }
      if (timed) rule.nextAt = 0;
      rule.phase = 'working'; rule.note = (move ? `第 ${move.index + 1} 档 · ${move.quantity} · ` : '') + (action === 'open' ? '开仓执行中' : fundingExit ? '费差收窄，平仓执行中' : '平仓执行中');
      // A job cannot survive without its owning rule's progress, or vice versa.
      update(rule);
      return true;
    });
  }
  async function pass(selected: ReadonlySet<string> | undefined, scheduled: boolean) {
    const generation = pollGeneration;
    const running = () => !closed && pollGeneration === generation;
    for (const row of active()) {
      if (selected && !selected.has(row.id)) continue;
      if (!running()) return;
      const rule = read(row.id);
      if (rule.phase === 'ended') continue;
      // A failed transaction can leave the in-memory copy in 'working' even
      // though the durable phase is unchanged. Keep that failure actionable.
      const initialPhase = rule.phase, initiallyStopping = rule.stopping;
      const checks = { funding: false, preview: false };
      try {
        const { automation } = parseNativeTicket(rule.ticket);
        if (!automation) throw new ContractError(409, 'native_preview', '原生规则缺少自动开平仓参数');
        const observed = await evaluate(rule, nativeOpenStrategy(automation.openStrategy), running, !!selected, scheduled, checks);
        if (observed && rule.alert && rule.phase !== 'review' && running()) {
          try {
            const latest = read(rule.id);
            if (latest.revision === rule.revision && latest.phase === rule.phase && latest.stopping === rule.stopping &&
              rule.closeOnly === latest.closeOnly) observeRule(db, hooks.fence, latest, hooks.now, undefined, checks);
          }
          catch { /* A concurrent stop or an unreadable snapshot is not recovery evidence. */ }
        }
      } catch (error) {
        if (!running()) return;
        // Lost single-writer lease: abort pass immediately without mutating memory maps or writing review state.
        if (error instanceof ContractError && error.code === 'writer_lost') return;
        const latest = read(rule.id);
        if (latest.phase === 'ended' || latest.closeOnly !== rule.closeOnly || latest.revision !== rule.revision ||
          latest.stopping !== initiallyStopping || latest.phase !== initialPhase) continue;
        openChecks.delete(rule.id);
        const note = error instanceof Error ? error.message.slice(0, 200) : '规则核验失败';
        try {
          if (error instanceof ContractError && error.code === 'job_missing') {
            if (latest.ticket.automation.timed && latest.pending) {
              latest.lastJob = latest.pending.jobId;
              latest.pending = null;
            }
            review(latest, '执行账本缺少已受理任务，请核对两家交易所及恢复的账本');
            continue;
          }
          if (inFlight(latest.phase)) {
            // Journal reads may themselves be unavailable. Keep the accepted job ID for the next pass.
            if (latest.note !== note) { latest.note = note; save(latest); }
            observeRule(db, hooks.fence, latest, hooks.now, 'journal');
            continue;
          }
          const transient = error instanceof ContractError && ([
            'quote_window', 'quote_stale', 'quote_incomplete', 'quote_future', 'price_moved', 'native_budget', 'venue_read_failed',
            'quantity_range', 'price_step', 'min_notional', 'preview_invalid', 'preview_generation', 'shutting_down', 'native_preview_timeout',
            'l205_quota_exceeded', 'l205_store_unavailable', 'l205_conflict', 'apyx_busy', 'exdiv_arb_busy', 'symbol_locked', 'native_order_pending',
            'loss_breaker_open', 'loss_breaker_unknown',
            'funding_wait', 'funding_missing', 'funding_payback', 'funding_exit_confirming', 'settlement_freeze',
          ].includes(error.code)
            || (!!latest.ticket.automation.ladder && (error.code === 'notional_total_cap'
              || (error.code === 'notional_job_cap' && observations.get(rule.id)?.action === 'open'))));
          if (!transient) review(latest, note);
          else {
            if (latest.note !== note) { latest.note = note; save(latest); }
            if (error.code !== 'shutting_down') observeRule(db, hooks.fence, latest, hooks.now, ruleBlockCause(error.code), checks);
          }
        } catch (writeError) {
          if (writeError instanceof ContractError && writeError.code === 'writer_lost') return;
          throw writeError;
        }
      }
    }
  }
  function pauseForAdl(pair: NativePair, reason: string): string | null {
    let pausedId: string | null = null;
    for (const rule of active()) {
      if (!sameNativePair(pair, rule.ticket)) continue;
      if (rule.phase === 'waiting' || rule.phase === 'holding') {
        rule.phase = 'review';
        rule.positionVerified = false;
        rule.stopping = false;
        rule.note = reason;
        update(rule);
        timedDeadlines.delete(rule.id);
        liveTimedGrids.delete(rule.id);
        previewAfter.delete(rule.id);
        lastVarPollAt.delete(rule.id);
        openChecks.delete(rule.id);
        sources.delete(rule.id);
        pausedId ??= rule.id;
      } else if (rule.phase === 'working' && !rule.stopping) {
        rule.stopping = true;
        rule.positionVerified = false;
        rule.note = `等待在途任务结清后停止：${reason}`;
        update(rule);
        openChecks.delete(rule.id);
        sources.delete(rule.id);
        pausedId ??= rule.id;
      }
    }
    return pausedId;
  }
  return { guard, start, stop, pauseForAdl, resetOpenObservations, ...controls,
    readPublic: (id: string) => view(read(id)),
    requestStatus(previewId: string, requestId: string, session: string) {
      const rows = db.prepare('SELECT id,request,session FROM native_spread_rules WHERE id=? OR request=?').all(previewId, requestId);
      if (!rows.length) return null;
      return rows.length === 1 && rows[0]!.id === previewId && rows[0]!.request === requestId && rows[0]!.session === session
        ? { state: 'accepted', id: previewId } : { state: 'unknown' };
    },
    view: () => [...active(), ...(db.prepare(`SELECT ${ruleColumns} FROM native_spread_rules WHERE ended=1 ORDER BY rowid DESC LIMIT 20`).all() as StoredRow[]).map(decode)].map(view),
    tick: (selected?: ReadonlySet<string>, scheduled = true) => flight ??= pass(selected, scheduled).finally(() => { flight = null; }),
    schedule() {
      const at = monotonicNow();
      return active().map(rule => {
        const { ticket, phase, pending } = rule;
        const venues = [ticket.longVenue, ticket.shortVenue];
        const watching = !skipEvaluation(rule) && (phase === 'waiting' || phase === 'holding') && venues.includes('binance') && venues.includes('bybit')
          && ticket.automation.openStrategy !== 'sustained-30s';
        const deadline = timedDeadlines.get(rule.id);
        return { id: rule.id, pending: pending?.jobId, symbol: ticket.symbol, watching,
          delay: watching && deadline !== undefined ? Math.max(0, deadline - at) : 0 };
      });
    },
    nextPollDelayMs(elapsedMs: number) {
      const waiting = active().some(rule => !rule.paused && (rule.phase === 'waiting' || (rule.phase === 'holding' && rule.ticket.automation?.ladder && !rule.closeOnly))
        && rule.ticket.automation?.openStrategy === 'sustained-30s');
      return waiting ? Math.max(1, RULE_POLL_INTERVAL_MS - elapsedMs) : RULE_POLL_INTERVAL_MS;
    },
    close() { closed = true; resetOpenObservations(); observations.clear(); sources.clear(); liveTimedGrids.clear(); previewAfter.clear(); lastVarPollAt.clear(); },
  };
}
