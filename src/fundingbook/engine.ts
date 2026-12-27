// 资金费组合的引擎（docs/fundingbook.md）：回补各条腿的已结算资金费与各标的的小时收盘价，按间隔求解目标仓位、
// 生成路径规划并记入模拟盘。第一期不读任何账户、不向任何交易所发单；行情与历史都经合约价差监控读取，监控没有
// 运行时本模块不采集也不规划。
import { ACCOUNT_ID, DEFAULT_SETTINGS, parseSettings, PRICE_VENUES, record, VENUE_SPECS, venueSpec, type Settings } from './model.ts';
import { accountEquity, accrueFunding, applyPlan, newBook, occupiedAccounts, reconcileAccounts, unrealized, type PaperBook, type PaperPosition } from './paper.ts';
import { balanced, buildPlan, type PlanLeg } from './plan.ts';
import { allocate, accountRisk, InfeasibleBudgetError, solve, type SolveAccount, type SolveInput, type Solution } from './solver.ts';
import { DAY, fundingStats, HOUR, riskAnchor, riskModel, type FundingRecord, type FundingStats, type PricePoint, type RiskModel } from './stats.ts';
import { matchesContract, missingFunding } from './history.ts';
import { settlementSchedule, settlementSlot } from '../vendor/funding-schedule.ts';
import { confirmedListing, perpetualPriceIdentity } from '../vendor/perpetual-price-history.ts';
import { normalizedFunding8h } from '../vendor/perpetual-spreads.ts';
import { markImmutableView } from '../read-view-server.ts';
import type { Coverage, FundingBookStore } from './store.ts';
import type { BookView, LegView, RoundAccount, RoundBase, RoundSummary, RoundView, StateView } from './views.ts';

/** 行情里一个合约的报价：只列本模块用到的字段（合约价差监控的 PerpetualQuote 可以直接传进来）。 */
export interface SourceQuote {
  exchange: string; symbol: string; base: string; quoteCurrency: string;
  bid: number | null; ask: number | null; mark: number | null; last: number | null;
  fundingRate: number | null; fundingIntervalHours: number | null;
  fundingAt?: number; nextFundingAtUpdatedAt?: number;
  comparable?: boolean; delisting?: boolean;
  historyIdentity?: string | null; marketId?: number; multiplier?: number; contractUnit?: string; collateralCurrency?: string;
  nextFundingAt?: number | null; listedAt?: number | null;
}
export interface HistoryRange { from: number; to: number }
/** 合约价差监控给本模块的只读入口。 */
export interface MarketSource {
  running(): boolean;
  quotes(): readonly SourceQuote[];
  contract?(exchange: string, symbol: string): { identity: string; base: string; listedAt: number | null; fundingIntervalHours: number | null } | null;
  /** 已结算资金费，时间在 [from, to] 内；每次结算的原始费率。 */
  funding(exchange: string, symbol: string, range: HistoryRange, signal: AbortSignal, expected?: string, listedAt?: number | null): Promise<FundingRecord[]>;
  /** 小时收盘价，时间是整点（那一小时的结束），在 (from, to] 内；from、to 须为整点。 */
  price(exchange: string, symbol: string, range: HistoryRange, signal: AbortSignal, expected?: string, listedAt?: number | null): Promise<PricePoint[]>;
}
export class FundingBookError extends Error {
  readonly status: number; readonly code: string;
  constructor(status: number, code: string, message: string) { super(message); this.name = 'FundingBookError'; this.status = status; this.code = code; }
}
export interface FundingBookL205OrderCheck {
  readonly accountId: string;
  readonly venue: string;
  readonly symbol: string;
  readonly action: 'open' | 'close';
  readonly notionalUsd: number;
}
export interface FundingBookL205Claim {
  readonly venue: string;
  readonly accountId: string;
  readonly symbol: string;
  readonly kind: 'position' | 'inflight';
  readonly reason: string;
}
export interface FundingBookL205Snapshot {
  readonly enabled: boolean;
  readonly solving: boolean;
  readonly degraded: boolean;
  readonly degradedReason: string | null;
  readonly accounts: readonly { id: string; venue: string }[];
  readonly claims: FundingBookL205Claim[];
}
export interface EngineOptions {
  store: FundingBookStore;
  source: () => MarketSource | null;
  now?: () => number;
  log?: (line: string) => void;
  /** 一次采集最多用多久；测试里调小。 */
  collectBudgetMs?: number;
  /** 可选平台级 L205 发单/调仓前仲裁检查钩子（返回可选配额释放回调）。 */
  checkL205Order?: (orders: readonly FundingBookL205OrderCheck[]) => (() => void) | void;
}
interface LoopContext { stopped(): boolean; pause(ms: number): Promise<void> }

/** 场所的历史资金费接口一次最多查这么长（行情监控的读取器按场所限定，Bitget 走分页可以更长）。 */
const fundingSegment = (venue: string): number => venue === 'bitget' ? 30 * DAY : 4 * DAY;
/** 一次查 7 天的小时线（168 根），低于各所单页上限。 */
const PRICE_SEGMENT = 7 * DAY;
const FUNDING_REFRESH_MS = 10 * 60_000;
const RETRY_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
const COLLECT_BUDGET_MS = 30_000;
/** 一条腿的资金费这么久没有读到新范围就不再用它（这条腿本轮按做不了处理）。 */
export const STALE_FUNDING_MS = 6 * HOUR;
const RETENTION_MS = 100 * DAY;
const ROUND_LIST = 50;
/** 增量刷新每次回看这么久：结算与整点 K 线在历史接口上会晚发布，只从上次读到的时刻往后读会永久漏掉它们。 */
const REFRESH_LOOKBACK_MS = 2 * HOUR;
/** 求解的不交易带：一个标的各腿的调整都小于单边名义金额的这个比例时不动（solver.ts）。 */
const NO_TRADE_BAND = 0.03;
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 160);
const quotePrice = (quote: SourceQuote): number | null => {
  const value = quote.mark ?? (quote.bid !== null && quote.ask !== null ? (quote.bid + quote.ask) / 2 : quote.last);
  return value !== null && Number.isFinite(value) && value > 0 ? value : null;
};
function currentFundingApr(quote: SourceQuote, at: number): number | null {
  const rate = normalizedFunding8h(quote, at);
  return rate === null || !Number.isFinite(rate * 1095) ? null : rate * 1095;
}
const legKey = (venue: string, symbol: string): string => `${venue}:${symbol}`;

type HistoryQuote = SourceQuote & { historyIdentity: string };
type SeriesQuote = Pick<HistoryQuote, 'exchange' | 'symbol' | 'base' | 'historyIdentity' | 'fundingIntervalHours' | 'nextFundingAt' | 'listedAt'>;
interface Target { key: string; kind: 'funding' | 'price'; leg: string; quote: SeriesQuote; since: number; want: number; segment: number }
interface LegInfo { view: LegView; key: string; stats: FundingStats | null; usable: boolean }
type QuoteLookup = (venue: string, base: string, symbol?: string) => HistoryQuote | null;
interface SelectedLeg { id: string; venue: string; base: string; symbol: string; quote: HistoryQuote | null }

