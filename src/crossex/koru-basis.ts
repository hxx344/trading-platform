import { makerBase, type PositionVeto } from './client.ts';
import type { Runtime } from './execution.ts';
import { D, matched } from './guards.ts';
import { conflict, digest, type Book, type Ledger } from './ledger.ts';
import { closePositionId, type MakerLink } from './maker-state.ts';
import { iocBatch, isFokMode, isJobFok, koruBalanceKind, koruFokBatch, makerBatch, MAKER_MODES } from './order-identity.ts';
import { accountPosFor, isLegacyExecution, legacyKoruSymbol, pairKey, resolvePair } from './pair.ts';
import { positionIdentityFor } from './portfolio-account.ts';
import type { Account, Intent, Job, LegacyVenue, Order } from './types.ts';

const basisOf = (job?: Job | null) => job?.autoResume?.koruBasis ?? job?.koruPlanBasis;
const total = (a: Account, v: LegacyVenue) =>
  new D(a.positions[v]).plus(a.peerPositionsBySymbol?.[legacyKoruSymbol(v)] ?? '0');
const legs = (job: Job) => ['GATE', job.plan.short] as const;
const missing = (v: LegacyVenue) => conflict(v + ' 持仓编号或创建时间缺失或变化，请人工核对');

// 撤权和转存同一事务。仅保留未结批次的核仓依据，不复制续跑、自动补齐或回补授权。
export function revokeJobResume(s: Ledger) {
  const job = s.job;
  if (!job) return;
  if (s.inBatch && job.autoResume?.koruBasis) {
    const { koruBasis: basis, koruHedge } = job.autoResume;
    job.koruPlanBasis = basis;
    if (koruHedge && job.pending?.text === koruHedge && koruBalanceKind(koruHedge) === 'hedge' &&
        !job.manualBalance && !job.pendingHedge?.manual && job.plan.action === 'open' &&
        job.autoResume.until === job.validUntil && s.pendingAt && Number.isSafeInteger(s.pendingAt)) {
      job.koruPlanBasis.pausedHedge = { text: koruHedge, gate: basis.text, sentAt: s.pendingAt };
    }
  }
  delete job.autoResume;
}

// 本组尚无份额时，共享合约仍可能有其他组的仓位。只取分仓前已核实的身份。
function originalId(a: Account, v: LegacyVenue) {
  if (!new D(a.positions[v]).isZero()) return closePositionId(a, v);
  if (total(a, v).isZero()) return;
  const row = positionIdentityFor(a, legacyKoruSymbol(v));
  if (!row || !/^[1-9]\d{0,39}$/.test(row[0]) || !/^[1-9]\d{12}$/.test(row[1]) ||
      Number(row[1]) > a.at + 1000) throw missing(v);
  return digest(JSON.stringify([a.uid, v, row]));
}

// 计划内防换仓不依赖自动续跑权限。盘口、下单意图和成交分别不能代替实仓证据。
export function recordKoruBasis(s: Ledger, intent: Intent, account: Account) {
  const job = s.job!, auto = job.autoResume;
  if (auto?.generic || !isLegacyExecution(job.plan)) return;
  if (intent.venue !== 'GATE') {
    const source = basisOf(job);
    if (source) {
      captureInitial(s, source, account, 'GATE');
      captureInitial(s, source, account, job.plan.short);
    }
    return;
  }
  if (account.uid !== s.binding?.uid || !matched(s.owned, job.plan.short)) throw conflict('本批持仓归属已变化');
  const source = {
    job: job.id, binding: s.bindingVersion, until: job.validUntil, action: job.plan.action,
    pair: pairKey(resolvePair(job.plan)), text: intent.text, before: s.owned.GATE, done: job.done,
    gate: originalId(account, 'GATE'), short: originalId(account, job.plan.short),
    flatGate: total(account, 'GATE').isZero(), flatShort: total(account, job.plan.short).isZero(),
  };
  if (auto) {
    delete job.koruPlanBasis;
    auto.koruBasis = source;
  } else job.koruPlanBasis = source;
}

type Basis = NonNullable<Job['koruPlanBasis']>;

