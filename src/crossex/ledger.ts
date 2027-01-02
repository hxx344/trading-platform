import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { ContractError } from '../contracts.ts';
import { openManagedSqlite, type ManagedSqlite } from '../core/sqlite-base.ts';
import { nyDateYmd } from '../market/nyse-calendar.ts';
import type { TradeRequestResolution } from '../trade-request.ts';
import type { StopFailure, StopTrace } from './stop-trace.ts';
import type { CloseSegment } from './close-progress.ts';
import { isGenericChildOrder, isIncrementalOrder, isMakerMode, makerBatch, MAKER_MODES, type Job, type LegacyVenue, type Observation, type Order, type PairConfig, type RebalanceState, type Receipt, type State } from './types.ts';
import { disarmAdl, reportAdlTransition, settleAdlStatus } from './adl-outcome.ts';
import { koruBalanceKind } from './order-identity.ts';
import { sameOrderContract } from './order-contract.ts';
import { isLegacyExecution, ownedSymbolMap } from './pair.ts';
import type { PairLeverageProgress } from './pair-leverage.ts';
import { markSharedPositions, trackCosts, type PortfolioCost } from './portfolio-cost.ts';
import { applyPortfolioStop, importBudgets, readBudget, syncBudget, type DailyBudgets } from './portfolio-ledger.ts';
import { portfolioErrors } from './portfolio-policy.ts';
import { alertPair, reportTaskTransition, type CrossExNotify } from './task-alerts.ts';

export const makerCloseReview = (text?: string) =>
  !!text && (text.startsWith(MAKER_MODES.maker.cxPrefix) || text.startsWith(MAKER_MODES.rpi.cxPrefix));

export const venues = ['GATE', 'BINANCE', 'OKX'] as const;
export const flat = (): Record<LegacyVenue, string> => ({ GATE: '0', BINANCE: '0', OKX: '0' });
export const digest = (text: string) => createHash('sha256').update(text).digest('hex');

export type FillSample = { first: number; last: number; average: string | null; executedAmount?: string; id?: string; status?: string };

export interface PendingEvidence {
  /** 合并终态不能证明均价与成交额来自同一行。另记提供完整回报的本单受理号。 */
  pendingHedgeTerminal?: NonNullable<Observation['hedgeTerminal']> & { pepeOrderId?: string; strictAmount?: true };
  pendingVetoId?: string;
  pendingRouterOutcome?: Observation['routerOutcome'];
  pendingId: string | null;
  pendingFill: string;
  pendingUpdate: number;
  /** 含缺少累计量的委托推送。旧账本无法分辨来源时按已有最大时间保护。 */
  pendingNonTradeUpdate?: number;
  pendingPartialUnsafe?: boolean;
  /** 按累计量保留金额及回报时间范围。旧字符串无法证明先后，仅禁用部分撤单 1 毫秒特例。 */
  pendingPartialAmounts?: Record<string, string | { amount: string; firstAt: number; lastAt: number }>;
  pendingOrderUpdate?: number;
  pendingOrderFill?: string;
  pendingOrderAvg?: string | null;
  /** 按明确的正累计量核对均价。包含无时标回报，只能否决，不补写最新委托进度。 */
  pendingAverages?: Record<string, string>;
  /** 只保留原行明示的金额，与按均价计算的 pendingPartialAmounts 分开。 */
  // 保留旧账本字段名，读取和写入均按本合约单位。
  pendingPepeAmounts?: Record<string, string | null>;
  pendingProgressProofs?: Record<string, { id: string; average: string; amount: string }>;
  /** 同量回报中其余精度的均价。舍入相容不具传递性，每个精度只保留一个数值。 */
  pendingAverageChecks?: Record<string, string[]>;
  pendingOrderRegressed?: boolean;
  pendingPositive: boolean;
  pendingConflict: boolean;
  /** 只减对冲见到不能从留存量价复算的反证，不能由后续正常回声解除。 */
  pendingCloseVeto?: true;
  /** Only an isolated maker report conflict can carry a completed batch's position evidence. */
  pendingMakerRecheck?: {
    firstGateFillAt?: number;
    positions?: Partial<Record<LegacyVenue, [string, string]>>;
    samples?: [string, FillSample][];
  };
  pendingIdentityConflict?: boolean;
  pendingAliases?: Observation[];
  pendingReads: number;
  pendingTrades: Record<string, Observation>;
  orderEvidence: boolean;
}
export type EvidenceSlot = 'pending' | 'ioc' | 'rebalance';
export const emptyEvidence = (): PendingEvidence => ({
  pendingHedgeTerminal: undefined,
  pendingVetoId: undefined,
  pendingId: null, pendingFill: '0', pendingUpdate: 0, pendingNonTradeUpdate: 0, pendingPartialUnsafe: false,
  pendingPartialAmounts: undefined, pendingPepeAmounts: undefined, pendingProgressProofs: undefined,
  pendingOrderUpdate: 0, pendingOrderFill: '0', pendingOrderAvg: null, pendingAverages: undefined, pendingAverageChecks: undefined,
  pendingOrderRegressed: false, pendingPositive: false, pendingMakerRecheck: undefined, pendingRouterOutcome: undefined,
  pendingConflict: false, pendingCloseVeto: undefined, pendingIdentityConflict: false, pendingAliases: [], pendingReads: 0, pendingTrades: {}, orderEvidence: false,
});
export interface Ledger extends PendingEvidence {
  /** 只用于本批反证。同步拒绝无交易所号，已结成交按逐笔号保留已知量价和时间。 */
  hedgeVeto?: {
    batch: string; refused?: string[];
    /** 历史争议标记。旧版没有保存触发争议的全部原始行。 */
    confirmedConflict?: true;
    /** 新版确认的原号反证。旧 confirmedConflict 未保存触发行，禁止自动推断原因。 */
    hardConflict?: true;
    /** 旧争议等待补读原规格时看到的同号同量同额终态。每个均价都要独立核对。 */
    legacyAverages?: Record<string, string[]>;
    /** 只有本组完整原号回报可复现精确价先到的旧冲突。 */
    legacyWitness?: Record<string, string>;
    /** 完整逐笔仍不能唯一分组成中间进度。缺证不能等同确切反证。 */
    missingProgress?: true;
    /** 已见同号同额的截短回声，结清后仍须精确核对逐笔金额。 */
    strictAmounts?: Record<string, true>;
    /** 本批等价差期间核对 Gate 原号的快照，不作为补单授权。 */
    koruGate?: Order;
    /** 同号终态先报而结算查单省略的累计金额，只作反证。 */
    amounts?: Record<string, string | null>;
    /** 同量回报中比结算价更精确的均价，只用于核对迟到逐笔。 */
    preciseAverages?: Record<string, string>;
    /** 本批内已结清原号的中间进度反证，键为客户号、累计量。 */
    progressAverages?: Record<string, Record<string, string>>;
    progressAmounts?: Record<string, Record<string, string | null>>;
    progressProofs?: Record<string, NonNullable<PendingEvidence['pendingProgressProofs']>>;
    /** 各进度及结清量的其他精度约束，不能改变原单的结算价。 */
    averageChecks?: Record<string, Record<string, string[]>>;
    trades?: Record<string, Record<string, Pick<Observation,
      'filled' | 'at' | 'tradePrice' | 'orderId' | 'tradeId' | 'verifiedTrade'>>>;
  };
  /** 仅在本批残腿核清前有效。拒单原号不构成成交、核零或重试授权。 */
  koruRefusals?: {
    intent: NonNullable<Job['pending']>; at: number; reservation?: Ledger['reservation'];
    id?: string; status?: string; restore?: boolean; disputed?: PendingEvidence;
    /** 仅在正常关闭时写入，重新打开账本时先消费。缺失时不能排除上次进程丢失反证。 */
    cleanShutdown?: true;
    interrupted?: true;
  }[];
  koruHistoryMissing?: true;
  /** 本批有无受理号拒单时保留已结补单的执行表引用和清槽前逐笔。只供核对回声。 */
  koruSettled?: { text: string; id: string; sentAt: number; amount?: string; trades: PendingEvidence['pendingTrades'] }[];
  /** 独立于交易请求和授权。只给同一原号的本地执行记录补充参考价。 */
  hedgeReference?: { text: string; px: string };
  costs?: PortfolioCost;
  sharedSymbols?: string[];
  portfolioStopEpoch?: number;
  portfolio?: { version: number; limits: import('./types.ts').PortfolioLimits; saved: PairConfig[] };
  portfolioAdl?: import('./portfolio-adl.ts').PortfolioAdlJournal;
  /** 批次预留与第一笔原号一起写盘。终态核清前一直保留。 */
  reservation?: { usd: string; margin: string; notionalUsd: number; reservationId?: string };
  // 近期平仓修复的拒绝或核零记录只作反证索引，不构成下单或发起回补的许可。
  closeZeros?: { intent: NonNullable<Job['pending']>; at: number; id?: string; key?: string; reservation?: Ledger['reservation'] }[];
  closeReview?: string;
  adl?: import('./adl.ts').AdlState;
  iocEvidence?: PendingEvidence;
  binding: { uid: string; fingerprint: string } | null;
  bindingVersion: string;
  bindingExecFloor?: number;
  /** 本次降杠杆可能新增的初始保证金，原号核清前不能再分给其他组合。 */
  leverage: (NonNullable<State['pendingLeverage']> & {
    additionalMargin?: string;
    /** 只供复核另一腿，恢复时没有继续派发的授权。 */
    pairProgress?: PairLeverageProgress;
  }) | null;
  notice: string | null;
  owned: Record<LegacyVenue, string>;
  ownedBySymbol?: Record<string, string>;
  activePair?: PairConfig;
  /** 独立于最近的任务，任何非空仓位均沿用原除息归属，禁止被普通部分平仓覆盖。 */
  dividendPosition?: Job['plan'];
  rebalance?: RebalanceState;
  job: Job | null;
  // Persisted from before the first dispatch through BOTH terminal fills and the subsequent position read.
  inBatch: boolean;
  pendingAt: number | null;
}
export function rememberCloseZero(s: Ledger, order?: Order, key?: string) {
  const intent = s.job?.pending;
  if (!s.job?.autoResume?.restoreClose || !intent || intent.tif !== 'FOK' || !koruBalanceKind(intent.text) ||
      !s.pendingAt || (order ? order.text !== intent.text || order.filled !== '0' :
        !s.koruRefusals?.some(r => r.intent.text === intent.text))) return;
  // 同进度至多 40 次只减复查和 3 次回补，显示用的 20 条成交记录不能覆盖全部原号。
  s.closeZeros = [{ intent, at: s.pendingAt, id: order?.id, key, reservation: s.reservation },
    ...(s.closeZeros ?? [])].slice(0, 48);
}

