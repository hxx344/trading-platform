// The oil module inside the ASTER service: Binance/Bybit/OKX execution accounts named in config.json `oil`. Started only when
// that block is there; the service without it runs exactly as before. Before anything is opened the accounts are locked
// on this host and every account passes its venue's key and identity check, so a bad key or a second process refuses start.
import type { VenueConnector } from '../connector.ts';
import { ContractError, HYNIX_ADR, HYNIX_ORDINARY, HYNIX_SYMBOLS, MARKET_NAMES, VENUE_NAMES, accountKey, isCexVenue, marketOfSymbols, type Venue } from '../contracts.ts';
import { add } from '../decimal.ts';
import type { NativePortfolioAccountsSnapshot } from '../dual-leg/native-portfolio.ts';
import type { Executor } from '../executor.ts';
import { createLiveConnectors, holdAccountLocks, preflightLive } from '../live/setup.ts';
import type { FetchLike } from '../live/http.ts';
import type { LiveCredentials } from '../live/values.ts';
import { MARKET_READ_MS, POSITIONS_READ_MS } from '../dual-leg/read-timing.ts';
import { createOilMarket, type OilMarket } from '../oil/market.ts';
import { createHynixMarket, type CrossVenuePeerSnapshot, type HynixMarket } from '../hynix/market.ts';
import { createGoldOilMarket, type GoldOilMarket } from '../goldoil/market.ts';
import { DEFAULT_BALANCE_SETTINGS, type BalanceSettings } from '../hynix/balance.ts';
import { createBalanceStore, HYNIX_DATABASE } from '../hynix/balance-store.ts';
import { createBalanceAlerts } from '../hynix/balance-alert.ts';
import { createOilRules, OIL_RULES_DATABASE, OIL_RULE_TRADE_OPERATIONS } from '../oil/rules.ts';
import type { TradeRequestStatusReader } from '../trade-request.ts';
import { createOilPnl, LEDGER_SYNC_MS, OIL_PNL_DATABASE, PNL_RANGES, PNL_SAMPLE_MS, type PnlRange } from '../oil/pnl.ts';
import type { RuleExecutor } from '../oil/rule-live.ts';
import type { PushedBooks } from '../dual-leg/pushed-books.ts';
import { join } from 'node:path';
import type { MarketClient } from '../market/ipc.ts';
import { useMarketBooks } from './market-books.ts';
import type { OilConfig } from './oil-config.ts';

/** The shortest gap between two book rounds, so a round that took its whole timeout does not start the next at once. */
const MIN_GAP_MS = 500;

export interface OilRuntime {
  config: OilConfig;
  connectors: VenueConnector[];
  market: OilMarket;
  /** SK hynix trades on the same accounts and executor (docs/hynix.md); its books and positions are read apart. */
  hynix: HynixMarket;
  /** Gold against oil trades on the same accounts and executor too (docs/goldoil.md); read apart, display only. */
  goldoil: GoldOilMarket;
  locks: { release(): void };
}

/**
 * Locks the oil accounts (one live executor per real account on this host), builds the configured venues' connectors and
 * runs their start checks (preflightLive: one signed read set per account, 30 s timeout each, no retry). Any failure
 * releases the locks and throws, which refuses start.
 */
export async function prepareOil(config: OilConfig, keys: Map<Venue, LiveCredentials> | undefined, { fetchImpl, now = Date.now, preflightTimeoutMs, pushed, marketClient }: { fetchImpl?: FetchLike; now?: () => number; preflightTimeoutMs?: number; pushed?: PushedBooks; marketClient?: MarketClient } = {}): Promise<OilRuntime> {
  if (!keys) throw new Error('配置了 oil，但密钥文件里没有对应交易所的密钥');
  const locks = await holdAccountLocks(config.accounts);
  try {
    const venues = new Set(config.accounts.map(account => account.venue));
    const connectors = createLiveConnectors(config, keys, { nativeSpreads: true, ...(fetchImpl ? { fetchImpl } : {}), now }).filter(connector => venues.has(connector.venue));
    if (marketClient) for (const connector of connectors) useMarketBooks(connector, marketClient);
    await preflightLive(config, connectors, ...(preflightTimeoutMs === undefined ? [] : [preflightTimeoutMs]));
    const books = { connectors, accounts: config.accounts, now, ...(pushed ? { pushed } : {}), ...(marketClient ? { marketEpoch: () => marketClient.epoch() } : {}) };
    return { config, connectors, market: createOilMarket(books), hynix: createHynixMarket(books), goldoil: createGoldOilMarket(books), locks };
  } catch (error) { locks.release(); throw new Error(`原油执行账户启动检查未通过，拒绝启动：${error instanceof Error ? error.message : String(error)}`); }
}

