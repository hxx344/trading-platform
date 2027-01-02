import { ContractError, exactSecretKeys } from '../contracts.ts';
import type { RunContext } from '../executor-module.ts';
import { validTradeRequestId } from '../trade-request.ts';
import { disarmAdl } from './adl-outcome.ts';
import { observeMakerConflict } from './auto-conflict.ts';
import { AdlPeerBusy, makerBase, OrderRejected, type PositionVeto } from './client.ts';
import { createAccountFeeCache } from './fees.ts';
import { verifyPortfolioHandoff } from './portfolio-handoff.ts';
import { transition } from './execution.ts';
import { active, D, isFlat, parsePlan, requireOwned } from './guards.ts';
import { observeKoruShort, revokeJobResume, watchKoruVeto } from './koru-basis.ts';
import { conflict, digest, ledgerStore, type Book, type Command, type Ledger, type LedgerStore } from './ledger.ts';
import { conflictSummary, leverageConflictMessage, leverageConflicts, pendingPeerLeverage } from './leverage-conflicts.ts';
import { createMarket, type Market } from './market.ts';
import { activeOwnedSymbols, isLegacyVenue, isTradingPair,
  legacyKoruSymbol, ownedSymbolMap, pairKey, parsePairConfig, resolvePair } from './pair.ts';
import { registerPortfolioAdl } from './portfolio-adl.ts';
import { reviewOwnership, stopReviewSnapshot } from './pepe-review.ts';
import { portfolioClient } from './portfolio-account.ts';
import { holdingIncome, recentFeeSamples } from './portfolio-income.ts';
import { portfolioErrors as error } from './portfolio-policy.ts';
import { currentPair, legs, occupied, portfolioRisk, projectBalanceAccount, unsettled } from './portfolio-risk.ts';
import { watchManualBalance } from './service-balance-position.ts';
import type { Pricing } from './pricing.ts';
import { buildCrossExLocalHistory, type CrossExLocalHistoryQuery, type CrossExLocalHistorySnapshot } from './history.ts';
import type { CrossExL205Snapshot, CrossExLocalSnapshot, Engine, Operation, ServiceOptions } from './service.ts';
import type { Account, CrossExClient, PairConfig, PortfolioLimits, Receipt, ShortVenue } from './types.ts';

export interface EngineHooks {
  store: LedgerStore;
  fees: ReturnType<typeof createAccountFeeCache>;
  id: string;
  pair?: PairConfig;
  register(book: Book): void;
  routerPeers(): Book[];
  tracked(): string[];
  historySymbols(): string[];
  selection(): PairConfig | undefined;
  latest(): Account | undefined;
  wrap(client: CrossExClient, book: Book, viewPair?: PairConfig): CrossExClient;
  priceRisk(pricing: Pricing, market: Market, account: Account): void;
  reserve(pair: PairConfig, amount: number | null, reserve: boolean, acquire: () => (() => void) | void, singleMargin?: string): (() => void) | void;
  validate(op: Operation, body: Record<string, unknown>, authorizesAutomation: boolean): void;
  guardLeverageMargin(symbol: string): (shortage?: InstanceType<typeof D>) => void;
  settledMargin(amount: string): void;
  enter(state: Ledger): boolean;
  waiting(): boolean;
  leave(): void;
}
type Factory = (opts: ServiceOptions, hooks: EngineHooks) => Engine;
const PRIMARY = 'primary';
const MAX_PAIRS = 32;
const leverageTarget = (body: Record<string, unknown>) => typeof body.symbol === 'string' ? body.symbol :
  isLegacyVenue(body.venue) ? legacyKoruSymbol(body.venue) : '';
function parseLimits(raw: unknown): PortfolioLimits {
  const p = exactSecretKeys(raw, ['concurrency', 'maxPairUsd', 'maxTotalUsd']);
  if (typeof p.concurrency !== 'number' || !Number.isInteger(p.concurrency) || p.concurrency < 1 || p.concurrency > 8) throw conflict(error.limit);
  function amount(value: unknown) {
    if (typeof value !== 'string' || !/^\d{1,13}(?:\.\d{1,2})?$/.test(value) || new D(value).gt('1000000000000')) throw conflict(error.limit);
    return new D(value).toFixed();
  }
  return { concurrency: p.concurrency, maxPairUsd: amount(p.maxPairUsd), maxTotalUsd: amount(p.maxTotalUsd) };
}
function parsePair(raw: unknown) {
  try { return parsePairConfig(raw); } catch { throw conflict(error.changed); }
}
function record(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
}
export function canonical(raw: unknown) {
  return JSON.stringify(raw, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value);
}
function stoppingChange(s: Ledger, halt: boolean, at: number) {
  const job = s.job;
  if (halt) {
    if (s.rebalance?.config.enabled) s.rebalance.config.enabled = false;
    if (s.rebalance) delete s.rebalance.authorization;
    disarmAdl(s, '急停已生效，请人工核查 ADL');
  }
  if (!job) return;
  if (!halt && job.plan.action !== 'open') {
    // 暂停开仓撤销另一侧买开权限，原任务仍可只减和核对在途委托。
    if (job.autoResume) delete job.autoResume.restoreClose;
    return;
  }
  revokeJobResume(s);
  if (job.status !== 'running' && !(halt && job.status === 'paused')) return;
  if (halt) job.stopRequested = true;
  transition(s, halt ? (job.pendingHedge ? 'review' : 'stopped') : 'paused',
    halt ? '已停止，在途批次仍须核对' : '已暂停，在途批次仍须核对', at);
}