// 人工确认只建立本批核仓依据。成交入账会清除 pendingHedge，故不能以该临时标记代替成交后的核仓。
export function confirmKoruHedge(s: Ledger, account: Account) {
  const job = s.job!, hedge = job.pendingHedge!, prior = basisOf(job);
  const pair = pairKey(resolvePair(job.plan));
  if (!hedge.manual || !s.activePair || pairKey(s.activePair) !== pair || account.uid !== s.binding?.uid ||
      (prior && (prior.pair !== pair || prior.gateRevoked || prior.action !== job.plan.action))) {
    throw conflict('本批持仓归属已变化');
  }
  for (const v of legs(job)) {
    if (total(account, v).isZero()) continue;
    if (!originalId(account, v)) throw missing(v);
    if (prior) requireKoruPosition(s, account, v);
  }
  if (prior) {
    job.koruPlanBasis = { ...prior, until: job.validUntil, manualBatch: hedge.batchId };
    return;
  }
  // 旧版没有批次依据，仅使用本次明确确认的实仓和已结算的同向首腿，不生成自动修复凭据。
  const closing = job.plan.action === 'close';
  const gate = job.lastOrders.find(o => o.venue === 'GATE' && o.side === (closing ? 'SELL' : 'BUY') &&
    o.reduceOnly === closing && new D(o.filled).gt(0) && o.average && new D(o.average).gt(0));
  if (!gate?.terminal || !gate.id || !gate.text || !new D(gate.average!).eq(hedge.gateAvgPrice)) {
    throw conflict('首腿原单与本批补对冲记录不符，请人工核对');
  }
  job.koruPlanBasis = {
    job: job.id, binding: s.bindingVersion, until: job.validUntil, action: job.plan.action, pair,
    manualBatch: hedge.batchId, text: gate.text, id: gate.id, filled: gate.filled, gateAt: gate.at,
    before: new D(s.owned[job.plan.short]).neg().toFixed(), done: job.done,
    gate: originalId(account, 'GATE'), short: originalId(account, job.plan.short),
    flatShort: total(account, job.plan.short).isZero(),
  };
}

// 仅供核对。撤权后只认在原批转存的在途原号，不能从平衡单前缀推断来源。
function hedgeToCheck(job: Job) {
  if (job.autoResume) return job.autoResume.koruHedge;
  const basis = job.koruPlanBasis, saved = basis?.pausedHedge;
  if (saved && saved.gate === basis.text && !job.manualBalance && !job.pendingHedge?.manual) return saved.text;
}

// 观察与归属分开。原号查无时仍须保留先见的反证，但不能据此结算或认领全户份额。
function openingShort(job: Job, basis: Basis) {
  if (basis.shortCheck?.gate === basis.text) return basis.shortCheck.text;
  const intent = job.ioc ?? job.pending;
  if (basis.shortAt || !intent || intent.venue !== job.plan.short || intent.reduceOnly || intent.side !== 'SELL') return;
  if (job.ioc) return basis.firstIoc?.text === intent.text ? intent.text : undefined;
  if (isJobFok(job.plan.mode, intent) && (intent.text.startsWith('koru-h-') ||
      hedgeToCheck(job) === intent.text)) return intent.text;
}

export function observeKoruShort(book: Book, raw: Account, now: number) {
  const s = book.state, job = s.job, basis = basisOf(job);
  if (!job || !basis || basis.action !== 'open' ||
      basis.job !== job.id || basis.binding !== s.bindingVersion || raw.uid !== s.binding?.uid ||
      !s.activePair || basis.pair !== pairKey(s.activePair) || basis.pair !== pairKey(resolvePair(job.plan)) ||
      !Number.isSafeInteger(raw.at) || raw.at > now || now - raw.at >= 6000) return;
  // 暂停后全户读数可能先见到换仓。旧号随后回流或进程重启，都不能撤销这一反证。
  if (s.inBatch && job.pendingHedge && !job.pending && !job.ioc && job.status !== 'running' &&
      basis.gate && !basis.gateRevoked && koruPositionStatus(s, raw, 'GATE') === 'changed') {
    book.update(next => { basisOf(next.job)!.gateRevoked = true; });
  }
  const text = openingShort(job, basis);
  // 空腿在途或已入账待核时，完整回报与截断列表对原 Gate 仓号使用同一否决规则。
  if (s.inBatch && text && basis.gate) {
    const symbol = legacyKoruSymbol('GATE'), identity = positionIdentityFor(raw, symbol);
    if (identity) watchKoruVeto(book, () => now)?.({ uid: raw.uid, at: raw.at, symbol, identity });
  }
  if (!basis.flatShort || basis.short) return;
  if (!text) return;
  const prior = basis.firstShort?.text === text ? basis.firstShort.identity : undefined;
  const venue = job.plan.short, symbol = legacyKoruSymbol(venue);
  const qty = new D(accountPosFor(raw, symbol));
  if (prior === null || (prior === undefined && qty.isZero())) return;
  const row = positionIdentityFor(raw, symbol);
  const id = qty.lt(0) && row && /^[1-9]\d{0,39}$/.test(row[0]) && /^[1-9]\d{12}$/.test(row[1]) &&
    Number(row[1]) <= raw.at + 1000 ? digest(JSON.stringify([raw.uid, venue, row])) : null;
  if (prior === id) return;
  book.update(next => {
    basisOf(next.job)!.firstShort = { text, identity: prior === undefined ? id : null };
  });
}

