// 资金费组合的真实持仓对照（docs/fundingbook.md 第 12 节）：把资产账本的只读持仓快照（src/asset/positions-service.ts）
// 与本模块的规划目标、模拟盘并列。只做对照，不进求解器，不改规划与模拟盘；不发任何读取之外的请求。
// 真实账户只读快照与模拟数据分在不同字段（real / plan / paper），各带来源与模式。
// 资产持仓接口没有的权益、可用保证金、维持保证金与合约规格一律为 null（未知），不推算、不填零。
import type { HubPositions, Position, PositionsStatus } from '../asset/positions-types.ts';
import type { StateView } from './views.ts';

/**
 * 与 positions-service 的 STALE_AFTER 相同：按快照的数据时刻判断，不按轮询周期（L049）。服务已把超时的 live 标成 stale，
 * 这里按本次应答时刻再判一次，避免排队后才读到的快照被当成新鲜。
 */
export const HOLDINGS_STALE_MS = 90_000;
export const UNKNOWN_FIELDS = ['equity', 'availableMargin', 'maintenanceMargin', 'contractSpec'] as const;

export type Completeness = 'complete' | 'partial' | 'stale' | 'failed' | 'loading' | 'unconfigured';
export interface RealScopeView { id: string; label: string; status: PositionsStatus; fetchedAt: string | null; stale: boolean }
export interface RealAccountView {
  /** 场所:账户；同一场所的不同账户各占一项，任何一层都不合并。 */
  key: string;
  exchange: string; exchangeName: string; accountId: string; accountName: string;
  /** 对应的资金费组合场所；不对应时为 null。 */
  venue: string | null;
  completeness: Completeness;
  /** 可读范围中最早与最晚的数据时刻；没有可读范围时为 null。 */
  oldestAt: string | null; newestAt: string | null;
  scopes: RealScopeView[];
  equity: null; availableMargin: null; maintenanceMargin: null;
}
export interface RealPositionView {
  accountKey: string; accountName: string; exchange: string; scope: string;
  symbol: string; instrumentId: string; side: Position['side'];
  /** 来源原样的数量与单位（字符串保留精度）。 */
  quantity: string; quantityUnit: string; contractSize: string | null;
  /** 能确定对齐到的标的；对不上时为 null。 */
  base: string | null;
  /** 折成基础币的带符号数量；对不上或乘数未知时为 null。 */
  baseQty: number | null;
  /** 对不上的原因；对齐成功时为 null。 */
  reason: string | null;
  fetchedAt: string | null;
}
export interface RealCell {
  accountKey: string; accountName: string; completeness: Completeness; oldestAt: string | null;
  /** 带符号的基础币数量；只有读取完整且没有对不上的同名持仓时才有数，否则为 null（未知，不是空仓）。 */
  qty: number | null;
  reason: string | null;
  positions: RealPositionView[];
}
export interface PlanCell { account: string; qty: number | null }
/**
 * 差额的账户配对方式。第一版只有按场所推定：这一场所恰好只有一个真实账户和一个规划账户时把两者对上，
 * 没有显式绑定，真实账户里也可能有别的策略的仓位。
 */
export type PairingBasis = 'inferred';
export interface HoldingRow {
  venue: string; base: string;
  real: RealCell[];
  /** 这一场所整体读不到真实持仓的原因。 */
  realNote: string | null;
  /** 规划目标（模拟）：本轮各规划账户的目标数量；本轮规划不含这个标的时为 null。 */
  targets: PlanCell[];
  targetNote: string | null;
  /** 模拟盘（模拟）：各规划账户当前的模拟持仓数量。 */
  paper: PlanCell[];
  /** 仅当这一场所恰有一个真实账户与一个规划账户时按场所对齐；差额 = 目标 − 真实，任一未知时为 null。 */
  pairing: { basis: PairingBasis; realAccount: string; planAccount: string; real: number | null; target: number | null; diff: number | null } | null;
  pairingNote: string | null;
}
export interface HoldingsView {
  schemaVersion: 1;
  checkedAt: number;
  real: {
    source: 'asset-positions'; mode: 'live-readonly';
    available: boolean; error: string | null; generatedAt: string | null; staleAfterMs: number;
    accounts: RealAccountView[];
  };
  plan: { source: 'fundingbook-round'; mode: 'simulated'; roundId: number | null; at: number | null; note: string | null };
  paper: { source: 'fundingbook-paper'; mode: 'simulated'; startedAt: number | null };
  unknownFields: typeof UNKNOWN_FIELDS;
  rows: HoldingRow[];
  /** 已读取的三个交易所里对不上合约类型、标的或单位的真实持仓，逐条保留。 */
  unmatched: RealPositionView[];
}