/** Binds the oil accounts in the executor (after it holds the lease); a binding change refused there refuses start. */
export function registerOilAccounts(oil: OilRuntime, executor: Executor): void {
  for (const account of oil.config.accounts) executor.registerAccount(account);
}

/**
 * Oil jobs still open while oil, or one of their venues, is no longer configured: no loop drives or reconciles them and the
 * page cannot show them, so the operator hears it (log and Feishu) at every start until oil is configured again.
 */
export function strandedOilJobs(executor: Pick<Executor, 'unfinished' | 'jobView'>, config: OilConfig | undefined, extraVenues: readonly Venue[] = []): string[] {
  const configured = new Set<Venue>([...(config?.accounts.map(account => account.venue) ?? []), ...extraVenues]);
  return executor.unfinished().flatMap(id => {
    const job = executor.jobView(id), legs = job.legs, missing = [...new Set(legs.map(leg => leg.venue))].filter(venue => !configured.has(venue));
    if (!missing.length) return [];
    const where = config || extraVenues.length ? `没有 ${missing.map(venue => VENUE_NAMES[venue]).join('、')} 执行账户` : '已没有 oil';
    return [`${MARKET_NAMES[job.market ?? marketOfSymbols(legs.map(leg => leg.symbol))]}任务 ${id} 尚未结束，但配置里${where}：本服务不再推进或核对它，交易所上可能仍有敞口；请把配置加回后重启，处理完再删除`];
  });
}

/**
 * Jobs waiting for a person that still hold their contract locks: finished as far as the executor goes, but the
 * exposure (or an order nobody tracks) is not confirmed handled, and only the oil pages can acknowledge them.
 */
export function heldAttentionJobs(db: { prepare(sql: string): { get(): unknown } }): number {
  return (db.prepare("SELECT COUNT(DISTINCT l.job_id) AS count FROM locks l JOIN jobs j ON j.id = l.job_id WHERE j.status = 'attention'").get() as { count: number }).count;
}

/** The execution pages must stay available while their tasks or strategy positions need an operator. */
export function oilSwitchBlockers(
  executor: Pick<Executor, 'unfinished'>,
  db: Parameters<typeof heldAttentionJobs>[0],
  oilRules?: Pick<OilRulesRuntime, 'view'>,
  extraBlockers?: () => string[],
): string[] {
  const reasons: string[] = [];
  const jobs = executor.unfinished().length;
  if (jobs) reasons.push(`有 ${jobs} 个未结束的执行任务`);
  const held = heldAttentionJobs(db);
  if (held) reasons.push(`有 ${held} 个待人工处理的任务还占着合约锁，请先在原油 / 海力士 / 金油 / 原生跨所页面确认处理`);
  // A rule switched off can still hold a position or wait on a job (L205).
  const rules = oilRules?.view() as { available: boolean; rules: { live: { enabled: boolean; phase: string; held: unknown; pending: unknown; job: unknown } | null }[] } | undefined;
  if (!rules?.available) reasons.push('自动规则库读不出，无法确认规则与规则持仓');
  else {
    const open = rules.rules.filter(rule => rule.live && (rule.live.enabled || rule.live.held || rule.live.pending || rule.live.job || rule.live.phase === 'review')).length;
    if (open) reasons.push(`有 ${open} 条原油 / 海力士实盘规则仍启用，或留有持仓、待核对的任务`);
  }
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_spread_rules'").get()) {
    const native = (db.prepare('SELECT COUNT(*) AS count FROM native_spread_rules WHERE ended=0').get() as { count: number }).count;
    if (native) reasons.push(`有 ${native} 条原生跨所套利规则未结束（它们用这些执行账户下单）`);
  }
  if (extraBlockers) {
    for (const reason of extraBlockers()) reasons.push(reason);
  }
  return reasons;
}

