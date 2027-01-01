// Only the token projections are available here. Never join an asset account with a strategy by venue or symbol.
import { isPositionsExchangeId } from '../../src/asset/positions-catalog.ts';
import { add, compare, magnitude, multiply, negate, subtract } from '../../src/asset/positions-cycle.ts';
import { LIVE_VENUES } from '../../src/varlighter/model.ts';
import type { Get } from './readonly.ts';
import { BUDGET_BYTES } from './var-screener.ts';

type Row = Record<string, unknown>;
type View = 'portfolio_summary' | 'risk_summary' | 'platform_changes';
type Options = { exchange?: string; wait?: boolean };
const object = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
const list = (value: unknown): Row[] => Array.isArray(value) ? value.map(object) : [];
const alias = (v: unknown) => typeof v === 'string' && /^(?:acct|addr|tx)-[a-f0-9]{8}$/.test(v) ? v : null;
const code = (v: unknown) => typeof v === 'string' && /^[a-zA-Z0-9_.:/\-张（）标的]{1,64}$/.test(v)
  && !/^(?:tpr_|0x[0-9a-f]{32})/i.test(v) ? v : null;
const finite = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : null;
// Reserve space in positions-cycle's 128-character operations for sums of mixed scales and products.
const amount = (v: unknown) => typeof v === 'string' && v.length <= 56 && /^-?\d+(?:\.\d+)?$/.test(v) ? add('0', v) : null;
const timestamp = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null;
const iso = (v: unknown) => typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? timestamp(Date.parse(v)) : null;
const fresh = (now: number, at: number | null, maxAge: number) => at !== null && at <= now && now - at < maxAge;
const bytes = (o: unknown) => Buffer.byteLength(JSON.stringify(o));
const key = (...parts: unknown[]) => JSON.stringify(parts);

async function read(get: Get, path: string) {
  try {
    const data = object(await get(path));
    return { path, data, error: Object.keys(data).length ? null : 'invalid' };
  } catch (error) {
    const status = finite(object(error).status);
    if (status === 401) throw error;
    return { path, data: {} as Row, error: status || 'unavailable' };
  }
}

type Identity = { exchange: string; accountId: string; scope: string };
type Coverage = Identity & { status: string; fetchedAt: number | null; refreshing: boolean; positions: number | null };
function holding(id: Identity, row: Row) {
  const instrumentId = code(row.instrumentId), quantity = amount(row.quantity), quantityUnit = code(row.quantityUnit);
  const side = row.side === 'long' || row.side === 'short' ? row.side : null;
  if (!instrumentId || quantity === null || compare(quantity, '0') <= 0 || !quantityUnit || !side) return null;
  const value = amount(row.notional);
  const signedNotional = value === null ? null : side === 'short' ? negate(magnitude(value)) : magnitude(value);
  return {
    ...id, instrumentId, side, quantity, quantityUnit, contractSize: amount(row.contractSize),
    signedNotional, notionalCurrency: code(row.notionalCurrency),
    unrealizedPnl: amount(row.unrealizedPnl), pnlCurrency: code(row.pnlCurrency),
    markPrice: amount(row.markPrice), liquidationPrice: amount(row.liquidationPrice), priceCurrency: code(row.priceCurrency),
  };
}
type Holding = NonNullable<ReturnType<typeof holding>>;
const scopeKey = (row: Identity) => key(row.exchange, row.accountId, row.scope);

