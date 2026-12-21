import { randomUUID } from 'node:crypto';
import { ContractError } from '../contracts.ts';
import type { FetchLike } from '../live/http.ts';
import type { CrossExService } from '../crossex/service.ts';
import { baseCoinOf, pairKey } from '../crossex/pair.ts';
import type { Account, DividendMandate, LegSpec, Plan, CatalogItem } from '../crossex/types.ts';
import type { Quote, Market } from '../crossex/market.ts';
import { autoEntryTerms } from './calendar.ts';
import { readBoundedText } from './koru-monitor.ts';
import type { ExDivStore } from './store.ts';
import { sanitizeErrorText, type ExDivAutoRule, type ExDivEvent } from './types.ts';
import { baseOf, isQQ, matchRoutes, navTarget, priceRoute, requiredNavDay, type CloseNav, type Route, type RoutePrice } from './cross-pricing.ts';

export interface Candidate extends Route { price: RoutePrice | null; reason: string | null }
export interface CrossDeskView {
  rows: Candidate[];
  binding: string;
  uid: string | null;
  nav: CloseNav | null;
  error: string | null;
  liveBlock: string | null;
  job: { id: string; status: string; message: string; eventId: string; route: string; balance: boolean;
    a: string; b: string; exitAt: number } | null;
}
export type CrossBridge = () => CrossExService | undefined;
type Alert = (key: string, text: string, expiresAt: number) => void;
const quoteKey = (l: LegSpec) => l.symbol + ':' + l.side;
const fail = (message: string): never => { throw new ContractError(409, 'cross_guard', message); };
const subject = 'exdiv-cross-auto';

export function parseNav(csv: string, ticker: 'SQQQ' | 'TQQQ', day: string) {
  const [header, latest] = csv.trim().split(/\r?\n/, 2);
  const [date, , symbol, value] = (latest ?? '').split(',');
  const [m, d, y] = (date ?? '').split('/');
  if (!header?.startsWith('Date,ProShares Name,Ticker,NAV,') || symbol !== ticker ||
    [y, m?.padStart(2, '0'), d?.padStart(2, '0')].join('-') !== day ||
    !value || !/^\d+(\.\d+)?$/.test(value) || !(Number(value) > 0 && Number(value) < 100000))
    throw Error('等待 ProShares ' + ticker + ' ' + day + ' 收盘净值');
  return Number(value);
}