/** 一个绑定、写者和订单命名空间。每个任务有独立的等待器、授权和证据。 */
export function createPortfolio(options: ServiceOptions, make: Factory) {
  const store = ledgerStore(), now = options.now ?? Date.now;
  const fees = createAccountFeeCache(now);
  const risk = portfolioRisk(store, now);
  const market = options.market ?? createMarket();
  const engines = new Map<string, Engine>();
  const runs = new Map<Engine, Promise<void>>();
  const inflight = new Map<string, { op: Operation; subject: string; engine: Engine; hash: string; refusalOnly?: true }>();
  const viewed = new Map<string, PairConfig>();
  let primary: Engine;
  let primarySelection: PairConfig | undefined;
  let context: RunContext | undefined;
  let stopping = false;
  let accountWrite: Operation | undefined;
  // 独占核验期间，先返回的并行读数也能否决旧快照。不能只看最后一次读数或仓号。
  let stopReview: { id: string; invalid: boolean } | undefined;
  let generation = 0;
  const all = () => [...engines.values()];
  const renew = () => risk.renew(id => engines.get(id)?.interruptQuota());
  const root = () => primary.book.state;
  const idOf = (e: Engine) => e === primary ? PRIMARY : digest(pairKey(e.book.state.activePair!));
  const selected = (e: Engine) => currentPair(e.book.state) ?? (e === primary ? primarySelection : undefined);
  const engineForKey = (key: unknown) => typeof key === 'string'
    ? all().find(e => selected(e) && pairKey(selected(e)!) === key) : undefined;
  const engineForJob = (jobId: unknown) => typeof jobId === 'string' ? all().find(e => e.book.state.job?.id === jobId) : undefined;
  const engineForPreview = (preview: unknown) => typeof preview === 'string' ? all().find(e => e.previewFor(preview)) : undefined;
  const scopes = () => Object.fromEntries([...store.rows].map(([id, row]) => [id, row.state]));
  function launch(engine: Engine) {
    if (!context || runs.has(engine)) return;
    const run = engine.run(context);
    runs.set(engine, run);
    void run.catch(() => beginStop());
  }
  function build(id: string, pair?: PairConfig) {
    let waiting = false;
    let engine: Engine;
    const hooks: EngineHooks = {
      id, store, pair, fees,
      routerPeers: () => all().filter(e => e !== engine).map(e => e.book),
      selection: () => selected(engine),
      latest: risk.latest,
      historySymbols() {
        const syms = new Set<string>();
        for (const {state} of store.rows.values()) {
          const pairs = [currentPair(state), state.job && resolvePair(state.job.plan), state.rebalance?.pending?.pair];
          for (const p of pairs) if (p) for (const leg of legs(p)) syms.add(leg.symbol);
          for (const sym of activeOwnedSymbols(state)) syms.add(sym);
        }
        return [...syms];
      },
      register(book) {
        registerPortfolioAdl(book, {
          id, root: store,
          read: () => ({ groups: scopes(), journal: store.rows.get(PRIMARY)?.state.portfolioAdl }),
          update: change => primary.book.updateAll(groups => change(groups, groups[PRIMARY]!.portfolioAdl ??= { events: [] })),
        });
      },
      tracked() {
        const syms = new Set<string>();
        for (const [, {state}] of risk.peers(id)) {
          for (const sym of activeOwnedSymbols(state)) syms.add(sym);
          const p = currentPair(state);
          if (p && active(state)) for (const leg of legs(p)) syms.add(leg.symbol);
        }
        return [...syms];
      },
      wrap(raw, book, viewPair) {
        const binding = book.state.bindingVersion;
        const client = portfolioClient(raw, {
          self: () => book.state,
          selected: () => viewPair ?? selected(engine),
          peers: () => risk.peers(id).map(([,row]) => row.state),
          readFailed() {
            if (stopReview && root().bindingVersion === binding) stopReview.invalid = true;
          },
          observe(a) {
            if (root().bindingVersion !== binding) return;
            risk.observe(id, a);
            if (stopReview && !stopReview.invalid) {
              try {
                const target = engines.get(stopReview.id)?.book;
                if (!target || target.state !== store.rows.get(stopReview.id)?.state || a.openOrders.length) stopReview.invalid = true;
                else requireOwned(reviewOwnership(target), projectBalanceAccount(store, stopReview.id, a), now());
              } catch { stopReview.invalid = true; }
            }
            // 全户回报先于分仓和数量断言；同户其他组合的读取也可能先见到反证。
            const at = now();
            for (const owner of engines.values()) observeMakerConflict(owner.book, a, at);
            for (const owner of engines.values()) observeKoruShort(owner.book, a, at);
          },
          watchBalance() {
            const watches: ((account: Account | PositionVeto) => void)[] = [];
            for (const [key, target] of engines) {
              const watch = watchManualBalance(target.book, now, a => projectBalanceAccount(store, key, a));
              const koru = watchKoruVeto(target.book, now);
              if (watch || koru) watches.push(account => {
                if (engines.get(key) !== target) return;
                watch?.(account);
                if ('identity' in account) koru?.(account);
              });
            }
            if (watches.length) return account => {
              if (binding !== root().bindingVersion || account.uid !== root().binding?.uid) return;
              for (const observe of watches) observe(account);
            };
          },
          availableDebit: () => risk.availableDebit(id),
        });
        const place = client.place.bind(client);
        client.place = async (intent, ...args) => {
          const job = book.state.job, fence = engine.dispatchFence();
          const cancelled = () => stopping || !!context?.stopped() || binding !== root().bindingVersion ||
            !root().binding || !primary.lockReady(root().binding!.uid) || engine.dispatchBlocked() ||
            engine.dispatchFence() !== fence || (job?.status === 'running' &&
              (book.state.job?.id !== job.id || book.state.job.status !== 'running'));
          try {
            const queued = risk.dispatch(id, intent, cancelled);
            if (queued) await queued;
            if (cancelled()) throw conflict(error.changed);
            risk.guardOrder(id, book.state, intent);
          } catch (err) {
            if (err instanceof AdlPeerBusy) throw err;
            throw new OrderRejected(err instanceof ContractError ? err.message : error.changed);
          }
          return place(intent, ...args);
        };
        return client;
      },
      priceRisk: (p, m, a) => risk.priceRisk(id, p, m, a),
      reserve: (p, n, take, acquire, single) => risk.reserve(id, p, n, take, acquire, single),
      enter(s) {
        // 监测写入失败也会在内存停发，此时账本未必有未落盘的委托证据。
        waiting = !!accountWrite || !risk.enter(id, s, engine.dispatchBlocked());
        return !waiting;
      },
      waiting: () => waiting,
      leave: () => risk.leave(id),
      guardLeverageMargin: symbol => risk.guardLeverageMargin(id, symbol),
      settledMargin: amount => risk.settledMargin(id, amount),
      validate(op, body, authorizesAutomation) {
        if (stopReview?.id === id && stopReview.invalid) throw conflict(error.changed);
        if (!store.rows.has(id) && store.rows.size >= MAX_PAIRS) throw conflict(error.full);
        if (authorizesAutomation && (body.authorizationEpoch ?? 0) !== (root().portfolioStopEpoch ?? 0)) {
          throw conflict('调仓账户或状态已变化，请重新确认组合与规则');
        }
        const isDispatchOrResume = op === 'start' || op === 'leverage' || op === 'balance' || op === 'rebalance' ||
          authorizesAutomation || (op === 'control' && (body.action === 'resume' || body.action === 'resume-hedge' || body.action === 'edit-plan'));
        if (isDispatchOrResume &&
            all().some(e => e.dispatchBlocked() && e !== engine)) throw conflict(error.unknown);
        if (op === 'control' && body.action === 'handoff-conflict' && (store.rows.size > 1 || body.version !== undefined) &&
            body.version !== risk.handoffVersion()) throw conflict(error.changed);
        if (body.portfolioKey !== undefined && engineForKey(body.portfolioKey) !== engine) throw conflict(error.changed);
        if (op === 'start') {
          const v = typeof body.previewId === 'string' && engine.previewFor(body.previewId);
          if (v && 'plan' in v) {
            if (v.plan.action === 'open' && risk.peers(id).some(([,r]) => r.state.leverage)) throw conflict(error.unknown);
            const pair = resolvePair(v.plan);
            const owner = engineForKey(pairKey(pair));
            if ((owner && owner !== engine) || (id !== PRIMARY && owner !== engine)) throw conflict(error.changed);
            risk.canShare(id, pair, !!v.plan.dividendMandate);
          }
        }
        if (op === 'rebalance-config' && body.activePair !== undefined) {
          const target = parsePair(body.activePair);
          const owner = engineForKey(pairKey(target));
          if ((owner && owner !== engine) || (id !== PRIMARY && owner !== engine)) throw conflict(error.changed);
        }
        if (op === 'leverage') {
          const conflicts = leverageConflicts(risk.peers(id).map(([,r]) => r.state));
          const pair = selected(engine);
          const targets = body.maxPair !== undefined && pair ? legs(pair).map(l => l.symbol) : [leverageTarget(body)];
          for (const symbol of targets) {
            const reason = conflicts['*'] ?? (Object.hasOwn(conflicts, symbol) ? conflicts[symbol] : undefined);
            if (reason) throw conflict(conflictSummary(reason));
          }
        }
        if (op === 'setup') {
          for (const e of all()) {
            if (e === primary) continue;
            const s = e.book.state;
            if (e.currentCommand() || e.readonlyState().working || s.job?.status === 'running' ||
                (body.credentials === null && occupied(s))) throw conflict(error.occupied);
          }
        }
      },
    };
    engine = make({ ...options, market, now, ...(id === PRIMARY ? {} : {
      notifyOnce: options.notifyOnce ? (key, message, category) => options.notifyOnce!(
        'cx-' + id.slice(0, 16) + '-' + key, pair!.legA.symbol + ' / ' + pair!.legB.symbol + ' · ' + message, category) : undefined,
      holdLocks: async targets => {
        await primary.ready;
        if (engines.has(id) && !primary.lockReady(targets[0]!.accountId)) await primary.acquireRecoveryLock(stopping);
        if (targets.length !== 1 || !primary.lockReady(targets[0]!.accountId)) throw conflict(error.changed);
        return { release() {} };
      },
    }) }, hooks);
    engines.set(id, engine);
    return engine;
  }
  primary = build(PRIMARY);
  try {
    for (const [id, row] of store.rows) {
      if (id === PRIMARY) continue;
      const p = currentPair(row.state);
      if (!p || digest(pairKey(p)) !== id || !isTradingPair(p) || engineForKey(pairKey(p))) throw conflict(error.changed);
      build(id, p);
    }
  } catch (err) { for (const e of all().reverse()) e.close(); throw err; }

  function retire(id: string, e: Engine) {
    e.beginStop();
    engines.delete(id);
    const run = runs.get(e);
    if (run) {
      runs.delete(e);
      void run.then(e.close, e.close);
    } else e.close();
  }

  function select(pair: PairConfig, claim = false) {
    if (primarySelection && !currentPair(root()) && !occupied(root()) && !primary.hasPreview() &&
        !primary.currentCommand() && ![...inflight.values()].some(item => item.engine === primary) && !pendingPreview.has(primary)) {
      primarySelection = undefined;
    }
    const key = pairKey(pair), known = engineForKey(key);
    if (known) {
      if (claim && !store.rows.has(idOf(known)) && store.rows.size >= MAX_PAIRS) throw conflict(error.full);
      return known;
    }
    if (!root().binding || (!selected(primary) && !occupied(root()))) {
      if (claim && root().binding && isTradingPair(pair)) primarySelection = pair;
      return primary;
    }
    if (!selected(primary) && occupied(root())) return primary;
    if (!isTradingPair(pair)) return primary;
    if (engines.size >= MAX_PAIRS) {
      const disposable = [...engines].find(([id, e]) => id !== PRIMARY && !store.rows.has(id) && !runs.has(e) &&
        !e.currentCommand() && ![...inflight.values()].some(v => v.engine === e) && !e.hasPreview());
      if (disposable) retire(...disposable);
      else if (claim || engines.size >= MAX_PAIRS + 4) throw conflict(error.full);
    }
    return build(digest(key), pair);
  }

  const pendingPreview = new Set<Engine>();
  async function state(short: ShortVenue, subject = '', opts: { history?: boolean; pair?: PairConfig } = {}, retry = true) {
    const pair = opts.pair;
    const engine = pair ? select(pair) : primary;
    const binding = root().bindingVersion;
    const result = await engine.state(short, subject, opts, retry);
    if (binding !== root().bindingVersion) throw conflict(error.changed);
    if (result.activePair) {
      risk.record(result.activePair, result.market);
      if (viewed.size >= 128) viewed.delete(viewed.keys().next().value!);
      viewed.set(pairKey(result.activePair), result.activePair);
    }
    if (pair && !isTradingPair(pair)) {
      result.job = null;
      delete result.ownedPair;
    }
    const peers = risk.peers(idOf(engine)).map(([,r]) => r.state);
    result.leverageConflicts = leverageConflicts(peers);
    // 杠杆提示会浅拷贝账户；先保留带持仓身份凭证的原对象。
    const scopedAccount = result.account;
    if (result.account && !result.account.openBlocked && peers.some(s => s.leverage)) {
      // Opening still needs all prior adjustments settled. An unrelated leg can be adjusted independently.
      result.account = { ...result.account, openBlocked: pendingPeerLeverage };
    }
    if (root().binding && store.rows.size > 1 && (result.pendingConflict || result.iocConflict || result.unknownIocHandoffAfter != null ||
        engine.book.state.rebalance?.pending?.conflict)) result.conflictUid = root().binding!.uid;
    result.portfolio = risk.view();
    // 仅在同组同版沿用本轮分仓后的身份或时效反证，不把这组的核对结论套给同户其他组。
    const selectedRow = result.activePair && result.portfolio.pairs.find(row => row.key === pairKey(result.activePair!));
    if (selectedRow && selectedRow.revision === result.revision && selectedRow.job?.id === result.job?.id &&
        engineForKey(selectedRow.key) === engine) selectedRow.notice = result.notice;
    // 实收与本轮收益只复用已核验的实仓和近期入账缓存。
    const raw = risk.latest(), recent = store.recent;
    if (raw && raw.uid === root().binding?.uid && raw.uid === scopedAccount?.uid &&
        raw.at === scopedAccount.at && !result.accountError && recent && !store.blocked.get(idOf(engine))?.()) {
      try {
        if (result.activePair) result.feeSamples = { bindingVersion: binding,
          entries: recentFeeSamples(recent.groups, root().bindingExecFloor, result.activePair, result.now) };
        const pairs = new Map(result.portfolio.pairs.map(row => [row.key, row]));
        const selectedKey = result.activePair && pairKey(result.activePair);
        for (const [scope, { state: s }] of store.rows) {
          const p = currentPair(s), row = p && pairs.get(pairKey(p));
          if (!row || s.bindingVersion !== binding || store.blocked.get(scope)?.()) continue;
          // 并发读取可能在同一毫秒得到不同标记价。当前组合的本轮盈亏与平仓估算必须使用同一份快照。
          const source = row.key === selectedKey && scope === idOf(engine) ? scopedAccount : raw;
          row.holding = holdingIncome(row, s, scope, source, recent.groups, makerBase(source)?.positionsBySymbol);
        }
      } catch { /* 可选费用凭证损坏时保持可查单，页面将缺项标记为待核。 */ }
    }
    return result;
  }
  async function preview(raw: unknown, subject: string) {
    const plan = parsePlan(raw), pair = resolvePair(plan);
    // 旧客户端只传 short，不具备跨组合确认与分仓展示能力。
    const engine = !plan.pair && occupied(root()) ? primary : select(pair, true);
    risk.canShare(idOf(engine), pair);
    pendingPreview.add(engine);
    try { return await engine.preview(raw, subject); }
    finally { pendingPreview.delete(engine); }
  }
  function route(raw: unknown) {
    const b = record(raw);
    const hint = typeof b.portfolioKey === 'string' ? viewed.get(b.portfolioKey) ??
      risk.config().saved.find(p => pairKey(p) === b.portfolioKey) : undefined;
    return engineForPreview(b.previewId) ?? engineForJob(b.jobId) ??
      (b.pendingRequestId ? all().find(e => e.book.state.leverage?.requestId === b.pendingRequestId) : undefined) ??
      engineForKey(b.portfolioKey) ?? (b.activePair ? select(parsePair(b.activePair), true) : hint && select(hint, true)) ?? primary;
  }
  function previewRoute(raw: unknown) {
    const {portfolioKey, ...rest} = record(raw);
    const p = rest.pair === undefined ? undefined : parsePair(rest.pair);
    const engine = p ? (portfolioKey === undefined && occupied(root()) && !engineForKey(pairKey(p))
      ? primary : select(p, true)) : engineForKey(portfolioKey) ?? primary;
    if (portfolioKey !== undefined && (typeof portfolioKey !== 'string' || engineForKey(portfolioKey) !== engine)) throw conflict(error.changed);
    return { engine, rest };
  }
  function preemptInFlight() {
    const rows = all().map(e => e.preemptInFlight());
    return { preempted: rows.some(r => r.preempted), working: rows.some(r => r.working), commanding: rows.some(r => r.commanding) };
  }
  function portfolio(raw: unknown, subject: string): Receipt {
    const b = exactSecretKeys(raw, ['requestId','confirm','bindingVersion','version','action'], ['sessionScope','pair','limits']);
    if (!validTradeRequestId(b.requestId) || b.confirm !== true || !subject ||
      (b.sessionScope !== undefined && b.sessionScope !== digest('crossex:page:' + subject))) throw conflict(error.changed);
    const cmd = { requestId: b.requestId, operation: 'portfolio', hash: digest(canonical(b)), subject: digest(subject) };
    const replayed = primary.book.replay(cmd);
    if (replayed) return replayed;
    try { return changePortfolio(b, cmd); }
    catch (err) {
      if (err instanceof ContractError && !primary.book.decision(cmd.requestId)) primary.book.refuse(cmd, err.message, now());
      throw err;
    }
  }
  function changePortfolio(b: Record<string, unknown>, cmd: Command): Receipt {
    const config = risk.config();
    const act = b.action;
    if (!root().binding || b.bindingVersion !== root().bindingVersion || b.version !== risk.version() ||
        !['save','remove','limits','pause-opens','halt'].includes(String(act))) throw conflict(error.changed);
    let message: string;
    let removed: Engine | undefined;
    const next = structuredClone(config);
    next.version++;
    if (act === 'save' || act === 'remove') {
      const pair = parsePair(b.pair);
      if (!isTradingPair(pair)) throw conflict(error.changed);
      const key = pairKey(pair), e = engineForKey(key);
      if (act === 'remove' && e) {
        if (occupied(e.book.state) || e.currentCommand() || e.readonlyState().working || e.hasPreview() ||
            [...inflight.values()].some(item => item.engine === e)) throw conflict(error.occupied);
        removed = e;
      }
      next.saved = next.saved.filter(p => pairKey(p) !== key);
      if (act === 'save') {
        if (next.saved.length >= MAX_PAIRS) throw conflict(error.full);
        next.saved.push(pair);
        message = '已保存配对';
      } else message = '已移除空闲配对';
    } else if (act === 'limits') {
      next.limits = parseLimits(b.limits);
      message = '已更新全户配额';
    } else if (act === 'pause-opens' || act === 'halt') {
      message = act === 'halt' ? '已停止全部计划，仍须按原号核对在途委托' : '已暂停全部开仓计划';
      for (const e of all()) {
        if (act === 'halt') e.preemptInFlight();
        else e.interruptOpen();
      }
    } else throw conflict(error.changed);
    const receipt = { message };
    try { primary.book.updateAll(groups => {
      groups[PRIMARY]!.portfolio = next;
      if (act === 'halt' || removed) {
        groups[PRIMARY]!.portfolioStopEpoch = Math.max(root().portfolioStopEpoch ?? 0, now()) + 1;
      }
      if (removed) {
        if (removed !== primary) delete groups[idOf(removed)];
        else {
          const main = groups[PRIMARY]!;
          main.job = null;
          delete main.activePair;
          delete main.adl;
          delete main.costs;
        }
      }
      if (act === 'halt' || act === 'pause-opens') {
        for (const s of Object.values(groups)) stoppingChange(s, act === 'halt', now());
      }
    }, { ...cmd, receipt, rejection: null, at: now() }, act === 'halt'); }
    catch (err) {
      if (act === 'halt') for (const [key, e] of engines) if (store.rows.has(key)) e.forceStop();
      throw err;
    } finally {
      if (act === 'halt') for (const [key, e] of engines) {
        if (!store.rows.has(key) && !e.currentCommand()) retire(key, e);
      }
      risk.wakeQueue();
    }
    if (removed === primary) {
      primarySelection = undefined;
      for (const [key, e] of engines) {
        if (!store.rows.has(key) && !e.hasPreview() && !e.currentCommand() && !pendingPreview.has(e)) retire(key, e);
      }
    }
    else if (removed) retire(idOf(removed), removed);
    for (const e of all()) e.wake();
    return receipt;
  }
  async function handoff(op: 'portfolio' | 'control', raw: unknown, subject: string, engine: Engine, refusal?: string) {
    const single = op === 'control';
    const b = exactSecretKeys(raw, ['requestId','confirm','bindingVersion','version','action',
      ...(single ? ['jobId','portfolioKey','revision'] : [])], ['sessionScope']);
    if (!validTradeRequestId(b.requestId) || b.confirm !== true || !subject ||
        (b.sessionScope !== undefined && b.sessionScope !== digest('crossex:page:' + subject))) throw conflict(error.changed);
    const cmd = { requestId: b.requestId, operation: op, hash: digest(canonical(b)), subject: digest(subject) };
    const replayed = primary.book.replay(cmd);
    if (replayed) return replayed;
    const check = () => {
      if (!root().binding || root().bindingVersion !== b.bindingVersion || b.version !== risk.handoffVersion() ||
          stopping || context?.stopped() || all().some(e => e.currentCommand() || e.readonlyState().working || e.dispatchBlocked()) ||
          (single && (engineForKey(b.portfolioKey) !== engine || engine.book.state.job?.id !== b.jobId ||
            b.revision !== engine.book.revision))) throw conflict(error.changed);
    };
    try {
      if (refusal) throw conflict(refusal);
      check();
      const change = await verifyPortfolioHandoff({
        states: () => new Map(Object.entries(scopes())), ...(single && { target: idOf(engine), targetBook: engine.book }),
        now, account: primary.handoffAccount,
        pause: options.pause ?? (ms => new Promise(resolve => setTimeout(resolve, ms))),
      });
      check();
      const receipt = { message: single ? '已核实本组外部平仓，保留其他组归属' : '已核实全户空仓并完成交接' };
      primary.book.updateAll(change, { ...cmd, at: now(), receipt, rejection: null });
      for (const [id, row] of store.rows) if (!unsettled(row.state)) risk.release(id);
      return receipt;
    } catch (err) {
      const message = err instanceof ContractError ? err.message : error.unknown;
      if (!primary.book.decision(cmd.requestId)) primary.book.refuse(cmd, message, now());
      throw conflict(message);
    }
  }
  async function command(op: Operation, raw: unknown, subject: string): Promise<Receipt> {
    const body = record(raw), request = body.requestId;
    if (stopping || context?.stopped()) throw conflict(error.changed);
    if (!validTradeRequestId(request)) throw conflict('须携带请求编号并明确确认操作');
    const prior = inflight.get(request), hash = digest(canonical(raw));
    if (prior) {
      if (prior.op !== op || prior.subject !== subject || hash !== prior.hash) {
        throw new ContractError(409, 'request_reused', '请求编号已被其他操作使用');
      }
      throw new ContractError(503, 'busy', '原请求仍在处理中，请稍候核对');
    }
    const portfolioHandoff = (op === 'portfolio' && body.action === 'handoff-flat') ||
      (op === 'control' && body.action === 'handoff' && body.version !== undefined);
    if (op === 'portfolio' && !portfolioHandoff) return portfolio(raw, subject);
    const engine = op === 'setup' || op === 'portfolio' ? primary : route(raw);
    const reviewStop = op === 'control' && body.action === 'stop' && body.bindingVersion !== undefined;
    const exclusive = reviewStop || portfolioHandoff || op === 'setup' || op === 'leverage' || op === 'settle-leverage' ||
      (op === 'control' && (body.action === 'handoff' || body.action === 'handoff-conflict'));
    const dispatch = op === 'rebalance' || op === 'balance';
    const id = idOf(engine);
    const busy = accountWrite || (exclusive && inflight.size > 0);
    // 尚未启动的独占写让位给已获授权的残腿。核实旧杠杆和交接不在此列。
    if (busy || ((op === 'leverage' || op === 'setup') && risk.repairing())) {
      let refusal: string = !busy ? error.repairing : engine.currentCommand() ? error.busyUndispatched : error.busy;
      if (busy && op === 'leverage') {
        const writer = [...inflight.values()].find(item => !item.refusalOnly && item.engine !== engine);
        const pair = writer && selected(writer.engine);
        refusal = pair ? leverageConflictMessage('', pair, 'writing') : error.busyUndispatched;
      }
      // 先占请求号，再经各自的载荷校验与重放入口记录拒绝。不占账户写锁。
      inflight.set(request, { op, subject, engine, hash, refusalOnly: true });
      try {
        if (portfolioHandoff && (op === 'portfolio' || op === 'control')) return await handoff(op, raw, subject, engine, refusal);
        return await engine.command(op, raw, subject, refusal);
      } finally { inflight.delete(request); }
    }
    if (op !== 'setup' && body.portfolioKey !== undefined && !selected(engine) && engine === primary) {
      const p = viewed.get(String(body.portfolioKey)) ?? risk.config().saved.find(pair => pairKey(pair) === body.portfolioKey);
      if (p) primarySelection = p;
    }
    if (exclusive) accountWrite = op;
    if (reviewStop) stopReview = { id, invalid: false };
    inflight.set(request, { op, subject, engine, hash });
    const before = root().bindingVersion;
    let locked = false;
    try {
      if (op === 'control' && (body.action === 'handoff-conflict' || reviewStop) &&
          all().some(e => e !== engine && (e.readonlyState().working || e.dispatchBlocked()))) {
        return await engine.command(op, raw, subject, error.busy);
      }
      if (portfolioHandoff && (op === 'portfolio' || op === 'control')) return await handoff(op, raw, subject, engine);
      if (dispatch && !primary.book.decision(request)) {
        locked = risk.enter(id, engine.book.state);
        if (!locked) return await engine.command(op, raw, subject, error.busy);
      }
      const receipt = await engine.command(op, raw, subject);
      if (op === 'setup' && root().bindingVersion !== before) {
        viewed.clear();
        fees.clear();
        risk.reset();
        if (!root().binding) primarySelection = undefined;
        for (const [key, e] of engines) if (key !== PRIMARY && !store.rows.has(key)) retire(key, e);
      }
      return receipt;
    } finally {
      inflight.delete(request);
      if (reviewStop) stopReview = undefined;
      if (exclusive) accountWrite = undefined;
      if (locked) risk.leave(id);
      else if (!unsettled(engine.book.state) && !engine.readonlyState().working) risk.release(id);
      if (store.rows.has(id)) launch(engine);
    }
  }
  function seal(raw: unknown, subject: string) {
    const b = record(raw);
    const prior = typeof b.requestId === 'string' && inflight.get(b.requestId);
    if (prior) {
      if (prior.op !== b.operation || prior.subject !== subject) throw conflict('不可核对其他会话或操作');
      throw conflict('原请求仍在处理中，暂不能封存');
    }
    return primary.seal(raw, subject);
  }
  function readonlyState(): CrossExLocalSnapshot {
    const rows = all().map(e => e.readonlyState());
    const base = rows.find(s => s.dividendPosition && !isFlat(s.owned, s.ownedBySymbol)) ??
      rows.find(s => s.job?.status === 'running') ?? rows.find(s => s.inBatch || s.job?.status === 'review') ??
      rows.find(s => s.job?.status === 'paused') ?? rows.find(s => !isFlat(s.owned, s.ownedBySymbol)) ?? rows[0]!;
    const owned = { ...base.owned };
    const ownedBySymbol: Record<string,string> = {};
    for (const row of rows) {
      for (const [sym, qty] of Object.entries(ownedSymbolMap(row.owned, row.ownedBySymbol))) {
        ownedBySymbol[sym] = new D(ownedBySymbol[sym] ?? '0').plus(qty).toFixed();
      }
    }
    for (const v of ['GATE','BINANCE','OKX'] as const) owned[v] = ownedBySymbol[legacyKoruSymbol(v)] ?? '0';
    return { ...base, portfolio: risk.view(), owned, ownedBySymbol,
      residualOwned: rows.some(s => s.residualOwned),
      working: rows.some(s => s.working), commanding: rows.some(s => s.commanding),
      inBatch: rows.some(s => s.inBatch || s.job?.pending || s.job?.ioc || s.rebalance?.pending),
      pendingConflict: rows.some(s => s.pendingConflict), iocConflict: rows.some(s => s.iocConflict),
      ledgerBlocked: rows.some(s => s.ledgerBlocked),
      leverageBlocked: base.leverageBlocked ?? rows.find(s => s.leverageBlocked)?.leverageBlocked ?? null,
      pendingLeverage: rows.find(s => s.pendingLeverage)?.pendingLeverage ?? null,
      rebalance: rows.find(s => s.rebalance?.pending?.conflict)?.rebalance ??
        (base.rebalance?.pending ? base.rebalance : (rows.find(s => s.rebalance?.pending)?.rebalance ?? base.rebalance)) };
  }
  function readonlyStateForPair(pairKeyFilter: string): CrossExLocalSnapshot | null {
    const target = engineForKey(pairKeyFilter);
    if (!target) return null;
    return { ...target.readonlyState(), portfolio: risk.view(), stopReview: stopReviewSnapshot(target.book, pairKeyFilter) };
  }
  function readonlyLocalHistory(query: CrossExLocalHistoryQuery): CrossExLocalHistorySnapshot | null {
    if (query.pair !== undefined) {
      const target = engineForKey(query.pair);
      if (!target) return null;
      return buildCrossExLocalHistory([target.localHistoryInput()], query, now(), query.pair);
    }
    return buildCrossExLocalHistory(all().map(e => e.localHistoryInput()), query, now(), null);
  }
  function l205Claims(): CrossExL205Snapshot {
    const rows = all().map(e => e.l205Claims());
    const base = rows.find(s => s.blocked || s.lockMissing) ?? rows.find(s => s.busy) ?? rows[0]!;
    return { ...base, busy: rows.some(s => s.busy), blocked: rows.some(s => s.blocked),
      lockMissing: rows.some(s => s.lockMissing), venues: [...new Set(rows.flatMap(s => s.venues))],
      symbols: [...new Set(rows.flatMap(s => s.symbols ?? []))].sort() };
  }
  function latestAccount() {
    const latest = risk.latest();
    if (latest && primary.readCredentialsForReuse() && latest.uid === root().binding?.uid) {
      return { account: latest, bindingFingerprint: root().binding!.fingerprint, updatedAt: latest.at };
    }
    return primary.latestAccount();
  }
  function beginStop() {
    stopping = true;
    fees.clear();
    risk.wakeQueue();
    generation++;
    for (const e of all()) e.beginStop();
  }
  async function run(ctx: RunContext) {
    context = ctx;
    for (const [id, e] of engines) if (store.rows.has(id)) launch(e);
    const timer = setInterval(renew, 5000);
    timer.unref();
    try { await runs.get(primary); }
    finally {
      beginStop();
      await Promise.allSettled(runs.values());
      clearInterval(timer);
      context = undefined;
    }
  }
  let lastPoll = 0;
  let cursor = 0;
  async function refreshMarkets() {
    if (now() - lastPoll < 1000 || stopping) return;
    lastPoll = now();
    const pairs = risk.view().pairs.filter(row => row.saved || !row.at || now() - row.at >= 1500).map(row => row.pair);
    const token = generation;
    if (!pairs.length) return;
    await Promise.allSettled(Array.from({length: Math.min(4, pairs.length)}, async () => {
      const pair = pairs[cursor++ % pairs.length]!;
      const m = market.readPair ? await market.readPair(pair, false) :
        await market.read(pair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE', false);
      if (!stopping && generation === token) risk.record(pair, m);
    }));
  }
  let poll: Promise<void> | undefined;
  const refresh = () => {
    poll ??= refreshMarkets().catch(() => {}).finally(() => { poll = undefined; });
  };
  return {
    state: async (...args: Parameters<typeof state>) => {
      const value = await state(...args);
      if (value.portfolio && (value.portfolio.pairs.length > 1 || value.portfolio.pairs.some(row => row.saved))) refresh();
      return value;
    },
    preview, async previewDividend(...args: Parameters<Engine['previewDividend']>) {
      const pair = resolvePair(parsePlan(args[0], args[2]));
      const e = select(pair, true);
      risk.canShare(idOf(e), pair, true);
      return e.previewDividend(...args);
    },
    dividendFx: primary.dividendFx, dividendQuote: primary.dividendQuote,
    history: primary.history, catalog: primary.catalog, peekCatalog: primary.peekCatalog,
    fundingHistory: (key: string, binding: string, days: number, before?: number) => {
      const engine = engineForKey(key);
      if (!engine || !store.rows.has(idOf(engine)) || !currentPair(engine.book.state)) throw conflict(error.changed);
      return engine.fundingHistory(key, binding, days, before);
    },
    openingHistory: (...args: Parameters<Engine['openingHistory']>) => (engineForJob(args[0]) ?? primary).openingHistory(...args),
    balancePreview: async (raw: unknown, subject: string) => { const {engine, rest} = previewRoute(raw); return engine.balancePreview(rest, subject); },
    rebalancePreview: async (raw: unknown, subject: string) => { const {engine, rest} = previewRoute(raw); return engine.rebalancePreview(rest, subject); },
    command, seal, status(operation: string, request: string, subject: string) {
      return inflight.has(request) ? {state: 'unknown'} as const : primary.status(operation, request, subject);
    },
    riskBinding: primary.riskBinding, marginSnapshot: primary.marginSnapshot,
    latestAccount, readCredentialsForReuse: primary.readCredentialsForReuse,
    performanceOrders() {
      const original = primary.performanceOrders(), s = readonlyState();
      return { ...original, owned: s.ownedBySymbol!, pending: original.pending || s.inBatch || s.ledgerBlocked, account: latestAccount()?.account };
    },
    readonlyState, readonlyStateForPair, readonlyLocalHistory, l205Claims, preemptInFlight, pendingQuotas: risk.pendingQuotas,
    haltPortfolio(requestId: string, subject: string) {
      if (!root().binding) { preemptInFlight(); return 0; }
      const count = all().filter(e => ['running','paused'].includes(e.book.state.job?.status ?? '')).length;
      const prior = primary.book.decision(requestId);
      if (prior && (prior.operation !== 'portfolio' || prior.subject !== digest(subject) || prior.rejection ||
        prior.receipt?.message !== '已停止全部计划，仍须按原号核对在途委托' || count)) throw conflict(error.changed);
      if (!prior) portfolio({ requestId, confirm: true, action: 'halt', bindingVersion: root().bindingVersion,
        version: risk.version() }, subject);
      return count;
    },
    busy: () => [...new Set(all().flatMap(e => e.busy()))],
    tick: async () => {
      renew();
      const entries = [...engines].filter(([id]) => store.rows.has(id));
      entries.sort(([,a],[,b]) => Number(unsettled(b.book.state)) - Number(unsettled(a.book.state)));
      await Promise.all(entries.map(([,e]) => e.tick()));
    },
    pollAdl: async () => { await Promise.all(all().map(e => e.pollAdl())); },
    run, beginStop, close() { stopping = true; fees.clear(); generation++; for (const e of all().reverse()) e.close(); },
  };
}