function assets(data: Row, exchange: string | undefined, now: number) {
  const generatedAt = iso(data.generatedAt);
  const scopes: Coverage[] = [], positions: Holding[] = [];
  let invalid = data.schemaVersion !== 1 || !Array.isArray(data.exchanges) ? 1 : 0;
  let unconfigured = 0;
  const current = !invalid && fresh(now, generatedAt, 90_000) && !data.positionsTrimmedForSize;
  const seen = new Set<string>();
  for (const venue of list(data.exchanges)) {
    if (typeof venue.id !== 'string' || !isPositionsExchangeId(venue.id) || !Array.isArray(venue.accounts)) { invalid++; continue; }
    if (exchange && venue.id !== exchange) continue;
    for (const account of list(venue.accounts)) {
      if (account.configured === false) { unconfigured++; continue; }
      const accountId = alias(account.accountId);
      if (!accountId || account.configured !== true || !list(account.scopes).length) { invalid++; continue; }
      for (const scope of list(account.scopes)) {
        const name = code(scope.id);
        if (!name) { invalid++; continue; }
        const id = { exchange: venue.id, accountId, scope: name };
        if (seen.has(scopeKey(id))) { invalid++; continue; }
        seen.add(scopeKey(id));
        const fetchedAt = iso(scope.fetchedAt);
        let status = ['live', 'loading', 'unsupported', 'unconfigured', 'stale', 'error'].find(s => s === scope.status) ?? 'invalid';
        if (status === 'live' && (!current || !fresh(now, fetchedAt, 90_000) || fetchedAt! > generatedAt!)) status = 'stale';
        if (status === 'live' && (scope.error || !Array.isArray(scope.positions) || scope.positionsTotal !== undefined)) status = 'incomplete';
        const rows = status === 'live' ? list(scope.positions).map(row => holding(id, row)) : [];
        if (rows.some(r => r === null)) status = 'invalid';
        if (status === 'live') positions.push(...rows as Holding[]);
        scopes.push({ ...id, fetchedAt, status, refreshing: scope.refreshing === true, positions: status === 'live' ? rows.length : null });
      }
    }
  }
  const live = scopes.filter(s => s.status === 'live').length;
  return { generatedAt, scopes, positions, coverage: {
    configuredScopes: scopes.length, liveScopes: live, unconfiguredAccounts: unconfigured, invalid,
    livePositions: live ? positions.length : null, complete: live > 0 && live === scopes.length && !invalid,
    missingNotional: positions.filter(p => p.signedNotional === null || !p.notionalCurrency).length,
    missingPnl: positions.filter(p => p.unrealizedPnl === null || !p.pnlCurrency).length,
  } };
}
type Assets = ReturnType<typeof assets>;

function group<T>(rows: T[], id: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const k = id(row);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(row);
  }
  return groups;
}
function sum(rows: Holding[], field: 'quantity' | 'signedNotional' | 'unrealizedPnl') {
  if (!rows.length || rows.some(p => p[field] === null)) return null;
  return rows.reduce((total, p) => add(total, p[field]!), '0');
}
function balances(rows: Holding[]) {
  const notional = group(rows, p => p.notionalCurrency ?? '');
  const pnl = group(rows, p => p.pnlCurrency ?? '');
  return {
    positions: rows.length,
    netNotional: Array.from(notional, ([currency, items]) => ({ currency: currency || null, value: currency ? sum(items, 'signedNotional') : null })),
    unrealizedPnl: Array.from(pnl, ([currency, items]) => ({ currency: currency || null, value: currency ? sum(items, 'unrealizedPnl') : null })),
  };
}
function totals(assets: Assets, byAccount: boolean) {
  const id = (row: Identity) => byAccount ? key(row.exchange, row.accountId) : row.exchange;
  const grouped = group(assets.positions, id);
  return Array.from(group(assets.scopes, id), ([k, scopes]) => ({
    exchange: scopes[0].exchange, ...(byAccount ? { accountId: scopes[0].accountId } : {}),
    complete: !assets.coverage.invalid && scopes.every(s => s.status === 'live'),
    live: scopes.some(s => s.status === 'live') ? balances(grouped.get(k) ?? []) : null,
  }));
}