// 旧拒单的反证可在新单派发后才到。先保留在途单的全部证据，待它核清后再交回争议原号。
function applyKoruDispute(s: Ledger, before: Ledger, settled?: Order) {
  const job = s.job, prior = s.koruRefusals;
  if (!s.inBatch || !prior?.length || s.bindingVersion !== before.bindingVersion) delete s.koruSettled;
  // 同 UID 更换凭据不改变已送达交易所的原号归属，包括被另一张在途单遮住的争议。
  if (!job || job.id !== before.job?.id || !s.binding || s.binding.uid !== before.binding?.uid) {
    delete s.koruSettled;
    delete s.koruRefusals;
    delete s.koruHistoryMissing;
    return;
  }
  if (!s.inBatch) delete s.koruHistoryMissing;
  if (!prior) {
    // 新版本也会为未送达交易所的本地检查计次。显式空索引与旧账本的缺失索引分开。
    if (s.inBatch && !before.koruRefusals && !s.koruHistoryMissing && job.autoResume?.tries &&
        job.autoResume.tries !== before.job?.autoResume?.tries && isLegacyExecution(job.plan)) s.koruRefusals = [];
    return;
  }
  // 争议原号只能由原号终态人工结清或整批外部全平交接清除。
  const pending = prior.filter(r => !r.disputed || r.intent.text !== settled?.text);
  const held = pending.find(r => r.disputed);
  if (!s.inBatch && !held) {
    delete s.koruRefusals;
    return;
  }
  s.koruRefusals = pending;
  if (!held) return;
  s.inBatch = true;
  if (job.autoResume?.koruBasis) job.koruPlanBasis = job.autoResume.koruBasis;
  delete job.autoResume;
  job.status = 'review';
  job.nextAt = null;
  job.message = 'KORU 原号 ' + held.intent.text + ' 的迟到推送或读取与拒绝或核零记录冲突，已停发，请人工核对原单及持仓';
  if (held.restore) s.closeReview = held.intent.text;
  // 平仓回补已入账的核零沿用 closeReview，绝不能重复结算。
  if (!(held.restore && held.id) && !job.pending && !job.ioc && !s.rebalance?.pending) {
    job.pending = held.intent;
    s.pendingAt = held.at;
    if (held.reservation) s.reservation = held.reservation;
    Object.assign(s, held.disputed);
    if (held.id) s.pendingId = held.id;
  }
  if (job.pending?.text === held.intent.text) s.pendingConflict = s.orderEvidence = true;
}
export interface Command { requestId: string; operation: string; subject: string; hash: string }
type StoredExecution = Order & { _performanceBinding?: string; _scope?: string; _hedgeConflict?: 1; _koruZero?: Order; _stopReview?: unknown };
function readExecution(payload: string) {
  const parsed = JSON.parse(payload) as StoredExecution;
  const binding = parsed._performanceBinding;
  const scope = parsed._scope ?? 'primary';
  const hedgeConflict = parsed._hedgeConflict === 1;
  delete parsed._stopReview;
  delete parsed._koruZero;
  delete parsed._hedgeConflict;
  delete parsed._scope;
  delete parsed._performanceBinding;
  return { order: parsed as Order, binding, scope, hedgeConflict };
}
export interface ExecutionRecord { rowid: number; jobId: string | null; order: Order; binding?: string; hedgeConflict?: true }
// 只在撤权的同一笔事务中追加统计标记，不改原委托字段、成交或账本进度。
const stopAudits = new WeakMap<Ledger, Array<{ order: Order; audit: string }>>();
export function recordReviewStop(draft: Ledger, at: number, orders: Order[], verified: PendingEvidence['pendingTrades'][],
  segment?: CloseSegment & { rejectedAt?: number }) {
  const veto = draft.hedgeVeto;
  if (!veto || draft.pendingCloseVeto || veto.batch !== draft.job?.genericRepair?.batch ||
      orders.length !== 2 || verified.length !== 2) throw conflict('账户或任务状态已变化，请刷新后重新确认');
  if ((veto.hardConflict && (!veto.confirmedConflict || !segment?.rejectedAt)) ||
      (segment && (!draft.pendingConflict || draft.job?.pending?.text !== segment.text || draft.pendingId !== segment.id ||
        orders[1].text !== segment.text || orders[1].id !== segment.id || draft.pendingAverages?.[segment.size] !== segment.average ||
        draft.pendingPepeAmounts?.[segment.size] !== segment.amount))) throw conflict('账户或任务状态已变化，请刷新后重新确认');
  stopAudits.set(draft, orders.map((order, i) => ({
    order,
    audit: JSON.stringify({
      at, batch: veto.batch, confirmedConflict: veto.confirmedConflict === true, fillTick: order.fillTick,
      rounds: 2, count: Object.keys(verified[i]).length,
      trades: digest(JSON.stringify(Object.entries(verified[i]).sort(([a], [b]) => a.localeCompare(b)))),
      prior: digest(JSON.stringify(veto)), retained: Object.keys(veto.trades?.[order.text] ?? {}).length,
      ...(draft.job?.pending?.text === order.text && {
        ...(segment && { segment: { size: segment.size, amount: segment.amount, average: segment.average, exact: segment.exact,
          source: segment.source, rejectedAt: segment.rejectedAt }, hardConflict: veto.hardConflict === true }),
        pendingConflict: draft.pendingConflict, pendingFill: draft.pendingFill,
        pendingEvidence: digest(JSON.stringify([draft.pendingHedgeTerminal, draft.pendingTrades, draft.pendingAverages,
          draft.pendingAverageChecks, draft.pendingPepeAmounts])),
      }),
    }),
  })));
}
const disputedHedges = new WeakMap<Ledger, Pick<Order, 'text' | 'id'>>();
// 仅人工逐笔复核通过的草稿可以更正同一条核零记录。普通结算仍只能 INSERT。
const koruCorrections = new WeakMap<Ledger, Order>();
export function correctKoruZero(draft: Ledger, zero: Order) {
  koruCorrections.set(draft, zero);
}
export function markDisputedHedge(draft: Ledger, prior: Pick<Order, 'text' | 'id'>) {
  disputedHedges.set(draft, { text: prior.text, id: prior.id });
}
export interface RecentExecutions {
  groups: Map<string, ExecutionRecord[]>;
  truncated: boolean;
  contiguousFrom: number;
}
interface Decision extends Command { at: number; receipt: Receipt | null; rejection: string | null }
export const conflict = (message: string) => new ContractError(409, 'precondition_failed', message);