/** 旧轮次中的账户身份可作为同次写入账本的旁证。只使用完整、无重复的账户与场所清单。 */
function savedRoundAccounts(round: RoundView | null): RoundAccount[] | null {
  if (!Array.isArray(round?.accounts) || !round.accounts.length) return null;
  const ids = new Set<string>();
  for (const account of round.accounts) {
    if (!account || typeof account.id !== 'string' || !ACCOUNT_ID.test(account.id) || typeof account.venue !== 'string' || !venueSpec(account.venue) || ids.has(account.id)) return null;
    ids.add(account.id);
  }
  return round.accounts;
}

export function createFundingBookEngine(options: EngineOptions) {
  const { store, source } = options, now = options.now ?? Date.now, log = options.log ?? (() => {});
  const budget = options.collectBudgetMs ?? COLLECT_BUDGET_MS;
  const savedSettings = store.settings(), savedBook = store.book();
  let settings = savedSettings.status === 'valid' ? savedSettings.value : structuredClone(DEFAULT_SETTINGS);
  let book: PaperBook | null = savedBook.status === 'valid' ? savedBook.value : null;
  let revision = 0, closed = false, solving = false, nextRoundAt = 0, prunedAt = 0;
  let roundError: string | null = null;
  let collect = { done: 0, total: 0, errors: [] as string[] };
  let legsView: LegView[] = [], risk: RiskModel | null = null;
  let inflight: AbortController | null = null;
  let nextTarget = 0;
  const repairNext = new Set<string>();
  let viewSources: string | null = null;

  const withId = (id: number, detail: unknown): RoundView => ({ ...(detail as RoundView), id });
  const listRounds = (): StateView['rounds'] => store.rounds(ROUND_LIST).map(row => ({ id: row.id, at: row.at, ...(row.summary as RoundSummary) }));
  const latest = store.latestRound();
  let lastRound: RoundView | null = latest ? withId(latest.id, latest.detail) : null;
  const savedAccounts = savedRoundAccounts(lastRound);
  let rounds = listRounds();
  let lastUpdatedAt: number | null = latest?.at ?? null;
  let stateVersion = 0;
  let cachedIdleState: { key: string; value: StateView } | null = null;
  const markUpdated = (at: number): void => {
    lastUpdatedAt = lastUpdatedAt === null ? at : Math.max(lastUpdatedAt, at);
    stateVersion++;
    cachedIdleState = null;
  };

  const recovery: StateView['recovery'] = {
    settings: savedSettings.status === 'invalid' ? savedSettings.reason : savedSettings.status === 'missing' && (latest || savedBook.status !== 'missing') ? '已有模拟盘记录，但缺少参数' : null,
    book: savedBook.status === 'invalid' ? savedBook.reason : savedBook.status === 'missing' && latest ? '已有规划历史，但缺少账本' : null,
  };
  if (!recovery.settings && store.settingsRecoveryPending()) recovery.settings = '重置账本前的参数尚待确认恢复';
  // 每次规划均先补齐本轮账户，再将整份账本与轮次一同写入。目标仓位可能未执行，账户身份一定在账本中。
  if (book && lastRound) {
    if (!savedAccounts) recovery.book = '同轮规划的账户记录无效，无法核对账本';
    else if (savedAccounts.some(account => !Object.hasOwn(book!.accounts, account.id))) recovery.book = '账本缺少同轮规划已记录的账户';
  }
  // 不完整账本的剩余账户仍能证明参数与原场所冲突。确认重置前保留这份证据，仅在读数或规划时停用。
  if (book && !recovery.settings && accountConflict(settings, savedAccounts ?? settings.accounts)) recovery.settings = '与模拟账本的账户或场所不匹配';
  function recoveryError(): string | null {
    const messages: string[] = [];
    if (recovery.settings) messages.push(`参数不可用（${recovery.settings}），请在设置中核对并确认保存恢复参数`);
    if (recovery.book) messages.push(`模拟账本不可用（${recovery.book}），请修复原记录后重启，或在模拟盘中确认重置`);
    return messages.length ? messages.join('。') : null;
  }
  function restorePositionContracts(): void {
    if (!book || recovery.settings || recovery.book) return;
    // 旧账本没有记录开仓身份。只能沿用持仓游标之前已绑定的历史来源，不能从重启后第一条报价认领。
    for (const { id, venue } of settings.accounts) for (const position of Object.values(book.accounts[id]?.positions ?? {})) {
      const saved = store.contract(legKey(venue, position.symbol));
      if (!position.contract && saved && Math.max(saved.since, saved.listedAt ?? 0) <= position.fundingAt) position.contract = { identity: saved.identity, listedAt: saved.listedAt, openedAt: position.fundingAt };
    }
  }
  const initialError = recoveryError();
  if (initialError) log(`fundingbook: ${initialError}`);
  else if (book) {
    restorePositionContracts();
    const initAt = now();
    const pick = currentIndex();
    risk = computeRisk(initAt, pick);
    markUpdated(initAt);
  }

  function heldBases(): string[] {
    return [...new Set(Object.values(book?.accounts ?? {}).flatMap(account => Object.keys(account.positions)))];
  }
  function riskBases(): string[] { return [...new Set([...settings.bases, ...heldBases()])]; }
  function heldRiskError(model: RiskModel | null): string | null {
    const missing = model ? heldBases().filter(base => !model.bases.includes(base)) : [];
    return missing.length ? `模拟持仓 ${missing.join('、')} 的小时收益或共同样本不足，账户风险与所需资金未知。本轮暂停规划，持仓和规划历史可继续查看` : null;
  }

  /** 每个（场所，标的）选一个合约：按场所的计价币顺序取第一个可比、没在下架的。 */
  function index(market: MarketSource): QuoteLookup {
    const wanted = new Set(riskBases());
    const found = new Map<string, HistoryQuote[]>();
    for (const quote of market.quotes()) {
      if (!wanted.has(quote.base) || quote.comparable === false || quote.historyIdentity === null) continue;
      const catalog = market.contract?.(quote.exchange, quote.symbol);
      const identity = quote.historyIdentity ?? perpetualPriceIdentity(quote);
      if (market.contract && (!catalog || catalog.identity !== identity || catalog.base !== quote.base)) continue;
      const confirmed = { ...quote, historyIdentity: identity, listedAt: confirmedListing(catalog ? catalog.listedAt : quote.listedAt, now()) };
      const key = `${quote.exchange}|${quote.base}`, list = found.get(key);
      if (list) list.push(confirmed); else found.set(key, [confirmed]);
    }
    return (venue, base, symbol) => {
      const list = found.get(`${venue}|${base}`), spec = venueSpec(venue);
      if (!list || !spec) return null;
      if (symbol !== undefined) return list.find(item => item.symbol === symbol && spec.quotes.some(currency => currency === item.quoteCurrency)) ?? null;
      for (const currency of spec.quotes) { const quote = list.find(item => item.quoteCurrency === currency && !item.delisting); if (quote) return quote; }
      return null;
    };
  }

  function currentIndex(): QuoteLookup | null {
    const market = source();
    return market?.running() ? index(market) : null;
  }

  function referenceQuote(pick: QuoteLookup | null, base: string): HistoryQuote | null {
    if (pick) for (const venue of PRICE_VENUES) { const quote = pick(venue, base); if (quote) return quote; }
    return null;
  }

  function sameContract(market: MarketSource, quote: SeriesQuote): boolean {
    if (market.contract) return matchesContract(market.contract(quote.exchange, quote.symbol) ?? undefined, quote.historyIdentity, quote.listedAt);
    const live = market.quotes().find(row => row.exchange === quote.exchange && row.symbol === quote.symbol);
    return !!live && live.comparable !== false && live.historyIdentity !== null &&
      matchesContract({ identity: live.historyIdentity ?? perpetualPriceIdentity(live), listedAt: confirmedListing(live.listedAt, now()) }, quote.historyIdentity, quote.listedAt);
  }

  function heldLegs(): Map<string, PaperPosition[]> {
    const held = new Map<string, PaperPosition[]>();
    for (const { id, venue } of settings.accounts) for (const position of Object.values(book?.accounts[id]?.positions ?? {})) {
      const leg = legKey(venue, position.symbol), positions = held.get(leg);
      if (positions) positions.push(position); else held.set(leg, [position]);
    }
    return held;
  }

  function positionMatches(position: PaperPosition, leg: string, identity: string, listedAt?: number | null): boolean {
    if (!position.contract || !matchesContract(position.contract, identity, listedAt) || (listedAt ?? 0) > position.contract.openedAt) return false;
    const saved = store.contract(leg);
    return !saved || (saved.since <= position.fundingAt && matchesContract(saved, identity, listedAt) && matchesContract(position.contract, saved.identity, saved.listedAt));
  }

  function heldQuote(pick: QuoteLookup | null, venue: string, base: string, position: PaperPosition): HistoryQuote | null {
    const quote = pick?.(venue, base, position.symbol);
    return quote && positionMatches(position, legKey(venue, position.symbol), quote.historyIdentity, quote.listedAt) ? quote : null;
  }

  function selectedLegs(pick: QuoteLookup): Map<string, SelectedLeg> {
    const result = new Map<string, SelectedLeg>(), bases = riskBases();
    for (const { id, venue } of settings.accounts) for (const base of bases) {
      const held = book?.accounts[id]?.positions?.[base];
      if (!held && !settings.bases.includes(base)) continue;
      const quote = held ? heldQuote(pick, venue, base, held) : pick(venue, base), symbol = held?.symbol ?? quote?.symbol ?? '';
      result.set(`${id}|${base}`, { id: `${venue}|${base}|${symbol}`, venue, base, symbol, quote });
    }
    return result;
  }

  function historySources(pick: QuoteLookup, selected = selectedLegs(pick)): string {
    const identity = (quote: HistoryQuote | null) => quote && [quote.historyIdentity, quote.listedAt];
    return JSON.stringify([[...selected.values()].map(leg => identity(leg.quote)),
      riskBases().map(base => identity(referenceQuote(pick, base)))]);
  }

  function heldPriceError(pick: QuoteLookup | null): string | null {
    if (!book) return null;
    for (const { id, venue } of settings.accounts) {
      if (!Object.hasOwn(book.accounts, id)) continue;
      for (const [base, position] of Object.entries(book.accounts[id]!.positions)) {
        const quote = heldQuote(pick, venue, base, position);
        if (!quote || quotePrice(quote) === null) return `账户 ${id} 的 ${base} 模拟持仓拿不到价格（${venue} ${position.symbol}），须核对原合约身份和报价，本轮不规划`;
      }
    }
    return null;
  }

  function targets(market: MarketSource, pick: QuoteLookup, at: number): Target[] {
    const list: Target[] = [];
    const held = heldLegs();
    function bind(leg: string, identity: string, base: string, listedAt?: number | null) {
      const positions = held.get(leg);
      if (positions?.some(p => !positionMatches(p, leg, identity, listedAt))) return null;
      const cursor = positions && Math.min(...positions.map(p => p.fundingAt));
      return store.bindContract(leg, identity, at, base, listedAt ?? positions?.find(p => p.contract?.listedAt)?.contract?.listedAt ?? null, cursor);
    }
    const funding = new Set<string>();
    for (const { venue, symbol, base, quote } of selectedLegs(pick).values()) {
      const leg = legKey(venue, symbol), key = `funding:${leg}`;
      if (!symbol || funding.has(key)) continue;
      // 持仓的即时报价消失后，仍可按目录身份采集该合约的已结算历史。
      const catalog = !quote && market.contract?.(venue, symbol);
      const history = quote ?? (catalog && catalog.base === base ? { exchange: venue, symbol, base, historyIdentity: catalog.identity,
        fundingIntervalHours: catalog.fundingIntervalHours, listedAt: catalog.listedAt } : null);
      if (!history) {
        if (catalog) bind(leg, catalog.identity, catalog.base, catalog.listedAt);
        continue;
      }
      const bound = bind(leg, history.historyIdentity, base, history.listedAt);
      if (bound === null) continue;
      funding.add(key);
      const cursor = Math.min(at, ...(held.get(leg) ?? []).map(p => p.fundingAt));
      const since = Math.max(bound, store.legacyFloor(key, cursor));
      const want = Math.min(at - settings.longDays * DAY, cursor);
      list.push({ key, kind: 'funding', leg, quote: { ...history, listedAt: store.contract(leg)!.listedAt }, since, want: Math.max(since, want), segment: fundingSegment(venue) });
    }
    for (const base of riskBases()) {
      const quote = referenceQuote(pick, base);
      if (!quote) {
        const previous = store.priceSource(base);
        if (previous && market.contract) {
          const colon = previous.indexOf(':'), catalog = market.contract(previous.slice(0, colon), previous.slice(colon + 1));
          if (catalog) bind(previous, catalog.identity, catalog.base, catalog.listedAt);
        }
        continue;
      }
      const leg = legKey(quote.exchange, quote.symbol), bound = bind(leg, quote.historyIdentity, base, quote.listedAt);
      if (bound === null) continue;
      const since = Math.ceil(Math.max(bound, store.contract(leg)!.listedAt ?? 0, store.legacyFloor(`price:${base}`, at)) / HOUR) * HOUR;
      store.bindPrice(base, leg, at);
      list.push({ key: `price:${base}:${leg}`, kind: 'price', leg, quote: { ...quote, listedAt: store.contract(leg)!.listedAt }, since, want: Math.max(since, riskAnchor(at, settings.volDays) - HOUR), segment: PRICE_SEGMENT });
    }
    for (const key of repairNext) if (!funding.has(key)) repairNext.delete(key);
    return list;
  }

  /** 查询边界到本轮时刻之间也可能到期，例如在退避中移除持仓标的，或刚过整点还没到十分钟刷新。 */
  function unreadDue(leg: string, quote: SeriesQuote, after: number, at: number, unknown = true): boolean {
    if (at <= after) return false;
    const schedule = settlementSchedule(store.recentFunding(leg, at), quote.fundingIntervalHours, quote.nextFundingAt);
    return schedule ? settlementSlot(at, schedule) > after : unknown;
  }

  /** 这条序列下一段要查的范围与查完后的覆盖范围；不用查时为 null。先接上最新的，再往回补。 */
  function need(target: Target, coverage: Coverage | null, at: number): { range: HistoryRange; next: HistoryRange } | null {
    const end = target.kind === 'price' ? Math.floor(at / HOUR) * HOUR : at;
    if (end <= target.since) return null;
    if (!coverage || coverage.from === null || coverage.to === null || end - coverage.to > target.segment) {
      const range = { from: Math.max(target.since, end - target.segment), to: end };
      return { range, next: range };
    }
    const due = target.kind === 'price' ? end > coverage.to : end - coverage.to >= FUNDING_REFRESH_MS ||
      (end > coverage.to && unreadDue(target.leg, target.quote, coverage.to, end, false));
    if (due) return { range: { from: Math.max(coverage.from, coverage.to - REFRESH_LOOKBACK_MS, end - target.segment), to: end }, next: { from: coverage.from, to: end } };
    if (coverage.from > target.want) {
      const from = Math.max(target.want, coverage.from - target.segment);
      return { range: { from, to: coverage.from }, next: { from, to: coverage.to } };
    }
    return null;
  }

  /** 采集一遍；返回 true 表示没有还能马上读的范围了（都补齐，或失败的在退避里）。 */
  async function collectOnce(market: MarketSource, context: LoopContext): Promise<boolean> {
    const started = now(), rev = revision;
    const list = targets(market, index(market), started);
    const current = () => !context.stopped() && !closed && rev === revision && market.running();
    let pending = true;
    while (pending && current() && now() - started < budget) {
      pending = false;
      const start = nextTarget;
      for (let offset = 0; offset < list.length; offset++) {
        if (!current() || now() - started >= budget) break;
        const i = (start + offset) % list.length, target = list[i]!;
        nextTarget = (i + 1) % list.length;
        const at = now(), coverage = store.coverage(target.key);
        let step = coverage && coverage.retryAt > at ? null : need(target, coverage, at);
        const dueGap = target.kind === 'funding' && coverage ? store.nextGap(target.leg, target.want, at) : undefined;
        if (dueGap && repairNext.has(target.key)) step = null;
        const gap = step ? undefined : dueGap;
        // 按天重读可取到刚过结算整点几毫秒才落下的记录，也避免对单个端点发送零长度请求。
        const day = gap && Math.floor(gap.from / DAY) * DAY;
        const range = step?.range ?? (day !== undefined ? { from: Math.max(target.since, day), to: Math.min(day + DAY - 1, at) } : undefined);
        if (!range) continue;
        if (step && dueGap) repairNext.add(target.key); else repairNext.delete(target.key);
        const { quote, leg } = target;
        if (!sameContract(market, quote)) return false;
        pending = true;
        const controller = new AbortController(), timer = setTimeout(() => controller.abort(new Error('读取超时')), REQUEST_TIMEOUT_MS);
        inflight = controller;
        try {
          const done: Coverage = step ? { ...step.next, error: null, retryAt: 0 } : coverage!;
          if (target.kind === 'funding') {
            const response = await market.funding(quote.exchange, quote.symbol, range, controller.signal, quote.historyIdentity, quote.listedAt);
            if (!current() || !sameContract(market, quote)) return false;
            controller.signal.throwIfAborted();
            if (response.some(row => !Number.isSafeInteger(row.time) || row.time < range.from || row.time > range.to || !Number.isFinite(row.rate))) throw new Error('资金费记录超出查询范围或费率无效');
            const rows = response.filter(row => row.time >= (quote.listedAt ?? 0));
            const stored = store.fundingRange(leg, range.from, range.to);
            const recent = [...new Map([...store.recentFunding(leg, at), ...rows].map(row => [row.time, row])).values()].sort((a, b) => a.time - b.time).slice(-4);
            const neighbors = [...store.recentFunding(leg, range.from - 1), ...store.nextFunding(leg, range.to)];
            const checked = gap ? { from: Math.max(range.from, gap.from), to: Math.min(range.to, gap.to) } : range;
            const holes = missingFunding(checked, rows, stored, recent, quote, at, neighbors);
            store.addFunding(leg, rows, target.key, done, holes, at + RETRY_MS, gap);
          } else {
            const rows = await market.price(quote.exchange, quote.symbol, range, controller.signal, quote.historyIdentity, quote.listedAt);
            if (!current() || !sameContract(market, quote)) return false;
            controller.signal.throwIfAborted();
            if (rows.some(row => row.time % HOUR !== 0 || row.time <= range.from || row.time > range.to || !Number.isFinite(row.close) || row.close <= 0)) throw new Error('小时价超出查询范围或价格无效');
            if (rows.length === 0 && !store.hasPrices(quote.base)) throw new Error('还没有取得这个合约的小时收盘价');
            store.addPrices(quote.base, rows, target.key, done);
          }
        } catch (error) {
          // 停服或参数刚改（在途的读取被主动中止）：不是这条序列的失败，不记退避。
          if (!current() || !sameContract(market, quote)) return false;
          const cause = controller.signal.aborted ? controller.signal.reason : error;
          if (gap) store.deferGap(leg, gap, now() + RETRY_MS);
          else store.setCoverage(target.key, { from: coverage?.from ?? null, to: coverage?.to ?? null, error: errorText(cause), retryAt: now() + RETRY_MS });
        } finally { clearTimeout(timer); if (inflight === controller) inflight = null; }
      }
    }
    if (!current()) return false;
    const at = now();
    let done = 0, waiting = 0;
    const errors: string[] = [];
    for (const target of list) {
      const coverage = store.coverage(target.key);
      const missing = target.kind === 'funding' && store.gapEnd(target.leg, target.want) !== null;
      if (coverage?.error || missing) errors.push(`${target.kind === 'funding' ? '资金费' : '价格'} ${target.quote.exchange} ${target.quote.symbol}：${coverage?.error ?? '历史结算区间待回补'}`);
      const work = need(target, coverage, at);
      if (!work && !missing) done += 1;
      else if (work && (!coverage || coverage.retryAt <= at)) waiting += 1;
    }
    collect = { done, total: list.length, errors: errors.slice(0, 20) };
    markUpdated(at);
    if (at - prunedAt > HOUR) {
      store.prune(at - RETENTION_MS, new Map([...heldLegs()].map(([leg, positions]) => [leg, Math.min(...positions.map(p => p.fundingAt))])));
      prunedAt = at;
    }
    return waiting === 0;
  }

  function priceHistoryMatches(base: string, quote: HistoryQuote): boolean {
    const leg = legKey(quote.exchange, quote.symbol);
    return store.priceSource(base) === leg && historyMatches(store.contract(leg), quote);
  }

  function historyMatches(contract: ReturnType<FundingBookStore['contract']>, quote: HistoryQuote): boolean {
    // 首次补齐上市日也先让采集器核对既有记录是否早于上市，冷启动读取不能抢先使用旧缓存。
    return contract?.identity === quote.historyIdentity && (quote.listedAt == null || contract.listedAt === quote.listedAt);
  }

  function storedSourcesMatch(pick: QuoteLookup): boolean {
    for (const { quote } of selectedLegs(pick).values()) {
      if (quote && !historyMatches(store.contract(legKey(quote.exchange, quote.symbol)), quote)) return false;
    }
    return riskBases().every(base => {
      const quote = referenceQuote(pick, base);
      return quote ? priceHistoryMatches(base, quote) : store.priceSource(base) === undefined;
    });
  }

  function computeRisk(at: number, pick: QuoteLookup | null): RiskModel {
    const sources = pick && historySources(pick);
    if (lastRound && pick && (viewSources === null ? !storedSourcesMatch(pick) : sources !== viewSources)) {
      roundError = '合约身份或参考来源已变化，等待重新采集规划'; nextRoundAt = 0;
    }
    viewSources = sources;
    const after = riskAnchor(at, settings.volDays) - HOUR;
    return riskModel(new Map(riskBases().map(base => {
      const quote = referenceQuote(pick, base);
      return [base, quote && priceHistoryMatches(base, quote) ? store.prices(base, after) : []];
    })), at, settings.volDays);
  }

  /** 每条腿的统计与本轮能不能用。 */
  function computeLegs(selected: ReadonlyMap<string, SelectedLeg>, model: RiskModel, at: number): Map<string, LegInfo> {
    const result = new Map<string, LegInfo>();
    for (const { id, venue, base, symbol, quote } of selected.values()) {
      if (result.has(id)) continue;
      if (!quote) {
        result.set(id, { key: '', stats: null, usable: false, view: { venue, base, symbol, price: null, currentApr: null, shortApr: null, longApr: null, adjustedApr: null, settlements: 0, coverageDays: 0, note: '行情里没有这个合约' } });
        continue;
      }
      const key = legKey(venue, quote.symbol), contract = store.contract(key), matched = historyMatches(contract, quote);
      const coverage = matched ? store.coverage(`funding:${key}`) : null, price = quotePrice(quote), after = at - settings.longDays * DAY;
      const hole = matched ? store.gapEnd(key, after) : null;
      const due = coverage?.to != null && unreadDue(key, quote, coverage.to, at);
      const stats = matched && contract && !due ? fundingStats(store.funding(key, after), coverage?.from ?? null, at, settings, Math.max(hole ?? 0, contract.since)) : null;
      const note = price === null ? '没有价格'
        : !settings.bases.includes(base) ? '已从规划标的中移出'
        : quote.delisting ? '持仓合约正在下架'
        : coverage?.to == null ? (coverage?.error ? `资金费读取失败：${coverage.error}` : '资金费历史还在回补')
        : at - coverage.to > STALE_FUNDING_MS ? `资金费数据已过期${coverage.error ? `：${coverage.error}` : ''}`
        : due ? `到期结算尚未核实${coverage.error ? `：${coverage.error}` : ''}`
        : !stats ? (hole !== null && hole > at - settings.shortDays * DAY ? '短窗口内有待回补的资金费结算' : '资金费历史还没有覆盖短窗口')
        : !model.bases.includes(base) ? '价格样本不足，没进风险模型' : null;
      const currentApr = currentFundingApr(quote, at);
      result.set(id, { key, stats, usable: note === null, view: {
        venue, base, symbol: quote.symbol, price, currentApr, shortApr: stats?.shortApr ?? null, longApr: stats?.longApr ?? null, adjustedApr: stats?.adjustedApr ?? null,
        settlements: stats?.count ?? 0, coverageDays: stats?.coverageDays ?? 0, note,
      } });
    }
    return result;
  }

  function refreshViews(market: MarketSource, pick = index(market)): void {
    const at = now(), model = computeRisk(at, pick);
    risk = model;
    legsView = [...computeLegs(selectedLegs(pick), model, at).values()].map(info => info.view);
    markUpdated(at);
  }

  /** 求解占 CPU：隔几毫秒让出一次事件循环，同进程的其他循环不被卡住。 */
  function yielder(): () => Promise<void> {
    let last = performance.now();
    return async () => {
      if (performance.now() - last < 8) return;
      await new Promise<void>(resolve => setImmediate(resolve));
      last = performance.now();
    };
  }

  async function round(market: MarketSource): Promise<void> {
    const at = now(), rev = revision, current = settings;
    const pick = index(market), selected = selectedLegs(pick), model = computeRisk(at, pick), legs = computeLegs(selected, model, at);
    const inputs = viewSources;
    risk = model; legsView = [...legs.values()].map(info => info.view);
    const missingRisk = heldRiskError(model);
    if (missingRisk) throw new FundingBookError(409, 'unknown_risk', missingRisk);
    const missingPrice = heldPriceError(pick);
    if (missingPrice) throw new FundingBookError(409, 'no_price', missingPrice);
    const accounts = current.accounts, ids = accounts.map(account => account.id);
    const working: PaperBook = structuredClone(book ?? newBook(ids, current.capital, at));
    reconcileAccounts(working, ids);

    // 这里只保留有真实协方差的标的。仍有持仓的已移出标的也参与风险计算，目标为平仓。
    const bases = model.bases;
    const contracts = accounts.map(account => bases.map(base => selected.get(`${account.id}|${base}`)));
    const prices = contracts.map(row => row.map(item => item?.quote ? quotePrice(item.quote) : null));
    for (const [a, account] of accounts.entries()) for (const [base, position] of Object.entries(working.accounts[account.id]!.positions)) {
      const price = prices[a]![bases.indexOf(base)]!;
      const key = legKey(account.venue, position.symbol);
      const coverage = store.coverage(`funding:${key}`), quote = contracts[a]![bases.indexOf(base)]!.quote!;
      if (coverage?.from == null || coverage.to == null || coverage.from > position.fundingAt ||
          store.gapEnd(key, position.fundingAt) !== null || unreadDue(key, quote, Math.max(coverage.to, position.fundingAt), at)) {
        throw new FundingBookError(409, 'funding_gap', `持仓 ${key} 的结算区间待回补${coverage?.error ? `（${coverage.error}）` : ''}，本轮保留原账本`);
      }
      accrueFunding(working.accounts[account.id]!, base, store.funding(key, position.fundingAt), price, at);
    }
    const equity = accounts.map((account, a) => accountEquity(working.accounts[account.id]!, base => prices[a]![bases.indexOf(base)] ?? null) ?? 0);
    const capital = equity.reduce((sum, value) => sum + value, 0);
    if (!(capital > 0)) throw new FundingBookError(409, 'no_capital', '模拟盘的权益已经不为正，重置模拟盘后再规划');

    const cov = model.cov;
    const leg = (a: number, b: number): LegInfo | undefined => legs.get(contracts[a]![b]?.id ?? '');
    const apr = accounts.map((_, a) => bases.map((__, b) => { const info = leg(a, b); return info?.usable && info.stats ? info.stats.adjustedApr : null; }));
    // 当前仓位按每个标的同一个参考价折成名义金额：各场所自己的价格有基差，按各自的价格折，数量配平的两腿名义金额
    // 合计不为零，求解会去「修」它，出单腿订单。目标名义金额也按参考价折回数量，所以各账户的数量合计为零。
    const ref = bases.map((_, b) => { const list = prices.map(row => row[b]).filter((value): value is number => value != null); return list.length ? list.reduce((sum, value) => sum + value, 0) / list.length : null; });
    const held = accounts.map((account, a) => bases.map((base, b) => { const position = working.accounts[account.id]!.positions[base]; return position ? position.qty * ref[b]! : 0; }));
    // 已知风险，但有持仓的腿资金费读不到或过期且标的还在参数里：仓位保持不动，仍占用风险预算。
    const hold = bases.map((base, b) => current.bases.includes(base) && accounts.some((_, a) => held[a]![b] !== 0 && apr[a]![b] === null));
    const solveAccounts: SolveAccount[] = accounts.map(account => ({ id: account.id, mmr: account.mmrPct / 100, maxLeverage: account.maxLeverage, costRate: (account.takerBps + current.slippageBps) / 10_000 }));
    const input: SolveInput = {
      accounts: solveAccounts, cov, apr, current: held, capital, reserve: current.reservePct / 100, sigmas: current.safetySigma,
      horizonDays: current.horizonDays, maxGross: current.maxGrossLeverage, minLeg: current.minLegUsd, hold, band: NO_TRADE_BAND,
      execution: { minOrder: Math.max(5, current.minLegUsd / 5), priceRatios: prices.map(row => row.map((price, b) => price === null ? 1 : price / ref[b]!)) },
    };
    const pause = yielder(), hz = current.horizonDays / 365;
    const solution = await solve(input, pause);
    if (rev !== revision || closed) return;
    const net = (value: Solution): number => value.income - value.cost;

    const planLegs: (PlanLeg | null)[][] = contracts.map((row, a) => row.map((item, b) => {
      const price = prices[a]![b], symbol = item?.symbol;
      return price != null && symbol && ref[b] != null ? { symbol, price, ref: ref[b]! } : null;
    }));
    const afterFees = equity.map((value, a) => value - solution.fees[a]);
    const available = afterFees.reduce((sum, value) => sum + value, 0);
    const required = solution.risk.map(item => item.required);
    let steps = buildPlan({
      accounts: ids, bases, legs: planLegs, current: held, target: solution.w, equity: afterFees, targetEquity: allocate(solution.risk, available), required,
      // 小额门槛已在求解时按标的处理。不能再跳过为满足风险约束而保留的调整。
      minOrder: 0, minTransfer: Math.max(current.minLegUsd, capital * 0.01),
    });
    // 没有订单、每个账户现有的权益也都够它的所需资金时不为了凑比例去划转：浮动盈亏每轮都在账户之间挪动，
    // 照着补就是每轮一次跨所调拨。
    if (!steps.some(step => step.kind === 'order') && accounts.every((_, a) => equity[a] >= required[a])) steps = [];

    // 两种模式均按实际步骤试算，检查每户扣费后权益和每个标的的最终数量。只有自动模拟才写入这份结果。
    const projected = current.paperAuto ? working : structuredClone(working);
    applyPlan(projected, steps, id => solveAccounts[ids.indexOf(id)].costRate, at);
    const targetEquity = ids.map((id, a) => {
      const value = accountEquity(projected.accounts[id], base => prices[a][bases.indexOf(base)] ?? null);
      if (value === null || !(value >= required[a] - 1e-6)) throw new FundingBookError(409, 'risk_limit', `账户 ${id} 模拟成交后资金不足，本轮保留原账本`);
      return value;
    });
    if (Math.abs(targetEquity.reduce((sum, value) => sum + value, 0) - available) > 1e-6 + 16 * Number.EPSILON * capital) {
      throw new FundingBookError(409, 'fee_mismatch', '模拟成交费用与预计费用不符，本轮保留原账本');
    }
    for (const [b, base] of bases.entries()) {
      let net = 0, gross = 0;
      for (const [a, id] of ids.entries()) {
        const actual = (projected.accounts[id].positions[base]?.qty ?? 0) * (ref[b] ?? 0);
        if (!balanced(actual - solution.w[a][b], Math.abs(actual) + Math.abs(held[a][b]))) {
          throw new FundingBookError(409, 'quantity_mismatch', `账户 ${id} 的 ${base} 模拟成交后数量未达目标，本轮保留原账本`);
        }
        net += actual; gross += Math.abs(actual);
      }
      if (!hold[b] && !balanced(net, gross)) throw new FundingBookError(409, 'unbalanced', `${base} 模拟成交后数量未配平，本轮保留原账本`);
    }
    const roundBases: RoundBase[] = [];
    for (const [b, base] of bases.entries()) {
      if (!solution.w.some(row => row[b] !== 0)) continue;
      // 排除一项可能使另一冻结仓失去对冲。没有可行对照时不列该项边际贡献，主规划仍可结息。
      const without = await solve({ ...input, excludeBase: b }, pause).catch(error => {
        if (error instanceof InfeasibleBudgetError) return null;
        throw error;
      });
      if (rev !== revision || closed) return;
      if (!without) continue;
      let notional = 0, income = 0, cost = 0;
      const impacts: RoundBase['impacts'] = [];
      for (const [a, account] of accounts.entries()) {
        const value = solution.w[a]![b]!;
        if (value === 0) continue;
        if (value > 0) notional += value;
        income += -value * (apr[a]![b] ?? 0) * hz;
        cost += Math.abs(value) * solveAccounts[a]!.costRate * 2;
        const row = solution.w[a]!.slice(); row[b] = 0;
        const bare = accountRisk(row, solveAccounts[a]!, cov, current.safetySigma), full = solution.risk[a]!;
        impacts.push({
          account: account.id, sigma: full.sigma, sigmaWithout: bare.sigma,
          distance: full.sigma > 0 ? (targetEquity[a]! - full.mm) / full.sigma : null,
          distanceWithout: bare.sigma > 0 ? (targetEquity[a]! - bare.mm) / bare.sigma : null,
        });
      }
      roundBases.push({ base, notional, income, cost, marginal: net(solution) - net(without), impacts });
    }

    let gross = 0, expected = 0, optimistic = 0, missingPositionStats = false;
    const roundAccounts: RoundAccount[] = accounts.map((account, a) => {
      const item = solution.risk[a]!;
      gross += item.gross;
      const positions = bases.flatMap((base, b) => {
        const value = solution.w[a]![b]!, info = leg(a, b), price = prices[a]![b];
        if (value === 0 || price == null) return [];
        const symbol = info?.view.symbol || working.accounts[account.id]?.positions[base]?.symbol || contracts[a]![b]?.symbol || base;
        const stats = info?.stats ?? null;
        if (stats) {
          expected += -value * stats.adjustedApr;
          optimistic += -value * stats.shortApr;
        } else {
          missingPositionStats = true;
        }
        return [{
          base, symbol, notional: value, qty: value / (ref[b] ?? price), price,
          adjustedApr: stats?.adjustedApr ?? null,
          shortApr: stats?.shortApr ?? null,
          ...(stats ? {} : { statsNote: info?.view.note ?? '缺少短窗口资金费统计，保持原持仓' }),
        }];
      });
      return { id: account.id, venue: account.venue, equityBefore: equity[a]!, equity: targetEquity[a]!, gross: item.gross, sigma: item.sigma, mm: item.mm, required: item.required,
        distance: item.sigma > 0 ? (targetEquity[a]! - item.mm) / item.sigma : null, positions };
    });
    for (const { id, venue } of accounts) for (const position of Object.values(working.accounts[id]!.positions)) {
      const contract = store.contract(legKey(venue, position.symbol))!;
      position.contract = { identity: contract.identity, listedAt: contract.listedAt, openedAt: position.contract?.openedAt ?? position.fundingAt };
    }
    const summary: RoundSummary = {
      capital, gross, stepCount: steps.length,
      expectedApr: missingPositionStats ? null : expected / capital,
      optimisticApr: missingPositionStats ? null : optimistic / capital,
    };
    const detail: RoundView = {
      ...summary, id: 0, at, horizonDays: current.horizonDays, safetySigma: current.safetySigma,
      income: solution.income, cost: solution.cost, required: solution.required, lambda: solution.lambda,
      applied: current.paperAuto, accounts: roundAccounts, bases: roundBases, steps,
    };
    if (!market.running() || inputs !== historySources(index(market))) return;
    let releaseL205Quota: (() => void) | undefined;
    const orderSteps = steps.filter(step => step.kind === 'order');
    if (orderSteps.length > 0 && options.checkL205Order) {
      const venueByAccount = new Map(accounts.map(account => [account.id, account.venue]));
      const checks: FundingBookL205OrderCheck[] = orderSteps.map(step => ({
        accountId: step.account,
        venue: venueByAccount.get(step.account) ?? '',
        symbol: step.symbol ?? step.base ?? '',
        action: step.reduce || step.close ? 'close' : 'open',
        notionalUsd: Math.abs(step.notional),
      }));
      try {
        const releaseFn = options.checkL205Order(checks);
        if (typeof releaseFn === 'function') releaseL205Quota = releaseFn;
      } catch (error) {
        throw new FundingBookError(409, 'l205_conflict', errorText(error));
      }
    }
    try {
      const id = store.commitRound(working, at, summary, detail);
      book = working; lastRound = withId(id, detail); rounds = listRounds();
      viewSources = historySources(index(market)); // 平仓后，下一轮可能无需再采集已移出的标的。
      roundError = null; nextRoundAt = at + current.roundMinutes * 60_000;
      markUpdated(at);
    } finally {
      if (releaseL205Quota) {
        try { releaseL205Quota(); } catch { /* best effort */ }
      }
    }
  }

  function bookView(pick: QuoteLookup | null): BookView | null {
    if (!book) return null;
    const venues = new Map(settings.accounts.map(account => [account.id, account.venue]));
    let equity: number | null = 0, funding = 0, fees = 0, realized = 0;
    const accounts = Object.entries(book.accounts).map(([id, account]) => {
      const venue = venues.get(id);
      let own: number | null = account.cash;
      const positions = Object.entries(account.positions).map(([base, position]) => {
        const quote = venue ? heldQuote(pick, venue, base, position) : null, price = quote ? quotePrice(quote) : null;
        const floating = price === null ? null : unrealized(position, price);
        own = own === null || floating === null ? null : own + floating;
        return { base, symbol: position.symbol, qty: position.qty, entry: position.entry, price, notional: price === null ? null : position.qty * price, unrealized: floating };
      });
      equity = equity === null || own === null ? null : equity + own;
      funding += account.funding; fees += account.fees; realized += account.realized;
      return { id, cash: account.cash, equity: own, funding: account.funding, fees: account.fees, realized: account.realized, positions };
    });
    return { startedAt: book.startedAt, initialCapital: book.initialCapital, equity, funding, fees, realized, accounts };
  }

  function accountConflict(next: Settings, previous: readonly { id: string; venue: string }[]): string | null {
    if (!book) return null;
    const occupied = occupiedAccounts(book, next.accounts.map(account => account.id));
    if (occupied.length) return `账户 ${occupied.join('、')} 在模拟盘里还有资金或持仓，先重置模拟盘再删除`;
    for (const account of next.accounts) {
      const paper = Object.hasOwn(book.accounts, account.id) ? book.accounts[account.id] : null;
      if (!paper || !Object.keys(paper.positions).length) continue;
      const before = previous.find(item => item.id === account.id);
      if (!before) return `规划历史缺少持仓账户 ${account.id} 的原场所，请修复原参数后重启，或先重置模拟盘`;
      if (before.venue !== account.venue) return `账户 ${account.id} 仍有模拟持仓，须沿用原场所。先重置模拟盘才能重新指定`;
    }
    return null;
  }

  const hasHeldPositions = (): boolean => Boolean(
    book && settings.accounts.some(({ id }) => Object.hasOwn(book!.accounts, id) && Object.keys(book!.accounts[id]!.positions).length > 0),
  );

  const views = {
    overviewStatus(): { running: boolean; settings: { enabled: boolean }; roundError: string | null; solving: boolean } {
      if (!settings.enabled) {
        return { running: false, settings: { enabled: false }, roundError: null, solving: false };
      }
      const market = source(), running = market?.running() ?? false;
      const held = hasHeldPositions();
      const pick = !recovery.settings && !recovery.book && running && market && held ? index(market) : null;
      const problem = recoveryError(), unavailable = problem ?? heldRiskError(risk) ?? (held ? heldPriceError(pick) : null) ?? roundError
        ?? (lastRound && store.historyReplanPending() ? '合约身份或参考来源已变化，等待重新采集规划' : null);
      return { running, settings: { enabled: settings.enabled }, roundError: unavailable, solving };
    },
    state(): StateView {
      const market = source(), running = market?.running() ?? false;
      const pick = !recovery.settings && !recovery.book && running && market ? index(market) : null;
      const selected = pick && (risk || lastRound) ? selectedLegs(pick) : null;
      if (market && pick && selected && historySources(pick, selected) !== viewSources) refreshViews(market, pick);
      const problem = recoveryError(), unavailable = problem ?? heldRiskError(risk) ?? heldPriceError(pick) ?? roundError
        ?? (lastRound && store.historyReplanPending() ? '合约身份或参考来源已变化，等待重新采集规划' : null);
      const liveClock = !problem && settings.enabled && running;
      const checkedAt = liveClock ? now() : (lastUpdatedAt ?? (lastUpdatedAt = now()));
      // The historical statistics belong to the last collection. Live columns use the same contract as the current book.
      const byLeg = new Map<string, HistoryQuote | null>();
      if (liveClock && selected) for (const leg of selected.values()) byLeg.set(leg.id, leg.quote);
      const currentLegs = () => legsView.map(leg => {
        const quote = byLeg.get(`${leg.venue}|${leg.base}|${leg.symbol}`);
        const price = quote ? quotePrice(quote) : null;
        const currentApr = quote ? currentFundingApr(quote, checkedAt) : null;
        if (price === leg.price && currentApr === leg.currentApr) return leg;
        return { ...leg, price, currentApr, note: price === null ? leg.note ?? '没有价格'
          : leg.note === '没有价格' ? '报价已恢复，等待重新采集' : leg.note };
      });
      if (!liveClock && !book) {
        const key = `${stateVersion}|${running ? 1 : 0}|${solving ? 1 : 0}|${unavailable ?? ''}|${checkedAt}`;
        if (cachedIdleState && cachedIdleState.key === key) return cachedIdleState.value;
        const value = markImmutableView<StateView>({
          running, settings, venues: VENUE_SPECS, collect, roundError: unavailable, recovery: { ...recovery }, solving,
          lastRoundAt: lastRound?.at ?? null, nextRoundAt: null,
          legs: currentLegs(), risk: risk ? { bases: risk.bases, vol: risk.vol, corr: risk.corr, samples: risk.samples } : null,
          round: unavailable ? null : lastRound, rounds, book: null, checkedAt,
        });
        cachedIdleState = { key, value };
        return value;
      }
      return markImmutableView<StateView>({
        running, settings, venues: VENUE_SPECS, collect, roundError: unavailable, recovery: { ...recovery }, solving,
        lastRoundAt: lastRound?.at ?? null, nextRoundAt: liveClock ? nextRoundAt : null,
        legs: currentLegs(), risk: risk ? { bases: risk.bases, vol: risk.vol, corr: risk.corr, samples: risk.samples } : null,
        round: unavailable ? null : lastRound, rounds, book: recovery.book ? null : bookView(pick), checkedAt,
      });
    },
    settings(body: unknown): StateView {
      const request = record(body);
      if (recovery.settings && !(request?.confirm === true && Object.keys(request).length === 2 && Object.hasOwn(request, 'settings'))) throw new FundingBookError(409, 'confirm_required', '参数不可用，须核对整份参数并确认保存才能恢复');
      const next = parseSettings(recovery.settings ? request!.settings : body);
      const conflict = accountConflict(next, recovery.settings ? savedAccounts ?? [] : settings.accounts);
      if (conflict) throw new FundingBookError(409, 'account_in_use', conflict);
      const at = now();
      store.saveSettings(next, at);
      settings = next; recovery.settings = null; revision += 1; nextRoundAt = 0; roundError = null;
      restorePositionContracts();
      risk = book && !recovery.book ? computeRisk(at, currentIndex()) : null; legsView = [];
      markUpdated(at);
      inflight?.abort(new Error('参数已修改'));
      return views.state();
    },
    /** 立即规划一轮（等这一遍采集结束后）。 */
    plan(): StateView {
      const problem = recoveryError();
      if (problem) throw new FundingBookError(409, 'state_unavailable', problem);
      if (!settings.enabled) throw new FundingBookError(409, 'disabled', '模块还没有启用');
      nextRoundAt = 0;
      markUpdated(now());
      return views.state();
    },
    reset(body: unknown): StateView {
      if (!body || typeof body !== 'object' || (body as { confirm?: unknown }).confirm !== true) throw new FundingBookError(400, 'confirm_required', '重置模拟盘须带上确认');
      const at = now();
      store.resetPaper(!!recovery.settings, at);
      book = null; recovery.book = null; lastRound = null; rounds = []; revision += 1; nextRoundAt = 0; roundError = null;
      inflight?.abort(new Error('模拟盘已重置'));
      markUpdated(at);
      return views.state();
    },
    round(id: number): RoundView {
      const detail = Number.isSafeInteger(id) && id > 0 ? store.round(id) : null;
      if (!detail) throw new FundingBookError(404, 'not_found', '没有这一轮规划');
      return withId(id, detail);
    },
  };

  /** 纯本地同步只读 L205 占用声明（多所多账户活跃持仓与在途求解占用，0 外网请求）。 */
  function l205Claims(): FundingBookL205Snapshot {
    const problem = recoveryError();
    const claims: FundingBookL205Claim[] = [];
    const seen = new Set<string>();
    const pushClaim = (claim: FundingBookL205Claim) => {
      const key = `${claim.venue}|${claim.accountId}|${claim.symbol}|${claim.kind}`;
      if (seen.has(key)) return;
      seen.add(key);
      claims.push(claim);
    };
    for (const account of settings.accounts) {
      const paperAccount = book?.accounts[account.id];
      if (paperAccount) {
        for (const [base, pos] of Object.entries(paperAccount.positions)) {
          if (pos.qty === 0) continue;
          pushClaim({
            venue: account.venue,
            accountId: account.id,
            symbol: pos.symbol || base,
            kind: 'position',
            reason: `资金费组合账户 ${account.id} 持有 ${pos.symbol || base} 活跃仓位（qty=${pos.qty}）`,
          });
        }
      }
      if (solving && settings.enabled) {
        for (const base of riskBases()) {
          pushClaim({
            venue: account.venue,
            accountId: account.id,
            symbol: base,
            kind: 'inflight',
            reason: `资金费组合正在求解/执行 ${account.id} 的 ${base} 调仓`,
          });
        }
      }
    }
    return {
      enabled: settings.enabled,
      solving,
      degraded: problem !== null,
      degradedReason: problem,
      accounts: settings.accounts.map(account => ({ id: account.id, venue: account.venue })),
      claims,
    };
  }

  return {
    views,
    l205Claims,
    /** 停服：中止在途的读取，循环在下一个检查点退出。 */
    quiesce(): void { closed = true; inflight?.abort(new Error('服务正在停止')); },
    async loop(context: LoopContext): Promise<void> {
      while (!context.stopped() && !closed) {
        const market = source();
        if (recovery.settings || recovery.book || !settings.enabled || !market?.running()) { await context.pause(3_000); continue; }
        let settled = false;
        try { settled = await collectOnce(market, context); refreshViews(market); }
        catch (error) { log(`fundingbook: 采集出错：${errorText(error)}`); }
        if (settled && !context.stopped() && !closed && now() >= nextRoundAt) {
          solving = true;
          try { await round(market); }
          catch (error) {
            const errAt = now();
            roundError = errorText(error); nextRoundAt = errAt + 60_000;
            markUpdated(errAt);
            if (!(error instanceof FundingBookError)) log(`fundingbook: 规划出错：${roundError}`);
          } finally { solving = false; }
        }
        await context.pause(settled ? 15_000 : 1_000);
      }
    },
  };
}
export type FundingBookEngine = ReturnType<typeof createFundingBookEngine>;
export { DEFAULT_SETTINGS };