/** 资金费组合场所与资产持仓来源的对应：只认 USDT 本位永续、数量单位能确定折成基础币的范围。 */
const VENUE_SOURCES: Record<string, { exchange: string; scopes: readonly string[] }> = {
  binance: { exchange: 'binance', scopes: ['um', 'pm-um'] },
  bybit: { exchange: 'bybit', scopes: ['linear-usdt'] },
  okx: { exchange: 'okx', scopes: ['SWAP'] },
};
/**
 * 对照只读这几个交易所：其它来源（Aster、Variational、Lighter RH、Hyperliquid）不对应任何场所，
 * 读它们只会多驱动刷新（Variational 每次起 Python 进程，Lighter RH 与别的模块共用每分钟限额）。
 */
export const HOLDINGS_EXCHANGES = ['binance', 'bybit', 'okx'] as const;
export type HoldingsExchange = typeof HOLDINGS_EXCHANGES[number];
const EXCHANGE_VENUE = new Map(Object.entries(VENUE_SOURCES).map(([venue, item]) => [item.exchange, venue]));
const symbolFor = (exchange: string, base: string) => exchange === 'okx' ? `${base}-USDT-SWAP` : `${base}USDT`;
const DECIMAL = /^\d+(\.\d+)?$/;

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const MAX_FUTURE_SKEW_MS = 5_000;

/** 合约代码以某个标的开头、后面紧跟计价币时，仅用来提示「有对不上的同名持仓」，不用于对齐。 */
function baseHint(symbol: string, bases: readonly string[]): string | null {
  const upper = symbol.toUpperCase();
  return bases.find(base => new RegExp(`^${escapeRegex(base.toUpperCase())}[-_]?(USDT|USDC|USD)(?![A-Z0-9])`).test(upper)) ?? null;
}

function match(exchange: string, scope: string, position: Position, bases: readonly string[]): { base: string | null; baseQty: number | null; reason: string | null } {
  const venue = EXCHANGE_VENUE.get(exchange)!;
  const hint = baseHint(position.symbol, bases) ?? baseHint(position.instrumentId, bases);
  if (!VENUE_SOURCES[venue]!.scopes.includes(scope)) return { base: hint, baseQty: null, reason: '不是资金费组合使用的 USDT 永续' };
  const base = bases.find(item => position.symbol === symbolFor(exchange, item) || position.instrumentId === symbolFor(exchange, item));
  if (!base) return { base: hint, baseQty: null, reason: '合约代码对不上资金费组合的标的' };
  if (!DECIMAL.test(position.quantity)) return { base, baseQty: null, reason: '数量无法解析' };
  let amount: number;
  if (exchange === 'okx') {
    if (position.quantityUnit !== `张（${base}/张）` || position.contractSize === null || !DECIMAL.test(position.contractSize) || Number(position.contractSize) <= 0) {
      return { base, baseQty: null, reason: '合约乘数未知' };
    }
    amount = Number(position.quantity) * Number(position.contractSize);
  } else {
    if (position.quantityUnit !== base) return { base, baseQty: null, reason: '数量单位不是基础币，乘数未知' };
    amount = Number(position.quantity);
  }
  return { base, baseQty: position.side === 'short' ? -amount : amount, reason: null };
}