function guardian(raw: Row, now: number) {
  const g = object(raw.guardian);
  if (!Array.isArray(g.activeVenues) || g.activeVenues.length > LIVE_VENUES.length || typeof g.enabled !== 'boolean') return null;
  const asOf = timestamp(raw.now), triggerPct = finite(g.triggerPct);
  const venues = list(g.activeVenues).flatMap(row => {
    const venue = LIVE_VENUES.find(v => v === row.venue);
    if (!venue) return [];
    const snapshotAt = timestamp(row.snapshotAt);
    const status = ['normal', 'triggered', 'stale'].find(s => s === row.status) ?? null;
    const current = status !== null && status !== 'stale' && !row.error && fresh(now, asOf, 180_001)
      && fresh(now, snapshotAt, 180_001) && snapshotAt! <= asOf!;
    const usagePct = current ? finite(row.usagePct) : null;
    return [{
      venue, sharedWith: LIVE_VENUES.find(v => v === row.sharedWith) ?? null,
      snapshotAt, status, usagePct, availableUsd: current ? finite(row.availableUsd) : null,
      tight: !current ? null : status === 'triggered' ? true : usagePct === null || triggerPct === null ? null : usagePct >= triggerPct,
    }];
  });
  venues.sort((a, b) => a.venue.localeCompare(b.venue));
  return { asOf, enabled: g.enabled, triggerPct, recoverPct: finite(g.recoverPct), venues,
    incomplete: !venues.length || venues.length !== g.activeVenues.length || new Set(venues.map(v => v.venue)).size !== venues.length
      || venues.some(v => v.tight === null || v.usagePct === null) };
}

// Mirrors matchedPairPositions for the two active legs. No prices are available for a notional ratio.
function legImbalance(sideA: string, sideB: string, ratioMode: unknown, ratioRaw: unknown, x: string | null, y: string | null) {
  const ratio = amount(ratioRaw);
  if (ratioMode !== 'qty' && ratioMode !== 'notional') return undefined;
  let imbalance: string | null = null;
  if (x !== null && y !== null) {
    if ((x === '0') !== (y === '0')) imbalance = 'single_leg';
    else if (x !== '0' && ((x.startsWith('-') !== (sideA === 'SHORT')) || (y.startsWith('-') !== (sideB === 'SHORT')))) imbalance = 'direction';
    else if (ratioMode === 'qty' && ratio !== null && compare(ratio, '0') > 0) {
      imbalance = compare(multiply(magnitude(x), ratio), magnitude(y)) ? 'quantity' : 'matched';
    }
  }
  return { ratio, ratioMode, imbalance };
}

function pairEvidence(data: Row) {
  const pair = object(data.activePair), owned = object(data.ownedBySymbol);
  const leg = (raw: Row) => {
    const symbol = code(raw.symbol);
    if (!symbol || (raw.side !== 'LONG' && raw.side !== 'SHORT')) return null;
    return { symbol, side: raw.side, signedQuantity: amount(owned[symbol]) };
  };
  const a = leg(object(pair.legA)), b = leg(object(pair.legB));
  if (!a || !b) return null;
  const active = legImbalance(a.side, b.side, pair.ratioMode, pair.ratio, a.signedQuantity, b.signedQuantity);
  if (!active) return null;
  let { imbalance } = active;
  let nonTarget: boolean | null;
  const rawPortfolio = object(data.portfolio);
  if (Array.isArray(rawPortfolio.pairs)) {
    const rows = list(rawPortfolio.pairs);
    const assigned = new Map<string, string>();
    let invalidRow = false;
    let peerImbalance: string | null = null;
    for (const row of rows) {
      const symA = code(row.legA), symB = code(row.legB);
      const sideA = row.sideA, sideB = row.sideB;
      const qtyA = amount(row.ownedA), qtyB = amount(row.ownedB);
      const check = symA && symB && (sideA === 'LONG' || sideA === 'SHORT') && (sideB === 'LONG' || sideB === 'SHORT')
        ? legImbalance(sideA, sideB, row.ratioMode, row.ratio, qtyA, qtyB) : undefined;
      if (!symA || !symB || qtyA === null || qtyB === null || !check) { invalidRow = true; continue; }
      assigned.set(symA, add(assigned.get(symA) ?? '0', qtyA));
      assigned.set(symB, add(assigned.get(symB) ?? '0', qtyB));
      if (symA === a.symbol && symB === b.symbol && sideA === a.side && sideB === b.side &&
          row.ratioMode === active.ratioMode && check.ratio === active.ratio) {
        a.signedQuantity = qtyA;
        b.signedQuantity = qtyB;
        imbalance = check.imbalance;
        if (imbalance === null && row.residual === true && !(qtyA === '0' && qtyB === '0')) {
          imbalance = 'quantity';
        }
      } else if (check.imbalance && check.imbalance !== 'matched') {
        peerImbalance ??= check.imbalance;
      } else if (row.residual === true && check.imbalance === null && !(qtyA === '0' && qtyB === '0')) {
        peerImbalance ??= 'quantity';
      }
    }
    const allSyms = new Set([...Object.keys(owned), ...assigned.keys()]);
    let mismatch = false;
    for (const sym of allSyms) {
      const actual = sym in owned ? amount(owned[sym]) : '0';
      if (actual === null) { invalidRow = true; break; }
      if (compare(actual, assigned.get(sym) ?? '0') !== 0) mismatch = true;
    }
    nonTarget = mismatch ? true : invalidRow ? null : false;
    if ((imbalance === 'matched' || imbalance === null) && peerImbalance) imbalance = peerImbalance;
  } else {
    const extra = Object.entries(owned).filter(([symbol]) => symbol !== a.symbol && symbol !== b.symbol).map(([, qty]) => amount(qty));
    nonTarget = extra.some(qty => qty !== null && qty !== '0') ? true : extra.includes(null) ? null : false;
  }
  if (nonTarget === true && (imbalance === 'matched' || imbalance === null)) imbalance = 'non_target';
  else if (nonTarget === null && imbalance === 'matched') imbalance = null;
  return { a, b, ratio: active.ratio, ratioMode: active.ratioMode, imbalance, nonTarget };
}