function matchesFirstShort(source: Basis, id: string) {
  const first = source.firstShort;
  return !first || (first.text === source.shortCheck?.text && first.identity === id);
}

function settledGate(s: Ledger, source: Basis) {
  const gate = s.job?.lastOrders.find(o => o.text === source.text);
  if (source.id && source.filled && source.gateAt && new D(s.owned.GATE).eq(source.filled) &&
      gate?.terminal && gate.id === source.id && gate.venue === 'GATE' && gate.filled === source.filled &&
      gate.at >= source.gateAt) return gate;
}

// 用查单前的意图和核清后的实成共同证明首次建空。核清后 pendingHedge 或 IOC 意图已清除。
function firstKoruShortAt(prior: Ledger, s: Ledger, order: Order) {
  const job = prior.job!, basis = basisOf(job), source = basisOf(s.job);
  const intent = job.ioc ?? job.pending;
  if (!intent || intent.text !== order.text || intent.side !== 'SELL' || intent.reduceOnly ||
      !basis?.flatShort || basis.short || basis.shortAt || !basis.gate || basis.before !== '0' ||
      basis.done !== job.done || basis.job !== job.id || basis.binding !== s.bindingVersion ||
      basis.until !== job.validUntil || basis.action !== 'open' ||
      !s.activePair || basis.pair !== pairKey(s.activePair) || basis.pair !== pairKey(resolvePair(job.plan)) ||
      !source || source.gateRevoked || source.text !== basis.text ||
      source.shortAt !== order.at || !source.gateAt || !new D(s.owned[job.plan.short]).neg().eq(order.filled)) return;
  const gate = settledGate(s, source);
  if (job.ioc) {
    // IOC 可先于 Gate 撤余终态入账。只转存本批发送时间，核仓仍要求 Gate 原号终态。
    const maker = job.pending ?? gate;
    if (!maker || maker.text !== source.text || maker.venue !== 'GATE' || maker.side !== 'BUY' || maker.reduceOnly ||
        (job.pending && (!prior.pendingId || !job.makerFilled || !new D(job.makerFilled).eq(prior.owned.GATE)))) return;
    const batch = makerBatch(source.text, maker.tif);
    if (batch?.prefix === 'koru' && batch.mode === job.plan.mode && iocBatch(intent.text) === batch.id &&
        basis.firstIoc?.text === intent.text) return basis.firstIoc.sentAt;
    return;
  }
  if (!gate) return;
  // 挂单任务的自动补齐也是 FOK，批号取自当时成交的 Gate 原单。
  const maker = makerBatch(source.text, gate.tif);
  const gateBatch = maker?.prefix === 'koru' && maker.mode === job.plan.mode ? maker.id
    : isFokMode(job.plan.mode) && (gate.tif === 'FOK' || !gate.tif) ? koruFokBatch(source.text) : undefined;
  // 人工续补仍核对已知 Gate 批号。只有旧原号没有可解析批号时才用本次确认绑定的批号。
  const manual = job.pendingHedge?.manual;
  const batch = gateBatch ?? (manual ? basis.manualBatch : undefined);
  if (manual && basis.manualBatch !== batch) return;
  if (!batch || job.pendingHedge?.batchId !== batch || intent.tif !== 'FOK' || order.filled !== intent.qty) return;
  const prefix = 'koru-h-' + batch + '-';
  if ((intent.text.startsWith(prefix) && /^[0-9a-f]{16}$/.test(intent.text.slice(prefix.length))) ||
      (!manual && intent.text.startsWith('koru-bh-') && hedgeToCheck(job) === intent.text &&
        (job.autoResume || job.koruPlanBasis?.pausedHedge?.sentAt === prior.pendingAt))) return prior.pendingAt;
}