/** The spread rules as the executor, page and market loop use them. */
export interface OilRulesRuntime {
  checkHynixRebalance(venue: Venue, accountKey: string): void;
  view(): unknown;
  overviewView?(): unknown;
  create(body: unknown): unknown;
  update(id: string, body: unknown): unknown;
  act(id: string, action: string, body: unknown, session?: string): unknown;
  tradeRequests: TradeRequestStatusReader;
  tick(stopped?: () => boolean): Promise<void>;
  /** Blocked-rule notices waiting for the notifier, and the hand-over of one (src/oil/rules.ts). */
  notices(): { key: string; text: string }[];
  noticeSent(key: string): void;
  close(): void;
}

/**
 * Opens oil-rules.sqlite in the data directory. A failure disables rules and manual hynix rebalancing. With
 * the executor, live rules order through its preview and confirm (docs/oil.md 7.3); without it they can only observe.
 */
export function openOilRules(oil: OilRuntime, dir: string, { now = Date.now, log = (line: string) => process.stderr.write(`${line}\n`), executor }: { now?: () => number; log?: (line: string) => void; executor?: RuleExecutor & { assertWriter?(): void } } = {}): OilRulesRuntime {
  try {
    return createOilRules({ file: join(dir, OIL_RULES_DATABASE), venues: oil.config.accounts.map(account => account.venue), books: () => [...oil.market.view().books, ...oil.hynix.view().books], now, executor, assertWriter: executor?.assertWriter });
  } catch (error) {
    const reason = `原油自动规则库无法打开，自动规则和海力士手动调平暂不可用：${error instanceof Error ? error.message.slice(0, 200) : String(error)}`;
    log(reason);
    const refuse = () => { throw new ContractError(503, 'rules_unavailable', reason); };
    return { view: () => ({ available: false, error: reason, rules: [] }), overviewView: () => ({ available: false, error: reason, rules: [] }), create: refuse, update: refuse, act: refuse, tradeRequests: { operations: OIL_RULE_TRADE_OPERATIONS, read: () => ({ state: 'unavailable' }) }, checkHynixRebalance: refuse, tick: async () => {}, notices: () => [], noticeSent: () => {}, close: () => {} };
  }
}

/** The PnL and ledger reads (docs/oil.md section 9) as the page and the loops use them. */
export interface OilPnlRuntime {
  analytics?: ReturnType<typeof createOilPnl>['analytics'];
  read(query: { range?: PnlRange; page?: number }): unknown;
  sample(): Promise<void>;
  syncLedgers(stopped?: () => boolean): Promise<void>;
  close(): void;
}

/** A failure of the same kind (the read, or one notice's key) is logged at most this often. */
const HAND_OVER_LOG_MS = 60_000;
/**
 * Hands each blocked-rule notice to the notifier's outbox (sent once per key) and only then marks it taken: a failed
 * hand-over keeps the notice for the next round, a mark lost after it is dropped by the key (L110). It never throws: it
 * runs at the end of each judging round (every 3 s), so a store or outbox that keeps failing is logged once a minute per
 * kind (`logged` keeps the times between calls).
 */
export function handOver(rules: Pick<OilRulesRuntime, 'notices' | 'noticeSent'>, notifyOnce: (key: string, text: string) => unknown, log: (line: string) => void, logged = new Map<string, number>(), now: () => number = Date.now): void {
  const quiet = (kind: string, line: string) => {
    const time = now();
    if (time - (logged.get(kind) ?? -Infinity) < HAND_OVER_LOG_MS) return;
    logged.set(kind, time);
    try { log(line); } catch { /* logging must not end the round */ }
  };
  const text = (error: unknown) => error instanceof Error ? error.message : String(error);
  let notices: { key: string; text: string }[];
  try { notices = rules.notices(); }
  catch (error) { quiet('read', `原油自动规则通知读取失败：${text(error)}`); return; }
  for (const notice of notices) {
    try { notifyOnce(notice.key, notice.text); }
    catch (error) { quiet(notice.key, `原油自动规则通知未能写入发送队列（${notice.key}）：${text(error)}`); continue; }
    // In the outbox but not marked: offered again next round, where notifyOnce drops it by its key.
    try { rules.noticeSent(notice.key); }
    catch (error) { quiet(notice.key, `原油自动规则通知已写入发送队列，但未能标记已交出（${notice.key}），下一轮按键去重：${text(error)}`); }
  }
}