function crossEx(data: Row, now: number) {
  if (typeof data.configured !== 'boolean' || data.localOnly !== true) return null;
  const asOf = timestamp(data.now), accountId = alias(data.accountId), job = object(data.job);
  const hedge = object(job.pendingHedge), gateFilled = amount(hedge.gateFilled), hedgedQty = amount(hedge.hedgedQty);
  const pendingHedge = job.pendingHedge == null ? null : {
    gateFilled, hedgedQty, residualQty: gateFilled === null || hedgedQty === null ? null : subtract(gateFilled, hedgedQty),
    startedAt: timestamp(hedge.startedAt), attempts: finite(hedge.attempts),
  };
  const status = ['running', 'paused', 'review', 'stopped', 'completed'].find(v => v === job.status) ?? null;
  const pair = pairEvidence(data);
  const rebPending = object(data.rebalance).pending;
  const portfolioPairs = Array.isArray(object(data.portfolio).pairs) ? list(object(data.portfolio).pairs) : [];
  const pendingIoc = Boolean(job.ioc || data.iocId);
  const pendingRebalance = Boolean(rebPending);
  const flags = {
    ledgerBlocked: data.ledgerBlocked === true, leverageBlocked: Boolean(data.leverageBlocked), pendingLeverage: Boolean(data.pendingLeverage),
    pendingOrder: Boolean(job.pending || data.pendingId || (!pendingIoc && !pendingRebalance && portfolioPairs.some(r => r.pending === true))),
    pendingIoc,
    conflict: data.pendingConflict === true || data.iocConflict === true || object(rebPending).conflict === true,
    pendingRebalance,
    review: status === 'review' || portfolioPairs.some(r => r.status === 'review'),
    pendingHedge: pendingHedge !== null, nonTargetPosition: pair?.nonTarget === true,
  };
  const current = fresh(now, asOf, 90_000);
  return { asOf, current, configured: data.configured, accountId, status, pair, pendingHedge,
    alerts: Object.keys(flags).filter(k => flags[k as keyof typeof flags]),
    incomplete: !current || !data.configured || !accountId || !pair?.imbalance || pair.nonTarget === null ||
      (data.job !== null && !status) || pendingHedge?.residualQty === null };
}
type Risks = { guardian: ReturnType<typeof guardian>; crossEx: ReturnType<typeof crossEx> };