// 此处与原号入账同事务。未决标记已清，不能只靠首次核仓前进程内的意图判断能否恢复。
export function recordKoruShortCheck(prior: Ledger, s: Ledger, order: Order) {
  const job = prior.job!, basis = basisOf(s.job), intent = job.ioc ?? job.pending;
  if (!basis || basis.short || !intent || intent.text !== order.text || order.venue !== job.plan.short ||
      !order.terminal || order.filled === '0' || job.plan.action !== 'open' ||
      job.autoResume?.generic || !new D(prior.owned[job.plan.short]).isZero()) return;
  if (!job.ioc && !(isJobFok(job.plan.mode, intent) && (intent.text.startsWith('koru-h-') ||
      (koruBalanceKind(intent.text) === 'hedge' && hedgeToCheck(job) === intent.text)))) return;
  basis.shortCheck = { text: order.text, id: order.id, gate: basis.text, sentAt: null };
  try { basis.shortCheck.sentAt = firstKoruShortAt(prior, s, order) ?? null; }
  catch { /* 旧账本缺证也须结算真实成交，保留待核，不授予补单权限。 */ }
}

export function awaitingKoruShort(s: Ledger) {
  const job = s.job, basis = basisOf(job);
  if (!job || !basis || basis.short || basis.action !== 'open') return false;
  // 一键平衡有独立的原号和核仓依据，不能把它当作计划内的首次等价差补空。
  if (!basis.shortCheck && (job.manualBalance || job.manualResidual)) return false;
  // 旧账本可能只记了首笔建空的成交时间。缺少原号关联时仍应待核，不能按补齐耗尽改走只减。
  return !!basis.shortCheck || !!(basis.flatShort && basis.shortAt && !new D(s.owned[job.plan.short]).isZero());
}

export function verifyKoruShort(book: Book, account: Account) {
  const s = book.state, job = s.job!, basis = basisOf(job), proof = basis?.shortCheck;
  if (!basis || !proof || !proof.sentAt || !Number.isSafeInteger(proof.sentAt) || proof.sentAt < 0 ||
      basis.text !== proof.gate || !basis.flatShort || basis.until !== job.validUntil ||
      !s.activePair || basis.pair !== pairKey(s.activePair) || basis.pair !== pairKey(resolvePair(job.plan))) return;
  const order = job.lastOrders.find(o => o.text === proof.text);
  if (order?.tif === 'IOC' && (job.pending || job.ioc || !settledGate(s, basis))) return;
  if (!order?.terminal || order.id !== proof.id || order.at !== basis.shortAt ||
      order.side !== 'SELL' || order.reduceOnly || order.venue !== job.plan.short ||
      !new D(s.owned[job.plan.short]).neg().eq(order.filled) || !new D(job.done).minus(basis.done).eq(order.filled)) return;
  captureKoruFill(book, account, job.plan.short, proof.sentAt);
}

function captureInitial(s: Ledger, source: Basis, a: Account, v: LegacyVenue, sentAt?: number) {
  const key = v === 'GATE' ? 'gate' : 'short';
  const at = v === 'GATE' ? source.gateAt : source.shortAt;
  if (source.action !== 'open' || source.before !== '0' || source[key] || !at ||
      source.job !== s.job?.id || source.binding !== s.bindingVersion || a.uid !== s.binding?.uid ||
      new D(s.owned[v]).isZero() || !new D(a.positions[v]).eq(s.owned[v])) return;
  const meta = makerBase(a), created = Number(meta?.positions[v]?.[1]);
  if ((meta?.positionUpdates[v] ?? 0) < at || !created || created > at) return;
  if (sentAt !== undefined) {
    if (created < sentAt || !total(a, v).eq(s.owned[v])) return;
    if (v === 'GATE' ? !source.flatGate : !source.flatShort || koruPositionStatus(s, a, 'GATE') !== 'same') return;
  }
  const id = closePositionId(a, v);
  if (id && (key !== 'short' || matchesFirstShort(source, id))) {
    source[key] = id;
    if (key === 'short') delete source.shortCheck;
  }
}

// 只在本次原号成交后第一次核实归属时保存。普通恢复读数不能用于补齐历史缺证。
export function captureKoruFill(book: Book, account: Account, venue: LegacyVenue, sentAt?: number) {
  const s = book.state, source = basisOf(s.job);
  if (!source?.id || !source.filled || source.gateRevoked) return;
  const draft = { ...source };
  captureInitial(s, draft, account, venue, sentAt);
  if (draft.gate !== source.gate || draft.short !== source.short) {
    book.update(next => {
      const basis = basisOf(next.job)!;
      Object.assign(basis, draft);
      if (draft.short) delete basis.shortCheck;
    });
  }
}