function completeness(scopes: RealScopeView[]): Completeness {
  const relevant = scopes.filter(scope => scope.status !== 'unsupported' && scope.status !== 'unconfigured');
  if (!relevant.length) return 'complete';
  const failed = relevant.filter(scope => scope.status === 'error').length;
  if (failed === relevant.length) return 'failed';
  if (failed) return 'partial';
  if (relevant.some(scope => scope.stale)) return 'stale';
  if (relevant.some(scope => scope.status !== 'live')) return 'loading';
  return 'complete';
}
const UNKNOWN_REASON: Record<Exclude<Completeness, 'complete'>, string> = {
  failed: '读取失败，持仓未知', partial: '部分范围读取失败，持仓不完整', stale: '快照已过期，持仓未知', loading: '正在读取，持仓未知', unconfigured: '未连接',
};

/** `failedExchanges`：按交易所分别读取时整次读取抛错的交易所，它们的真实持仓为未知。 */
export type RealSnapshot = { data: HubPositions; failedExchanges?: readonly string[] } | { error: string };

/** 纯函数：不改 state 与 snapshot，只读它们。 */
export function compareHoldings(state: StateView, snapshot: RealSnapshot, now: number): HoldingsView {
  const bases = state.settings.bases;
  const accounts: RealAccountView[] = [];
  const positions: RealPositionView[] = [];
  if ('data' in snapshot) {
    for (const exchange of snapshot.data.exchanges) {
      if (!(HOLDINGS_EXCHANGES as readonly string[]).includes(exchange.id)) continue;
      for (const account of exchange.accounts) {
        const key = `${exchange.id}:${account.id}`;
        const scopes = account.scopes.map((scope): RealScopeView => {
          const at = scope.fetchedAt ? Date.parse(scope.fetchedAt) : NaN;
          const readable = scope.status === 'live' || scope.status === 'stale';
          return { id: scope.id, label: scope.label, status: scope.status, fetchedAt: scope.fetchedAt,
            stale: scope.status === 'stale' || (readable && (!Number.isFinite(at) || at > now + MAX_FUTURE_SKEW_MS || now - at >= HOLDINGS_STALE_MS)) };
        });
        const times = scopes.filter(scope => (scope.status === 'live' || scope.status === 'stale') && scope.fetchedAt).map(scope => scope.fetchedAt!).sort();
        accounts.push({ key, exchange: exchange.id, exchangeName: exchange.name, accountId: account.id, accountName: account.name,
          venue: EXCHANGE_VENUE.get(exchange.id) ?? null, completeness: account.configured ? completeness(scopes) : 'unconfigured',
          oldestAt: times[0] ?? null, newestAt: times.at(-1) ?? null, scopes, equity: null, availableMargin: null, maintenanceMargin: null });
        if (!account.configured) continue;
        for (const scope of account.scopes) {
          for (const position of scope.positions) {
            positions.push({ accountKey: key, accountName: account.name, exchange: exchange.id, scope: scope.id, symbol: position.symbol, instrumentId: position.instrumentId,
              side: position.side, quantity: position.quantity, quantityUnit: position.quantityUnit, contractSize: position.contractSize,
              ...match(exchange.id, scope.id, position, bases), fetchedAt: scope.fetchedAt });
          }
        }
      }
    }
  }
  const round = state.round, book = state.book;
  const failedExchanges = new Set('data' in snapshot ? snapshot.failedExchanges ?? [] : []);
  // 本轮各账户只记非零目标，所以「目标 0」要靠这个标的进了风险模型、且这一场所有可用的腿来证明。
  const modelBases = new Set(state.risk?.bases ?? []);
  const planned = (venue: string, base: string) => modelBases.has(base) && state.legs.some(leg => leg.venue === venue && leg.base === base && leg.note === null);
  const venues = [...new Set(state.settings.accounts.map(account => account.venue))];
  const rows: HoldingRow[] = venues.flatMap(venue => bases.map((base): HoldingRow => {
    const planAccounts = state.settings.accounts.filter(account => account.venue === venue).map(account => account.id);
    const inRound = planned(venue, base);
    const targets = planAccounts.map((account): PlanCell => {
      const plannedAccount = round?.accounts.find(item => item.id === account);
      const held = plannedAccount?.positions.find(item => item.base === base);
      return { account, qty: held ? held.qty : plannedAccount && inRound ? 0 : null };
    });
    const targetNote = round && !inRound && targets.some(cell => cell.qty === null) ? '本轮规划不含这个标的（没进风险模型或这一场所没有可用的腿），目标未知' : null;
    const paper = book ? planAccounts.map((account): PlanCell => {
      const kept = book.accounts.find(item => item.id === account);
      return { account, qty: kept ? kept.positions.find(item => item.base === base)?.qty ?? 0 : null };
    }) : [];
    const source = VENUE_SOURCES[venue];
    let realNote: string | null = null;
    let real: RealCell[] = [];
    if (!('data' in snapshot)) realNote = snapshot.error;
    else if (!source) realNote = '资产持仓没有这个场所的只读读取，真实持仓未知';
    else if (failedExchanges.has(source.exchange)) realNote = '这个交易所的持仓读取失败，真实持仓未知';
    else {
      real = accounts.filter(account => account.exchange === source.exchange && account.completeness !== 'unconfigured').map((account): RealCell => {
        const own = positions.filter(item => item.accountKey === account.key && item.base === base);
        const matched = own.filter(item => item.reason === null);
        const blocked = own.find(item => item.reason !== null);
        // 账户的其它范围都完整也不够：这一场所用到的 USDT 永续范围至少要有一个新鲜的成功读取，0 仓才成立。
        const usedScope = account.scopes.some(scope => source.scopes.includes(scope.id) && scope.status === 'live' && !scope.stale);
        const known = account.completeness === 'complete' && usedScope && !blocked;
        return { accountKey: account.key, accountName: account.accountName, completeness: account.completeness, oldestAt: account.oldestAt,
          qty: known ? matched.reduce((sum, item) => sum + item.baseQty!, 0) : null,
          reason: account.completeness !== 'complete' ? UNKNOWN_REASON[account.completeness]
            : !usedScope ? '没有读到这个场所使用的 USDT 永续范围，持仓未知'
              : blocked ? `有对不上的同名持仓（${blocked.reason}），数量未知` : null,
          positions: own };
      });
      if (!real.length) realNote = '资产账本没有连接这个场所的账户';
    }
    let pairing: HoldingRow['pairing'] = null, pairingNote: string | null = null;
    if (real.length === 1 && targets.length === 1) {
      const target = targets[0]!.qty, held = real[0]!.qty;
      pairing = { basis: 'inferred', realAccount: real[0]!.accountKey, planAccount: targets[0]!.account, real: held, target, diff: target === null || held === null ? null : target - held };
    } else if (real.length > 1 || targets.length > 1) pairingNote = '这个场所有多个真实账户或规划账户，未绑定，不计算差额';
    return { venue, base, real, realNote, targets, targetNote, paper, pairing, pairingNote };
  }));
  return {
    schemaVersion: 1, checkedAt: now,
    real: { source: 'asset-positions', mode: 'live-readonly', available: 'data' in snapshot, error: 'data' in snapshot ? null : snapshot.error,
      generatedAt: 'data' in snapshot ? snapshot.data.generatedAt : null, staleAfterMs: HOLDINGS_STALE_MS, accounts },
    plan: { source: 'fundingbook-round', mode: 'simulated', roundId: round?.id ?? null, at: round?.at ?? null, note: round ? null : state.roundError ?? '还没有规划' },
    paper: { source: 'fundingbook-paper', mode: 'simulated', startedAt: book?.startedAt ?? null },
    unknownFields: UNKNOWN_FIELDS,
    rows,
    unmatched: positions.filter(item => item.reason !== null),
  };
}