/** Opens oil-pnl.sqlite in the data directory. A failure is logged and shown on the page; orders, jobs and rules run on. */
export function openOilPnl(oil: OilRuntime, dir: string, { now = Date.now, log = (line: string) => process.stderr.write(`${line}\n`) }: { now?: () => number; log?: (line: string) => void } = {}): OilPnlRuntime {
  try {
    return createOilPnl({ file: join(dir, OIL_PNL_DATABASE), connectors: oil.connectors, accounts: oil.config.accounts, now });
  } catch (error) {
    const reason = `原油盈亏库无法打开，盈亏与资金费不可用（下单、任务与规则不受影响）：${error instanceof Error ? error.message.slice(0, 200) : String(error)}`;
    log(reason);
    return { read: () => ({ available: false, error: reason }), sample: async () => {}, syncLedgers: async () => {}, close: () => {} };
  }
}

/** The page's oil reads: the books and spreads, the accounts, venue positions, jobs, the spread rules and PnL. */
export function oilViews(oil: OilRuntime, executor: Executor, rules?: OilRulesRuntime, pnl?: OilPnlRuntime) {
  return {
    market: () => oil.market.view(),
    state: () => ({ accounts: executor.accounts(), positions: oil.market.positionsView(), jobs: executor.recentJobs(20, 'oil') }),
    overviewState: () => ({ jobs: executor.recentJobStatuses(20, 'oil') }),
    ...(rules ? { rules } : {}),
    ...(pnl ? { pnl: (range: string, page: number) => Object.hasOwn(PNL_RANGES, range) ? pnl.read({ range: range as PnlRange, page }) : null } : {}),
  };
}

/** The H2 balance settings as the page, the alerts and the save use them; a store that cannot open keeps the defaults. */
export interface HynixBalanceRuntime {
  settings(): BalanceSettings;
  /** Incremented whenever the imbalance alert switch transitions off, so a quick off-then-on toggle between ticks still resets alert state. */
  alertEpoch(): number;
  /** False only when the file cannot be used: saves are refused. */
  readonly available: boolean;
  /** Why the defaults are in effect: the file cannot be used, or the saved value is invalid (a save then overwrites it). */
  readonly error: string | null;
  save(body: unknown): BalanceSettings;
  close(): void;
}

/**
 * Opens hynix.sqlite in the data directory. A file that cannot open is logged and shown, and saves answer 503; saved
 * settings that no longer parse are logged and shown too, but a save overwrites them.
 */
export function openHynixBalance(dir: string, { log = (line: string) => process.stderr.write(`${line}\n`) }: { log?: (line: string) => void } = {}): HynixBalanceRuntime {
  try {
    const store = createBalanceStore(join(dir, HYNIX_DATABASE));
    const invalid = store.invalid();
    if (invalid) log(`海力士两腿平衡设置：${invalid}`);
    let epoch = 0;
    const save = (body: unknown): BalanceSettings => {
      const before = store.settings();
      const beforeInvalid = store.invalid();
      let next: BalanceSettings;
      try { next = store.save(body); }
      catch (error) {
        if (error instanceof ContractError) throw error;
        throw new ContractError(503, 'settings_unavailable', `海力士两腿平衡设置未能保存：${error instanceof Error ? error.message.slice(0, 200) : String(error)}`);
      }
      if (before.alertEnabled && !next.alertEnabled) epoch++;
      const changed = before.alertEnabled !== next.alertEnabled
        || before.rebalancePercent !== next.rebalancePercent
        || before.hardPercent !== next.hardPercent
        || before.minGapUsdt !== next.minGapUsdt;
      if (changed || beforeInvalid !== store.invalid()) {
        const show = (s: BalanceSettings) => `失衡告警 ${s.alertEnabled ? '开启' : '关闭'} / 调平线 ${s.rebalancePercent}% / 硬上限 ${s.hardPercent}% / 最小差额 ${s.minGapUsdt} USDT`;
        log(`海力士两腿平衡设置已修改：${show(before)} → ${show(next)}`);
      }
      return next;
    };
    return { settings: store.settings, alertEpoch: () => epoch, available: true, get error() { return store.invalid(); }, save, close: store.close };
  } catch (error) {
    const reason = `海力士设置库无法打开，两腿平衡按默认阈值判断、设置不能保存（下单与任务不受影响）：${error instanceof Error ? error.message.slice(0, 200) : String(error)}`;
    log(reason);
    return { settings: () => ({ ...DEFAULT_BALANCE_SETTINGS }), alertEpoch: () => 0, available: false, error: reason, save: () => { throw new ContractError(503, 'settings_unavailable', reason); }, close: () => {} };
  }
}