// 快速对冲可能完全使用私有推送。离开本批前只接收已核实的同一连接和对应成交量。
export function captureMakerGate(book: Book, link: MakerLink) {
  const { job, binding, bindingVersion, owned } = book.state;
  const source = basisOf(job), seen = link.verified;
  if (!job || !binding || !source || source.action !== 'open' || source.before !== '0' ||
      book.blocked || !seen || seen.uid !== binding.uid || link.job !== job.id || link.binding !== bindingVersion) return;
  const fresh: Partial<Basis> = {};
  for (const v of legs(job)) {
    const key = v === 'GATE' ? 'gate' : 'short', id = seen.positions[v];
    const at = v === 'GATE' ? source.gateAt : source.shortAt;
    if (!at || source[key] || new D(owned[v]).isZero() || seen.quantities?.[v] !== owned[v] ||
        !id || !/^[1-9]\d{0,39}$/.test(id[0]) || !/^\d{13}$/.test(id[1]) || Number(id[1]) > at) continue;
    const identity = digest(JSON.stringify([binding.uid, v, id]));
    if (key !== 'short' || matchesFirstShort(source, identity)) fresh[key] = identity;
  }
  if (fresh.gate || fresh.short) book.update(s => {
    const basis = basisOf(s.job)!;
    Object.assign(basis, fresh);
    if (fresh.short) delete basis.shortCheck;
  });
}

// 更正已拒或已核零的原号时，页面版本相同只证明两次所见一致。仍须核实原批归属，
// 仅原本全户为空的首次建空可补录身份，且不得覆盖已见换仓或其他组的份额。
export function verifyKoruCorrectionPositions(s: Ledger, a: Account, order: Order, sentAt: number) {
  const job = s.job!, basis = basisOf(job), short = job.plan.short;
  const fail = (): never => { throw conflict('原号成交后的持仓身份或更新时间无法确认'); };
  if (!basis || !s.activePair || basis.gateRevoked || a.uid !== s.binding?.uid ||
      basis.binding !== s.bindingVersion || basis.job !== job.id || basis.action !== job.plan.action ||
      basis.pair !== pairKey(s.activePair) || basis.pair !== pairKey(resolvePair(job.plan))) return fail();
  const meta = makerBase(a);
  for (const v of legs(job)) {
    if (vetoed(basis, v, a)) return fail();
    // 最后一笔只减后全户为空时接口没有仓号或版本，仍由调用方双读完整列表并逐腿比对。
    if (total(a, v).isZero()) continue;
    if (!a.positionVersion || (v === order.venue && (meta?.positionUpdates[v] ?? 0) < order.at)) return fail();
    if (v === short && !basis.short) {
      const id = closePositionId(a, short), created = Number(meta?.positions[short]?.[1]);
      if (!basis.flatShort || basis.shortAt || !basis.gate || basis.action !== 'open' ||
          order.venue !== short || order.side !== 'SELL' || order.reduceOnly ||
          !new D(s.owned[short]).isZero() || !total(a, short).neg().eq(order.filled) ||
          !id || !Number.isSafeInteger(created) || created < sentAt || created > order.at ||
          (basis.firstShort && (basis.firstShort.text !== order.text || basis.firstShort.identity !== id))) return fail();
      return id;
    }
    if (koruPositionStatus(s, a, v) !== 'same') return fail();
  }
}

function koruPositionStatus(s: Ledger, account: Account, venue: LegacyVenue) {
  const source = basisOf(s.job);
  if (source && account.uid === s.binding?.uid && vetoed(source, venue, account)) return 'changed';
  const expected = venue === 'GATE' ? source?.gate : source?.short;
  const actual = originalId(account, venue);
  if (!source || !expected || !actual || !account.positionVersion || account.uid !== s.binding?.uid ||
      source.binding !== s.bindingVersion || source.job !== s.job?.id) return 'missing';
  const lastFill = venue === 'GATE' ? source.gateAt : source.shortAt;
  if (lastFill && (makerBase(account)?.positionUpdates[venue] ?? 0) < lastFill) return 'lag';
  return actual === expected ? 'same' : 'changed';
}

type Observer = Pick<Runtime, 'book' | 'positionEpoch' | 'positionStateEpoch' | 'positionSegment' | 'latestAccount'>;
type Origin = { epoch: number; state: number; held: boolean };
type Window = { job: string; binding: string; text?: string; legs: Map<LegacyVenue, Origin> };
const observed = new WeakMap<Book, Window>();