export function createCrossDesk(store: ExDivStore, get: CrossBridge, now: () => number, alert: Alert, fetchImpl: FetchLike = fetch) {
  let nav: CloseNav | undefined, navAttempt = -Infinity;
  let directory = new Map<string, Route[]>(), quotes = new Map<string, Quote>();
  let error: string | null = null, directoryUntil = 0, running = false;
  let activeSignal: AbortSignal | undefined;
  let rates: Awaited<ReturnType<CrossExService['dividendFx']>> = null;
  async function refreshNav(signal: AbortSignal) {
    const day = requiredNavDay(now());
    if (nav?.day === day || now() < navAttempt + 60000) return;
    navAttempt = now();
    const load = async (ticker: 'SQQQ' | 'TQQQ') => {
      const response = await fetchImpl('https://accounts.profunds.com/etfdata/ByFund/' + ticker + '-historical_nav.csv',
        { signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]), redirect: 'error' });
      if (!response.ok) throw Error('ProShares 净值暂不可用');
      return parseNav(await readBoundedText(response, 1_048_576), ticker, day);
    };
    try {
      const [SQQQ, TQQQ] = await Promise.all([load('SQQQ'), load('TQQQ')]);
      if (!signal.aborted && day === requiredNavDay(now())) nav = { day, SQQQ, TQQQ };
    } catch { /* 日期不符或中断不沿用上日净值 */ }
  }

  function legacyBlocked() {
    return store.listActivePositions().some(p => p.mode === 'live') || store.listInFlightJobs().some(j => j.mode === 'live');
  }
  function available() {
    const state = get()?.readonlyState();
    if (!state?.configured) return '请连接 CrossEx 专户';
    if (state.leverageBlocked || state.ledgerBlocked || state.pendingId || state.iocId || state.rebalance?.pending)
      return 'CrossEx 锁、杠杆或委托待核对';
    if (state.job && state.job.status !== 'completed' && state.job.status !== 'stopped') return '请先处理 CrossEx 当前任务';
    if (legacyBlocked()) return '旧账户仍有实仓或未决，请先核对交接';
    return null;
  }
  function currentRoutes(e: ExDivEvent) {
    return now() < directoryUntil && e.enabled ? directory.get(autoEntryTerms(e) + e.id) ?? [] : [];
  }
  function ruleFor(e: ExDivEvent) {
    const r = store.getAutoRuleByEvent(e.id);
    return r?.enabled ? r : null;
  }
  function price(r: Route, e: ExDivEvent, rule: ExDivAutoRule | null, budget: number,
    fixed?: string, market?: Market, account?: Account) {
    const a = market?.gate ?? quotes.get(quoteKey(r.pair.legA));
    const b = market?.short ?? quotes.get(quoteKey(r.pair.legB));
    if (!a || !b) throw Error('等待 CrossEx 双腿报价');
    const index = new Map<string, Quote>();
    for (const q of [...quotes.values(), a, b]) {
      if (q.venue === 'BINANCE' && q.symbol && q.indexPrice && !q.error && !q.halted) index.set(baseCoinOf(q.symbol)!, q);
    }
    const acc = account ?? (rates && rates.binding === get()?.readonlyState().bindingVersion ? rates : null);
    const fx = acc && acc.at <= now() && now() - acc.at < 6000 ? acc.assetPrices : undefined;
    return priceRoute(r, e, store.getSettings(), rule, now(), { market: { gate: a, short: b }, index,
      ...(nav ? { nav } : {}), ...(fx ? { fx } : {}) }, budget, fixed);
  }
  function view(): CrossDeskView {
    const settings = store.getSettings(), state = get()?.readonlyState(), job = state?.job;
    const m = job?.plan.dividendMandate, pair = job?.plan.pair;
    const rows: Candidate[] = [];
    for (const e of store.listEvents()) {
      const rule = ruleFor(e);
      for (const r of currentRoutes(e)) {
        try {
          const result = price(r, e, rule, rule?.sliceNotionalUsd ?? settings.defaultNotionalUsd);
          rows.push({ ...r, price: result, reason: result.blocked });
        } catch (err) { rows.push({ ...r, price: null, reason: sanitizeErrorText(err) }); }
      }
    }
    rows.sort((x, y) => Number(!!x.reason) - Number(!!y.reason) ||
      (y.price?.rewardRisk ?? -Infinity) - (x.price?.rewardRisk ?? -Infinity) || x.key.localeCompare(y.key));
    return { rows, binding: state?.bindingVersion ?? '', uid: state?.accountUid ?? null,
      nav: nav?.day === requiredNavDay(now()) ? nav : null, error,
      liveBlock: settings.mode !== 'live' ? '当前未启用实盘' : available(),
      job: job && pair && m ? { id: job.id, status: job.status, message: job.message, eventId: m.eventId, route: m.route,
        balance: !!state?.rebalance?.config.enabled && m.balance, exitAt: m.exitAt,
        a: state?.ownedBySymbol?.[pair.legA.symbol] ?? '0', b: state?.ownedBySymbol?.[pair.legB.symbol] ?? '0' } : null };
  }

  function authorize(e: ExDivEvent, a?: ExDivAutoRule['crossAuthorization']) {
    const state = get()?.readonlyState();
    const r = currentRoutes(e).find(r => r.key === a?.route);
    if (!a || !r || !state || available() || !a.binding || a.binding !== state.bindingVersion ||
        a.revision !== store.getSettings().revision || typeof a.balance !== 'boolean' || (a.balance && r.kind !== 'dual'))
      return fail('请重新核对 CrossEx 账户、组合和配平授权');
    if (Object.values(state.ownedBySymbol ?? {}).some(v => Number(v) !== 0)) return fail('请先核清 CrossEx 原有持仓');
    return { route: r.key, binding: a.binding, revision: a.revision, balance: a.balance, token: randomUUID() };
  }
  function validate(plan: Plan) {
    const m = plan.dividendMandate, s = store.getSettings(), state = get()?.readonlyState();
    if (!m || !plan.pair || !state?.configured || state.bindingVersion !== m.binding || s.mode !== 'live' ||
      activeSignal?.aborted || !m.route.endsWith('/' + pairKey(plan.pair)) || m.navQtyRatio !== plan.pair.navQtyRatio)
      return fail('CrossEx 账户、运行模式或组合已变化');
    const rule = store.getAutoRuleByEvent(m.eventId);
    if (m.token && (!rule?.enabled || rule.mode !== 'live' || rule.crossAuthorization?.token !== m.token ||
      rule.crossAuthorization.route !== m.route || rule.crossAuthorization.binding !== m.binding))
      return fail('自动规则授权已变化');
    return m;
  }
  function check(plan: Plan, market?: Market, account?: Account) {
    const m = validate(plan);
    if (plan.action === 'close') {
      if (!m.token || now() < m.exitAt) fail('自动退出条件未满足');
      return;
    }
    const event = store.getEvent(m.eventId), settings = store.getSettings();
    const r = event && currentRoutes(event).find(x => x.key === m.route);
    if (!event || !r || m.terms !== autoEntryTerms(event) || settings.revision !== m.revision ||
      legacyBlocked() || now() >= m.deadline) return fail('除息条款、目录、旧账户或入场时段已变化');
    const rule = ruleFor(event);
    if ((m.token && (!rule || m.cumulative > rule.maxTotalNotionalUsd)) || m.budget > settings.maxSingleNotionalUsd)
      return fail('除息额度已变化');
    try {
      const p = price(r, event, rule, m.budget, plan.qty, market, account);
      if (p.blocked || m.navQtyRatio !== p.navQtyRatio || p.exitAt !== m.exitAt || p.deadline !== m.deadline)
        fail(p.blocked ?? '净值配比或入场条款已变化');
    } catch (err) { fail(sanitizeErrorText(err)); }
  }
  function reset(plan: Plan) {
    const m = validate(plan), event = store.getEvent(m.eventId);
    if (!event?.enabled || !m.balance || !m.navQtyRatio || !event.crossTerms?.confirmed || now() >= m.exitAt ||
      autoEntryTerms(event) !== m.terms || store.getSettings().revision !== m.revision || legacyBlocked())
      return fail('净值配平授权已失效');
    const next = navTarget(event, now(), nav);
    if (Math.abs(Number(next) / Number(m.navQtyRatio) - 1) > 0.30) return fail('收盘配比变化超过 30%，请人工核对拆分与净值');
    return next;
  }

  async function open(e: ExDivEvent, auth: Pick<NonNullable<ExDivAutoRule['crossAuthorization']>, 'route' | 'balance' | 'binding' | 'revision'>,
    actor: string, token?: string) {
    const cx = get(), s = store.getSettings(), rule = ruleFor(e);
    const state = cx?.readonlyState(), parent = state?.job, prior = parent?.plan.dividendMandate;
    const r = currentRoutes(e).find(x => x.key === auth.route);
    if (!cx || !state || !r || available() || auth.binding !== state.bindingVersion || auth.revision !== s.revision ||
      s.mode !== 'live' || (auth.balance && r.kind !== 'dual')) return fail('CrossEx 账户、持仓或授权未就绪');
    const continuing = token && prior?.token === token && parent?.status === 'completed' && parent.plan.action === 'open';
    const owned = Object.values(state.ownedBySymbol ?? {}).some(v => Number(v) !== 0);
    if (owned && !continuing || continuing && !owned) return fail('不合并其他任务的持仓');
    const used = continuing ? prior!.cumulative : 0;
    const budget = Math.min(rule?.sliceNotionalUsd ?? s.defaultNotionalUsd, token && rule ? rule.maxTotalNotionalUsd - used : Infinity);
    if (budget < 10 || budget > s.maxSingleNotionalUsd) return fail('单批额度不足或超限');
    let p: RoutePrice;
    try { p = price(r, e, rule, budget); } catch (err) { return fail(sanitizeErrorText(err)); }
    if (p.blocked) return fail(p.blocked);
    const mandate: DividendMandate = { eventId: e.id, route: r.key, terms: autoEntryTerms(e), revision: s.revision,
      binding: state.bindingVersion, balance: auth.balance, deadline: p.deadline, exitAt: p.exitAt,
      parentId: parent?.id ?? null, budget, cumulative: used + budget, ...(token ? { token } : {}),
      ...(p.navQtyRatio ? { navQtyRatio: p.navQtyRatio } : {}) };
    return cx.previewDividend({ action: 'open', mode: 'fok', short: 'BINANCE', pair: r.pair, qty: p.a.shares, slice: p.a.shares,
      intervalSec: 1, spreadBps: '-10000', slippageBps: String(s.maxSlippageBp), capital: '0',
      gateLeverage: '1', shortLeverage: '1', feeBps: String(s.crossFeeBp ?? 7.5), dividend: '0' }, actor, mandate);
  }

  async function preview(body: Record<string, unknown>, actor: string) {
    const e = typeof body.eventId === 'string' && store.getEvent(body.eventId);
    if (!e || typeof body.route !== 'string' || typeof body.balance !== 'boolean' || typeof body.binding !== 'string' ||
      typeof body.revision !== 'number' || body.terms !== autoEntryTerms(e)) return fail('请刷新并核对事件与交易参数');
    const p = await open(e, { route: body.route, balance: body.balance, binding: body.binding, revision: body.revision }, actor);
    return { previewId: p.previewId, expiresAt: p.expiresAt, uid: p.account.uid, a: p.pricing.next, b: p.pricing.nextB,
      limitA: p.pricing.gateLimit, limitB: p.pricing.shortLimit, balance: body.balance, pair: p.plan.pair };
  }
  async function auto(rule: ExDivAutoRule, signal: AbortSignal) {
    const cx = get(), auth = rule.crossAuthorization, s = store.getSettings();
    if (!cx || !auth || available() || s.mode !== 'live' || signal.aborted) return;
    const state = cx.readonlyState(), parent = state.job, m = parent?.plan.dividendMandate;
    if (state.working || state.commanding || state.bindingVersion !== auth.binding) return;
    const own = m?.token === auth.token && parent?.status === 'completed' && parent.plan.action === 'open';
    const lock = 'cross-owner/' + auth.token;
    if (!own && store.getMeta(lock)) return;
    const closing = own && now() >= m.exitAt;
    const event = store.getEvent(rule.eventId);
    if (!closing && (!event?.enabled || now() < event.cutoffUtcMs - rule.entryLeadMinutes * 60000 ||
      now() >= event.cutoffUtcMs - rule.entryStopBeforeMinutes * 60000 ||
      (own && (m.cumulative >= rule.maxTotalNotionalUsd || now() - parent.updatedAt < (rule.sliceCooldownSeconds ?? 0) * 1000)))) return;
    const seq = (parent?.id ?? 'first') + (closing ? '-exit' : '-open');
    if (store.getMeta(lock) === seq) return;
    let action: string | null = null, error: string | null = null;
    try {
      const start = async () => {
        if (!closing) return open(event!, auth, subject, auth.token);
        const pair = parent.plan.pair!;
        const qty = String(Math.abs(Number(state.ownedBySymbol?.[pair.legA.symbol] ?? 0)));
        if (!(Number(qty) > 0)) return fail('无归属可平量');
        return cx.previewDividend({ action: 'close', mode: 'fok', short: 'BINANCE', pair, qty, slice: qty,
          intervalSec: 1, spreadBps: '-10000', slippageBps: parent.plan.slippageBps, capital: '0', gateLeverage: '1',
          shortLeverage: '1', feeBps: parent.plan.feeBps, dividend: '0' }, subject, { ...m, parentId: parent.id });
      };
      const p = await start();
      if (signal.aborted || cx.readonlyState().job?.id !== parent?.id) return;
      // 一次授权只接续自身已完成批次。跨库间隙、拒绝或未知回执均不得重建新编号。
      store.setMeta(lock, seq);
      const receipt = await cx.command('start', { requestId: 'exdiv-' + auth.token + '-' + seq,
        confirm: true, previewId: p.previewId, mode: 'fok' }, subject);
      action = 'CrossEx 已受理' + (closing ? '退出 ' : '开仓 ') + receipt.jobId;
    } catch (err) { error = sanitizeErrorText(err); }
    if (store.getAutoRuleByEvent(rule.eventId)?.crossAuthorization?.token === auth.token &&
      (action !== rule.lastAction || error !== rule.lastError)) {
      store.updateAutoRuleStatus(rule.eventId, { lastAction: action, lastError: error, lastEvaluatedAt: now() });
    }
  }
  async function refresh(signal: AbortSignal) {
    if (running || signal.aborted) return;
    running = true;
    activeSignal = signal;
    try {
      const cx = get();
      if (!cx) { error = 'CrossEx 未启用，全部实盘路径已停用'; return; }
      const events = store.listEvents().filter(e => e.enabled && e.cutoffUtcMs > now());
      const rules = store.listAutoRules().filter(r => r.enabled && r.mode === 'live' && r.crossAuthorization);
      const navRead = events.some(isQQ) ? refreshNav(signal) : Promise.resolve();
      for (const r of rules) {
        const m = cx.readonlyState().job?.plan.dividendMandate;
        if (m && m.token === r.crossAuthorization?.token && now() >= m.exitAt) await auto(r, signal);
      }
      const bases = [...new Set(events.flatMap(e => [baseOf(e.leg1.symbol), baseOf(e.leg2.symbol)]))];
      const catalog: CatalogItem[] = [];
      let until = now() + 600000;
      for (const base of bases) {
        const page = await cx.catalog({ q: base, limit: 200 });
        if (signal.aborted) return;
        if (page.error || page.stale || page.updatedAt > now() + 1000) throw Error('CrossEx 在售目录失效');
        until = Math.min(until, page.updatedAt + 600000);
        catalog.push(...page.items.filter(item => item.base === base));
      }
      const next = new Map<string, Route[]>(), legs = new Map<string, LegSpec>();
      for (const e of events.sort((x, y) => x.cutoffUtcMs - y.cutoffUtcMs)) {
        const routes = matchRoutes(e, catalog);
        next.set(autoEntryTerms(e) + e.id, routes);
        for (const r of routes) for (const leg of [r.pair.legA, r.pair.legB]) legs.set(quoteKey(leg), leg);
      }
      directoryUntil = until;
      directory = next;
      error = null;
      const fresh = new Map<string, Quote>();
      const fxRead = [...legs.values()].some(l => l.venue === 'HYPERLIQUID')
        ? cx.dividendFx().catch(() => null) : Promise.resolve(null);
      const load = async (leg: LegSpec) => {
        try {
          const q = await cx.dividendQuote(leg);
          if (q && !signal.aborted) fresh.set(quoteKey(leg), q);
        } catch { /* 单源失败，清除对应组合 */ }
      };
      const pending = [...legs.values()];
      await Promise.all([navRead, fxRead.then(next => { rates = next; })]);
      if (signal.aborted) return;
      // 优先发布最近的事件，不让远期非活跃组合拖过首组盘口的有效期。
      while (pending.length && !signal.aborted) {
        const batch = pending.splice(0, 12);
        await Promise.all(batch.map(load));
        if (signal.aborted) return;
        for (const leg of batch) {
          const key = quoteKey(leg), q = fresh.get(key);
          if (q) quotes.set(key, q);
          else quotes.delete(key);
        }
      }
      quotes = fresh;
      const settings = store.getSettings();
      if (settings.alertOpportunityEnabled && !legacyBlocked()) {
        const seen = new Set<string>();
        for (const r of view().rows) {
          const p = r.price;
          if (!p || r.reason || seen.has(r.eventId) || p.expiresAt <= now() || p.netBp < settings.alertMinNetYieldBp) continue;
          seen.add(r.eventId);
          const label = (leg: LegSpec) => leg.symbol + (leg.side === 'SHORT' ? ' 空' : ' 多');
          alert('cx-opp:' + r.eventId + ':' + p.deadline,
            '【除息 · CrossEx 入场】' + label(r.pair.legA) + ' ' + p.a.shares + ' / ' + label(r.pair.legB) + ' ' + p.b.shares +
            ' 股，资金费成本 $' + p.fundingUsd.toFixed(2) + '，预计净收益 $' + p.netUsd.toFixed(2) +
            '（' + p.netBp.toFixed(1) + ' bp），压力盈亏比 ' + p.rewardRisk.toFixed(2) + '，截止 ' +
            new Date(p.deadline).toISOString() + '，需复核专户与实时盘口', p.expiresAt);
        }
      }
      for (const r of rules) if (!signal.aborted) await auto(r, signal);
    } catch (err) {
      directoryUntil = 0;
      error = sanitizeErrorText(err);
    } finally { running = false; }
  }
  return { refresh, view, authorize, check, reset, preview };
}