/** True while the venue has an unfinished hynix job (a rebalance job has one leg, a two-leg job may span both venues). */
export function hynixBusy(executor: Pick<Executor, 'unfinished' | 'jobView'>): (venue: Venue) => boolean {
  return venue => executor.unfinished().some(id => {
    const job = executor.jobView(id);
    return job.market === 'hynix' && job.legs.some(leg => leg.venue === venue);
  });
}

/**
 * Projects non-oil venues (including dynamic page-configured OKX accounts) from the native-spread portfolio into
 * cross-venue hynix peer snapshots (in base units). Historical removed CEX rows left in SQLite accounts without an active
 * connector (not listed in expectedExternalVenues and returning no data) are skipped so they never poison active oil
 * venues. Any expected external venue missing from portfolio.accounts (e.g. expired credentials or unavailable connector)
 * emits an unavailable snapshot with holdings: null so balance fails safe and rebalance fails closed.
 */
export function nativePortfolioHynixPeers(
  portfolio: Pick<NativePortfolioAccountsSnapshot, 'accounts' | 'readEveryMs' | 'timeoutMs'> | null | undefined,
  oilVenues: ReadonlySet<Venue>,
  now: () => number = Date.now,
  expectedExternalVenues: readonly Venue[] = [],
): CrossVenuePeerSnapshot[] {
  const peers: CrossVenuePeerSnapshot[] = [];
  const seen = new Set<Venue>();
  const expectedSet = new Set<Venue>(expectedExternalVenues);
  if (portfolio) {
    const time = now();
    const maxAge = 2 * portfolio.readEveryMs + portfolio.timeoutMs;
    const hynixSet = new Set<string>(HYNIX_SYMBOLS);
    for (const account of portfolio.accounts) {
      if (oilVenues.has(account.venue)) continue;
      // Skip legacy removed CEX rows lingering in SQLite without an active dynamic connector.
      if (
        isCexVenue(account.venue)
        && !expectedSet.has(account.venue)
        && account.positions.data === null
        && account.positions.receivedAt === null
        && (account.positions.error === null || account.positions.error.includes('连接器不支持读取原生持仓'))
      ) continue;
      seen.add(account.venue);
      const { positions } = account;
      let holdings: Record<string, { long: string; short: string }> | null = null;
      if (positions.data !== null) {
        holdings = {
          [HYNIX_ADR]: { long: '0', short: '0' },
          [HYNIX_ORDINARY]: { long: '0', short: '0' },
        };
        for (const row of positions.data) {
          if (!hynixSet.has(row.symbol)) continue;
          const bucket = holdings[row.symbol]!;
          bucket[row.side] = add(bucket[row.side], row.quantity);
        }
      }
      const receivedAt = positions.receivedAt;
      if (receivedAt === null || positions.data === null) {
        peers.push({ venue: account.venue, ok: false, neverRead: receivedAt === null, reason: positions.error ? `持仓尚未读到（${positions.error}）` : '持仓尚未读到', holdings: null });
      } else if (positions.error !== null) {
        peers.push({ venue: account.venue, ok: false, neverRead: false, reason: `持仓最近一次读取失败：${positions.error}`, holdings });
      } else if (time - receivedAt > maxAge) {
        peers.push({ venue: account.venue, ok: false, neverRead: false, reason: '持仓读数已过期', holdings });
      } else {
        peers.push({ venue: account.venue, ok: true, neverRead: false, reason: null, holdings });
      }
    }
  }
  for (const venue of expectedExternalVenues) {
    if (oilVenues.has(venue) || seen.has(venue)) continue;
    seen.add(venue);
    peers.push({ venue, ok: false, neverRead: false, reason: '账户连接不可用或凭据已失效', holdings: null });
  }
  return peers;
}