function liquidation(rows: Holding[]) {
  return rows.flatMap(p => {
    const mark = Number(p.markPrice), liquidation = Number(p.liquidationPrice);
    if (!(mark > 0 && liquidation > 0 && p.priceCurrency)) return [];
    const distancePct = (p.side === 'short' ? liquidation - mark : mark - liquidation) / mark * 100;
    return [{ ...p, distancePct }];
  }).sort((a, b) => a.distancePct - b.distancePct);
}

function changes(old: Assets, current: Assets) {
  const prior = new Map(old.scopes.map(s => [scopeKey(s), s]));
  const latest = new Map(current.scopes.map(s => [scopeKey(s), s]));
  const comparable = new Set<string>(), coverageChanges = [];
  for (const k of new Set([...prior.keys(), ...latest.keys()])) {
    const before = prior.get(k), after = latest.get(k);
    if (before?.status === 'live' && after?.status === 'live' && before.fetchedAt! <= after.fetchedAt!) comparable.add(k);
    if (before?.status !== after?.status) {
      const { exchange, accountId, scope } = (after ?? before)!;
      coverageChanges.push({ exchange, accountId, scope, before: before?.status ?? null, after: after?.status ?? null });
    }
  }
  // A single redacted RH or OKX account can report multiple rows for one instrument and side.
  const byLeg = (snap: Assets) => group(snap.positions.filter(p => comparable.has(scopeKey(p))), p =>
    key(scopeKey(p), p.instrumentId, p.side, p.quantityUnit, p.contractSize));
  const before = byLeg(old), after = byLeg(current), positionChanges = [];
  const values = (rows: Holding[] | undefined) => rows && { quantity: sum(rows, 'quantity'), ...balances(rows) };
  for (const k of new Set([...before.keys(), ...after.keys()])) {
    const prev = values(before.get(k)), next = values(after.get(k));
    if (key(prev) === key(next)) continue;
    const { exchange, accountId, scope, instrumentId, side, quantityUnit, contractSize } = (after.get(k) ?? before.get(k))![0];
    const first = prev?.unrealizedPnl[0], last = next?.unrealizedPnl[0];
    const deltaPnl = first?.currency && first.value !== null && last?.currency === first.currency && last.value !== null
      && prev?.unrealizedPnl.length === 1 && next?.unrealizedPnl.length === 1
      ? { currency: first.currency, value: subtract(last.value, first.value) } : null;
    positionChanges.push({ exchange, accountId, scope, instrumentId, side, quantityUnit, contractSize,
      before: prev ?? null, after: next ?? null, deltaPnl });
  }
  return { comparableScopes: comparable.size, skippedScopes: new Set([...prior.keys(), ...latest.keys()]).size - comparable.size,
    coverageChanges, positionChanges };
}

function riskChanges(old: Risks, current: Risks) {
  const simplify = (v: NonNullable<Risks['guardian']>) => ({ enabled: v.enabled, triggerPct: v.triggerPct,
    venues: v.venues.map(({ venue, status, tight, usagePct, sharedWith }) => ({ venue, status, tight, usagePct, sharedWith })) });
  const diff = (before: unknown, after: unknown) => key(before) === key(after) ? [] : [{ before, after }];
  const a = old.crossEx, b = current.crossEx;
  const evidence = (v: NonNullable<Risks['crossEx']>) => ({ status: v.status, pair: v.pair, alerts: v.alerts, pendingHedge: v.pendingHedge });
  const pools = (v: NonNullable<Risks['guardian']>) => key(v.venues.map(row => [row.venue, row.sharedWith]));
  const prior = old.guardian, latest = current.guardian;
  return {
    guardian: prior && latest && !prior.incomplete && !latest.incomplete && pools(prior) === pools(latest)
      ? diff(simplify(prior), simplify(latest)) : null,
    crossEx: a?.current && b?.current && a.configured && b.configured && a.accountId && a.accountId === b.accountId
      ? diff(evidence(a), evidence(b)) : null,
  };
}