// 读取前固定起点。进程内只在新原号通过旧依据核对后换批，不能在首次核仓时重置计数。
function startWindow(rt: Observer, first: boolean) {
  const { book } = rt, job = book.state.job!, source = basisOf(job);
  const prior = observed.get(book);
  if (prior?.job === job.id && prior.binding === book.state.bindingVersion && prior.text === source?.text) return prior;
  const window: Window = { job: job.id, binding: book.state.bindingVersion, text: source?.text, legs: new Map() };
  const latest = rt.latestAccount?.();
  for (const v of legs(job)) {
    const symbol = legacyKoruSymbol(v);
    const restart = source && !first;
    window.legs.set(v, {
      epoch: restart ? 0 : rt.positionEpoch?.(symbol) ?? 0,
      state: restart ? 0 : rt.positionStateEpoch?.(symbol) ?? 0,
      held: restart ? !new D(book.state.owned[v]).isZero() && !(v === job.plan.short && awaitingKoruShort(book.state))
        : latest ? accountPosFor(latest, symbol) !== '0' : false,
    });
  }
  observed.set(book, window);
  return window;
}

export function rememberKoruPositions(rt: Runtime) {
  startWindow(rt, true);
}

function stopPlan(s: Ledger, reason: string, at: number) {
  const job = s.job!;
  revokeJobResume(s);
  if (job.status === 'running') job.status = 'review';
  job.nextAt = null;
  job.message = reason + '，已停止自动恢复，请人工核对后继续';
  job.updatedAt = at;
}

export function stopKoruPlan(book: Book, reason: string, at: number) {
  book.update(s => stopPlan(s, reason, at));
}

function revokeGate(book: Book) {
  const source = basisOf(book.state.job);
  if (!source || source.gateRevoked) return;
  book.update(s => {
    const job = s.job!;
    if (job.autoResume) delete job.autoResume.restoreClose;
    const basis = basisOf(job)!;
    delete basis.gate;
    basis.gateRevoked = true;
  });
}

// 只允许已入账成交对应的首次建仓或归零。换号只能发生在空转非空的第一条回报内。
function positionIssue(rt: Observer, v: LegacyVenue, origin: Origin, source: Basis | undefined) {
  const symbol = legacyKoruSymbol(v);
  const state = rt.positionStateEpoch?.(symbol) ?? 0, epoch = rt.positionEpoch?.(symbol) ?? 0;
  const entry = source?.action === 'open' && !origin.held && (v === 'GATE' ? source.flatGate && source.gateAt : source.flatShort && source.shortAt);
  const exit = origin.held && new D(rt.book.state.owned[v]).isZero() && (v === 'GATE' ? source?.gateAt : source?.shortAt);
  if (state !== origin.state && (state !== origin.state + 1 || !(entry || exit))) return 'changed';
  if (entry && rt.positionSegment) {
    const first = rt.positionSegment(symbol);
    // 重启后首读可能直接非空，转换次数仍为零。缺证不能靠之后读数补齐。
    if (first && first.epoch !== epoch) return 'changed';
    if (first && !first.complete) return 'missing';
    if (state !== origin.state) return first ? undefined : 'missing';
  }
  if (epoch !== origin.epoch) return 'changed';
}

// 计划与自动修复共同核对实际合约和全户数量。私有快速对冲已有推送守卫，全户读数只可否决。
export function koruDispatchGuard(rt: Observer, revoke: (reason: string) => void) {
  const { book } = rt, job = book.state.job!, window = startWindow(rt, false);
  return (account?: Account, reduceOnly = false) => {
    const s = book.state, current = basisOf(s.job);
    // 首腿从预检至临发仍属旧窗口。意图已写入新批时，不能丢掉上一批已核实的开平转换。
    const source = current?.text === window.text ? current : basisOf(job);
    if (s.job?.id !== job.id || s.bindingVersion !== window.binding) throw conflict('任务或账户已变化');
    const latest = rt.latestAccount?.();
    const closeReduction = reduceOnly && job.plan.action === 'close';
    for (const v of [job.plan.short, 'GATE'] as const) {
      if (closeReduction && v === 'GATE' && source?.gateRevoked) continue;
      const held = !new D(s.owned[v]).isZero() || (v === 'GATE' ? source?.flatGate === false : source?.flatShort === false);
      const other = held && latest && koruPositionStatus(s, latest, v) === 'changed';
      const issue = other ? 'changed' : positionIssue(rt, v, window.legs.get(v)!, source);
      if (issue) {
        const reason = v + ' 持仓编号或创建时间' + (issue === 'missing' ? '缺失或变化' : '已变化');
        if (closeReduction && v === 'GATE') revokeGate(book);
        else revoke(reason);
        throw issue === 'missing' ? missing(v) : conflict(reason);
      }
    }
    if (!account || !rt.latestAccount) return;
    if (!latest || latest.uid !== account.uid || account.uid !== s.binding?.uid || latest.at < account.at) {
      throw conflict('全户持仓读数缺失或滞后，请重新核对');
    }
    for (const v of legs(job)) {
      const symbol = legacyKoruSymbol(v), qty = total(account, v);
      if (!qty.eq(accountPosFor(latest, symbol)) || !qty.eq(latest.positions[v])) throw conflict('全户持仓数量已变化');
      if (qty.isZero() || (closeReduction && v === 'GATE' && source?.gateRevoked)) continue;
      const raw = closePositionId(latest, v);
      if (!raw || originalId(account, v) !== raw) {
        const base = makerBase(raw ? account : latest), pair = base?.positions[v];
        if (pair?.[0] && pair[1] && !base?.positionUpdates[v]) {
          throw conflict(v + ' 持仓更新缺少有效的交易所时间，请人工核对');
        }
        throw missing(v);
      }
      if (koruPositionStatus(s, latest, v) === 'lag') throw conflict(v + ' 持仓更新时间早于已确认成交');
      // 首次建仓已可核实。即使交易所重用了上个空仓前的仓号，也不能再放行一次身份变化。
      const origin = window.legs.get(v)!;
      if (!origin.held && source?.action === 'open' && (v === 'GATE' ? source.gateAt : source.shortAt)) {
        origin.held = true;
        origin.epoch = rt.positionEpoch?.(symbol) ?? 0;
        origin.state = rt.positionStateEpoch?.(symbol) ?? 0;
      }
    }
  };
}