/** Reads extra cross-venue hynix peers (external venues not managed by oil, including dynamic okx-account.json) from the executor's lightweight native portfolio snapshot. */
export function executorHynixPeers(
  oil: Partial<Pick<OilRuntime, 'config'>>,
  executor: Partial<Pick<Executor, 'nativeConfigured' | 'nativePortfolioAccounts' | 'nativeState' | 'accounts'>>,
  options: (() => number) | { now?: () => number; configuredExternalVenues?: () => readonly Venue[] } = {},
): () => CrossVenuePeerSnapshot[] {
  const now = typeof options === 'function' ? options : (options.now ?? Date.now);
  const configuredExternalVenues = typeof options === 'function' ? undefined : options.configuredExternalVenues;
  const oilVenues = new Set(oil.config?.accounts?.map(account => account.venue) ?? []);
  return () => {
    const expected = new Set<Venue>();
    if (typeof executor.accounts === 'function') {
      for (const account of executor.accounts()) {
        if (!isCexVenue(account.venue) && !oilVenues.has(account.venue)) expected.add(account.venue);
      }
    }
    if (configuredExternalVenues) {
      for (const venue of configuredExternalVenues()) {
        if (!oilVenues.has(venue)) expected.add(venue);
      }
    }
    const nativeOn = typeof executor.nativeConfigured === 'function' && executor.nativeConfigured();
    const portfolio = nativeOn
      ? (typeof executor.nativePortfolioAccounts === 'function'
        ? executor.nativePortfolioAccounts()
        : executor.nativeState?.().portfolio)
      : null;
    if (!portfolio && expected.size === 0) return [];
    return nativePortfolioHynixPeers(portfolio, oilVenues, now, [...expected]);
  };
}

/** The balance alert judged after each hynix positions round (docs/hynix.md 7.4). */
export function hynixBalanceCheck(
  oil: OilRuntime,
  balance: Pick<HynixBalanceRuntime, 'settings'> & Partial<Pick<HynixBalanceRuntime, 'alertEpoch'>>,
  options: Parameters<typeof createBalanceAlerts>[0] & { readPeers?: () => readonly CrossVenuePeerSnapshot[] },
): () => void {
  const { readPeers, ...alertOptions } = options;
  const alerts = createBalanceAlerts(alertOptions);
  let lastEpoch = balance.alertEpoch?.() ?? 0;
  return () => {
    const epoch = balance.alertEpoch?.() ?? 0;
    if (epoch !== lastEpoch) { alerts.reset(); lastEpoch = epoch; }
    const settings = balance.settings();
    if (!settings.alertEnabled) { alerts.reset(); return; }
    alerts.judge(oil.hynix.balanceView(settings, readPeers?.() ?? []), settings);
  };
}

/** The page's hynix reads (docs/hynix.md): the books and premium, the accounts, hynix positions, hynix jobs and the balance. */
export function hynixViews(
  oil: OilRuntime,
  executor: Executor,
  balance: HynixBalanceRuntime,
  { readPeers }: { readPeers?: () => readonly CrossVenuePeerSnapshot[] } = {},
) {
  const peersOf = readPeers ?? executorHynixPeers(oil, executor);
  return {
    market: () => oil.hynix.view(),
    state: () => {
      const settings = balance.settings();
      return {
        accounts: executor.accounts(), positions: oil.hynix.positionsView(), jobs: executor.recentJobs(20, 'hynix'),
        balance: { settings, settingsAvailable: balance.available, settingsError: balance.error, venues: oil.hynix.balanceView(settings, peersOf()) },
      };
    },
    overviewState: () => {
      const settings = balance.settings();
      return {
        jobs: executor.recentJobStatuses(20, 'hynix'),
        balance: { venues: oil.hynix.balanceView(settings, peersOf()) },
      };
    },
    saveBalanceSettings: (body: unknown) => balance.save(body),
  };
}