type Snapshot = { at: number; assets: Assets; risks: Risks; guardianAt: number | null };
type Slot = { previous?: Snapshot };
const history = new WeakMap<Get, Map<string, Slot>>();
const TTL_MS = 10 * 60_000;
function reserve(get: Get, path: string) {
  const cache = history.get(get) ?? new Map<string, Slot>();
  history.set(get, cache);
  const slot: Slot = { previous: cache.get(path)?.previous };
  cache.delete(path);
  cache.set(path, slot);
  if (cache.size > 16) cache.delete(cache.keys().next().value!);
  return { cache, slot };
}

// Shrink arrays independently of the comparison baseline. Never slice serialized JSON.
function bounded(header: Row, arrays: Record<string, unknown[]>) {
  const entries = Object.entries(arrays);
  const emptyArrays = Object.fromEntries(entries.map(([k]) => [k, []]));
  const baseEmptyBytes = bytes({ ...header, ...emptyArrays });
  const totals = Object.fromEntries(entries.map(([k, rows]) => [k, rows.length]));
  const maxLen = Math.max(0, ...Object.values(totals));
  if (maxLen === 0) {
    return baseEmptyBytes <= BUDGET_BYTES
      ? { ...header, ...arrays }
      : { view: header.view, trimmed: true, totals, unavailable: 'output_too_large' };
  }
  const trimEmptyBytes = bytes({ ...header, trimmed: true, totals, ...emptyArrays });
  const minEnvelope = Math.min(baseEmptyBytes, trimEmptyBytes);
  const prefixContentBytes: number[] = [];
  let contentBytes = 0;
  let scannedAll = true;
  for (let i = 0; i < maxLen; i++) {
    let stepBytes = 0;
    for (let j = 0; j < entries.length; j++) {
      const rows = entries[j]![1];
      if (i < rows.length) {
        stepBytes += Buffer.byteLength(JSON.stringify(rows[i]) ?? 'null') + (i > 0 ? 1 : 0);
      }
    }
    if (minEnvelope + contentBytes + stepBytes > BUDGET_BYTES) {
      scannedAll = false;
      break;
    }
    contentBytes += stepBytes;
    prefixContentBytes.push(contentBytes);
  }
  if (scannedAll && baseEmptyBytes + contentBytes <= BUDGET_BYTES) {
    return { ...header, ...arrays };
  }
  if (trimEmptyBytes > BUDGET_BYTES) {
    return { view: header.view, trimmed: true, totals, unavailable: 'output_too_large' };
  }
  let count = prefixContentBytes.length;
  while (count > 0 && trimEmptyBytes + prefixContentBytes[count - 1]! > BUDGET_BYTES) {
    count--;
  }
  const fit = (limit: number) => ({
    ...header,
    trimmed: true,
    totals,
    ...Object.fromEntries(entries.map(([k, rows]) => [k, rows.slice(0, limit)])),
  });
  let out = fit(count);
  while (count > 0 && bytes(out) > BUDGET_BYTES) {
    count--;
    out = fit(count);
  }
  return bytes(out) <= BUDGET_BYTES ? out : { view: header.view, trimmed: true, totals, unavailable: 'output_too_large' };
}