export function checkKoruResidualIdentity(book: Book, account: Account, at: number, giveUp?: (reason: string) => void) {
  const s = book.state, job = s.job, source = basisOf(job);
  if (!job || !source || s.closeReview || job.pending || job.ioc ||
      !Number.isSafeInteger(account.at) || account.at > at || at - account.at >= 6000) return;
  const { plan } = job;
  const paired = matched(s.owned, plan.short);
  const venue = ([plan.short, 'GATE'] as const).find(v => !new D(s.owned[v]).isZero() &&
    (koruPositionStatus(s, account, v) === 'changed' || (paired && v === 'GATE' && source.gateRevoked)));
  if (!venue) return;
  if (venue === 'GATE' && plan.action === 'close' && !paired && !isFokMode(plan.mode)) {
    revokeGate(book);
    return;
  }
  const reason = venue + ' 持仓编号或创建时间已变化';
  if (giveUp) giveUp(reason);
  else stopKoruPlan(book, reason, at);
  throw conflict(book.state.job!.message);
}

export function requireKoruHedge(s: Ledger, account: Account) {
  const job = s.job!;
  if (job.pendingHedge?.manual && job.koruPlanBasis?.manualBatch !== job.pendingHedge.batchId) {
    throw conflict('补对冲确认与当前批次不符，请重新确认');
  }
  if (job.autoResume?.generic || (!job.autoResume && !job.koruPlanBasis)) return;
  for (const v of legs(job)) {
    if (!new D(s.owned[v]).isZero()) requireKoruPosition(s, account, v);
  }
}

export function requireKoruReduction(s: Ledger, account: Account, venue: LegacyVenue) {
  const job = s.job!, { plan } = job, source = job.autoResume?.koruBasis;
  const opening = plan.action === 'open', pair = resolvePair(plan);
  const batch = source && (isFokMode(plan.mode) ? koruFokBatch(source.text)
    : makerBatch(source.text, MAKER_MODES[plan.mode].tif)?.id);
  if (!source?.id || !source.filled || !source.gateAt || !batch || !source.text.startsWith('koru-') ||
      source.job !== job.id || source.binding !== s.bindingVersion || source.until !== job.validUntil ||
      source.action !== plan.action || !isLegacyExecution(plan) || pair.legB.venue !== plan.short ||
      !s.activePair || source.pair !== pairKey(s.activePair) || source.pair !== pairKey(pair) ||
      (job.pendingHedge && job.pendingHedge.batchId !== batch) || venue !== (opening ? 'GATE' : plan.short)) {
    throw conflict('本批原单或持仓身份依据缺失或变化，请人工核对');
  }
  const before = new D(source.before), progress = new D(job.done).minus(source.done);
  const filled = new D(source.filled), remaining = filled.minus(source.reduced ?? '0');
  if (progress.lt(0) || remaining.lte(progress) || filled.gt(plan.slice) ||
      !before.plus(opening ? remaining : filled.neg()).eq(s.owned.GATE) ||
      !before.plus(opening ? progress : progress.neg()).eq(new D(s.owned[plan.short]).neg())) {
    throw conflict('本批原单与只减持仓进度不符，请人工核对');
  }
  requireKoruPosition(s, account, venue);
}