/** The page's gold-oil reads (docs/goldoil.md): the books and ratios, the accounts, gold-oil positions and gold-oil jobs. */
export function goldoilViews(oil: OilRuntime, executor: Executor) {
  return {
    market: () => oil.goldoil.view(),
    state: () => {
      const held = executor.goldoilHeld();
      // By venue as the positions table is: one execution account per venue, an account no longer configured left out.
      const goldoilHeld = oil.config.accounts.map(account => ({ venue: account.venue, ...(held[accountKey(account)] ?? { long: {}, short: {}, uncertain: { long: [], short: [] } }) }));
      return { accounts: executor.accounts(), positions: oil.goldoil.positionsView(), goldoilHeld, jobs: executor.recentJobs(20, 'goldoil') };
    },
    overviewState: () => ({ jobs: executor.recentJobStatuses(20, 'goldoil') }),
  };
}

/**
 * The market loops: oil and hynix books every 3 s (each round then the spread rules), positions every 15 s; with PnL, its positions every minute
 * and its ledgers every five minutes. Each round's reads carry their own timeout; a failure only marks the view.
 */
export function oilLoops(
  oil: Pick<OilRuntime, 'market' | 'hynix' | 'goldoil'>,
  context: { stopped(): boolean; pause(ms: number): Promise<void> },
  log: (line: string) => void,
  rules?: Pick<OilRulesRuntime, 'tick' | 'notices' | 'noticeSent'>,
  pnl?: Pick<OilPnlRuntime, 'sample' | 'syncLedgers'>,
  hynixCheck?: () => void,
  notifyOnce?: (key: string, text: string) => unknown,
): Promise<void>[] {
  const every = (spacingMs: number, name: string, round: () => Promise<void>) => (async () => {
    while (!context.stopped()) {
      const started = performance.now();
      try { await round(); } catch (error) { log(`${name}失败：${error instanceof Error ? error.message : String(error)}`); }
      if (context.stopped()) break;
      await context.pause(Math.max(MIN_GAP_MS, Math.round(spacingMs - (performance.now() - started))));
    }
  })();
  // The rules judge each round's books as soon as they are read; their own failure is logged apart from the read's. A live
  // rule's preview reads the venue (up to its timeout), so the books keep refreshing meanwhile and the next judging round
  // starts on the books read after this one ends. Both markets' book rounds start a judging round (one at a time), so a
  // hynix rule counts each fresh hynix sample even when the oil read lags; samples already counted are not counted again.
  let judging: Promise<void> | null = null;
  const handed = new Map<string, number>();
  const judge = () => {
    if (rules && !judging) {
      judging = Promise.resolve().then(() => rules.tick(context.stopped))
        .catch(error => log(`原油自动规则判断失败：${error instanceof Error ? error.message : String(error)}`))
        .then(() => { if (notifyOnce) handOver(rules, notifyOnce, log, handed); })
        .finally(() => { judging = null; });
    }
  };
  // On stop the books loops end only after the judging round in flight, so its preview and confirm finish (or fail) before
  // the service closes the executor and the rules store.
  const books = every(MARKET_READ_MS, '原油盘口读取', async () => { await oil.market.refreshQuotes(); judge(); }).then(async () => { await judging; });
  const hynixBooks = every(MARKET_READ_MS, '海力士盘口读取', async () => { await oil.hynix.refreshQuotes(); judge(); }).then(async () => { await judging; });
  // The balance alert is judged on the positions just read; its failure is logged apart and never fails the read.
  const hynixPositions = async () => {
    await oil.hynix.refreshPositions();
    if (!hynixCheck) return;
    try { hynixCheck(); } catch (error) { log(`海力士两腿平衡告警判断失败：${error instanceof Error ? error.message : String(error)}`); }
  };
  // Gold-oil is display only: its rounds start no judging and never wait on one.
  return [books, every(POSITIONS_READ_MS, '原油持仓读取', oil.market.refreshPositions),
    hynixBooks, every(POSITIONS_READ_MS, '海力士持仓读取', hynixPositions),
    every(MARKET_READ_MS, '金油盘口读取', oil.goldoil.refreshQuotes), every(POSITIONS_READ_MS, '金油持仓读取', oil.goldoil.refreshPositions),
    ...(pnl ? [every(PNL_SAMPLE_MS, '原油盈亏采样', () => pnl.sample()), every(LEDGER_SYNC_MS, '原油账单同步', () => pnl.syncLedgers(context.stopped))] : [])];
}