interface JoblessExecEntry { order: Order; scopeSuffixId?: boolean }
const joblessExecs = new WeakMap<Ledger, JoblessExecEntry[]>();
export function recordJoblessExecution(draft: Ledger, order: Order, opts?: { scopeSuffixId?: boolean }) {
  const list = joblessExecs.get(draft) ?? [];
  list.push({ order, scopeSuffixId: opts?.scopeSuffixId });
  joblessExecs.set(draft, list);
}

type Stmt = ReturnType<DatabaseSync['prepare']>;
interface PreparedStatements {
  selectCmd: Stmt;
  insertCmd: Stmt;
  updateCmdReject: Stmt;
  updateLeverageReceipt: Stmt;
  updateLedger: Stmt;
  insertExec: Stmt;
  maxExecRowid: Stmt;
  pruneCmds: Stmt;
  pruneExecs: Stmt;
}

interface Entry { state: Ledger; revision: number }
interface StoredRoot extends Ledger {
  _portfolio?: { primaryRevision: number; groups: Record<string, Entry>; sequence: number };
  _rebalanceBudgets?: DailyBudgets;
}
type ChangeAll = (groups: Record<string, Ledger>) => void;
// 同绑定各组共用，只有结果未知的人工交接需要等待分页。换绑时旧请求仍归旧代次。
const historyPages = () => ({ pending: new Set<Promise<void>>(), failures: 0 });
/** 所有组合共用一个 sqlite 连接，只有根版本参与跨写者 CAS。 */
export function ledgerStore() {
  return {
    sequence: 0,
    portfolioActive: false,
    budgets: {} as DailyBudgets,
    rows: new Map<string, Entry>(),
    // 同一账户所有近期私有读取的等待句柄。独立于发起读取的组合生命周期，不持久化。
    accountReads: new Map<Promise<void>, { uid: string; bindingVersion: string; koruOnly?: boolean; koruJob?: string }>(),
    historyPages: historyPages(),
    listeners: new Map<string, (entry: Entry) => void>(),
    notify: undefined as CrossExNotify | undefined,
    blocked: new Map<string, () => boolean>(),
    reservations: new Map<string, NonNullable<Ledger['reservation']>>(),
    recent: undefined as undefined | ({ limit: number } & RecentExecutions),
    readRecent: undefined as undefined | ((limit?: number) => RecentExecutions | null),
    open: undefined as undefined | (() => { db: DatabaseSync; stmts: PreparedStatements }),
  };
}
export type LedgerStore = ReturnType<typeof ledgerStore>;