export async function portfolioAnalysis(view: View, args: Options, get: Get): Promise<unknown> {
  const params = new URLSearchParams();
  if (args.exchange) params.set('exchange', args.exchange);
  params.set('wait', args.wait ? '1' : '0');
  const path = '/api/asset/positions?' + params.toString();
  const reserved = view === 'platform_changes' ? reserve(get, path) : null;
  const paths = view === 'portfolio_summary' ? [path] : [path, '/api/varlighter/arb', '/api/crossex/state'];
  const sources = await Promise.all(paths.map(p => read(get, p))).catch(error => { history.delete(get); throw error; });
  const forbidden = sources.some(s => s.error === 403);
  if (forbidden) history.delete(get);
  const at = Date.now(), data = assets(sources[0].data, args.exchange, at);
  const header = {
    view, at, generatedAt: data.generatedAt, sources: sources.map(({ path, error }) => ({ path, error })),
    coverage: data.coverage,
    basis: '时间为 Unix 毫秒。仅计入 90 秒内 live 完整持仓行，含手动仓，排除模拟。名义额按多正空负，按原币分列，缺值为 null。未实现盈亏差额不代表实际收益。',
  };
  if (view === 'portfolio_summary') return bounded(header, {
    byExchange: totals(data, false), byAccount: totals(data, true), scopes: data.scopes, positions: data.positions,
  });
  const risks = { guardian: guardian(sources[1].data, at), crossEx: crossEx(sources[2].data, at) };
  const info = { ...header, risks,
    riskBasis: 'exchange 仅过滤资产。Guardian 按场所展示，sharedWith 表示共池，180 秒内使用率与触发阈值比较。CrossEx 是本地策略账本，未核实交易所成交，名义配比缺少价格不判定。两者均不归并至资产账户。' };
  if (!reserved) {
    const rows = liquidation(data.positions);
    return bounded({ ...info, missingLiquidation: data.positions.length - rows.length,
      distancePct: '标记价至强平价的方向距离，占标记价百分比，升序' }, { scopes: data.scopes, liquidation: rows });
  }

  const { cache, slot } = reserved;
  const old = slot.previous;
  if (forbidden) return { ...info, unavailable: 'forbidden' };
  if (history.get(get) !== cache || cache.get(path) !== slot) return { view, unavailable: 'superseded' };
  const expired = old && (at < old.at || at - old.at >= TTL_MS);
  const previous = expired ? undefined : old;
  // Invalid observations must not replace a usable Guardian baseline or extend its lifetime.
  const priorAt = previous?.guardianAt;
  const prior = priorAt && at - priorAt < TTL_MS ? previous!.risks.guardian : null;
  const latest = risks.guardian && !risks.guardian.incomplete ? risks.guardian : null;
  const snapshot = { at, assets: data, risks: { ...risks, guardian: latest ?? prior },
    guardianAt: latest ? at : prior ? priorAt! : null };
  // A future timestamp in a malformed observation must not pin the baseline.
  const regressed = (a: number | null | undefined, b: number | null | undefined) =>
    a != null && b != null && a <= previous!.at && a > b;
  const priorFetch = new Map(previous?.assets.scopes.map(s => [scopeKey(s), s.fetchedAt]));
  if (previous && (regressed(previous.assets.generatedAt, data.generatedAt)
    || data.scopes.some(s => regressed(priorFetch.get(scopeKey(s)), s.fetchedAt))
    || regressed(prior?.asOf, latest?.asOf)
    || latest?.venues.some(row => regressed(prior?.venues.find(v => v.venue === row.venue && v.sharedWith === row.sharedWith)?.snapshotAt, row.snapshotAt))
    || regressed(previous.risks.crossEx?.asOf, risks.crossEx?.asOf))) return { ...info, unavailable: 'older_source' };
  if (bytes(snapshot) > 512 * 1024) return { ...info, unavailable: 'baseline_too_large' };
  slot.previous = snapshot;
  if (!previous) return bounded({ ...info, baseline: expired ? 'expired' : 'initial', ttlMs: TTL_MS }, { scopes: data.scopes });
  const { positionChanges, coverageChanges, ...summary } = changes(previous.assets, data);
  return bounded({ ...info, baseline: 'compared', previousAt: previous.at, ...summary,
    guardianPreviousAt: prior ? priorAt : null,
    riskChanges: riskChanges({ ...previous.risks, guardian: prior }, risks),
    comparison: '仅比较双方有效的同一范围。资产别名仅标识交易所账户槽位，不能证明同一 UID，换绑后须重启重置基线。仓位一侧缺失为 null，不能认定成交。风险来源缺失、账户或共池不匹配时对应变化为 null。Guardian 使用最近有效基线。' },
    { coverageChanges, positionChanges });
}