function requireKoruPosition(s: Ledger, account: Account, venue: LegacyVenue) {
  const status = koruPositionStatus(s, account, venue);
  if (status === 'lag') throw conflict(venue + ' 持仓更新时间早于已确认成交');
  if (status !== 'same') throw conflict(venue + ' 持仓编号或创建时间缺失或变化，请人工核对');
}

const fieldId = (uid: string, symbol: string, index: number, value: string) =>
  value && digest(JSON.stringify([uid, symbol, index, value]));

function vetoed(source: Basis, venue: LegacyVenue, account: Account) {
  const hint = source.positionVeto?.[venue];
  if (!hint) return hint === null;
  const symbol = legacyKoruSymbol(venue);
  return positionIdentityFor(account, symbol)?.some((v, i) =>
    v && hint[i] && fieldId(account.uid, symbol, i, v) !== hint[i]);
}

// 读账开始时固定原批和首次建空的子单。列表不完整只保留实际出现的反证，不推断空仓、不动在途原号。
export function watchKoruVeto(book: Book, now: () => number) {
  // 暂停或人工继续等价差会将依据转存至原计划。读写沿用同一原批，不恢复自动授权。
  const { job, binding, bindingVersion } = book.state, start = basisOf(job);
  if (!job || !binding || !start || job.autoResume?.generic ||
      (job.pendingHedge?.manual && start.manualBatch !== job.pendingHedge.batchId)) return;
  const first = openingShort(job, start);
  return (fact: PositionVeto) => {
    const s = book.state, current = s.job, source = basisOf(current), at = now();
    if (!source || !current || current.id !== job.id || current.autoResume?.generic ||
        source.manualBatch !== start.manualBatch ||
        (current.pendingHedge?.manual && source.manualBatch !== current.pendingHedge.batchId) ||
        source.text !== start.text || source.job !== job.id || source.binding !== bindingVersion ||
        s.bindingVersion !== bindingVersion || fact.uid !== binding.uid || fact.uid !== s.binding?.uid ||
        source.pair !== start.pair || !s.activePair || source.pair !== pairKey(s.activePair) ||
        source.pair !== pairKey(resolvePair(current.plan)) || source.until !== start.until ||
        !Number.isSafeInteger(fact.at) || fact.at > at || at - fact.at >= 6000) return;
    const v = legs(current).find(leg => legacyKoruSymbol(leg) === fact.symbol);
    if (!v || (v !== 'GATE' && !start.short && (!first || (source.short &&
        !current.lastOrders.some(o => o.text === first && o.terminal && o.filled !== '0'))))) return;
    const [id, created] = fact.identity;
    const hash = id && created ? digest(JSON.stringify([fact.uid, v, fact.identity])) : null;
    const expected = v === 'GATE' ? source.gate : source.short;
    if (!expected) {
      if (v === 'GATE' || !source.flatShort || !first || first !== openingShort(current, source)) return;
      const previous = source.firstShort?.text === first ? source.firstShort.identity : undefined;
      if (previous === null || previous === hash) return;
      book.update(draft => {
        basisOf(draft.job)!.firstShort = { text: first, identity: previous === undefined ? hash : null };
      });
      return;
    }
    const saved = source.positionVeto?.[v];
    if (saved === null || hash === expected || (!id && !created)) return;
    // 旧依据只保留两字段合并摘要。若反证仅含单字段，待完整回报逐项对比，不拼接成认仓依据。
    const fields: [string, string] = [fieldId(fact.uid, fact.symbol, 0, id), fieldId(fact.uid, fact.symbol, 1, created)];
    const changed = !!hash || fields.some((value, i) => value && saved?.[i] && value !== saved[i]);
    if (!changed && fields.every((value, i) => !value || value === saved?.[i])) return;
    book.update(draft => {
      const basis = basisOf(draft.job)!;
      (basis.positionVeto ??= {})[v] = changed ? null : [fields[0] || saved?.[0] || '', fields[1] || saved?.[1] || ''];
      // 此次写入本身会改变临发版本，不能等版本检查通过后才撤权。已发与否仍由原号流程确认。
      const hedge = draft.job!.autoResume?.koruHedge;
      if (changed && v === 'GATE' && draft.inBatch && basis.action === 'open' &&
          hedge && draft.job!.pending?.text === hedge) {
        stopPlan(draft, 'GATE 持仓编号或创建时间已变化', at);
      }
    });
  };
}