export function openLedger(dir: string, assertWriter: () => void, onBlock?: () => void, now = Date.now,
  notify?: CrossExNotify, store = ledgerStore(), id = 'primary', pair?: PairConfig) {
  assertWriter();
  const dbPath = join(dir, 'crossex-koru.sqlite');
  let revision = 0;
  let state: Ledger = {
    binding: null, bindingVersion: randomUUID(), leverage: null, notice: null, owned: flat(), job: null,
    inBatch: false, pendingAt: null, ...emptyEvidence(),
  };
  let unsaved: PendingEvidence | undefined;
  let unsavedIoc: PendingEvidence | undefined;
  let unsavedRebalance: PendingEvidence | undefined;
  let unsavedCloseReview: string | undefined;
  const unsavedKoru = new Set<string>();
  const blocked = () => !!(unsaved || unsavedIoc || unsavedRebalance || unsavedCloseReview || unsavedKoru.size);
  let closed = false;
  let commits = 0;
  let managedDb: ManagedSqlite | null = null;
  let db: DatabaseSync | null = null;
  let stmts: PreparedStatements | null = null;
  const primary = id === 'primary';
  if (primary) store.notify = notify;
  const marker = (text: string) => join(dir, 'crossex-koru-' + digest(text) + '.hold');
  const closeMarker = () => marker(JSON.stringify(['maker-close', state.bindingVersion, id, state.job?.id]));
  // Only the generated order reference is stored. A missing or partial reference
  // still fences the entire job if the database or the lookup failed.
  function holdCloseReview(text: string = state.job?.plan?.mode === 'rpi' ? MAKER_MODES.rpi.cxPrefix : MAKER_MODES.maker.cxPrefix) {
    if (closed || !state.job || unsavedCloseReview) return;
    const firstBlock = !blocked();
    unsavedCloseReview = text;
    try {
      assertWriter();
      writeFileSync(closeMarker(), text, { flag: 'wx', mode: 0o600, flush: true });
    } catch { /* The runtime stays blocked even if neither write succeeded. */ }
    if (firstBlock) onBlock?.();
  }
  const stopMarker = () => marker(JSON.stringify(['portfolio-stop', state.bindingVersion, id]));
  function holdPortfolioStop() {
    try {
      assertOpen();
      assertWriter();
      writeFileSync(stopMarker(), '', { flag: 'wx', mode: 0o600, flush: true });
    } catch { /* An earlier marker may exist. Runtime remains halted even if both writes fail. */ }
  }
  function clearPortfolioStop() {
    try {
      assertOpen();
      assertWriter();
      unlinkSync(stopMarker());
    } catch { /* A surviving marker stops this group again on restart. */ }
  }
  const adlMarker = () => state.adl?.arm?.idle
    ? marker(JSON.stringify(['adl-stop', state.bindingVersion, state.adl.arm.job, state.adl.arm.since])) : undefined;
  function holdAdlRestart() {
    const path = adlMarker();
    if (!path) return;
    try {
      assertWriter();
      writeFileSync(path, '', { flag: 'wx', mode: 0o600, flush: true });
    } catch { /* The writer stays halted even if both persistence paths fail. */ }
  }

  function assertOpen() {
    if (closed) throw new Error('执行账本已关闭');
  }
  function close() {
    if (closed) return;
    // 拒单索引落盘即默认异常中断。反证和 .hold 都写不进时，不能再依赖一次故障后的写入停发。
    // 使用同一个写者与组合版本检查。旧实例、未结读取、关闭写失败都不签发下次重启的凭据。
    if (state.koruRefusals?.some(r => !r.disputed) && !blocked() && !state.pendingReads &&
        !store.accountReads.size && !store.historyPages.pending.size && store.blocked.get(id) === blocked) {
      try {
        update(s => {
          for (const r of s.koruRefusals!) if (!r.disputed && s.job?.pending?.text !== r.intent.text) r.cleanShutdown = true;
        });
      } catch { /* 保留默认的重启待核。 */ }
    }
    releaseHandle();
  }
  function releaseHandle() {
    if (closed) return;
    closed = true;
    const managed = managedDb;
    const handle = db;
    managedDb = null;
    db = null;
    stmts = null;
    if (store.blocked.get(id) === blocked) {
      store.listeners.delete(id);
      store.blocked.delete(id);
    }
    if (primary) {
      store.recent = undefined;
      if (managed) managed.close();
      else handle?.close();
    }
  }
  function ensureDb(): { db: DatabaseSync; stmts: PreparedStatements } {
    assertOpen();
    if (db && stmts) return { db, stmts };
    if (!primary) {
      const shared = store.open!();
      db = shared.db;
      stmts = shared.stmts;
      return shared;
    }
    const managed = openManagedSqlite(dbPath, {
      busyTimeoutMs: 0,
      synchronous: 'FULL',
      journalSizeLimitBytes: 67_108_864,
      foreignKeys: true,
      tempStore: 'FILE',
    });
    const handle = managed.db;
    try {
      handle.exec(`
        CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS commands (requestId TEXT PRIMARY KEY, operation TEXT, subject TEXT, hash TEXT, at INTEGER, receipt TEXT, rejection TEXT);
        CREATE TABLE IF NOT EXISTS executions (text TEXT PRIMARY KEY, jobId TEXT, payload TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS idx_executions_jobId ON executions(jobId);
        CREATE INDEX IF NOT EXISTS idx_executions_maker_id ON executions(jobId, json_extract(payload,'$.id'))
          WHERE text GLOB 'cx-m-*';
        CREATE INDEX IF NOT EXISTS idx_executions_rpi_id ON executions(jobId, json_extract(payload,'$.id'))
          WHERE text GLOB 'cx-r-*';
        CREATE TRIGGER IF NOT EXISTS portfolio_writer_guard BEFORE UPDATE ON ledger
        WHEN json_type(OLD.payload, '$._portfolio') IS NOT NULL AND
          (json_type(NEW.payload, '$.binding') IS NOT 'null' OR json_type(NEW.payload, '$._portfolio') IS NOT NULL) AND
          json_extract(NEW.payload, '$._portfolio.sequence') IS NOT OLD.revision + 1
        BEGIN SELECT RAISE(ABORT, 'CrossEx portfolio requires an upgraded writer'); END;
      `);
      handle.prepare('INSERT OR IGNORE INTO ledger VALUES(1,0,?)').run(JSON.stringify(state));
      const prepared: PreparedStatements = {
        selectCmd: handle.prepare('SELECT * FROM commands WHERE requestId=?'),
        insertCmd: handle.prepare('INSERT INTO commands VALUES(?,?,?,?,?,?,?)'),
        updateCmdReject: handle.prepare('UPDATE commands SET receipt=NULL, rejection=? WHERE requestId=?'),
        updateLeverageReceipt: handle.prepare("UPDATE commands SET receipt=? WHERE requestId=? AND operation='leverage' AND rejection IS NULL AND receipt IS NOT NULL"),
        updateLedger: handle.prepare('UPDATE ledger SET payload=?, revision=revision+1 WHERE id=1 AND revision=?'),
        insertExec: handle.prepare('INSERT INTO executions VALUES(?,?,?)'),
        maxExecRowid: handle.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM executions'),
        pruneCmds: handle.prepare(`
          DELETE FROM commands WHERE requestId NOT IN (SELECT value FROM json_each(?)) AND requestId IS NOT ? AND rowid NOT IN (
            SELECT rowid FROM commands ORDER BY rowid DESC LIMIT 500
          ) AND rowid NOT IN (
            SELECT MAX(rowid) FROM commands WHERE operation='balance' AND rejection IS NULL
              AND json_extract(receipt, '$.jobId') IN (SELECT value FROM json_each(?))
            GROUP BY json_extract(receipt, '$.jobId')
          )
        `),
        pruneExecs: handle.prepare(`
          DELETE FROM executions WHERE (jobId IS NULL OR (jobId IS NOT ? AND jobId NOT IN
            (SELECT json_extract(j.value, '$.state.job.id') FROM ledger l, json_each(l.payload, '$._portfolio.groups') j
            WHERE json_extract(j.value, '$.state.job.id') IS NOT NULL))) AND rowid NOT IN (
            SELECT rowid FROM executions ORDER BY rowid DESC LIMIT 5000
          )
        `),
      };
      managedDb = managed;
      db = handle;
      stmts = prepared;
      return { db, stmts };
    } catch (error) {
      managed.close();
      managedDb = null;
      db = null;
      stmts = null;
      throw error;
    }
  }
  function decision(requestId: string): Decision | null {
    assertOpen();
    if (!stmts) return null;
    const row = stmts.selectCmd.get(requestId);
    return row ? { ...row, receipt: row.receipt ? JSON.parse(String(row.receipt)) : null } as Decision : null;
  }
  function status(operation: string, requestId: string, subject: string): TradeRequestResolution {
    const record = decision(requestId);
    if (!record || record.subject !== digest(subject) || operation !== record.operation) return { state: 'unknown' };
    if (record.rejection) return { state: 'rejected', code: 'precondition_failed' };
    return {
      state: 'accepted',
      receipt: { acceptedAt: record.at, reference: { kind: 'crossex', id: record.receipt?.jobId ?? requestId } },
      result: { state: 'available', value: record.receipt },
    };
  }
  function replay(cmd: Command): Receipt | null {
    const row = decision(cmd.requestId);
    if (!row) return null;
    if (row.operation !== cmd.operation || row.subject !== cmd.subject || (row.hash !== cmd.hash && row.hash !== 'sealed')) {
      throw new ContractError(409, 'request_reused', '请求编号已被其他操作使用');
    }
    if (row.rejection) throw conflict(row.rejection);
    return row.receipt;
  }
  function stopScope() {
    const { job, bindingVersion, binding, inBatch } = state, batch = job?.genericRepair;
    if (!inBatch || !binding || !job || job.status !== 'review' || !batch || batch.binding !== bindingVersion) return;
    return digest(JSON.stringify([id, binding.uid, bindingVersion, job.id, batch.batch, batch.pair]));
  }

  // 旧库无此附表。读取只使用已打开的连接，不建库、不建表、不持有写锁。
  function latestStopFailure(): StopFailure | undefined {
    const scope = stopScope();
    if (!db || !scope || closed) return;
    try {
      const row = db.prepare('SELECT payload FROM stop_diagnostics WHERE groupKey=? AND scope=?').get(id, scope);
      if (typeof row?.payload === 'string' && row.payload.length <= 512) return JSON.parse(row.payload);
    } catch { /* 诊断不可用不影响读取执行账本 */ }
  }

  // An explicit rejection never touches the active job, account revision or concurrent preview.
  function refuse(cmd: Command, reason: string, at: number, trace?: StopTrace) {
    assertOpen();
    assertWriter();
    const { db: handle, stmts: s } = ensureDb();
    s.insertCmd.run(cmd.requestId, cmd.operation, cmd.subject, cmd.hash, at, null, reason);
    // 先保证拒绝回执落盘。仅在用户主动发起的复核被拒后覆盖本组的上次诊断。
    if (cmd.operation === 'control' && trace?.scope) {
      try {
        if (trace.scope !== stopScope()) return;
        handle.exec('CREATE TABLE IF NOT EXISTS stop_diagnostics (groupKey TEXT PRIMARY KEY, scope TEXT NOT NULL, payload TEXT NOT NULL)');
        handle.prepare('INSERT OR REPLACE INTO stop_diagnostics(groupKey,scope,payload) VALUES(?,?,?)')
          .run(id, trace.scope, JSON.stringify(trace.failure(at)));
      } catch { /* 诊断写入失败不能改写已经拒绝的请求 */ }
    }
  }
  // No state escapes an unsuccessful commit. The revision also fences a replaced writer's stale snapshot.
  function commit(
    change: (draft: Ledger) => void,
    result?: Decision,
    order?: Order,
    decisionChange?: { requestId: string; rejection: string } | { requestId: string; receipt: Receipt },
    changeAll?: ChangeAll,
    forceRevisions = false,
  ) {
    assertOpen();
    const previous = state;
    const draft = structuredClone(state);
    change(draft);
    applyKoruDispute(draft, previous, order);
    if (draft.hedgeReference && draft.hedgeReference.text !== draft.job?.pending?.text) delete draft.hedgeReference;
    if (draft.hedgeVeto) {
      const { batch } = draft.hedgeVeto;
      // 无自动授权时只保留本批首腿结清至本批关账的逐笔反证，不得带到下一次意图。
      const current = draft.hedgeVeto.koruGate ? draft.job?.pendingHedge?.batchId === batch
        : draft.job?.genericRepair ? draft.job.genericRepair.batch === batch
        : draft.inBatch && (!draft.job?.pending || isGenericChildOrder(draft.job.pending.text, batch));
      if (!current || draft.job?.id !== previous.job?.id || draft.bindingVersion !== previous.bindingVersion) delete draft.hedgeVeto;
    }
    if (draft.job?.id !== previous.job?.id || draft.bindingVersion !== previous.bindingVersion) delete draft.closeZeros;
    if (!draft.inBatch && !makerCloseReview(draft.closeReview)) delete draft.closeReview;
    const idleOrders = !draft.job?.pending && !draft.job?.ioc && !draft.rebalance?.pending;
    // 平仓回补仅为本笔买开占额。明确未发或原号核零后仍有只减残腿，不能随 inBatch 重挂预留。
    const clearedRestore = previous.job?.plan?.action === 'close' && previous.job.pending?.text.startsWith('koru-bh-') &&
      previous.owned.GATE === draft.owned.GATE;
    if (idleOrders && (clearedRestore || (!draft.inBatch && !draft.job?.pendingHedge))) {
      delete draft.reservation;
    } else if (store.reservations.has(id) && !(idleOrders && draft.job?.plan?.action === 'close')) {
      draft.reservation = store.reservations.get(id);
    }
    const next = new Map(store.rows);
    next.set(id, { state: draft, revision: revision + 1 });
    if (next.size > 32) throw conflict(portfolioErrors.full);
    const bindingChanged = primary && draft.bindingVersion !== previous.bindingVersion;
    if (bindingChanged && !draft.binding) {
      delete draft.portfolio;
      delete draft.portfolioAdl;
      delete draft.activePair;
    }
    if (changeAll || bindingChanged) {
      const drafts = Object.fromEntries([...next].map(([key, row]) => [key, key === id ? draft : structuredClone(row.state)]));
      changeAll?.(drafts);
      for (const key of next.keys()) {
        if (key !== 'primary' && (!drafts[key] || (bindingChanged && !draft.binding))) {
          if (store.blocked.get(key)?.()) throw conflict('委托证据尚未落盘，暂停变更');
          next.delete(key);
          delete drafts[key];
        }
      }
      for (const [key, other] of Object.entries(drafts)) {
        if (key === id) continue;
        const old = next.get(key)!;
        if (bindingChanged) {
          other.binding = draft.binding;
          other.bindingVersion = draft.bindingVersion;
          if (other.job) delete other.job.autoResume;
          if (other.rebalance) other.rebalance.config.enabled = false;
          disarmAdl(other, '账户连接已变化，请重新核实');
        }
        applyKoruDispute(other, old.state);
        if (forceRevisions || JSON.stringify(old.state) !== JSON.stringify(other)) {
          if (store.blocked.get(key)?.()) throw conflict('委托证据尚未落盘，暂停变更');
          trackCosts(old.state, other);
          if (other.adl) settleAdlStatus(old.state, other, now());
          next.set(key, { state: other, revision: old.revision + 1 });
        }
      }
    }
    trackCosts(previous, draft, order);
    if (draft.adl) settleAdlStatus(previous, draft, now());
    const date = nyDateYmd(now());
    const budgets = Object.fromEntries(Object.entries(store.budgets).filter(([, value]) => value.date === date));
    let positionsChanged = false;
    for (const [key, row] of next) {
      const old = store.rows.get(key);
      if (old === row) continue;
      const before = key === id ? previous : old!.state;
      // Include portfolio-wide pauses and binding changes in the same revocation transaction.
      const job = row.state.job;
      // A later batch may still be settling when a previous zero is disputed.
      // Settling that newer order cannot clear the earlier conflict or restart the job.
      if (job?.id !== before.job?.id) delete row.state.closeReview;
      const prior = row.state.closeReview;
      if (job && makerCloseReview(prior)) {
        delete job.autoResume;
        job.status = 'review';
        job.nextAt = null;
        job.message = prior === MAKER_MODES.maker.cxPrefix || prior === MAKER_MODES.rpi.cxPrefix
          ? '平仓原号核对中断，请人工核对本任务全部挂单及持仓后停止或交接'
          : '平仓原号 ' + prior + ' 的迟到推送与核零记录冲突，请人工核对原单及持仓后停止或交接';
      }
      if (job?.singleCloseRepriceUntil !== undefined &&
          (job.status !== 'running' || job.stopRequested || row.state.bindingVersion !== before.bindingVersion)) {
        delete job.singleCloseRepriceUntil;
      }
      syncBudget(budgets, row.state, date, before);
      if (JSON.stringify(before.owned) !== JSON.stringify(row.state.owned) ||
          JSON.stringify(before.ownedBySymbol) !== JSON.stringify(row.state.ownedBySymbol)) positionsChanged = true;
    }
    if (positionsChanged && (next.size > 1 || draft.sharedSymbols)) {
      // Unchanged peers may have undurable evidence. Only copy their committed
      // state and change the accounting marker, keeping their execution revision.
      const copies = [...next].map(([key, row]) => store.rows.get(key) === row ? structuredClone(row.state) : row.state);
      markSharedPositions(copies);
      let i = 0;
      for (const [key, row] of next) {
        const copy = copies[i++]!;
        if (copy !== row.state && JSON.stringify(copy.sharedSymbols) !== JSON.stringify(row.state.sharedSymbols)) {
          next.set(key, { state: copy, revision: row.revision });
        }
      }
    }
    const extraExecs: { scope: string; binding: string; order: Order; scopeSuffixId?: boolean }[] = [];
    const send = store.notify ?? notify;
    const changes: { scope: string; before: Ledger; after: Ledger }[] = [];
    for (const [key, row] of next) {
      if (store.rows.get(key) === row) continue;
      if (send) changes.push({ scope: key, before: key === id ? previous : store.rows.get(key)!.state, after: row.state });
      for (const item of joblessExecs.get(row.state) ?? []) {
        extraExecs.push({ scope: key, binding: row.state.bindingVersion, order: item.order, scopeSuffixId: item.scopeSuffixId });
      }
    }
    const main = next.get('primary')!;
    // 条件授权仅在本进程有效。所有组对旧版也必须是停发状态，未决原号和进度原样保留。
    const persist = (row: Entry): Entry => {
      const { state } = row, job = state.job;
      if (!job?.plan?.exit && !job?.conditionalExit) return row;
      const pending = (state.inBatch && !state.rebalance?.pending) || job.pending || job.ioc || job.pendingHedge;
      if (job.status === 'completed' && !pending) return row;
      const status = pending || job.status === 'review' ? 'review' : 'stopped';
      const message = job.status === 'running' ? '服务已重启，条件授权已结束，请核清原单后重新预览' : job.message;
      return { ...row, state: { ...state, job: { ...job, message, status, stopRequested: true,
        autoResume: undefined, singleCloseRepriceUntil: undefined, nextAt: null } } };
    };
    const saved: StoredRoot = { ...persist(main).state };
    if (Object.keys(budgets).length) saved._rebalanceBudgets = budgets;
    // Keep the upgraded-writer guard even after the last secondary exits.
    if (next.size > 1 || main.state.portfolio || (store.portfolioActive && main.state.binding)) {
      saved._portfolio = { primaryRevision: main.revision, sequence: store.sequence + 1,
        groups: Object.fromEntries([...next].filter(([key]) => key !== 'primary').map(([key, row]) => [key, persist(row)])) };
    }
    assertWriter();
    const { db: handle, stmts: s } = ensureDb();
    handle.exec('BEGIN IMMEDIATE');
    try {
      if (bindingChanged) {
        const floor = Number((s.maxExecRowid.get() as { m?: number } | undefined)?.m ?? 0);
        main.state.bindingExecFloor = floor;
        saved.bindingExecFloor = floor;
        for (const [key, entry] of next) {
          if (key !== 'primary') entry.state.bindingExecFloor = floor;
        }
      }
      if (s.updateLedger.run(JSON.stringify(saved), store.sequence).changes !== 1) throw conflict('执行账本已由其他实例接手');
      if (result) s.insertCmd.run(
        result.requestId, result.operation, result.subject, result.hash, result.at,
        result.receipt ? JSON.stringify(result.receipt) : null, result.rejection,
      );
      if (decisionChange) {
        const updated = 'receipt' in decisionChange
          ? s.updateLeverageReceipt.run(JSON.stringify(decisionChange.receipt), decisionChange.requestId)
          : s.updateCmdReject.run(decisionChange.rejection, decisionChange.requestId);
        if (updated.changes !== 1) throw conflict('未找到待更新的命令记录');
      }
      if (order) {
        const zero = koruCorrections.get(draft);
        const payload = JSON.stringify({ ...order, _performanceBinding: draft.bindingVersion,
          ...(!primary && { _scope: id }), ...(zero && { _koruZero: zero }) });
        if (!zero) s.insertExec.run(order.text, draft.job!.id, payload);
        else {
          const old = handle.prepare('SELECT payload FROM executions WHERE text=? AND jobId=?').get(order.text, draft.job!.id);
          const original = old && readExecution(String(old.payload));
          if (!original || original.binding !== draft.bindingVersion || original.scope !== id || original.hedgeConflict ||
              JSON.stringify(original.order) !== JSON.stringify(zero) || zero.text !== order.text || zero.id !== order.id ||
              zero.filled !== '0' || !zero.terminal || !order.terminal || order.filled === '0' ||
              handle.prepare('UPDATE executions SET payload=? WHERE text=? AND jobId=? AND payload=?')
                .run(payload, order.text, draft.job!.id, old.payload).changes !== 1) {
            throw conflict('原号核零记录已变化，不能重复结算');
          }
        }
      }
      // 与停止回执、撤权和关闭本批同一事务。禁止覆盖历史争议或已有审计。
      for (const entry of stopAudits.get(draft) ?? []) {
        const { order: original, audit } = entry;
        const stored = handle.prepare(`UPDATE executions SET payload = json_set(payload, '$._stopReview', json(?))
          WHERE text=? AND jobId=? AND json_extract(payload, '$.id')=?
          AND json_extract(payload, '$._performanceBinding')=? AND coalesce(json_extract(payload, '$._scope'), 'primary')=?
          AND json_type(payload, '$._stopReview') IS NULL`)
          .run(audit, original.text, draft.job!.id, original.id, draft.bindingVersion, id);
        if (stored.changes !== 1) throw conflict('账户或任务状态已变化，请刷新后重新确认');
      }
      const dispute = disputedHedges.get(draft);
      if (dispute && draft.job) {
        handle.prepare(`UPDATE executions SET payload = json_set(payload, '$._hedgeConflict', 1)
          WHERE text = ? AND jobId = ? AND json_extract(payload, '$.id') = ?
          AND json_extract(payload, '$._performanceBinding') = ?
          AND coalesce(json_extract(payload, '$._scope'), 'primary') = ?`)
          .run(dispute.text, draft.job.id, dispute.id, draft.bindingVersion, id);
      }
      for (const extra of extraExecs) {
        const storedOrder = extra.scopeSuffixId
          ? { ...extra.order, id: `${extra.order.id}#${extra.scope.slice(0, 16)}` }
          : extra.order;
        s.insertExec.run(storedOrder.text, null, JSON.stringify({
          ...storedOrder,
          _performanceBinding: extra.binding,
          ...(extra.scope !== 'primary' && { _scope: extra.scope }),
        }));
      }
      if ((commits + 1) % 64 === 0) {
        const pendingIds = [...next.values()].flatMap(({ state }) => state.leverage ? [state.leverage.requestId] : []);
        if (decisionChange) pendingIds.push(decisionChange.requestId);
        // 旧库缺原仓依据时，交接仍需核对本任务的受理回执。每个未结组最多额外保留一条。
        const batches = [...next.values()].flatMap(({ state }) => state.inBatch && state.job ? [state.job.id] : []);
        s.pruneCmds.run(JSON.stringify(pendingIds), result?.requestId ?? decisionChange?.requestId ?? null, JSON.stringify(batches));
        s.pruneExecs.run(main.state.job?.id ?? null);
      }
      handle.exec('COMMIT');
      for (const row of next.values()) joblessExecs.delete(row.state);
      store.portfolioActive = !!saved._portfolio;
      if (bindingChanged) store.historyPages = historyPages();
      store.budgets = budgets;
      if (order || dispute || extraExecs.length || bindingChanged || (commits + 1) % 64 === 0) store.recent = undefined;
      store.sequence++;
      for (const key of store.rows.keys()) if (!next.has(key)) store.rows.delete(key);
      for (const [key, entry] of next) {
        if (store.rows.get(key) === entry) continue;
        store.rows.set(key, entry);
        store.listeners.get(key)?.(entry);
      }
      commits++;
    } catch (error) {
      try { if (handle.isTransaction) handle.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
    // updateAll 可能同时改变多组。全部提交并同步内存后，用根通知通道逐组派发，不能套用发起方的组合名。
    if (!send) return;
    const sequence = store.sequence;
    for (const { scope, before, after } of changes) {
      const prefix = scope === 'primary' ? '' : 'cx-' + scope.slice(0, 16) + '-';
      const dispatch: CrossExNotify = (key, text, category) => {
        void Promise.resolve(send(prefix + key, text, category)).catch(() => {});
      };
      try {
        reportTaskTransition(before, after, result?.operation, 'cx-task-' + after.bindingVersion + '-' + sequence, dispatch);
      } catch { /* 通知故障不改变已提交的任务或其他组合的通知。 */ }
      if (after.adl?.incident) {
        try {
          reportAdlTransition(before, after, (key, text, category) =>
            dispatch(key, alertPair(after.activePair) + ' · ' + text, category));
        } catch { /* 同一笔提交的任务与 ADL 独立派发。 */ }
      }
    }
  }
  function update(change: (draft: Ledger) => void, result?: Decision, order?: Order) {
    assertOpen();
    if (blocked()) throw conflict('委托证据尚未落盘，暂停变更');
    // 人工核实既有自己的命令号，也要把原配对请求的待核实回执一起结清。
    const resolved = result?.operation === 'settle-leverage' && result.receipt && state.leverage?.pairProgress
      ? { requestId: state.leverage.requestId, receipt: result.receipt } : undefined;
    commit(change, result, order, resolved);
  }
  function rejectAccepted(requestId: string, rejection: string, change: (draft: Ledger) => void) {
    assertOpen();
    if (blocked()) throw conflict('委托证据尚未落盘，暂停变更');
    commit(change, undefined, undefined, { requestId, rejection });
  }
  // 只有当前待核腿可以推进原号。下一腿意图、回执和账户提示同事务更新。
  function progressLeverage(requestId: string, message: string, next: Ledger['leverage']) {
    assertOpen();
    if (blocked() || state.leverage?.requestId !== requestId || !state.leverage.pairProgress ||
        (next && next.requestId !== requestId)) throw conflict('未找到待更新的命令记录');
    const receipt = { message };
    commit(draft => { draft.leverage = next; draft.notice = message; }, undefined, undefined, { requestId, receipt });
    return receipt;
  }
  // Keep one source of truth in the existing rebalance record, including on upgrades.
  function rebalanceEvidence(): PendingEvidence | undefined {
    if (unsavedRebalance) return unsavedRebalance;
    const p = state.rebalance?.pending;
    if (!p) return;
    return {
      ...p.fillEvidence,
      pendingId: p.orderId, pendingFill: p.filled, pendingUpdate: p.orderUpdateAt ?? 0,
      pendingOrderUpdate: p.orderRowAt ?? 0, pendingOrderFill: p.orderFill ?? '0',
      pendingOrderAvg: p.orderAvg ?? null, pendingOrderRegressed: Boolean(p.orderRegressed),
      pendingPositive: p.positive, pendingConflict: p.conflict, pendingIdentityConflict: p.conflict,
      orderEvidence: !!p.evidenceSeen,
      pendingReads: p.reads, pendingTrades: p.trades ?? {}, pendingAliases: p.aliases,
    };
  }
  function applyRebalanceEvidence(draft: Ledger, next: PendingEvidence) {
    const p = draft.rebalance!.pending!;
    // Start the conflict window on detection. An old history row replayed when
    // refreshing the handoff screen must not restart it on every read.
    if (!p.conflict && next.orderEvidence) p.updatedAt = now();
    else if (p.conflict && next.pendingUpdate > p.updatedAt) p.updatedAt = Math.min(next.pendingUpdate, now());
    p.orderId = next.pendingId;
    p.filled = next.pendingFill;
    p.orderUpdateAt = next.pendingUpdate;
    p.orderRowAt = next.pendingOrderUpdate ?? 0;
    p.orderFill = next.pendingOrderFill ?? '0';
    p.orderAvg = next.pendingOrderAvg ?? null;
    if (next.pendingHedgeTerminal || next.pendingAverages || next.pendingPepeAmounts) {
      const { pendingHedgeTerminal, pendingAverages, pendingAverageChecks, pendingPepeAmounts, pendingProgressProofs } = next;
      p.fillEvidence = { pendingHedgeTerminal, pendingAverages, pendingAverageChecks, pendingPepeAmounts, pendingProgressProofs };
    }
    p.orderRegressed = Boolean(next.pendingOrderRegressed);
    p.positive = next.pendingPositive;
    p.conflict = next.pendingConflict;
    p.evidenceSeen = next.orderEvidence;
    p.reads = next.pendingReads;
    p.trades = next.pendingTrades;
    p.aliases = next.pendingAliases;
  }
  // Never let a failed observation be followed by a successful settlement or handoff.
  // The marker contains no account data. A crash before recovery makes this one intent
  // unverifiable. A crash before dispatch, with no evidence, has no such marker.
  function saveEvidence(next: PendingEvidence, slot: EvidenceSlot = 'pending') {
    const text = slot === 'rebalance' ? state.rebalance!.pending!.intent.text : state.job![slot]!.text;
    try { update(draft => {
      if (slot === 'rebalance') applyRebalanceEvidence(draft, next);
      else if (slot === 'ioc') draft.iocEvidence = next;
      else Object.assign(draft, next);
    }); }
    catch (error) {
      const firstBlock = !blocked();
      if (slot === 'rebalance') unsavedRebalance = next;
      else if (slot === 'ioc') unsavedIoc = next;
      else unsaved = next;
      try {
        assertWriter();
        writeFileSync(marker(text), '', { flag: 'wx', mode: 0o600, flush: true });
      } catch { /* A previous failed write may already have fenced this intent. */ }
      if (firstBlock) onBlock?.();
      throw error;
    }
  }
  function disputeKoruRefusal(text: string, at: number, evidence: PendingEvidence, log?: (s: Ledger) => void) {
    const prior = state.koruRefusals?.find(r => r.intent.text === text);
    if (!prior) return;
    try {
      update(s => {
        s.koruRefusals!.find(r => r.intent.text === text)!.disputed = evidence;
        s.job!.updatedAt = at;
        log?.(s);
      });
    } catch (error) {
      const firstBlock = !blocked();
      unsavedKoru.add(text);
      try {
        assertWriter();
        writeFileSync(marker(text), '', { flag: 'wx', mode: 0o600, flush: true });
      } catch { /* 无法写入时仍阻止运行中实例继续结算。 */ }
      if (firstBlock) onBlock?.();
      throw error;
    }
  }
  function recover(change: (draft: Ledger) => void) {
    const adlStop = adlMarker();
    const closeStop = unsavedCloseReview && closeMarker();
    const texts = [unsaved && state.job?.pending?.text, unsavedIoc && state.job?.ioc?.text,
      unsavedRebalance && state.rebalance?.pending?.intent.text, ...unsavedKoru];
    commit(draft => {
      if (unsaved) Object.assign(draft, unsaved);
      if (unsavedIoc) draft.iocEvidence = unsavedIoc;
      if (unsavedRebalance) applyRebalanceEvidence(draft, unsavedRebalance);
      if (unsavedCloseReview) {
        draft.closeReview = unsavedCloseReview;
        draft.job!.updatedAt = now();
      }
      for (const r of draft.koruRefusals ?? []) {
        if (unsavedKoru.has(r.intent.text)) {
          r.disputed ??= emptyEvidence();
          r.interrupted = true;
          r.disputed.pendingConflict = r.disputed.orderEvidence = true;
          draft.job!.updatedAt = now();
        }
      }
      change(draft);
    });
    for (const text of texts) if (text) {
      try { unlinkSync(marker(text)); } catch { /* Surviving markers fail closed on restart. */ }
    }
    if (adlStop && !state.adl?.arm) {
      try { unlinkSync(adlStop); } catch { /* Only this grant is fenced. */ }
    }
    if (closeStop) {
      try { unlinkSync(closeStop); } catch { /* A surviving marker keeps the job in review. */ }
    }
    unsavedCloseReview = undefined;
    unsavedKoru.clear();
    unsaved = undefined;
    unsavedIoc = undefined;
    unsavedRebalance = undefined;
  }
  function readRecentSnapshot(limit = 10_000): RecentExecutions | null {
    if (closed || !db || !Number.isSafeInteger(limit) || limit <= 0) return null;
    if (store.recent?.limit !== limit) {
      const raw = db.prepare('SELECT rowid, jobId, payload FROM executions ORDER BY rowid DESC LIMIT ?')
        .all(limit + 1) as { rowid: number; jobId: string | null; payload: string }[];
      const slice = raw.slice(0, limit).reverse();
      const groups = new Map<string, ExecutionRecord[]>();
      for (const row of slice) {
        const { scope, order, binding, hedgeConflict } = readExecution(row.payload);
        const entries = groups.get(scope) ?? [];
        entries.push({ rowid: Number(row.rowid), jobId: row.jobId, order, ...(binding !== undefined && { binding }),
          ...(hedgeConflict && { hedgeConflict: true }) });
        groups.set(scope, entries);
      }
      let contiguousFrom = 0;
      if (slice.length > 0) {
        let idx = slice.length - 1;
        while (idx > 0 && Number(slice[idx]!.rowid) === Number(slice[idx - 1]!.rowid) + 1) {
          idx--;
        }
        contiguousFrom = Number(slice[idx]!.rowid);
      }
      store.recent = { limit, groups, truncated: raw.length > limit, contiguousFrom };
    }
    const { groups, truncated, contiguousFrom } = store.recent;
    return { groups, truncated, contiguousFrom };
  }
  if (primary) {
    store.open = ensureDb;
    store.readRecent = readRecentSnapshot;
  }
  store.listeners.set(id, entry => { state = entry.state; revision = entry.revision; });
  store.blocked.set(id, blocked);
  if (!primary || existsSync(dbPath)) {
    try {
      const { db: handle } = ensureDb();
      if (primary) {
        const row = handle.prepare('SELECT revision,payload FROM ledger WHERE id=1').get()!;
        store.sequence = Number(row.revision);
        const root = JSON.parse(String(row.payload)) as StoredRoot;
        const portfolio = root._portfolio;
        store.portfolioActive = !!portfolio;
        store.budgets = root._rebalanceBudgets ?? {};
        delete root._rebalanceBudgets;
        delete root._portfolio;
        revision = portfolio?.primaryRevision ?? store.sequence;
        state = root;
        if (portfolio) {
          if (portfolio.sequence !== store.sequence) throw conflict('执行账本已由其他实例接手');
          if (Object.keys(portfolio.groups).length >= 32) throw conflict(portfolioErrors.full);
          for (const [key, entry] of Object.entries(portfolio.groups)) {
            if (!/^[a-f0-9]{64}$/.test(key) || entry.state.bindingVersion !== root.bindingVersion ||
                entry.state.binding?.uid !== root.binding?.uid || entry.state.binding?.fingerprint !== root.binding?.fingerprint) {
              throw conflict('账户身份已变化');
            }
            store.rows.set(key, entry);
          }
        }
        const states = [root, ...[...store.rows.values()].map(entry => entry.state)];
        const date = nyDateYmd(now());
        for (const group of states) {
          importBudgets(store.budgets, group);
          syncBudget(store.budgets, group, date);
        }
        if (states.length > 1) markSharedPositions(states);
      } else {
        const existing = store.rows.get(id), main = store.rows.get('primary')!.state;
        if (existing) { state = existing.state; revision = existing.revision; }
        else {
          revision = main.portfolioStopEpoch ?? 0;
          state.binding = main.binding; state.bindingVersion = main.bindingVersion; state.bindingExecFloor = main.bindingExecFloor; state.activePair = pair;
          syncBudget(store.budgets, state, nyDateYmd(now()));
        }
      }
      if (primary || store.rows.has(id)) store.rows.set(id, { state, revision });
      for (const { intent, disputed, cleanShutdown } of state.koruRefusals ?? []) {
        // 平衡单先存拒单索引，原调用方再清意图。其间若重启，仍须保留原号交人工。
        if ((!disputed && (cleanShutdown !== true || state.job?.pending?.text === intent.text)) ||
            lstatSync(marker(intent.text), { throwIfNoEntry: false })) unsavedKoru.add(intent.text);
      }
      const consume = (s: Ledger) => { for (const r of s.koruRefusals!) delete r.cleanShutdown; };
      if (unsavedKoru.size) recover(consume);
      else if (state.koruRefusals?.some(r => r.cleanShutdown)) update(consume);
      if (state.job?.plan?.action === 'close' && isMakerMode(state.job.plan.mode)) {
        const path = closeMarker();
        const file = lstatSync(path, { throwIfNoEntry: false });
        if (file) {
          const text = file.isFile() && file.size <= 64 ? readFileSync(path, 'utf8') : '';
          const { tif, cxPrefix } = MAKER_MODES[state.job.plan.mode];
          unsavedCloseReview = makerBatch(text, tif)?.prefix === 'cx' ? text : cxPrefix;
          recover(() => {});
        }
      }
      if (lstatSync(stopMarker(), { throwIfNoEntry: false })) {
        update(draft => applyPortfolioStop(draft, now(), primary));
        clearPortfolioStop();
      }
      const adlStop = adlMarker();
      if (adlStop && lstatSync(adlStop, { throwIfNoEntry: false })) {
        update(draft => {
          const reason = '上次停止保护时账本写入失败，已撤销自动只减，请人工核对';
          disarmAdl(draft, reason);
          draft.adl!.restartNote = reason;
        });
        try { unlinkSync(adlStop); } catch { /* The matching grant is already disarmed. */ }
      }
      for (const slot of ['pending', 'ioc'] as const) {
        const text = state.job?.[slot]?.text;
        if (!text) continue;
        const evidence = slot === 'ioc' ? state.iocEvidence : state;
        let interrupted = false;
        try { lstatSync(marker(text)); interrupted = true; }
        catch (error) { interrupted = (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
        if (interrupted || !evidence || evidence.pendingReads > 0 || !evidence.pendingTrades) {
          update(draft => {
            const e = slot === 'ioc' ? draft.iocEvidence ??= emptyEvidence() : draft;
            if (isMakerMode(draft.job?.plan.mode) && isIncrementalOrder(draft.job?.[slot])
                && (interrupted || !evidence?.pendingTrades)) {
              e.pendingIdentityConflict = true;
            }
            e.pendingTrades ??= {};
            e.pendingReads = 0;
            delete e.pendingMakerRecheck;
            e.pendingConflict = e.orderEvidence = true;
          });
          if (interrupted) {
            try { unlinkSync(marker(text)); } catch { /* ignore */ }
          }
        }
      }
      if (!state.ownedBySymbol) state.ownedBySymbol = ownedSymbolMap(state.owned);
      if (state.rebalance?.pending?.intent?.text) {
        const rebText = state.rebalance.pending.intent.text;
        let interrupted = false;
        try { lstatSync(marker(rebText)); interrupted = true; }
        catch (error) { interrupted = (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
        if (interrupted || state.rebalance.pending.reads > 0) {
          update(draft => {
            if (draft.rebalance?.pending) {
              draft.rebalance.pending.reads = 0;
              draft.rebalance.pending.conflict = true;
              draft.rebalance.pending.updatedAt = now();
            }
          });
          if (interrupted) {
            try { unlinkSync(marker(rebText)); } catch { /* ignore */ }
          }
        }
      }
      if (!state.bindingVersion) update(draft => { draft.bindingVersion = randomUUID(); });
    } catch (error) {
      releaseHandle();
      throw error;
    }
  }
  if (primary && !store.rows.has(id)) store.rows.set(id, { state, revision });
  // 历史一页有许多无关行。按不可变的本地账本快照缓存，提交后重新核对该批。
  let hedgeIndex: { snapshot: Ledger; batch: string; orders: readonly Order[] } | undefined;
  function batchHedges(batch: string): readonly Order[] {
    assertOpen();
    if (!db || !state.job) return [];
    if (hedgeIndex?.snapshot === state && hedgeIndex.batch === batch) return hedgeIndex.orders;
    const rows = db.prepare('SELECT jobId, payload FROM executions WHERE text GLOB ? OR text GLOB ? OR text GLOB ?')
      .all('cx-i-' + batch + '-*', 'cx-h-' + batch + '-*', 'cx-br-' + batch + '-*');
    const orders = rows.flatMap(row => {
      if (row.jobId !== state.job!.id) return [];
      const { order, binding, scope } = readExecution(String(row.payload));
      return binding === state.bindingVersion && scope === id && isGenericChildOrder(order.text, batch) ? [order] : [];
    });
    hedgeIndex = { snapshot: state, batch, orders };
    return orders;
  }
  return {
    batchHedges,
    stopScope, latestStopFailure,
    updateAll(change: ChangeAll, result?: Decision, forceRevisions = false) {
      if (blocked()) throw conflict('委托证据尚未落盘，暂停变更');
      commit(() => {}, result, undefined, undefined, change, forceRevisions);
    },
    rebalanceDaily(pair: PairConfig) { return readBudget(store.budgets, state.binding?.uid, pair, nyDateYmd(now())); },
    get state() { return state; }, get revision() { return revision; },
    accountReads: store.accountReads,
    get historyPages() { return store.historyPages; },
    performanceOrders() {
      assertOpen();
      const owned = ownedSymbolMap(state.owned, state.ownedBySymbol);
      const pending = !!(state.job?.pending || state.job?.ioc || state.rebalance?.pending || state.inBatch || blocked());
      const raw = db?.prepare('SELECT rowid, jobId, payload FROM executions ORDER BY rowid DESC LIMIT 5001').all() ?? [];
      const olderTruncated = raw.length > 5000;
      const parsed = raw.slice(0, 5000).reverse().map(row => {
        const { order, binding } = readExecution(String(row.payload));
        const current = binding === state.bindingVersion || (binding === undefined && Boolean(state.job && row.jobId === state.job.id));
        const kind: 'current' | 'other' | 'unknown' = current ? 'current' : binding ? 'other' : 'unknown';
        return { rowid: Number(row.rowid), order, kind };
      });
      const orders = parsed.filter(r => r.kind === 'current').map(r => r.order);
      const floor = state.bindingExecFloor;
      const firstCurrent = parsed.findIndex(r => r.kind === 'current');
      let gap = false;
      if (firstCurrent === -1) {
        if (floor !== undefined) {
          gap = parsed.some(r => r.rowid > floor && r.kind === 'unknown');
        } else {
          let lastUnknown = -1, lastOther = -1;
          for (let i = 0; i < parsed.length; i++) {
            if (parsed[i]!.kind === 'unknown') lastUnknown = i;
            else if (parsed[i]!.kind === 'other') lastOther = i;
          }
          gap = lastUnknown > lastOther;
        }
      } else {
        const firstRow = parsed[firstCurrent]!;
        const anchoredByStart = firstCurrent === 0 && !olderTruncated && firstRow.rowid === 1;
        const anchoredByFloor = floor !== undefined && firstRow.rowid === floor + 1;
        const anchoredByOther = firstCurrent > 0 && parsed[firstCurrent - 1]!.kind === 'other'
          && firstRow.rowid === parsed[firstCurrent - 1]!.rowid + 1;
        if (!anchoredByStart && !anchoredByFloor && !anchoredByOther) gap = true;
        for (let i = firstCurrent; i < parsed.length; i++) {
          if (i > firstCurrent && parsed[i]!.rowid !== parsed[i - 1]!.rowid + 1) gap = true;
          if (parsed[i]!.kind !== 'current') gap = true;
        }
      }
      return { orders, owned, pending, gap };
    },
    // All settled hedges count, including fills before a restart or upgrade.
    // Order IDs can legitimately be reused on a different contract.
    hasBatchHedgeId(batch: string, report: Order) {
      assertOpen();
      if (!db || !state.job) return true;
      const reused = (order: Order) => order.id === report.id && sameOrderContract(order, report);
      // 回退单在首腿合约只减，不能复用该批首腿已入账的受理号。
      const first = state.job.genericRepair?.first;
      return !!(first && reused(first)) || batchHedges(batch).some(reused);
    },
    // 仅在已按原号确认当前任务、绑定和组合后查询，重复反证不产生新的写入。
    hedgeDisputed(text: string) {
      assertOpen();
      return Boolean(db && state.job && db.prepare(`SELECT 1 FROM executions
        WHERE text=? AND jobId=? AND json_extract(payload, '$._hedgeConflict') = 1`).get(text, state.job.id));
    },
    // 只读核对手动只减交接。旧命令只关联任务，不能据此把分批计划的自动回退认作手动委托。
    settledBalanceTail(requireReceipt: boolean) {
      assertOpen();
      const job = state.job;
      if (!db || !job?.id || db.prepare(`SELECT 1 FROM executions WHERE jobId=? AND json_extract(payload, '$._hedgeConflict') = 1`).get(job.id)) return;
      if (requireReceipt && !db.prepare(`SELECT 1 FROM commands WHERE operation='balance' AND rejection IS NULL
        AND json_extract(receipt, '$.jobId')=?`).get(job.id)) return;
      // 跨过全部核零单找到前一笔实成，不依赖页面最近 20 笔。范围内每笔均须属于原绑定与原组。
      const tail: Order[] = [];
      for (const row of db.prepare('SELECT text, payload FROM executions WHERE jobId=? ORDER BY rowid DESC LIMIT ?')
        .all(job.id, Math.max(job.lastOrders.length, (state.koruRefusals?.length ?? 0) + 2))) {
        const { order, binding, scope } = readExecution(String(row.payload));
        if (row.text !== order.text || binding !== state.bindingVersion || scope !== id) return;
        tail.push(order);
      }
      if (JSON.stringify(tail.slice(0, job.lastOrders.length)) === JSON.stringify(job.lastOrders)) return tail;
    },
    // The executions index retains this job across pruning. Never use the 20-row display tail as a ledger.
    currentMakerExecution(key: 'text' | 'id', value: string): Order | undefined {
      assertOpen();
      if (!db || !state.job) return;
      // Keep the literal predicate in sync with the partial index for each maker mode.
      const scopeFilter = state.job.plan?.mode === 'rpi' ? "text GLOB 'cx-r-*'" : "text GLOB 'cx-m-*'";
      const row = key === 'text'
        ? db.prepare('SELECT payload FROM executions WHERE text=? AND jobId=?').get(value, state.job.id)
        : db.prepare(`SELECT payload FROM executions WHERE jobId=? AND ${scopeFilter}
            AND json_extract(payload,'$.id')=? ORDER BY rowid DESC LIMIT 1`).get(state.job.id, value);
      if (!row) return;
      const { order, binding, scope } = readExecution(String(row.payload));
      if (binding === state.bindingVersion && scope === id) return order;
    },
    currentExecutions(limit: number): Order[] {
      assertOpen();
      if (!db || !state.job) return [];
      return db.prepare('SELECT payload FROM executions WHERE jobId=? ORDER BY rowid LIMIT ?')
        .all(state.job.id, limit).map(row => readExecution(String(row.payload)).order);
    },
    readRecent(limit = 10_000) {
      if (closed) return null;
      return primary ? readRecentSnapshot(limit) : (store.readRecent?.(limit) ?? null);
    },
    recentExecutions(limit: number) {
      assertOpen();
      const snapshot = primary ? readRecentSnapshot(limit) : (store.readRecent?.(limit) ?? null);
      if (!snapshot) return { rows: [], groups: new Map<string, ExecutionRecord[]>(), truncated: false, contiguousFrom: 0 };
      const { groups, truncated, contiguousFrom } = snapshot;
      return { rows: groups.get(id) ?? [], groups, truncated, contiguousFrom };
    },
    get evidence() { return unsaved ?? state; }, get iocEvidence() { return unsavedIoc ?? state.iocEvidence; },
    get rebalanceEvidence() { return rebalanceEvidence(); },
    get blocked() { return blocked(); },
    saveEvidence, disputeKoruRefusal, recover, rejectAccepted, progressLeverage, holdCloseReview, holdAdlRestart, holdPortfolioStop, clearPortfolioStop,
    replay, status, decision, refuse, update, close,
  };
}
export type Book = ReturnType<typeof openLedger>;
