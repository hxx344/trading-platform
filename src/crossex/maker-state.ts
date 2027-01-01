import type Decimal from '../vendor/decimal.mjs';
import { AssetDecimal, assetEvidence, assetLabel, classify, cleanMakerFields, cleanMakerReport, completeOpenOrderList, inspectAuxiliary, inspectPoolRow,
  fokZeroKey, makerBase, pooledRow, POST_ONLY_REJECTION, primaryAssetLimits, pushedOrder, verifiedAssets, type AssetEvidence } from './client.ts';
import { FULL_FILL_TIME_SKEW_MS, sameFillAverage, sumObservedTrades, tradeAmountConflict, truncation } from './evidence-facts.ts';
import { Exact, forcedPrefix } from './fill-progress.ts';
import { capturePush, validateReport, watchEvidence } from './evidence.ts';
import { D, matched } from './guards.ts';
import { logCheck } from './open-retry.ts';
import { conflict, digest, venues, type Book, type FillSample, type PendingEvidence } from './ledger.ts';
import type { Market, Quote } from './market.ts';
import { accountPosFor, intentSymbol, isLegacyKoruPair, isLegacyVenue, legacyKoruSymbol, resolvePair, splitKoruOpen, splitOpenPlan } from './pair.ts';
import { makerFilledGateCost, makerOrderIM, makerReservation, marketHedgeDebit, reserveChange, type MarketHedgeRisk } from './pricing.ts';
import { canReconnect, type PrivatePush } from './private-stream.ts';
import { mentionsOrderText } from './order-identity.ts';
import { sameOrderContract } from './order-contract.ts';
import { iocBatch, makerBatch, usesKoruOpenRecovery, usesMarketHedge, type Account, type CrossExClient, type Intent, type Job, type LegacyVenue, type Order } from './types.ts';

type Open = NonNullable<CrossExClient['openMaker']>;
export type MakerLink = Awaited<ReturnType<Open>> & {
  job: string; binding: string; version: number;
  reconnects: number;
  lastGroup: Order[];
  recent?: {
    samples: Map<string, Map<string, FillSample>>;
    trades: Map<string, PendingEvidence['pendingTrades']>;
    tradeRechecks: Map<string, number>;
    cancelStarts: Map<string, number>;
    fillTimes?: Partial<Record<LegacyVenue, number>>;
    increments?: Map<string, Pick<Order, 'id' | 'filled' | 'at'>>;
    repairedAtDone?: string;
  };
  idleAssetIssue?: AssetNotice;
  assetFeed?: AssetFeed;
  // 仅供平仓被拒后的买开审计。不能让资产余额阻塞原只减委托。
  closeFeed?: AssetFeed;
  closeEcho?: { text: string; push(row: Row, at: number, now: number): void; settle(order: Order): void };
  idleAvailable?: { at: number; value: string };
  repairLimits?: { at: number; value: string }[];
  verified?: {
    version: number;
    positions: Partial<Record<LegacyVenue, [string, string]>>;
    quantities?: Record<LegacyVenue, string>;
    leverage?: Record<LegacyVenue, string>;
    base?: Account;
    singleUsdt?: boolean;
    settledOrders?: Order[];
    uid?: string;
  };
  notify?: PrivatePush;
  remember?: (order: Order, trades: PendingEvidence['pendingTrades']) => void;
  checkTerminal?: (slot: Slot, order: Order) => void;
  inspectList?: (orders: readonly Order[], lagging: boolean, snapshot?: Account) => void;
  lost?: () => void;
  close(): void;
};
export const MAX_MAKER_RECONNECTS = 2;

// 报价副本只关联原始核仓来源，不把过滤后的挂单列表标为完整，也不授予资产审计凭据。
const positionSources = new WeakMap<Account, Account>();
export function makerPositionSource(view: Account) {
  return positionSources.get(view) ?? view;
}
export function makerRiskView(a: Account, changes: Partial<Pick<Account, 'openOrders' | 'available' | 'openBlocked'>>) {
  const view = { ...a, ...changes };
  positionSources.set(view, makerPositionSource(a));
  return view;
}

export function validIdentity(a: Account, v: LegacyVenue) {
  const source = makerBase(a), pair = source?.positions[v], updated = source?.positionUpdates[v];
  return !!pair && /^[1-9]\d{0,39}$/.test(pair[0]) && /^\d{13}$/.test(pair[1]) &&
    !!updated && Number(pair[1]) <= updated && updated <= Date.now();
}

export function closePositionId(a: Account, v: LegacyVenue) {
  if (validIdentity(a, v)) return digest(JSON.stringify([a.uid, v, makerBase(a)!.positions[v]]));
}

export function verifyReconnectedPositions(link: MakerLink, account: Account) {
  if (!link.reconnects) return;
  const current = makerBase(account)?.positions;
  for (const venue of venues) {
    if (new D(account.positions[venue]).isZero()) continue;
    const prior = link.verified?.positions[venue], actual = current?.[venue];
    if (!prior?.[0] || !prior[1] || prior[0] !== actual?.[0] || prior[1] !== actual[1]) {
      throw conflict('重连后 ' + venue + ' 持仓编号或创建时间已变化或缺失，请核实归属');
    }
  }
}

export function recordVerifiedIdleLink(link: MakerLink, account: Account, owned: Record<LegacyVenue, string>, settled?: readonly Order[]) {
  const currentMeta = makerBase(account);
  link.verified = {
    version: link.version,
    positions: { ...link.verified?.positions, ...currentMeta?.positions },
    quantities: { ...owned },
    leverage: { ...account.leverage },
    base: { ...account, openOrders: [] },
    singleUsdt: Boolean(currentMeta?.singleUsdt),
    settledOrders: settled ? [...settled] : link.verified?.settledOrders,
    uid: account.uid,
  };
}

function inspectPrimaryPush(row: Row) {
  let issue = '';
  const reject = (field: string, cause: string) => {
    issue ||= '单一 USDT 资产推送 asset.' + field + ' ' + cause + '（' + assetLabel(row.coin) + '）';
  };
  if (!cleanMakerFields(row)) reject('coin', '带有错误或拒绝标记');
  if (row.exchange_type != null && row.exchange_type !== 'CROSSEX') reject('exchange_type', '账户类型不符');
  const read = (field: string) => {
    if (row[field] == null) return;
    try { return decimal(row[field]); } catch { reject(field, '格式无效'); }
  };
  for (const field of ['price', 'liability', 'borrowing_initial_margin', 'borrowing_maintenance_margin']) {
    const value = read(field);
    if (value && !value.eq(field === 'price' ? 1 : 0)) reject(field, field === 'price' ? '折算价格不符' : '非零');
  }
  const { conflicts, balanceLimit, equityLimit } = primaryAssetLimits(row);
  const available = read('available_balance') ?? (balanceLimit === undefined ? undefined : new D(balanceLimit));
  const equity = read('equity') ?? (equityLimit === undefined ? undefined : new D(equityLimit));
  const im = read('futures_initial_margin'), mm = read('futures_maintenance_margin');
  if (im?.lt(0)) reject('futures_initial_margin', '为负');
  if (mm?.lt(0)) reject('futures_maintenance_margin', '为负');
  if (available?.lte(0)) reject(row.available_balance == null ? 'balance' : 'available_balance', '可用余额不足');
  if (equity?.lte(0)) reject('equity', '权益不足');
  if (equity && mm && equity.lte(mm)) reject('futures_maintenance_margin', '维持保证金不足');
  if (equity && im && equity.lte(im)) reject('futures_initial_margin', '初始保证金不足');
  if (conflicts.length) {
    const detail = '资产推送 asset.' + conflicts.join('，') + '（USDT）';
    issue = issue ? issue + '，' + detail : detail;
  }
  return { available, equity, im, mm, issue };
}

type AssetNotice = { at: number; reason: string; retryable: boolean };
type AssetFeed = {
  pending: Map<string, AssetEvidence>;
  zeros: Map<string, string>;
  limits: Map<string, AssetEvidence>;
  exposed?: Set<string>;
  gap?: AssetNotice;
  version: number;
  pooled: boolean;
  debts?: Map<string, string>;
};

// A push that overlaps a read only invalidates that read. New debt, a negative
// balance or an exhausted row is a risk change, never a harmless overlap.
export function harmlessAssetOverlap(feed: AssetFeed | undefined) {
  return !!feed && !feed.gap && [...feed.pending].every(([key, row]) =>
    !new D(row.debt ?? 0).gt(feed.debts?.get(key) ?? 0) &&
    [row.available, row.balance, row.equity].every(n => n === undefined || new D(n).gt(0) || feed.debts?.has(key)));
}

// Mark and PnL may change between frames. Retain the adverse difference
// without requiring perpetual exact equality or granting any credit.
function pushedChange(row: AssetEvidence, pushed: AssetEvidence) {
  const px = new AssetDecimal(row.price ?? 0);
  const high = AssetDecimal.max(pushed.price ?? px, px);
  const low = AssetDecimal.min(pushed.lowPrice ?? px, px);
  const net = AssetDecimal.min(pushed.equity ?? row.equity ?? 0, row.equity ?? 0);
  return {
    high,
    drop: px.times(row.equity ?? 0).minus(net.times(net.lt(0) ? high : low)),
    im: high.times(AssetDecimal.max(row.initial, pushed.initial)).minus(px.times(row.initial)),
    mm: high.times(AssetDecimal.max(row.maintenance, pushed.maintenance)).minus(px.times(row.maintenance)),
  };
}

function pushedLimit(a: Account, meta: NonNullable<ReturnType<typeof makerBase>>, loss: InstanceType<typeof AssetDecimal>, extra: InstanceType<typeof AssetDecimal>, upkeep: InstanceType<typeof AssetDecimal>) {
  const equity = new AssetDecimal(meta.equityLimit).minus(loss);
  const cap = AssetDecimal.min(new AssetDecimal(a.available).minus(loss).minus(extra), equity.minus(a.initialMargin).minus(extra));
  return { cap: AssetDecimal.max(0, cap), short: equity.lte(new AssetDecimal(meta.maintenanceFloor).plus(upkeep)) || cap.lte(0) };
}

// Only estimates whether a live order may wait for another read. Never a budget
// for new orders: checkAssetFeed still has to verify the pushed rows.
function pendingAvailable(feed: AssetFeed, a: Account) {
  const meta = makerBase(a);
  if (!meta) return;
  let loss = new AssetDecimal(0), extra = new AssetDecimal(0), upkeep = new AssetDecimal(0);
  // A verified snapshot already carries the retained limits.
  for (const [key, pushed] of [...feed.pending, ...(meta.assetIssue ? feed.limits : [])]) {
    const row = meta.assets.get(key);
    if (!row) return;
    const { high, drop, im, mm } = pushedChange(row, pushed);
    const lag = (field: 'available' | 'balance') => high.times(new AssetDecimal(row[field] ?? 0).minus(pushed[field] ?? row[field] ?? 0));
    loss = loss.plus(AssetDecimal.max(drop, lag('balance'), lag('available').minus(im)));
    extra = extra.plus(im);
    upkeep = upkeep.plus(mm);
  }
  const { cap, short } = pushedLimit(a, meta, loss, extra, upkeep);
  return short ? '0' : cap.toFixed();
}

// No amounts leave this connection. A currency push can retire the old
// spending authority, never replace the account-wide margin calculation.
function observePool(feed: AssetFeed, row: Row, uid: string) {
  const value = assetEvidence(row);
  if (row.coin !== 'USDT' && !feed.exposed?.has(value.key) && !feed.pending.has(value.key) && !inspectAuxiliary(row, uid)) {
    if (feed.zeros.size >= 128 && !feed.zeros.has(value.key)) return { reason: '资产推送场所和币种数量超过核验上限', retryable: false };
    feed.zeros.set(value.key, value.label);
    return;
  }
  const issue = inspectPoolRow(row, uid);
  if (issue && !issue.retryable) {
    const field = row.coin === 'USDT' && issue.reason.includes('liability 非零') ? 'liability 非零' : 'coin';
    return { ...issue, reason: '资产推送 asset.' + field + ' ' + value.label + '，' + issue.reason };
  }
  if (issue) feed.gap ??= { ...issue, at: Date.now(), reason: '资产推送 asset.coin ' + value.label + '，' + issue.reason };
  if (!feed.pending.has(value.key) && !feed.limits.has(value.key) && feed.pending.size + feed.limits.size >= 128) {
    return { reason: '资产推送场所和币种数量超过核验上限', retryable: false };
  }
  if (row.coin !== 'USDT' || pooledRow(row)) feed.pooled = true;
  const prior = feed.pending.get(value.key) ?? feed.limits.get(value.key);
  // A missing field cannot erase a liability that has not yet reached REST.
  if (prior) {
    if (prior.debt !== undefined) value.debt = D.max(prior.debt, value.debt ?? 0).toFixed();
    if (prior.available !== undefined) value.available = D.min(prior.available, value.available ?? prior.available).toFixed();
    if (prior.balance !== undefined) value.balance = D.min(prior.balance, value.balance ?? prior.balance).toFixed();
    if (prior.equity !== undefined) value.equity = D.min(prior.equity, value.equity ?? prior.equity).toFixed();
    value.initial = D.max(prior.initial, value.initial).toFixed();
    value.maintenance = D.max(prior.maintenance, value.maintenance).toFixed();
    if (prior.price !== undefined) value.price = D.max(prior.price, value.price ?? prior.price).toFixed();
    if (prior.lowPrice !== undefined) value.lowPrice = D.min(prior.lowPrice, value.lowPrice ?? prior.lowPrice).toFixed();
    if (value.debt === prior.debt && value.balance === prior.balance && value.available === prior.available &&
        value.initial === prior.initial && value.maintenance === prior.maintenance && value.price === prior.price &&
        value.lowPrice === prior.lowPrice && value.equity === prior.equity) return;
  }
  feed.limits.delete(value.key);
  feed.pending.set(value.key, value);
  feed.version++;
}

export function checkAssetFeed(link: MakerLink, a: Account, before: number | undefined, book: Book, feed = link.assetFeed) {
  const meta = makerBase(a);
  if (!feed || !meta || meta.assetIssue) return;
  if (before !== undefined && before !== feed.version) return '读取期间专户资产已更新';
  for (const [key, label] of feed.zeros) {
    const row = meta.assets.get(key);
    if (row && [row.equity, row.balance, row.available].some(n => n && new AssetDecimal(n).gt(0))) {
      return '资产推送 ' + label + ' 余额已归零，accounts.assets 仍显示正余额';
    }
  }
  let loss = new AssetDecimal(0), extra = new AssetDecimal(0), upkeep = new AssetDecimal(0);
  const uncovered = new Map<string, AssetEvidence>();
  for (const [key, pushed] of [...feed.pending, ...feed.limits]) {
    const current = meta.assets.get(key);
    // 平仓释放保证金会提高可用额。仅对完整单一 USDT 账户，按推送与账户的差额
    // 继续扣减，保留其他组合已经预留的额度。低值留在 limits，后续复查也不能多花。
    const lower = current?.available !== undefined && pushed.available !== undefined &&
      new AssetDecimal(pushed.available).lt(current.available);
    const capClose = lower && feed === link.closeFeed && meta.singleUsdt && !feed.pooled && !feed.gap &&
      key === 'CROSSEX/USDT' && new AssetDecimal(pushed.available!).gt(0);
    const field = !current ? '资产行' :
      pushed.debt !== undefined && new D(pushed.debt).gt(current.debt ?? 0) ? 'liability' :
      pushed.available !== undefined && (current.available === undefined || (lower && !capClose)) ? 'available_balance' :
      pushed.balance !== undefined && (current.balance === undefined || new D(pushed.balance).lt(current.balance)) ? 'balance' : '';
    if (field) return (feed.gap ? feed.gap.reason + '，' : '') + '资产推送 ' + pushed.label + ' ' + field + ' 尚未由 accounts.assets 核实';
    if (!current) continue;
    if (capClose) {
      const delta = new AssetDecimal(current.available!).minus(pushed.available!);
      a.available = AssetDecimal.max(0, new AssetDecimal(a.available).minus(delta)).toFixed();
      uncovered.set(key, pushed);
    }
    const { drop, im, mm } = pushedChange(current, pushed);
    if (drop.gt(0) || im.gt(0) || mm.gt(0)) uncovered.set(key, pushed);
    loss = loss.plus(drop);
    extra = extra.plus(im);
    upkeep = upkeep.plus(mm);
  }
  const singleUsdt = meta.singleUsdt;
  if (uncovered.size) {
    const { cap, short } = pushedLimit(a, meta, loss, extra, upkeep);
    if (short) {
      a.openBlocked ||= '资产推送收紧后专户保证金不足，' + [...uncovered.values()].map(v => v.label).slice(0, 6).join('、');
    }
    a.available = cap.toFixed();
    meta.singleUsdt = false;
  }
  const gap = feed.gap;
  if (gap && !book.blocked && book.state.job?.id === link.job) {
    book.update(s => logCheck(s.job!, gap.at, gap.reason, a.openBlocked || '已通过 accounts.assets 核实，按收紧后的全户额度检查'));
  }
  feed.limits = uncovered;
  feed.pending.clear();
  feed.zeros.clear();
  feed.exposed = new Set([...meta.assets].filter(([, row]) => [row.equity, row.balance, row.debt, row.available]
    .some(value => value && value !== '0')).map(([key]) => key));
  feed.gap = undefined;
  feed.debts = new Map([...meta.assets].flatMap(([key, row]) => row.debt && new D(row.debt).gt(0) ? [[key, row.debt] as const] : []));
  feed.pooled = !(feed === link.closeFeed ? singleUsdt : meta.singleUsdt);
}

function auxiliaryPush(row: Row, user: string) {
  const issue = inspectAuxiliary(row, user);
  return issue && { ...issue, reason: '单一 USDT 资产推送 asset.coin ' + assetLabel(row.coin) + '，' + issue.reason };
}

// Retain the first observation and the first hard veto after a gap, even
// before subscription completes. Do not store raw frames or exchange clocks.
function observeAsset(prior: AssetNotice | undefined, issue: Pick<AssetNotice, 'reason' | 'retryable'>): AssetNotice {
  const at = Date.now();
  if (!prior) return { at, ...issue };
  if (!prior.retryable || issue.retryable) return prior;
  return { at: prior.at, retryable: false, reason: prior.reason + '，随后于 ' + new Date(at).toISOString() + ' 收到' + issue.reason };
}

export async function connectMaker(open: Open, job: string, binding: string, auditUid?: string, prior?: MakerLink, clock = Date.now,
  auditClose = false): Promise<MakerLink> {
  let link: MakerLink | undefined;
  const assetFeed = auditUid ? prior?.assetFeed ?? { pending: new Map<string, AssetEvidence>(), zeros: new Map<string, string>(),
    limits: new Map<string, AssetEvidence>(), version: 0, pooled: false } : undefined;
  let earlyUpdates = 0, earlyAsset: AssetNotice | undefined;
  const { ws, prices } = await open((channel, row, at) => {
    if (link?.notify && !(auditClose && channel === 'asset')) return link.notify(channel, row, at);
    // The next full read must cover asset-only activity. Never acknowledge
    // order/position activity with that read or clear an earlier hard veto.
    if (channel === 'asset' && auditUid && assetFeed) {
      const primary = row.coin === 'USDT';
      const multi = pooledRow(row) || assetFeed.pooled;
      const risk = !multi && primary && inspectPrimaryPush(row).issue;
      const zero = !primary && !pooledRow(row) ? auxiliaryPush(row, auditUid) : undefined;
      const issue = risk ? { reason: risk, retryable: false } :
        zero && !zero.retryable ? zero : observePool(assetFeed, row, auditUid);
      if (!issue) return;
      if (issue.reason) {
        if (link) link.idleAssetIssue = observeAsset(link.idleAssetIssue ?? assetFeed.gap, issue);
        else earlyAsset = observeAsset(earlyAsset ?? assetFeed.gap, issue);
      }
      if (link) link.version++;
      else earlyUpdates++;
      return;
    }
    if (link && channel === 'order' && link.closeEcho &&
        mentionsOrderText(row, link.closeEcho.text)) {
      link.closeEcho.push(row, at, clock());
      link.version++;
      return;
    }
    if (link && !link.idleAssetIssue && isHarmlessIdlePush(link, channel, row, at, clock())) return;
    if (link) link.version++;
    else earlyUpdates++;
  }, () => { link?.prices.close(); link?.lost?.(); }).catch(() => {
    throw conflict('CrossEx 私有通道未就绪，请检查权限与连接，未挂单' +
      (earlyAsset ? '，' + new Date(earlyAsset.at).toISOString() + ' ' + earlyAsset.reason : ''));
  });
  const recent = prior?.job === job && prior.binding === binding && prior.ws.uid === ws.uid ? prior.recent : undefined;
  link = { ws, prices, job, binding,
    repairLimits: prior?.job === job && prior.binding === binding && prior.ws.uid === ws.uid ? prior.repairLimits : undefined,
    version: earlyUpdates, idleAssetIssue: earlyAsset, recent,
    ...(auditClose ? { closeFeed: assetFeed } : { assetFeed }),
    reconnects: 0, lastGroup: [], close() { ws.close(); prices.close(); } };
  return link;
}

type Row = Record<string, unknown>;
type Slot = 'pending' | 'ioc';
// Only local classifications reach the job history. No exchange error or payload is copied.
class PushProblem extends Error {}
class LatePush extends PushProblem {
  readonly proof: { order: Order } | { venue: LegacyVenue; at: number } | { lookupId: string; partial?: true };
  constructor(message: string, proof: LatePush['proof']) {
    super(message);
    this.proof = proof;
  }
}
export type PushFault = { at: number; reason: string; late?: LatePush['proof'] };
type Position = { at: number; qty: string; max: string; id: string; created: string };
type Margin = { at: number; available: string; equity: string; initialMargin: string; maintenanceMargin: string };
function decimal(x: unknown) {
  if (typeof x !== 'string' || !/^-?\d{1,30}(?:\.\d{1,36})?$/.test(x)) throw new Error();
  return new D(x);
}
function stamp(x: unknown) {
  if (typeof x !== 'string' || !/^\d{13}$/.test(x)) throw new Error();
  return Number(x);
}
function sameDecimal(a: string | null, b: string | null) {
  return a === b || (a !== null && b !== null && new D(a).eq(b));
}
function sameCumulative(a: Order, b: Order) {
  if (a.executedAmount && b.executedAmount && !new Exact(a.executedAmount).eq(b.executedAmount)) return false;
  if (sameDecimal(a.average, b.average)) return true;
  // 两个回报都已通过原意图字段核验。只沿用本单原规格，不能跨单借用累计额。
  return a.id === b.id && a.text === b.text && sameOrderContract(a, b) &&
    !(a.fillTick && b.fillTick && a.fillTick !== b.fillTick) && sameFillAverage(a.fillTick ? a : b, a, b);
}

function matchesSample(order: Order, sample: FillSample) {
  if (sample.id && sample.id !== order.id) return false;
  if (sample.executedAmount && (order.executedAmount !== undefined
    ? sample.executedAmount !== order.executedAmount
    : !order.average || !new Exact(order.average).times(order.filled).eq(sample.executedAmount))) return false;
  return sameDecimal(order.average, sample.average) || (sample.id === order.id && !!sample.status &&
    sameFillAverage(order, order, { ...sample, filled: order.filled, status: sample.status }));
}

function sameTerminal(a: Order, b: Order) {
  return a.id === b.id && a.status === b.status && new D(a.filled).eq(b.filled) && sameCumulative(a, b) &&
    (a.status !== 'REJECT' || (a.rejection === POST_ONLY_REJECTION) === (b.rejection === POST_ONLY_REJECTION));
}

// 先让推送使版本失效，按原号结清后仅核销这一笔 FOK 的相同核零回声。
// 撤单回声与换腿资格无关。发生过任何其他变动都不能提高已核实版本。
export function watchCloseEcho(link: MakerLink, intent: Intent) {
  if (link.closeEcho?.text === intent.text) return;
  const start = link.version;
  let seen: string | undefined, count = 0, openId: string | undefined, openedAt = 0;
  link.closeEcho = {
    text: intent.text,
    push(row, at, now) {
      if (row.user_id !== link.ws.uid || typeof row.order_id !== 'string' || !Number.isSafeInteger(at) ||
          at > now + 1000 || now - at >= 6000) return;
      try {
        const order = pushedOrder(row, { uid: link.ws.uid, intent, orderId: row.order_id, record() {} });
        if (order.at > now + 1000 || now - order.at >= 6000) return;
        if (!seen && (order.status === 'NEW' || order.status === 'OPEN') && cleanMakerFields(row) &&
            (!openId || openId === order.id)) {
          openId = order.id;
          openedAt = Math.max(openedAt, order.at);
          count++;
          return;
        }
        const key = fokZeroKey(order);
        if (key && (!seen || seen === key)) {
          seen = key;
          count++;
        }
      } catch { /* 其他推送照常使版本失效 */ }
    },
    settle(order) {
      if (order.text !== intent.text) return;
      delete link.closeEcho;
      const key = fokZeroKey(order);
      if (count && key && (!seen || seen === key) && (!openId || (openId === order.id && openedAt <= order.at)) &&
          start === (link.verified?.version ?? 0) && link.version === start + count) {
        link.verified = { positions: {}, ...link.verified, version: link.version };
      }
    },
  };
}

// After a manual resume the retired socket cannot supply lastGroup. Recover
// only an intact, already settled pair from this job, never from positions.
export function settledMakerGroup(job: Job) {
  const gate = job.lastOrders.find(o => o.venue === 'GATE');
  const batch = gate && makerBatch(gate.text, gate.tif);
  if (!gate || !batch || batch.mode !== 'maker' || !gate.terminal || gate.reduceOnly || gate.side !== 'BUY' ||
      (gate.status !== 'FILLED' && gate.status !== 'CANCELLED') || new D(gate.filled).gt(job.done) ||
      intentSymbol(gate) !== legacyKoruSymbol('GATE')) return [];
  const hedges = job.lastOrders.filter(o => iocBatch(o.text) === batch.id);
  if (new D(gate.filled).isZero()) return gate.status === 'CANCELLED' && !hedges.length && gate.average === null ? [gate] : [];
  if (!hedges.length || hedges.some(o => !o.terminal || o.side !== 'SELL' || o.reduceOnly ||
      intentSymbol(o) !== legacyKoruSymbol('BINANCE')) || new Set(hedges.map(o => o.id)).size !== hedges.length) return [];
  return [gate, ...hedges];
}

// These orders were settled before the transport was replaced. Never apply
// them again. Bound the original-ID reads even for a very fragmented fill.
export async function recheckMakerGroup(api: CrossExClient, orders: Order[], checkingPush = false) {
  if (orders.length > 6) throw conflict('断线前同批对冲笔数较多，请手动核对原单');
  const [gate, ...hedges] = orders;
  if (gate && (!hedges.reduce((sum, o) => sum.plus(o.filled), new D(0)).eq(gate.filled) ||
      hedges.some(o => o.venue !== 'BINANCE' || o.orderType !== 'MARKET' || o.status !== 'FILLED'))) {
    throw conflict('断线前的挂单成交与对冲明细不匹配，请核对原单');
  }
  await verifySettledReports(api, orders, checkingPush);
}

// Verify identity and terminal facts only. The caller must first reconcile
// either the complete group or an exact, still unhedged delta.
export async function verifySettledReports(api: CrossExClient, orders: Order[], checkingPush = true) {
  await Promise.all(orders.map(async original => {
    const checked = await api.lookup(original, original.id);
    if (!checked?.terminal || (checkingPush && !cleanMakerReport(checked)) ||
        !sameTerminal(checked, original) || checked.at < original.at ||
        !Number.isSafeInteger(checked.at) || checked.text !== original.text || checked.side !== original.side ||
        !sameOrderContract(checked, original) ||
        checked.tif !== original.tif || checked.reduceOnly !== original.reduceOnly ||
        (checked.orderType ?? 'LIMIT') !== (original.orderType ?? 'LIMIT') ||
        !new D(checked.qty).eq(original.qty) || !sameDecimal(checked.price, original.price)) {
      throw conflict((checkingPush ? '推送复查时' : '重连后') + '原单与已核实的成交不符，请按原号核对');
    }
  }));
}

// Only a reconciled single-asset account can tighten the REST margin budget
// locally. A coin's available balance cannot create new account buying power.
function margin(row: Row, at: number, base: Account): Margin | null {
  try {
    if (row.exchange_type !== 'CROSSEX' || row.coin !== 'USDT' || !decimal(row.price).eq(1) ||
        ![row.borrowing_initial_margin, row.borrowing_maintenance_margin, row.liability].every(x => decimal(x).isZero())) {
      return null;
    }
    const equity = decimal(row.equity), im = decimal(row.futures_initial_margin), mm = decimal(row.futures_maintenance_margin);
    if (im.lt(0) || mm.lt(0)) return null;
    const available = equity.lte(mm) ? new D(0) : D.min(decimal(row.available_balance), equity.minus(im), new D(base.available)
      .minus(D.max(0, im.minus(base.initialMargin))).minus(D.max(0, new D(base.equity).minus(equity))));
    return { at, available: available.toFixed(), equity: equity.toFixed(), initialMargin: im.toFixed(), maintenanceMargin: mm.toFixed() };
  } catch {
    return null;
  }
}

export function limitIdleBalance(link: MakerLink, value: string, at: number, now = Date.now()) {
  const prev = link.idleAvailable && now - link.idleAvailable.at < 6000 ? link.idleAvailable.value : value;
  link.idleAvailable = { at: Math.max(at, link.idleAvailable?.at ?? 0), value: D.min(prev, value).toFixed() };
}

function terminalEchoTime(known: Order, past: Order, history: MakerLink['recent'], now: number) {
  const sent = history?.tradeRechecks.get(known.text) ?? 0;
  const cancel = known.status === 'CANCELLED' ? history?.cancelStarts.get(known.text) ?? 0 : 0;
  return past.at >= Math.max(known.at - FULL_FILL_TIME_SKEW_MS, sent - 1000, cancel - 1000) &&
    past.at <= Math.max(known.at, now) + 1000;
}

function isHarmlessIdlePush(link: MakerLink, channel: string, row: Row, at: number, now = Date.now()): boolean {
  const v = link.verified;
  if (!v || row.attribute === 'ADL' || !cleanMakerFields(row)) return false;
  if (typeof row.user_id === 'string' && v.uid && row.user_id !== v.uid) return false;
  if (!Number.isSafeInteger(at) || at <= 0 || at > now + 1000 || now - at >= 6000) return false;
  if (channel === 'asset') {
    if (!v.base || !v.singleUsdt || row.coin !== 'USDT' ||
        (row.exchange_type != null && row.exchange_type !== 'CROSSEX')) return false;
    const inspected = inspectPrimaryPush(row);
    const m = margin(row, at, v.base);
    const baseMm = v.base.maintenanceMargin;
    const mmExtra = m
      ? (baseMm === undefined ? new D(m.maintenanceMargin) : D.max(0, new D(m.maintenanceMargin).minus(baseMm)))
      : new D(0);
    const depleted = Boolean(
      inspected.available?.lte(0) || inspected.equity?.lte(0) ||
      (inspected.equity && inspected.mm && inspected.equity.lte(inspected.mm)) ||
      (inspected.equity && inspected.im && inspected.equity.lte(inspected.im)),
    );
    const candidates: Decimal[] = [];
    if (m) {
      candidates.push(new D(m.available), new D(m.equity).minus(m.maintenanceMargin), new D(m.available).minus(mmExtra));
    }
    if (inspected.available !== undefined) candidates.push(inspected.available);
    if (depleted) candidates.push(new D(0));
    if (candidates.length) {
      const tight = D.max(0, candidates.reduce((a, b) => D.min(a, b))).toFixed();
      limitIdleBalance(link, tight, at, now);
    }
    if (inspected.issue || !m || mmExtra.gt(0)) return false;
    return true;
  }
  if (channel === 'position') {
    const venue = venues.find(k => row.symbol === legacyKoruSymbol(k));
    if (!venue || !v.quantities || !v.leverage) return false;
    try {
      if (row.margin_mode !== 'CROSS' || row.position_side !== 'NONE' ||
          (row.position_mode != null && row.position_mode !== 'SINGLE') ||
          (row.exchange_type != null && row.exchange_type !== venue) ||
          (row.business_type != null && row.business_type !== 'FUTURE') ||
          !decimal(row.isolated_margin).isZero()) return false;
      const lev = v.leverage[venue];
      if (!lev || !decimal(row.leverage).eq(lev) || decimal(row.max_leverage).lt(lev)) return false;
      const qty = decimal(row.position_qty);
      if (!qty.eq(v.quantities[venue])) return false;
      const updateAt = stamp(row.update_time);
      const created = String(stamp(row.create_time));
      if (Number(created) > updateAt || updateAt > now + 1000 || now - updateAt >= 6000) return false;
      if (qty.isZero()) return decimal(row.position_value).isZero();
      const id = v.positions[venue];
      return typeof row.position_id === 'string' && Boolean(id?.[0] && id[1]) &&
        row.position_id === id![0] && created === id![1];
    } catch {
      return false;
    }
  }
  if (channel === 'order' || channel === 'usertrades') {
    if (typeof row.order_id !== 'string' || !v.uid) return false;
    const pool = v.settledOrders?.length ? [...link.lastGroup, ...v.settledOrders] : link.lastGroup;
    const known = pool.find(o => o.id === row.order_id && o.terminal && row.symbol === intentSymbol(o) && row.side === o.side);
    if (!known) return false;
    try {
      const watch = { uid: v.uid, intent: known, orderId: known.id, record() {} };
      if (channel === 'usertrades') {
        const history = link.recent;
        if (!link.assetFeed || row.user_id !== v.uid || !history?.tradeRechecks.has(known.text)) return false;
        const { seen, conflict } = classify(watch, [{ row, trade: true }]);
        return !conflict && !!seen[0] && tradeMatches(history, known, seen[0]);
      }
      const past = pushedOrder(row, watch);
      return cleanMakerReport(past) && past.terminal && sameTerminal(past, known) &&
        terminalEchoTime(known, past, link.recent, now);
    } catch {
      return false;
    }
  }
  return false;
}

// A trade cannot straddle an earlier cumulative fill. Equal exchange
// timestamps do not establish trade order. Market hedges have no price cap.
export function coveredByOrder(order: Order, trades: PendingEvidence['pendingTrades'], sentAt: number,
  samples: Map<string, FillSample> | undefined, liveIncrement = false) {
  const maker = order.venue === 'GATE' && order.side === 'BUY' && order.tif === 'POC' && order.orderType !== 'MARKET';
  const market = order.venue === 'BINANCE' && order.side === 'SELL' && order.tif === 'IOC' && order.orderType === 'MARKET';
  if ((!maker && !market) || order.reduceOnly || !order.average || order.at < sentAt - 1000) return false;
  const filled = new D(order.filled);
  if (liveIncrement) {
    if (!maker || order.terminal || order.status !== 'PARTIALLY_FILLED' || !filled.gt(0) || !filled.lt(order.qty)) return false;
  } else if (!order.terminal || !((order.status === 'FILLED' && filled.eq(order.qty)) ||
      (order.status === 'CANCELLED' && (maker ? filled.lt(order.qty) : filled.eq(order.qty))))) return false;
  const lastTrade = order.at + (order.status === 'FILLED' ? FULL_FILL_TIME_SKEW_MS : 0);
  const rows: { at: number; qty: string; price: Decimal; value: Decimal }[] = [];
  for (const [key, trade] of Object.entries(trades)) {
    if (trade.orderId !== order.id || !trade.tradeId || key !== 'trade-' + trade.tradeId || !trade.filled || !new D(trade.filled).gt(0) ||
        !trade.tradePrice || !trade.at || trade.at < sentAt - 1000 || trade.at > Date.now() + 1000 ||
        trade.at > lastTrade) return false;
    const price = new Exact(trade.tradePrice);
    if (!price.gt(0) || (maker && price.gt(order.price))) return false;
    rows.push({ at: trade.at, qty: trade.filled, price, value: price.times(trade.filled) });
  }
  if (tradeAmountConflict({ ...order, strictAmount: true }, trades)) return false;
  // Repeated observations of the same cumulative amount are one endpoint.
  // A later equal cancellation may already have arrived while checking the
  // live increment. It does not move the fill time or add a new segment.
  const end = samples?.get(order.filled);
  if (end && (!matchesSample(order, end) || (!liveIncrement && end.last > order.at))) return false;
  const points = [...samples ?? []].filter(([qty]) => qty !== order.filled).sort(([a], [b]) => new D(a).cmp(b));
  points.push([order.filled, { first: Math.min(end?.first ?? lastTrade, lastTrade), last: order.at, average: order.average,
    id: order.id, status: order.status, executedAmount: order.executedAmount }]);
  // 完整逐笔中，同毫秒的分段只按整笔数量证明。每个前缀都必须包含前一个前缀。
  rows.sort((a, b) => a.at - b.at);
  if (points.length > 1 && rows.some((r, i) => i && r.at === rows[i - 1].at) && sumObservedTrades(trades).eq(filled)) {
    const chosen = new Set<typeof rows[number]>();
    for (const [size] of points) {
      if (size === '0' || size === order.filled) continue;
      const group = forcedPrefix(rows, size);
      if (!group || [...chosen].some(r => !group.has(r))) return false;
      for (const row of group) chosen.add(row);
    }
    for (const row of rows) chosen.add(row);
    rows.splice(0, rows.length, ...chosen);
  }
  let index = 0, from = sentAt - 1000, priorQty = new Exact(0), priorValue = new Exact(0), truncated = false;
  for (const [filled, sample] of points) {
    if (filled === '0') { from = Math.max(from, sample.last); continue; }
    if (!sample.average || sample.first < from || sample.last > order.at) return false;
    if (sample.id && sample.id !== order.id) return false;
    const qty = new Exact(filled);
    let value = qty.times(sample.average);
    if (sample.executedAmount && !value.eq(sample.executedAmount)) {
      if (sample.id !== order.id || !sample.status || truncation({ ...order, filled, average: sample.average,
        status: sample.status, executedAmount: sample.executedAmount }) === undefined) return false;
      truncated = true;
      value = new Exact(sample.executedAmount);
    }
    let remaining = qty.minus(priorQty), cost = value.minus(priorValue);
    while (index < rows.length && rows[index].at <= sample.first) {
      const trade = rows[index];
      if (trade.at < from) return false;
      if (remaining.lt(trade.qty)) break;
      remaining = remaining.minus(trade.qty);
      cost = cost.minus(trade.value);
      index++;
    }
    // Any unreported fills in this segment must fit the original buy limit.
    if (remaining.lt(0) || cost.lt(0) || cost.isZero() !== remaining.isZero() || (maker && cost.gt(remaining.times(order.price)))) return false;
    from = sample.last;
    priorQty = qty;
    priorValue = value;
  }
  return index === rows.length && (!truncated || (!!order.fillTick && rows.every(r => r.price.mod(order.fillTick!).isZero())));
}

// Keep the same evidence through the end of a batch and the interval before
// the next one. Matching a late execution must never credit the ledger again.
function tradeMatches(history: NonNullable<MakerLink['recent']>, order: Order, fact: PendingEvidence['pendingTrades'][string]) {
  const { tradeId, filled, tradePrice, at } = fact;
  if (!tradeId || !filled || !tradePrice || !at || fact.orderId !== order.id || !new D(filled).gt(0)) return false;
  const known = history.trades.get(order.text) ?? {};
  const key = 'trade-' + tradeId, old = known[key];
  if (old && ((old.filled && old.filled !== filled) || (old.tradePrice && old.tradePrice !== tradePrice) ||
      (old.at && old.at !== at) || (old.orderId && old.orderId !== order.id))) return false;
  const next = { ...known, [key]: { ...old, tradeId, orderId: order.id, filled, tradePrice, at } };
  if (tradeAmountConflict(order, next)) return false;
  const sentAt = history.tradeRechecks.get(order.text);
  if (sentAt && !coveredByOrder(order, next, sentAt, history.samples.get(order.text))) return false;
  history.trades.set(order.text, next);
  return true;
}

export function makerState(link: MakerLink, book: Book, initialBase: Account, signal: () => void, lost: () => void) {
  const plan = book.state.job!.plan;
  const pair = resolvePair(plan);
  const legacyPair = isLegacyKoruPair(pair);
  const closing = plan.action === 'close', batchDirection = closing ? -1 : 1;
  const direct = usesMarketHedge(plan) && legacyPair;
  const checkLate = usesKoruOpenRecovery(plan) && splitKoruOpen(plan);
  const splitOpen = splitOpenPlan(plan);
  let fault: PushFault | undefined, assetNotice: AssetNotice | undefined;
  let protocolVeto = '', executionVeto = '', recovered = false, keepReadLimit = false;
  // Execution contradictions bar both ordinary sends and automatic recovery.
  // Unlike a missing asset field, they cannot be cured by a later clean read.
  function vetoExecution(reason: string) {
    protocolVeto ||= reason;
    if (checkLate) executionVeto ||= reason;
  }
  const cancelStarts = new Map(link.recent?.cancelStarts);
  const cancellations = new Map<string, Order>();
  // Keep source times attached to the quantities they actually described.
  // A later trade ID or repeated fill must not date an earlier increment.
  const samplesByMaker = new Map(link.recent?.samples);
  const tradeRechecks = new Map(link.recent?.tradeRechecks);
  const fillTimes = { ...link.recent?.fillTimes };
  const increments = new Map(link.recent?.increments);
  const afterRepair = checkLate && link.recent?.repairedAtDone === book.state.job!.done;
  let repairedAtDone = afterRepair ? book.state.job!.done : undefined;
  let leadingPartial: string | undefined;
  function observeCumulative(order: Order) {
    const pending = order.text === book.state.job?.pending?.text && order.id === book.evidence.pendingId;
    // The ledger releases the pending ID before the hedge and final audit.
    // Keep each maker's own history across both barriers until batch exit.
    if (!pending && settledOrders.get(order.id)?.text !== order.text &&
        !previousOrders.some(o => o.text === order.text && o.id === order.id)) return;
    const cumulative = samplesByMaker.get(order.text) ?? new Map<string, FillSample>();
    samplesByMaker.set(order.text, cumulative);
    const qty = new D(order.filled);
    // A trade can precede its first cumulative report. A strictly older,
    // same-price live prefix up to that trade was never credited as a
    // separate fill. Keep it subject to the normal lag/regression checks.
    if (pending && leadingPartial === order.text && !order.terminal && qty.gt(0) && !book.state.pendingOrderRegressed &&
        !tradeRechecks.has(order.text) && cleanMakerReport(order) && book.state.pendingAt && order.at >= book.state.pendingAt - 1000) {
      const trades = Object.values(book.evidence.pendingTrades);
      const [first] = trades;
      if (trades.length === 1 && first.orderId === order.id && first.at && order.at < first.at &&
          first.filled && qty.lte(first.filled) && first.tradePrice && sameDecimal(order.average, first.tradePrice) &&
          [...cumulative].every(([q, sample]) => q === '0' || (q === first.filled &&
            sample.first >= first.at! && sameDecimal(sample.average, first.tradePrice!)))) return;
    }
    const sample = cumulative.get(order.filled);
    const incompatible = sample && !matchesSample(order, sample);
    const reversed = [...cumulative].some(([filled, seen]) =>
      qty.lt(filled) ? order.at > seen.first : qty.gt(filled) && order.at < seen.last);
    if (incompatible || reversed || (!sample && cumulative.size >= 2048)) {
      protocolVeto ||= 'Gate 同号累计成交时间、数量或均价不一致';
      if (pending) watchEvidence(book)?.record([{ conflict: true }]);
      else external ||= protocolVeto;
      return;
    }
    if (sample) {
      sample.first = Math.min(sample.first, order.at);
      sample.last = Math.max(sample.last, order.at);
      if (sample.id === order.id && !sample.executedAmount && order.executedAmount) {
        sample.executedAmount = order.executedAmount;
        sample.status = order.status;
      }
    } else cumulative.set(order.filled, { first: order.at, last: order.at, average: order.average,
      id: order.id, status: order.status, executedAmount: order.executedAmount });
    // The partial report itself may be the last evidence to arrive, even
    // after this maker settled and a different order became active.
    const sentAt = tradeRechecks.get(order.text);
    if (sentAt && !pending) {
      const known = settledOrders.get(order.id) ?? previousOrders.find(o => o.text === order.text && o.id === order.id);
      if (!known || known.text !== order.text || !coveredByOrder(known, fills.get(order.text) ?? {}, sentAt, cumulative)) {
        external ||= 'Gate 迟到的部分成交与已核实逐笔不符';
      }
    }
  }
  function observeReport(order: Order) {
    if (!checkLate && !splitOpen) return;
    if (!cleanMakerReport(order)) protocolVeto ||= '委托回报带错误标记、模式不符或时间超前';
    if (order.venue !== 'GATE') return;
    if (checkLate && new D(order.filled).lt(order.qty)) observeCumulative(order);
    const prior = cancellations.get(order.text);
    if (order.status === 'CANCELLED') {
      const start = cancelStarts.get(order.text);
      if (start !== undefined && order.at < start - 1000) vetoExecution('Gate 撤单终态早于本次主动撤单');
      if (!prior || prior.at < order.at) cancellations.set(order.text, order);
    } else if (prior && !order.terminal && order.at > prior.at) {
      vetoExecution('Gate 撤单终态后出现更新的活单');
    }
  }
  const batchStartOwned = { ...initialBase.positions };
  const previousOrders = book.state.job!.lastOrders;
  const batchMeta = makerBase(initialBase);
  let base = makerRiskView(initialBase, { openOrders: [] });
  let baseHasOpenOrder = false;
  let baseMakerFilled = '0';
  let baseDebitCount = 0;
  let lastSettledAt = initialBase.at;
  let currentMaker: Intent | null = null;
  let initial: Account = base;
  let startDone = book.state.job!.done;
  let basis: Market | null = null;
  let remaining = '0', lowShort: string | null = null;
  let reserved: string | null = null;
  let readLimit: string | undefined, blockedByRead = '';
  // The batch is bounded by the maker loop. Keep each debit until batch exit
  // so a late source cannot make already consumed buying power reappear.
  const debits: { at: number; cost: string }[] = [];
  let meta = batchMeta;
  const identities = { ...meta?.positions };
  const uncertainOrigin = venues.some(v => !new D(initialBase.positions[v]).isZero() && !identities[v]);
  function positionLag(a: Account) {
    const updated = makerBase(a)?.positionUpdates;
    return venues.some(v => (updated?.[v] ?? 0) < (fillTimes[v] ?? 0));
  }
  function laggingQuantities(a: Account, duringHedge = false) {
    const different = venues.filter(v => !new D(a.positions[v]).eq(book.state.owned[v]));
    const updates = makerBase(a)?.positionUpdates;
    return different.length > 0 && different.every(v => {
      const at = updates?.[v], fill = fillTimes[v];
      if (!validIdentity(a, v) || !at || !fill || at > fill) return false;
      if (at < fill || duringHedge) return true;
      // After settlement, a same-ms prefix can spend a read only when the
      // private stream independently confirmed the full increment at that time.
      const full = fullIncrements.get(v), live = positions.get(v);
      return full?.at === fill && live?.at === fill && full.target.eq(live.qty) &&
        full.target.eq(book.state.owned[v]) && full.target.minus(a.positions[v]).abs().lt(full.delta);
    }) && Object.entries(a.positionsBySymbol ?? {}).every(([symbol, qty]) =>
      new D(qty).isZero() || venues.some(v => symbol === legacyKoruSymbol(v) && new D(qty).eq(a.positions[v])));
  }
  const initialLag = checkLate && positionLag(initialBase);
  let invalidIdentity = checkLate && venues.some(v => !new D(initialBase.positions[v]).isZero() && !validIdentity(initialBase, v));
  let changedPosition = '', fillRevision = -1, assetRevision = -1;
  function rejectPosition(venue: LegacyVenue, reason: string): never {
    changedPosition ||= venue + ' ' + reason;
    throw conflict(changedPosition);
  }
  function bindPosition(venue: LegacyVenue, pair?: [string, string]) {
    const old = identities[venue];
    if (old && old.some((value, i) => value && value !== pair?.[i])) rejectPosition(venue, '持仓编号或创建时间已变化');
    if (pair) identities[venue] = [old?.[0] || pair[0], old?.[1] || pair[1]];
    if (changedPosition) throw conflict(changedPosition);
  }
  function checkRest(a: Account, readStart = debits.length) {
    const raw = makerBase(a);
    const ids = raw?.positions;
    if (checkLate && !raw?.singleUsdt) {
      assetDisabled = true;
      funds = undefined;
      if (raw?.assetIssue && !raw.assetIssue.retryable) blockedByRead ||= raw.assetIssue.reason;
    }
    for (const v of venues) {
      if (new D(a.positions[v]).isZero()) continue;
      if (checkLate && !validIdentity(a, v)) invalidIdentity = true;
      bindPosition(v, ids?.[v]);
    }
    if (!direct || closing) return;
    // Apply a veto when the read returns, *before* deciding whether to
    // refresh, withdraw, or credit a concurrent fill. An older observation
    // may tighten the budget but cannot create a new authorization.
    const left = debits.slice(readStart).reduce((n, d) => n.minus(d.cost), new D(a.available));
    readLimit = D.min(readLimit ?? left, left).toFixed();
    blockedByRead ||= a.openBlocked ?? '';
    for (const v of ['GATE', 'BINANCE'] as const) {
      const limit = a.positionMaxLeverage?.[v];
      const tiers = base.risks[v] ?? (basis ? (v === 'GATE' ? basis.gate : basis.short).rule?.tiers : undefined);
      if (!new D(a.leverage[v]).eq(base.leverage[v])) blockedByRead ||= v + ' 实时杠杆已变化';
      if (limit === null || (limit !== undefined && new D(limit).lt(a.leverage[v]))) blockedByRead ||= v + ' 持仓杠杆上限不足或无效';
      if (a.risks[v] !== undefined && tiers !== undefined && JSON.stringify(a.risks[v]) !== JSON.stringify(tiers)) {
        blockedByRead ||= v + ' 持仓专属档位已变化';
      }
    }
  }
  // Even a stale or filtered list seen while draining the maker can rule
  // out a later recovery. Do not use it to authorize a hedge or a repost.
  if (checkLate) link.inspectList = (orders, lagging, snapshot) => {
    if (!completeOpenOrderList(orders)) {
      protocolVeto ||= '专户挂单列表被过滤或分页不完整';
      if (link.assetFeed?.pooled || (snapshot && !makerBase(snapshot)?.singleUsdt)) throw conflict(protocolVeto);
    }
    for (const order of orders) observeReport(order);
    if (!lagging) return;
    if (!snapshot || !verifiedAssets(snapshot)) {
      protocolVeto ||= (snapshot && makerBase(snapshot)?.assetIssue?.reason) || '挂单滞留时缺少专户风险快照';
      throw conflict(protocolVeto);
    }
    if (venues.some(v => !new D(snapshot.positions[v]).eq(book.state.owned[v]))) {
      protocolVeto ||= '挂单滞留时实仓与本模块成交不一致';
    }
    keepReadLimit = true;
    checkRest(snapshot);
    if (protocolVeto || blockedByRead) throw conflict(protocolVeto || blockedByRead);
  };
  const positions = new Map<LegacyVenue, Position>();
  const reports = new Map<string, { order: Order; trades: number }>();
  // A retained terminal can be downgraded to a live report for accounting,
  // and hedge pushes are discarded on credit. Keep the veto across both.
  const terminals: Partial<Record<Slot, Order>> = {};
  let terminalDispute: Slot | undefined;
  function reportConflict(slot: Slot, prior: Order, order: Order) {
    const makerReportConflict = checkLate && slot === 'pending' && prior.status === 'FILLED' &&
      prior.id === order.id && prior.text === order.text && prior.id === book.evidence.pendingId &&
      cleanMakerReport(prior) && cleanMakerReport(order) && !['FAIL', 'REJECT'].includes(order.status);
    watchEvidence(book, slot)?.record([{ conflict: true, makerReportConflict }]);
  }
  link.checkTerminal = (slot, order) => {
    // 原号补读会先到这里再执行 validateReport。仅从当前已绑定的意图取回合约规则。
    const intent = book.state.job?.[slot];
    if (intent?.fillTick && intent.text === order.text && sameOrderContract(intent, order) &&
        (slot === 'pending' ? book.evidence : book.iocEvidence)?.pendingId === order.id) order.fillTick = intent.fillTick;
    observeReport(order);
    if (!order.terminal) return;
    const sentAt = tradeRechecks.get(order.text);
    if (sentAt && (!cleanMakerReport(order) ||
        !coveredByOrder(order, book.evidence.pendingTrades, sentAt, samplesByMaker.get(order.text)))) {
      watchEvidence(book, slot)?.record([{ conflict: true }]);
      throw conflict('Gate 满成补读后逐笔与原单不符，禁止续批');
    }
    const prior = reports.get(order.text)?.order;
    const seen = terminals[slot];
    if ((prior?.terminal && !sameTerminal(prior, order)) ||
        (seen?.text === order.text && !sameTerminal(seen, order))) terminalDispute ??= slot;
    terminals[slot] = order;
    if (prior?.terminal && (prior.status === 'FILLED' ||
        ['FAIL', 'REJECT'].includes(prior.status) || ['FAIL', 'REJECT'].includes(order.status)) && !sameTerminal(prior, order)) {
      reportConflict(slot, prior, order);
      throw conflict(order.venue + (prior.status === 'FILLED' ? ' 原单核对与已见满成回报冲突' : ' 原单核对与已见拒单回报冲突'));
    }
  };
  const aliases = new Set<string>();
  const fills = new Map(link.recent?.trades);
  const history = { trades: fills, samples: samplesByMaker, tradeRechecks, cancelStarts };
  const settledOrders = new Map<string, Order>();
  link.remember = (order, trades) => {
    fills.set(order.text, { ...trades });
    settledOrders.set(order.id, order);
  };
  const waiters = new Set<() => void>();
  let funds: Margin | undefined, assetDisabled = checkLate && !meta?.singleUsdt, streamDisabled = false, orderDisabled = false, external = '', revision = 0;
  let orderStartRevision = 0;
  let gateAt = 0, shortAt = 0;
  // Preserve the original positive increment across reconnects and repeated
  // terminal reports. A later lookup cannot date the position's creation.
  let firstGateFillAt: number | undefined;
  const fullIncrements = new Map<LegacyVenue, { at: number; delta: Decimal; target: Decimal }>();
  // Positive proof must agree with the latest REST baseline. Restrictions have
  // their own source clock: a poll must neither erase them nor renew their TTL.
  const recent = (t: number) => Number.isSafeInteger(t) && t > 0 && t <= Date.now() + 1000 && Date.now() - t < 6000;
  const fresh = (t: number) => recent(t) && t >= base.at - 1000;
  type Limit = LegacyVenue | 'available';
  const limits = new Map<Limit, { newest: number; values: Map<number, { value: string; rev: number }> }>();
  const available = () => link.ws.alive && !streamDisabled && !fault && !orderDisabled;
  function observeLimit(key: Limit, at: number, value: string, accept: () => void) {
    if (!recent(at)) throw new Error();
    const prior = limits.get(key);
    const values = prior?.values ?? new Map<number, { value: string; rev: number }>();
    // Record a possible veto first. Only a strictly newer, fully accepted
    // snapshot on a healthy stream can retire the previous restrictions.
    const existing = values.get(at);
    const nextValue = existing ? D.min(value, existing.value).toFixed() : value;
    const nextRev = existing && new D(existing.value).lte(value) ? existing.rev : revision;
    values.set(at, { value: nextValue, rev: nextRev });
    limits.set(key, { newest: Math.max(at, prior?.newest ?? 0), values });
    accept();
    if (prior && at > prior.newest && available() && (key !== 'available' || !assetDisabled)) {
      values.clear();
      values.set(at, { value, rev: revision });
    }
  }
  function invalidate(permanent = false) {
    if (permanent) streamDisabled = true;
    else orderDisabled = true;
    // Disabled reports cannot authorize a fill. A terminal still vetoes
    // contradictions until this order is settled.
    for (const [text, { order }] of reports) {
      if (!order.terminal) reports.delete(text);
    }
  }
  // A local REST request time alone cannot date a position. Require a strictly
  // newer exchange snapshot of this same position, covering the last full fill.
  function previousFillLag(venue: LegacyVenue, row: Row, at: number, behind: Decimal) {
    if (!direct || closing || venue === 'OKX' || !recent(at) || at >= initialBase.at) return false;
    const identity = batchMeta?.positions[venue], updated = batchMeta?.positionUpdates[venue];
    if (!updated || updated <= at || updated > initialBase.at || !identity?.[0] || !identity[1] ||
        row.position_id !== identity[0] || row.create_time !== identity[1] ||
        !/^\d{13}$/.test(identity[1]) || Number(identity[1]) > at) return false;
    const last = previousOrders.find(o => o.venue === venue && new D(o.filled).gt(0));
    return !!last && intentSymbol(last) === legacyKoruSymbol(venue) && last.terminal && last.status === 'FILLED' && last.filled === last.qty &&
      !last.reduceOnly && last.side === (venue === 'GATE' ? 'BUY' : 'SELL') &&
      (venue === 'GATE' ? last.tif === 'POC' || last.tif === 'RPI' : last.orderType === 'MARKET' && last.tif === 'IOC') &&
      at <= last.at && last.at <= updated && behind.lt(last.filled);
  }
  function position(row: Row): boolean {
    const venue = venues.find(v => row.symbol === legacyKoruSymbol(v));
    if (!venue) {
      if (!legacyPair) { assetDisabled = true; return false; }
      throw new Error();
    }
    if (checkLate && row.attribute === 'ADL') rejectPosition(venue, '持仓推送标记为 ADL');
    const qty = decimal(row.position_qty);
    const direction = venue === 'GATE' ? 1 : -1;
    const sign = direction * batchDirection;
    const { owned, job } = book.state;
    const inFlight = job?.ioc?.venue === venue ? job.ioc.qty : '0';
    const parsedAt = typeof row.update_time === 'string' && /^\d{13}$/.test(row.update_time) ? Number(row.update_time) : NaN;
    const fromStart = qty.minus(batchStartOwned[venue]).times(sign);
    const full = fullIncrements.get(venue);
    const settledAt = full?.at ?? lastSettledAt;
    let staleLag = fromStart.lt(0) && qty.times(direction).gt(0) && previousFillLag(venue, row, parsedAt, fromStart.neg());
    // Positive evidence of somebody else's position is a veto. Even the
    // next full REST poll can still show the pre-event quantity.
    if (currentMaker) {
      if (checkLate && venue === 'GATE' && job?.pending?.text !== currentMaker.text && qty.gt(owned.GATE)) {
        rejectPosition(venue, '原单结清后持仓超出已确认成交');
      }
      const changed = qty.minus(initial.positions[venue]).times(sign);
      staleLag ||= Number.isSafeInteger(parsedAt) && parsedAt < base.at &&
        changed.lt(0) && fromStart.gte(0) && qty.times(direction).gte(0) &&
        (venue === 'GATE' || venue === plan.short);
      if (!staleLag && (qty.times(direction).lt(0) || changed.lt(0) || changed.gt(currentMaker.qty) ||
          (venue !== 'GATE' && venue !== plan.short && !qty.isZero()) ||
          (venue === plan.short && qty.minus(owned[venue]).times(sign).gt(inFlight)))) {
        rejectPosition(venue, '持仓数量超出本笔委托范围');
      }
    } else {
      const ahead = qty.minus(owned[venue]).times(sign);
      staleLag ||= Number.isSafeInteger(parsedAt) && parsedAt < settledAt &&
        ahead.lt(0) && fromStart.gte(0) && qty.times(direction).gte(0) &&
        (venue === 'GATE' || venue === plan.short);
      if (!staleLag && (qty.times(direction).lt(0) || ahead.gt(0) || fromStart.lt(0) ||
          (venue !== 'GATE' && venue !== plan.short && !qty.isZero()))) {
        rejectPosition(venue, '持仓数量超出已结清范围');
      }
    }
    let at: number, created: string, id: string, max: Decimal;
    try {
      if (row.margin_mode === 'ISOLATED' || row.position_mode === 'DUAL' ||
          (typeof row.leverage === 'string' && !decimal(row.leverage).eq(base.leverage[venue]))) {
        rejectPosition(venue, '保证金模式、持仓模式或杠杆已变化');
      }
      if (row.margin_mode !== 'CROSS' || row.position_side !== 'NONE' ||
          (row.position_mode != null && row.position_mode !== 'SINGLE') ||
          (row.exchange_type != null && row.exchange_type !== venue) || (row.business_type != null && row.business_type !== 'FUTURE') ||
          !decimal(row.isolated_margin).isZero() || !decimal(row.leverage).eq(base.leverage[venue])) {
        throw new PushProblem(venue + ' 持仓模式、杠杆或合约字段无效');
      }
      if (typeof row.position_id !== 'string' || !/^[1-9]\d{0,39}$/.test(row.position_id)) {
        throw new PushProblem(venue + ' 持仓编号格式无效');
      }
      try {
        at = stamp(row.update_time);
        created = String(stamp(row.create_time));
      } catch { throw new PushProblem(venue + ' 持仓创建或更新时间格式无效'); }
      id = row.position_id;
      max = decimal(row.max_leverage);
      if (fromStart.lt(0) && !max.gt(0)) throw new Error();
    } catch (error) {
      if (fromStart.lt(0)) rejectPosition(venue, '跨批持仓推送无法核实');
      throw error;
    }
    const prior = positions.get(venue);
    if (staleLag) {
      if (!max.gt(0) || (qty.isZero() && !decimal(row.position_value).isZero())) throw new Error();
      if (!qty.isZero()) bindPosition(venue, [id, created]);
      if (recent(at) && max.lt(base.leverage[venue])) {
        const existingLimits = limits.get(venue);
        const values = existingLimits?.values ?? new Map<number, { value: string; rev: number }>();
        const existing = values.get(at);
        const nextValue = existing ? D.min(max.toFixed(), existing.value).toFixed() : max.toFixed();
        const nextRev = existing && new D(existing.value).lte(max) ? existing.rev : revision;
        values.set(at, { value: nextValue, rev: nextRev });
        limits.set(venue, { newest: Math.max(at, existingLimits?.newest ?? 0), values });
        return true;
      }
      return false;
    }
    if (!recent(at)) throw new PushProblem(venue + ' 持仓推送时间超出有效窗口');
    // A settled echo may be the first position push after a REST-only fill.
    // Bind its identity for the REST comparison, without using it as a new
    // funding/position snapshot or clearing a previous leverage restriction.
    if (checkLate && !currentMaker && !protocolVeto && row.attribute !== 'ADL' &&
        Number(created) <= at && fresh(at) && (at >= (fillTimes[venue] ?? 0) ||
        (!prior && identities[venue]?.[0] === id && identities[venue]?.[1] === created)) &&
        qty.eq(owned[venue]) && !qty.isZero() && max.gte(base.leverage[venue]) &&
        (prior ? at >= prior.at && qty.eq(prior.qty) && max.eq(prior.max) : !!fillTimes[venue])) {
      bindPosition(venue, [id, created]);
      return false;
    }
    observeLimit(venue, at, max.toFixed(), () => {
      if (!max.gt(0) || (qty.isZero() && !decimal(row.position_value).isZero())) throw new PushProblem(venue + ' 持仓价值或杠杆上限无效');
      if (!fresh(at) || at < (prior?.at ?? 0)) {
        // Only a newer exchange observation of the same position can prove a
        // duplicate. A local HTTP request timestamp cannot establish ordering.
        const identity = identities[venue];
        const newer = Math.max(prior?.at ?? 0, meta?.positionUpdates[venue] ?? 0);
        if (checkLate && !qty.isZero() && qty.eq(owned[venue]) && (!prior || qty.eq(prior.qty)) &&
            identity?.[0] === id && identity[1] === created && Number(created) <= at &&
            max.gte(base.leverage[venue]) && newer > at && recent(newer) &&
            (prior?.at === newer || qty.eq(base.positions[venue]))) {
          throw new LatePush(venue + ' 同量持仓推送晚到，时间落后 ' + (newer - at) + ' 毫秒', { venue, at });
        }
        throw new PushProblem(venue + ' 持仓推送时间回退，无法确认同一持仓或杠杆上限');
      }
      if (!qty.isZero()) bindPosition(venue, [id, created]);
      const creditedAt = venue === 'GATE' ? gateAt : shortAt;
      if (prior && qty.minus(prior.qty).times(sign).lt(0)) rejectPosition(venue, '持仓数量较上次推送回退');
      const behind = new D(owned[venue]).minus(qty).times(sign);
      if (behind.gt(0) && ((!currentMaker && at >= settledAt) || (currentMaker && direct && creditedAt && at >= creditedAt))) {
        // Split matches can have the same millisecond as their cumulative fill.
        // Never use an intermediate position to release risk limits or fund a
        // hedge. Keep the high-water mark and force reconciliation via REST.
        if (!full || at !== creditedAt || at !== full.at || Number(created) > at ||
            !full.target.eq(owned[venue]) || !behind.lt(full.delta)) {
          rejectPosition(venue, '持仓数量落后于已确认成交');
        }
        orderDisabled = true; // Retain prior terminal reports for contradiction checks.
      }
      positions.set(venue, { at, qty: qty.toFixed(), max: max.toFixed(), id, created });
    });
    return true;
  }
  const count = (slot: Slot) => Object.keys((slot === 'pending' ? book.evidence : book.iocEvidence)?.pendingTrades ?? {}).length;
  // Validate the actual frame, including textless fills received before the
  // ACK. A candidate ID is used for comparison only, never to bind the order.
  function inspectTrade(row: Row, watch: NonNullable<ReturnType<typeof watchEvidence>>, firstMaker: boolean, candidate?: string) {
    if (!checkLate) return;
    const { seen, conflict } = classify(watch, [{ row, trade: true }], undefined, candidate);
    const [fact] = seen;
    if (conflict || !cleanMakerFields(row) || !fact?.tradeId || !fact.orderId || fact.orderId !== (watch.orderId ?? candidate) ||
        row.side !== watch.intent.side || row.attribute === 'ADL' || !fact.tradePrice ||
        !fact.filled || !new D(fact.filled).gt(0) || !fact.at || fact.at > Date.now() + 1000) {
      vetoExecution(watch.intent.venue + ' 逐笔成交身份、数量、价格或时间异常');
      if (tradeRechecks.has(watch.intent.text)) watch.record([{ conflict: true }]);
    } else if (firstMaker && new D(fact.filled).lt(watch.intent.qty)) {
      leadingPartial = watch.intent.text;
    }
  }
  function orderEvent(row: Row, trade: boolean): boolean {
    const priorGate = book.evidence;
    const gateConflict = priorGate.pendingConflict, iocConflict = book.iocEvidence?.pendingConflict;
    const maker = checkLate && !trade ? book.state.job?.pending : undefined;
    capturePush(book, row, trade, maker ? reports.get(maker.text)?.order : undefined);
    if (trade && ((!gateConflict && book.evidence.pendingConflict) || (!iocConflict && book.iocEvidence?.pendingConflict))) {
      throw new PushProblem((!gateConflict && book.evidence.pendingConflict ? 'Gate' : plan.short) + ' 逐笔成交证据冲突');
    }
    const slot = (['pending', 'ioc'] as const).find(slot => {
      const watch = watchEvidence(book, slot);
      return watch && (mentionsOrderText(row, watch.intent.text) ||
        (watch.orderId && watch.orderId === row.order_id));
    });
    if (!slot) {
      // A delayed duplicate of a settled fill is harmless. Unknown orders or
      // trades cannot participate in a fast account snapshot.
      const settled = typeof row.order_id === 'string' ? settledOrders.get(row.order_id) : undefined;
      const symOf = (o: Order) => intentSymbol(o);
      const known = (settled && row.symbol === symOf(settled) ? settled : undefined)
        ?? book.state.job?.lastOrders.find(o => o.id === row.order_id && row.symbol === symOf(o));
      if (!known && !row.text && !row.client_order_id && typeof row.order_id === 'string' &&
          (['pending', 'ioc'] as const).some(slot => watchEvidence(book, slot)?.orderId === null)) {
        // Missing text before the ACK: capturePush has already staged aliases
        // durably. Authorize nothing until that exact ID is independently bound.
        aliases.add(row.order_id);
        let matched = false;
        for (const slot of ['pending', 'ioc'] as const) {
          const unbound = watchEvidence(book, slot);
          if (unbound?.orderId === null && row.symbol === intentSymbol(unbound.intent)) {
            matched = true;
            if (trade) inspectTrade(row, unbound, slot === 'pending' && !priorGate.pendingPositive, row.order_id);
            unbound.record([{}]); // A rejection cannot clear a potentially matching unbound execution.
          }
        }
        if (checkLate && trade && !matched) vetoExecution('专户逐笔成交未能匹配在途合约');
        invalidate();
        return true;
      }
      if (known && row.symbol === symOf(known) && row.side === known.side) {
        const watch = { uid: base.uid, intent: known, orderId: known.id, record() {} };
        const { seen, conflict } = classify(watch, [{ row, trade }]);
        const [fact] = seen;
        const fullFilled = known.terminal && known.status === 'FILLED' && new D(known.filled).eq(known.qty);
        const maxSkewAt = Math.max(known.at, Date.now()) + 1000;
        if (!conflict && fact?.at && Number.isSafeInteger(fact.at) && (!checkLate || (cleanMakerFields(row) && row.attribute !== 'ADL'))) {
          if (trade &&
              (fact.at <= known.at || (fullFilled && fact.at <= known.at + FULL_FILL_TIME_SKEW_MS && fact.at <= maxSkewAt)) &&
              tradeMatches(history, known, fact)) return false;
          if (!trade) {
            try {
              const past = pushedOrder(row, watch);
              if (known.fillTick) past.fillTick = known.fillTick;
              // A terminal echo can have a later publication time. Do not
              // move the endpoint of a settled partial fill to that time.
              if (past.terminal && sameTerminal(past, known) && (!checkLate || cleanMakerReport(past)) &&
                  past.at <= known.at + FULL_FILL_TIME_SKEW_MS && past.at <= maxSkewAt &&
                  (!checkLate || terminalEchoTime(known, past, history, Date.now()))) {
                if (past.at < known.at) observeReport(past);
                if (!external && (!checkLate || !protocolVeto)) return false;
              } else observeReport(past);
              // A smaller cumulative fill can still be newer than an
              // earlier execution. Route that contradiction to lost() so
              // the *current* live maker is withdrawn immediately.
              if (!external && (!checkLate || cleanMakerReport(past)) && new D(past.filled).lte(known.filled)) {
                if (!past.terminal && past.at <= known.at &&
                    (!new D(past.filled).eq(known.filled) || known.average === null || sameCumulative(past, known))) {
                  return false;
                }
              }
            } catch { /* Not a verified duplicate. */ }
          }
        }
      }
      // A contradiction to a settled hedge disputes the remaining batch,
      // including after process restart. Preserve the live maker's identity
      // so that a verified cancellation is still possible.
      if (known) (watchEvidence(book) ?? watchEvidence(book, 'ioc'))?.record([{ conflict: true }]);
      external ||= known ? known.venue + ' 已结清委托与后续' + (trade ? '成交' : '委托') + '推送冲突'
        : '专户收到无法归属的' + (trade ? '成交' : '委托') + '推送';
      throw new Error();
    }
    const watch = watchEvidence(book, slot)!;
    if (trade) {
      inspectTrade(row, watch, slot === 'pending' && !priorGate.pendingPositive);
      return true; // The ledger owns all live trade IDs until terminal settlement.
    }
    let order: Order;
    try { order = pushedOrder(row, watch); }
    catch { throw new PushProblem(watch.intent.venue + ' 委托推送原号、委托参数或成交字段不符'); }
    if (watch.intent.fillTick) order.fillTick = watch.intent.fillTick;
    observeReport(order);
    const prior = reports.get(order.text)?.order;
    // Freshness gates positive evidence only. An authenticated contradiction
    // must survive fallback even when this push is too old to settle the order.
    if (prior?.terminal && order.terminal && !sameTerminal(prior, order)) {
      reportConflict(slot, prior, order);
      throw new PushProblem(order.venue + ' 委托终态、累计成交量或均价冲突');
    }
    if (checkLate && slot === 'pending' && prior && order.id === prior.id && order.at < prior.at &&
        ['NEW', 'OPEN'].includes(order.status) && ['NEW', 'OPEN', 'CANCELLED'].includes(prior.status) &&
        order.filled === '0' && prior.filled === '0' && order.average === null && prior.average === null &&
        fresh(prior.at) && book.state.pendingAt && order.at >= book.state.pendingAt - 1000 &&
        !book.evidence.pendingPositive && !Object.keys(book.evidence.pendingTrades).length) {
      validateReport(book, prior);
      throw new LatePush('Gate 零成交委托推送晚到，比' + (prior.terminal ? '撤单' : '挂单') +
        '回报早 ' + (prior.at - order.at) + ' 毫秒', { order: prior });
    }
    if (!fresh(order.at)) throw new PushProblem(order.venue + ' 委托推送时间超出有效窗口');
    if (prior?.terminal) {
      if (!order.terminal) {
        if (order.at > prior.at || new D(order.filled).gt(prior.filled) ||
            (new D(order.filled).eq(prior.filled) && prior.average !== null && !sameCumulative(order, prior))) {
          reportConflict(slot, prior, order);
          throw new PushProblem(order.venue + ' 终态后收到时间更新或成交不符的活单');
        }
        const ev = slot === 'pending' ? book.evidence : book.iocEvidence;
        if (!book.blocked && ev && !ev.pendingConflict && order.at === prior.at) return false;
        if (splitOpen && slot === 'pending' && ev?.pendingPositive && !book.blocked && !ev.pendingConflict &&
            !protocolVeto && cleanMakerReport(order) && book.state.pendingAt && order.at >= book.state.pendingAt - 1000) {
          validateReport(book, order, slot, { cancelLaggingOpen: true });
          invalidate(false);
          return false;
        }
        validateReport(book, order, slot);
      } else {
        validateReport(book, order, slot);
        const ev = slot === 'pending' ? book.evidence : book.iocEvidence;
        const fullFilled = prior.status === 'FILLED' && new D(prior.filled).eq(prior.qty);
        if (order.at === prior.at || (fullFilled && ev &&
            order.at <= prior.at + FULL_FILL_TIME_SKEW_MS && ev.pendingUpdate - prior.at <= FULL_FILL_TIME_SKEW_MS)) {
          return false;
        }
        if (fullFilled) throw new PushProblem(order.venue + ' 满成推送时间偏移超限');
      }
    } else {
      if (!order.terminal && prior) {
        if ((order.at > prior.at && new D(order.filled).lt(prior.filled)) ||
            (order.at < prior.at && new D(order.filled).gt(prior.filled)) ||
            (order.at === prior.at && new D(order.filled).eq(prior.filled) &&
              prior.average !== null && order.average !== null && !sameCumulative(order, prior))) {
          throw new PushProblem(order.venue + ' 活单成交进度或均价与已见推送冲突');
        }
      }
      const ev = slot === 'pending' ? book.evidence : book.iocEvidence;
      const cancelled = cancellations.get(order.text);
      if (splitOpen && slot === 'pending' && !order.terminal && ev?.pendingPositive && !book.blocked && !ev.pendingConflict &&
          !protocolVeto && cleanMakerReport(order) && (!cancelled || order.at <= cancelled.at) &&
          book.state.pendingAt && order.at >= book.state.pendingAt - 1000 &&
          (new D(order.filled).lt(D.max(prior?.filled ?? '0', ev.pendingFill)) || order.at < Math.max(prior?.at ?? 0, ev.pendingUpdate))) {
        validateReport(book, order, slot, { cancelLaggingOpen: true });
        // Only a previously confirmed cumulative order update can start a
        // partial recheck. A trade leading its first order update still uses
        // the normal lagging-read path. Further valid lagging frames neither
        // reset the first recheck nor override a contradiction.
        const { pendingOrderUpdate: at, pendingOrderFill: filled } = priorGate;
        if (checkLate && !fault && priorGate.pendingId === order.id && at && filled &&
            fresh(at) && order.at <= at && new D(filled).gt(0) && new D(priorGate.pendingFill).lt(order.qty) &&
            (new D(order.filled).lt(filled) || (order.at < at && new D(order.filled).eq(filled)))) {
          throw new LatePush('Gate 部分成交后收到较早的同号委托推送', { lookupId: order.id, partial: true });
        }
        invalidate(false);
        return false;
      }
      validateReport(book, order, slot);
    }
    const covered = reports.get(order.text)?.trades;
    const advanced = new D(order.filled).gt(prior?.filled ?? (slot === 'pending' ? book.state.job!.makerFilled! : '0'));
    if (advanced) fillRevision = revision;
    reports.set(order.text, { order, trades: advanced ? count(slot) : covered ?? 0 });
    return true;
  }
  let lastOtherPush = 0;
  let idleMargin: { at: number; limits: string } | undefined;
  let primaryPending = false;
  function wake(assetOnly = false) {
    revision++;
    if (!assetOnly) lastOtherPush = revision;
    for (const waiter of [...waiters]) waiter();
    signal();
  }
  function rejectAsset(issue: Pick<AssetNotice, 'reason' | 'retryable'>): never {
    const prior = assetNotice ?? link.assetFeed?.gap;
    assetNotice = observeAsset(prior, issue);
    protocolVeto ||= assetNotice.reason;
    blockedByRead ||= assetNotice.reason;
    if (fault && !fault.late && assetNotice !== prior) {
      fault.reason = prior && fault.reason === prior.reason ? assetNotice.reason :
        fault.reason + '，' + new Date(Date.now()).toISOString() + ' ' + issue.reason;
    }
    throw new PushProblem(assetNotice.reason);
  }
  link.lost = () => { invalidate(!canReconnect(link.ws)); wake(); lost(); };
  link.notify = (channel, row, time) => {
    if (channel === 'asset' && closing) return;
    let shouldWake = true;
    let assetOnly = false;
    try {
      if (checkLate && channel === 'asset' && link.assetFeed &&
          (link.assetFeed.pooled || pooledRow(row) || (row.coin !== 'USDT' && auxiliaryPush(row, link.ws.uid)?.retryable))) {
        const before = link.assetFeed.version;
        const issue = observePool(link.assetFeed, row, link.ws.uid);
        if (issue) rejectAsset(issue);
        if (before === link.assetFeed.version) return;
        assetDisabled = true;
        funds = undefined;
        wake(true);
        return;
      }
      if (checkLate && channel === 'asset' && row.coin !== 'USDT') {
        const issue = auxiliaryPush(row, link.ws.uid);
        if (!issue) return; // Not a USDT balance, a clock tick or a new proof.
        rejectAsset(issue);
      }
      if (checkLate && channel !== 'asset' && !cleanMakerFields(row)) protocolVeto ||= '专户推送带有错误或拒绝标记';
      if (channel === 'position') shouldWake = position(row);
      else if (channel === 'asset') {
        const update = margin(row, time, base);
        // In split Maker openings the REST fallback can supply missing
        // values, but may never erase explicit contrary asset evidence.
        if (checkLate) {
          const { available, equity, im, mm, issue } = inspectPrimaryPush(row);
          if (issue) rejectAsset({ reason: issue, retryable: false });
          // A partial frame can restrict available funds even when it cannot
          // fund an order. Retain a lower bound on costs across REST refreshes.
          assetOnly = !currentMaker && fresh(time);
          if (assetOnly || assetDisabled || fault || !available || !equity || !im || !mm || mm.gt(base.maintenanceMargin ?? 0) ||
              ['coin', 'exchange_type', 'price', 'liability', 'borrowing_initial_margin', 'borrowing_maintenance_margin', 'available_balance', 'equity']
                .some(key => row[key] == null)) {
            let cap = new D(base.available);
            if (im) cap = cap.minus(D.max(0, im.minus(base.initialMargin)));
            if (equity) cap = D.min(cap.minus(D.max(0, new D(base.equity).minus(equity))), equity.minus(im ?? 0));
            if (available) cap = D.min(cap, available);
            if (mm) cap = D.min(cap, (equity ?? new D(base.equity)).minus(mm),
              cap.minus(D.max(0, mm.minus(base.maintenanceMargin ?? 0))));
            for (const debit of debits) if (time <= debit.at) cap = cap.minus(debit.cost);
            keepReadLimit = true;
            readLimit = D.min(readLimit ?? cap, cap).toFixed();
            if (assetOnly) {
              // Every frame can tighten the budget, even an incomplete one.
              // Only a change in the observed limits invalidates another read.
              limitIdleBalance(link, D.max(0, cap).toFixed(), time);
              const limits = JSON.stringify([available, equity, im, mm, cap, !!update]);
              if (idleMargin && time >= idleMargin.at && idleMargin.limits === limits) shouldWake = false;
              else primaryPending = true;
              idleMargin = { at: time, limits };
            }
          }
        }
        if (!update) {
          if (!assetOnly && assetDisabled && funds === undefined) return;
          funds = undefined;
          assetDisabled = true;
        } else {
          const left = debits.reduce((n, d) => time <= d.at ? n.minus(d.cost) : n, new D(update.available));
          try {
            observeLimit('available', time, left.toFixed(), () => {
              if (!fresh(time)) throw new Error();
              // The Gate balance may arrive after the hedge's newer balance.
              // Its veto was retained above. It cannot displace the newer proof.
              if (direct && time < (funds?.at ?? 0)) return;
              if (time < (funds?.at ?? 0)) throw new Error();
              if (!assetDisabled) {
                funds = update;
                assetRevision = revision;
              }
            });
          } catch {
            funds = undefined;
            assetDisabled = true;
          }
        }
      } else shouldWake = orderEvent(row, channel === 'usertrades');
    } catch (error) {
      const channelName = channel === 'position' ? '持仓' : channel === 'order' ? '委托' : channel === 'usertrades' ? '逐笔成交' : '资产';
      const venue = venues.find(v => row.symbol === legacyKoruSymbol(v));
      const reason = changedPosition || external || (error instanceof PushProblem ? error.message :
        (venue ? venue + ' ' : '') + channelName + '推送字段、原号或成交证据校验失败');
      // A later contradiction must permanently veto an earlier late frame.
      const late = error instanceof LatePush && !streamDisabled && !fault ? error.proof : undefined;
      if (!fault || fault.late) fault = { at: channel === 'asset' && assetNotice ? assetNotice.at : Date.now(), reason: fault && error instanceof LatePush
        ? '复查前再次收到旧推送，' + reason : reason, late };
      invalidate(!late);
      if (changedPosition || external || book.blocked) lost();
    }
    if (shouldWake) wake(assetOnly);
  };

  function report(slot: Slot) {
    if (!available()) return;
    const intent = book.state.job?.[slot];
    const current = intent && reports.get(intent.text);
    if (!current || !fresh(current.order.at) || (slot === 'ioc' && !current.order.terminal)) return;
    // A cancellation can race a last fill with the same millisecond stamp.
    // Only a completely filled terminal has no possible tail left to query.
    if (current.order.terminal && current.order.filled !== current.order.qty) return;
    // A new transaction ID can represent the missing tail even if its quantity
    // is smaller than the cumulative total. An older report cannot consume it.
    if (current.trades !== count(slot) && current.order.filled !== current.order.qty) return;
    try { validateReport(book, current.order, slot); return current.order; }
    catch { return; }
  }
  // 只用于丢弃已被撤单推送取代的旧活单。撤单终态仍须在撤单回执后按原号查询。
  function supersededByCancel(order: Order) {
    // 静置活单的更新时间不会跟着账户刷新。它只能被丢弃，不能作为新的授权。
    const sentAt = book.state.pendingAt;
    if ((!available() && !fault?.late) || order.terminal || !['NEW', 'OPEN'].includes(order.status) ||
        order.filled !== '0' || order.average !== null || !sentAt ||
        !Number.isSafeInteger(order.at) || order.at < sentAt - 1000) return false;
    const latest = cancellations.get(order.text) ?? reports.get(order.text)?.order;
    if (!latest?.terminal || latest.status !== 'CANCELLED' || latest.id !== order.id ||
        latest.filled !== '0' || latest.average !== null || !fresh(latest.at) ||
        (checkLate ? latest.at < order.at : latest.at <= order.at) ||
        intentSymbol(latest) !== intentSymbol(order) || (order.orderType ?? 'LIMIT') !== 'LIMIT') return false;
    validateReport(book, latest);
    return true;
  }
  // The private cancellation and the open-orders index can show the very
  // same event. Neither is an original-ID lookup or a settlement.
  function matchesCancelPush(order: Order) {
    const latest = reports.get(order.text)?.order;
    if (!available() || !latest?.terminal || !order.terminal || order.status !== 'CANCELLED' ||
        order.filled !== '0' || order.average !== null || !sameTerminal(order, latest) ||
        !fresh(order.at) || order.at !== latest.at || !book.state.pendingAt ||
        order.at < book.state.pendingAt - 1000) return false;
    validateReport(book, latest);
    validateReport(book, order);
    return true;
  }
  function account(): Account | undefined {
    if (!legacyPair) return;
    if (!available() || uncertainOrigin || !gateAt || Date.now() - base.at >= 6000 || base.at > Date.now()) return;
    const a = {
      ...base,
      positions: { ...base.positions },
      ...(base.positionsBySymbol ? { positionsBySymbol: { ...base.positionsBySymbol } } : {}),
      positionMaxLeverage: { ...base.positionMaxLeverage },
    };
    for (const venue of venues) {
      const at = venue === 'GATE' ? gateAt : venue === plan.short ? shortAt : 0;
      const p = positions.get(venue);
      if (at && (!p || p.at < at)) return;
      if (p) {
        if (!fresh(p.at)) return;
        a.positions[venue] = p.qty;
        if (a.positionsBySymbol) a.positionsBySymbol[legacyKoruSymbol(venue)] = p.qty;
        a.positionMaxLeverage[venue] = D.min(p.max, base.positionMaxLeverage?.[venue] ?? p.max).toFixed();
        if (new D(p.max).lt(a.leverage[venue])) a.openBlocked = '推送的实时杠杆上限不足';
      }
      if (!new D(a.positions[venue]).eq(book.state.owned[venue])) return;
    }
    if (!closing) {
      if (assetDisabled || !meta?.singleUsdt || !funds || !fresh(funds.at) || funds.at < Math.max(gateAt, shortAt) ||
          assetRevision <= fillRevision || base.positionMaxLeverage?.[plan.short] === null) return;
      Object.assign(a, funds, { at: base.at, available: D.min(base.available, funds.available).toFixed() });
    }
    return a;
  }
  // This view is only valid for the next serialized Binance request. Derive
  // both legs independently from authenticated order totals, never a position
  // delta, a trade hint, the size requested, or a previous batch's progress.
  function dispatch(): MarketHedgeRisk | undefined {
    const { job, owned, binding, bindingVersion } = book.state;
    if (!direct || !currentMaker || !basis || reserved === null || uncertainOrigin || changedPosition || external ||
        !job || job.id !== link.job || bindingVersion !== link.binding || binding?.uid !== base.uid ||
        job.pending?.text !== currentMaker.text || !gateAt || Date.now() < base.at || Date.now() - base.at >= 6000) return;
    const order = report('pending');
    if (!order || order.at !== gateAt || order.filled !== job.makerFilled ||
        (order.status !== 'PARTIALLY_FILLED' && order.status !== 'FILLED')) return;
    if (!closing && (assetDisabled || !meta?.singleUsdt || base.openBlocked ||
        base.positionMaxLeverage?.BINANCE === null || base.positionMaxLeverage?.GATE === null ||
        (funds && funds.at >= gateAt && assetRevision <= fillRevision))) return;
    const filled = new D(order.filled), hedged = new D(job.done).minus(startDone);
    if (hedged.lt(0) || hedged.gte(filled) || filled.gt(currentMaker.qty) || !new D(owned.OKX).isZero() ||
        !new D(initial.positions.GATE).plus(filled.times(batchDirection)).eq(owned.GATE) ||
        !new D(initial.positions.BINANCE).minus(hedged.times(batchDirection)).eq(owned.BINANCE) ||
        new D(owned.GATE).lt(0) || new D(owned.BINANCE).gt(0)) return;
    for (const v of ['GATE', 'BINANCE'] as const) {
      const p = positions.get(v);
      if (!p || new D(p.qty).eq(owned[v])) continue;
      // A lagging leg can be behind, never ahead of the credited amount.
      const at = v === 'GATE' ? gateAt : shortAt;
      if (!at || p.at >= at || new D(p.qty).minus(owned[v]).times(v === 'GATE' ? batchDirection : -batchDirection).gt(0)) return;
    }
    const risk = restrict(base);
    let budget = new D(risk.available).minus(reserved);
    if (!closing) {
      const live = link.prices.reservation();
      if (!live || !basis.gate.mark || !lowShort) return;
      const held = reserveChange(live, base, basis.gate.mark, lowShort, owned.BINANCE);
      const initialNeed = makerReservation(basis.gate, plan, base, currentMaker.price, remaining);
      const currentNeed = makerReservation(live.gate, plan, base, currentMaker.price, remaining);
      if (held === null || initialNeed === null || currentNeed === null) return;
      budget = budget.minus(held).minus(D.max(0, new D(currentNeed).minus(initialNeed)));
    }
    return {
      positions: { ...owned }, leverage: risk.leverage, risks: risk.risks, openBlocked: risk.openBlocked,
      positionMaxLeverage: risk.positionMaxLeverage, available: budget.toFixed(),
      ...(risk.peerPositionsBySymbol && { peerPositionsBySymbol: risk.peerPositionsBySymbol }),
    };
  }
  // estimatePending 只用于判断活单能否等下一次读取，按待核推送的不利差额收紧，不能用于发单。
  function restrict(a: Account, estimatePending = false) {
    if (closing) return a;
    if (blockedByRead) return { ...a, openBlocked: blockedByRead };
    let availableAmt = D.min(a.available, readLimit ?? a.available);
    if (link.assetFeed?.pending.size) {
      const left = estimatePending ? pendingAvailable(link.assetFeed, a) : undefined;
      if (left === undefined) return { ...a, openBlocked: '专户资产已变化，等待核实全户保证金' };
      availableAmt = D.min(availableAmt, left);
    }
    for (const [key, samples] of limits) {
      for (const [at, entry] of samples.values) {
        if (!recent(at)) continue;
        if (key === 'available') availableAmt = D.min(availableAmt, entry.value);
        else if (new D(entry.value).lt(a.leverage[key])) return { ...a, openBlocked: '推送的实时杠杆上限不足' };
      }
    }
    return makerRiskView(a, { available: availableAmt.toFixed() });
  }
  function resetBase(a: Account, withOpenOrder: boolean, before?: number) {
    if (a.uid !== base.uid) throw conflict('账户身份已变化');
    const ids = makerBase(a)?.positions;
    for (const v of venues) {
      if (!new D(a.positions[v]).isZero()) bindPosition(v, ids?.[v]);
    }
    const prevAt = base.at;
    meta = makerBase(a);
    base = makerRiskView(a, { openOrders: [] });
    baseHasOpenOrder = withOpenOrder;
    baseMakerFilled = withOpenOrder ? (book.state.job?.makerFilled ?? '0') : '0';
    baseDebitCount = debits.length;
    lastSettledAt = Math.max(lastSettledAt, a.at);
    // Only clear readLimit and per-order REST fallback when the fresh REST read
    // saw no intervening WS revision, stream is healthy, and all aliases settled.
    // Never erase streamDisabled, WS `limits`, `debits`, or `blockedByRead`.
    if (!keepReadLimit && !recovered && !fault && before !== undefined && before === revision && a.at > prevAt) readLimit = undefined;
    if (!withOpenOrder && !streamDisabled && !changedPosition && !external && before !== undefined && before === revision) {
      const unresolvedAlias = [...aliases].some(id => !settledOrders.has(id) && !book.state.job?.lastOrders.some(o => o.id === id));
      if (!unresolvedAlias) orderDisabled = false;
    }
    revision++;
  }
  function beginOrder(maker: Intent, nextBasis: Market, freshBase?: Account, before?: number) {
    idleMargin = undefined;
    if (freshBase) resetBase(freshBase, false, before);
    else if (!baseHasOpenOrder) baseMakerFilled = '0';
    currentMaker = maker;
    firstGateFillAt = undefined;
    orderStartRevision = revision;
    initial = base;
    startDone = book.state.job!.done;
    basis = nextBasis;
    remaining = maker.qty;
    lowShort = nextBasis.short.mark;
    reserved = direct ? makerReservation(nextBasis.gate, plan, base, maker.price, remaining) : null;
    gateAt = 0;
    shortAt = 0;
    fullIncrements.clear();
    reports.clear();
  }
  function endOrder(settled?: Order) {
    // A crash before the batch finishes gathering evidence leaves no recovery grant.
    if (currentMaker && book.evidence.pendingMakerRecheck && !book.blocked && !changedPosition && !external &&
        !executionVeto && !invalidIdentity && !uncertainOrigin && book.state.job?.pending?.text === currentMaker.text) {
      // A private history read may finish after this batch. Its trades must still
      // fit every cumulative fill observed while the maker was live.
      const samples = [...samplesByMaker.get(currentMaker.text) ?? []];
      book.update(s => { s.pendingMakerRecheck = structuredClone({ firstGateFillAt, positions: identities, samples }); });
    }
    if (settled) {
      settledOrders.set(settled.id, settled);
      lastSettledAt = Math.max(lastSettledAt, settled.at);
    }
    currentMaker = null;
    basis = null;
    reserved = null;
    reports.clear();
  }
  function canReuseBase(now: number, maxAgeMs: number) {
    if (checkLate && (link.assetFeed?.pending.size || !meta?.singleUsdt || assetDisabled)) return false;
    if (!legacyPair || !available() || changedPosition || external || blockedByRead || uncertainOrigin) return false;
    if (!closing && baseHasOpenOrder) return false;
    if (debits.length !== baseDebitCount) return false;
    if (!Number.isSafeInteger(base.at) || base.at > now || now - base.at >= maxAgeMs) return false;
    if (venues.some(v => !new D(base.positions[v]).eq(book.state.owned[v]))) return false;
    for (const id of aliases) {
      if (!settledOrders.has(id) && !book.state.job?.lastOrders.some(o => o.id === id)) return false;
    }
    for (const [venue, p] of positions) {
      if (p.at >= base.at - 1000 && !new D(p.qty).eq(book.state.owned[venue])) return false;
    }
    return true;
  }
  function trackingAccount(now: number): Account | undefined {
    if (!legacyPair || !available() || changedPosition || external || !currentMaker) return undefined;
    const wsAcc = account();
    if (wsAcc) return restrict(wsAcc);
    if (base.at > now || now - base.at >= 6000) return undefined;
    if (closing) return { ...base, positions: { ...book.state.owned }, openOrders: [] };
    if (blockedByRead) {
      return { ...base, positions: { ...book.state.owned }, openOrders: [], openBlocked: blockedByRead };
    }
    // 当基线采集时本张挂单尚未冻结（!baseHasOpenOrder），须扣除未成交挂单 IM 及已成交腿占用；
    // 若基线采集时本张活单已冻结（baseHasOpenOrder），仅扣减基线后新增成交引起的增量占用，
    // 确保传入 evaluateMaker 时与交易所已冻结挂单 IM 的口径严格一致，既不虚增也不双扣。
    let gateDeduct = new D(0);
    let okxFilledDeduct = new D(0);
    const filled = new D(book.state.job!.makerFilled ?? '0');
    if (!baseHasOpenOrder) {
      const unfilled = D.max(0, new D(currentMaker.qty).minus(filled));
      const unfilledIM = unfilled.gt(0) ? new D(makerOrderIM(unfilled.toFixed(), currentMaker.price, base.leverage.GATE)) : new D(0);
      let filledGate = new D(0);
      if (filled.gt(0)) {
        const cost = basis ? makerFilledGateCost(basis.gate, plan, initial, currentMaker.price, filled.toFixed()) : null;
        if (cost === null) {
          return { ...base, positions: { ...book.state.owned }, openOrders: [], openBlocked: '无法核实挂单已成交保证金占用' };
        }
        filledGate = new D(cost);
        if (!direct) {
          const shortPx = basis?.short.bid ?? currentMaker.price;
          okxFilledDeduct = new D(makerOrderIM(filled.toFixed(), shortPx, base.leverage[plan.short]));
        }
      }
      gateDeduct = unfilledIM.plus(filledGate);
    } else if (filled.gt(baseMakerFilled)) {
      const deltaFilled = filled.minus(baseMakerFilled);
      const releasedIM = new D(makerOrderIM(deltaFilled.toFixed(), currentMaker.price, base.leverage.GATE));
      const cost = basis ? makerFilledGateCost(basis.gate, plan, base, currentMaker.price, deltaFilled.toFixed()) : null;
      if (cost === null) {
        return { ...base, positions: { ...book.state.owned }, openOrders: [], openBlocked: '无法核实挂单已成交保证金占用' };
      }
      gateDeduct = D.max(0, new D(cost).minus(releasedIM));
      if (!direct) {
        const shortPx = basis?.short.bid ?? currentMaker.price;
        okxFilledDeduct = new D(makerOrderIM(deltaFilled.toFixed(), shortPx, base.leverage[plan.short]));
      }
    }
    let avail = new D(base.available).minus(gateDeduct).minus(okxFilledDeduct);
    if (debits.length > baseDebitCount) {
      avail = debits.slice(baseDebitCount).reduce((n, d) => n.minus(d.cost), avail);
    }
    if (readLimit !== undefined) avail = D.min(avail, readLimit);
    let openBlocked = base.openBlocked;
    for (const [key, samples] of limits) {
      for (const [at, entry] of samples.values) {
        if (!recent(at)) continue;
        if (key === 'available') {
          const sample = !baseHasOpenOrder && entry.rev < orderStartRevision
            ? new D(entry.value).minus(gateDeduct).minus(okxFilledDeduct)
            : new D(entry.value);
          avail = D.min(avail, sample);
        } else if (new D(entry.value).lt(base.leverage[key])) {
          openBlocked = '推送的实时杠杆上限不足';
        }
      }
    }
    return {
      ...base,
      positions: { ...book.state.owned },
      available: D.max(0, avail).toFixed(),
      openBlocked,
      openOrders: [],
    };
  }
  async function wait<T>(read: () => T | undefined, ms: number, superseded?: () => boolean) {
    const now = read();
    if (now || !available() || !ms || superseded?.()) return now;
    return new Promise<T | undefined>(resolve => {
      const timer = setTimeout(() => finish(), ms);
      const finish = (result?: T) => { clearTimeout(timer); waiters.delete(check); resolve(result); };
      const check = () => {
        const value = read();
        if (value || !available() || superseded?.()) finish(value);
      };
      waiters.add(check);
    });
  }
  return {
    report, supersededByCancel, matchesCancelPush, account, dispatch, restrict, invalidate, checkRest, positionLag, laggingQuantities,
    verifiedGateIdentity() {
      const p = positions.get('GATE');
      if (!p || !gateAt || p.at < gateAt || Number(p.created) > gateAt || !fresh(p.at) ||
          changedPosition || invalidIdentity || protocolVeto || fault || terminalDispute || streamDisabled ||
          !new D(p.qty).gt(0) || !new D(p.qty).eq(book.state.owned.GATE)) return;
      return digest(JSON.stringify([base.uid, 'GATE', [p.id, p.created]]));
    },
    // 全户快照只能否决私有推送的授权，不能用来补造快路身份或成交。以原始合约总量核对共享仓位。
    privatePositionConflict(raw: Account) {
      if (!legacyPair) return;
      if (raw.uid !== base.uid) return '全户账户身份已变化';
      const meta = makerBase(raw);
      for (const v of ['GATE', plan.short] as const) {
        const symbol = legacyKoruSymbol(v), actual = new D(accountPosFor(raw, symbol));
        const id = identities[v], current = meta?.positions[v];
        if (!actual.isZero() && (!validIdentity(raw, v) || id?.some((field, i) => field && field !== current?.[i]))) {
          return v + ' 全户持仓编号或创建时间缺失或变化';
        }
        const fillAt = v === 'GATE' ? gateAt : shortAt;
        if (fillAt && (meta?.positionUpdates[v] ?? raw.at) < fillAt) continue;
        const expected = new D(book.state.owned[v]).plus(initialBase.peerPositionsBySymbol?.[symbol] ?? '0');
        if (!actual.eq(expected) || !actual.eq(raw.positions[v])) return v + ' 全户持仓数量与已确认成交不符';
      }
    },
    confirmPositions(raw: Account) {
      if (invalidIdentity || positionLag(raw)) throw conflict('复查时持仓身份无效或更新时间早于已确认成交');
      repairedAtDone = book.state.job!.done;
    },
    get terminalDispute() { return terminalDispute; },
    zeroCancelAt(text: string) {
      const prior = cancellations.get(text) ?? reports.get(text)?.order;
      return prior?.terminal && prior.status === 'CANCELLED' && prior.filled === '0' ? prior.at : undefined;
    },
    laggingCancelCopy(order: Order) {
      const latest = cancellations.get(order.text), at = cancelStarts.get(order.text);
      if (!checkLate || !latest || !at || !link.ws.alive || streamDisabled || protocolVeto || external ||
          changedPosition || terminalDispute || !order.terminal || !sameTerminal(order, latest) ||
          !cleanMakerReport(order) || !cleanMakerReport(latest) || !fresh(latest.at) || order.at >= latest.at ||
          order.at < at - 1000 || !terminalEchoTime(latest, order, history, Date.now())) return false;
      validateReport(book, latest);
      return true;
    },
    hasNewerCancel(order: Order) {
      const prior = cancellations.get(order.text) ?? reports.get(order.text)?.order;
      return Boolean(prior && prior.status === 'CANCELLED' && order.at > prior.at);
    },
    beginOrder, endOrder, resetBase, canReuseBase, trackingAccount, available,
    currentBase: () => restrict(base),
    get hasOpenOrderBase() { return baseHasOpenOrder; },
    get streamHealthy() { return link.ws.alive && !streamDisabled && !fault; },
    get invalidStream() { return streamDisabled || !!fault; },
    get pushFault() { return fault; },
    get pendingAssets() { return primaryPending || !!link.assetFeed?.pending.size; },
    get pendingPrimary() { return primaryPending; },
    acceptIdleRead(before: number | undefined) {
      if (before === revision) primaryPending = false;
    },
    // Only an asset notification may invalidate the funding snapshot without
    // changing the order/position evidence of an ongoing settlement check.
    canRefreshAssets(since: number) {
      return checkLate && link.ws.alive && !streamDisabled && !currentMaker && !protocolVeto &&
        !terminalDispute && !external && !changedPosition && !blockedByRead && !invalidIdentity &&
        !uncertainOrigin && lastOtherPush <= since && (!fault || !!fault.late);
    },
    requireFillTrades(order: Order, sentAt: number) {
      if (executionVeto) throw conflict(executionVeto);
      const pending = order.text === book.state.job?.pending?.text;
      const trades = pending ? book.evidence.pendingTrades : fills.get(order.text) ?? {};
      const live = !order.terminal && pending && order.id === book.evidence.pendingId &&
        new D(order.filled).eq(book.state.job!.makerFilled!);
      if (live && !Object.keys(trades).length) return;
      if (!coveredByOrder(order, trades, sentAt, samplesByMaker.get(order.text), live)) {
        throw conflict(order.venue + ' 逐笔与原单时间、分段成交或成交均价不符');
      }
      // Keep checking through settlement, including new trades received
      // while Binance is acknowledging this hedge or a later slice.
      if (!live) tradeRechecks.set(order.text, sentAt);
    },
    canRecheckHedge(id: string, raw?: Account, laggingPrefix = false) {
      const proof = fault?.late;
      if (!checkLate || !link.ws.alive || streamDisabled || protocolVeto || terminalDispute || invalidIdentity ||
          blockedByRead || changedPosition || external || uncertainOrigin ||
          (fault && !(proof && 'lookupId' in proof && proof.partial && proof.lookupId === id))) return false;
      if (!raw) return true;
      const snapshot = makerBase(raw);
      return venues.every(v => {
        const live = positions.get(v);
        const at = snapshot?.positionUpdates[v] ?? 0;
        if (live && !new D(live.qty).eq(raw.positions[v]) && at <= live.at) {
          // The WS has already seen the credited fill. An independently
          // classified older REST prefix can spend a read but never be used.
          if (!laggingPrefix || !new D(live.qty).eq(book.state.owned[v]) || at >= (fillTimes[v] ?? 0)) return false;
        }
        if (new D(raw.positions[v]).isZero()) return true;
        const pair = snapshot?.positions[v];
        return validIdentity(raw, v) && pair?.[0] === identities[v]?.[0] && pair?.[1] === identities[v]?.[1];
      });
    },
    requestAccountCheck(lookupId: string, reason: string) {
      if (!checkLate || !link.ws.alive || streamDisabled || protocolVeto || fault || !lookupId ||
          blockedByRead || changedPosition || external || terminalDispute || uncertainOrigin) return false;
      fault = { at: Date.now(), reason, late: { lookupId } };
      invalidate();
      return true;
    },
    checkPartialPositions(observed: typeof identities) {
      for (const v of venues) {
        if (!new D(book.state.owned[v]).isZero()) bindPosition(v, observed[v]);
      }
    },
    requestOrderCheck(lookupId: string, reason: string) {
      if (!checkLate || !link.ws.alive || streamDisabled || protocolVeto || !currentMaker) return false;
      if (fault) return !!fault.late && 'lookupId' in fault.late && fault.late.lookupId === lookupId;
      fault = { at: Date.now(), reason, late: { lookupId } };
      invalidate();
      return true;
    },
    beginCancel(text: string, at: number) {
      if (checkLate || splitOpen) cancelStarts.set(text, at);
      if (checkLate && cancellations.has(text)) vetoExecution('Gate 在主动撤单前已返回撤单终态');
      return reports.get(text)?.order.terminal || (terminals.pending?.text === text && terminals.pending.terminal);
    },
    confirmLate(expected: PushFault, raw: Account) {
      if (protocolVeto) throw conflict(protocolVeto + '，禁止自动继续');
      if (invalidIdentity) throw conflict('专户复查期间持仓身份或交易所时间无效，禁止自动继续');
      if (!expected.late || fault !== expected || currentMaker || streamDisabled || !link.ws.alive ||
          external || changedPosition || terminalDispute || blockedByRead || uncertainOrigin) {
        throw conflict('复查期间私有推送或持仓风险发生变化');
      }
      const snapshot = makerBase(raw);
      for (const v of venues) {
        if (new D(raw.positions[v]).isZero()) continue;
        const id = snapshot?.positions[v];
        if (!id?.[0] || !id[1] || id[0] !== identities[v]?.[0] || id[1] !== identities[v]?.[1]) {
          throw conflict(v + ' 复查时持仓编号或创建时间不符');
        }
      }
      if ('venue' in expected.late) {
        const updated = snapshot?.positionUpdates[expected.late.venue];
        if (!updated || updated <= expected.late.at || updated > raw.at) throw conflict('持仓复查没有更新的交易所时间');
      }
      // Keep orderDisabled until a fresh idle REST read. Never clear a broken
      // stream, a risk veto, a debit or evidence from the current batch.
      fault = undefined;
      recovered = true;
      repairedAtDone = book.state.job!.done;
      revision++;
    },
    canClearSyntheticIdleFault(expected: PushFault) {
      const unresolvedAlias = [...aliases].some(id => !settledOrders.has(id) && !book.state.job?.lastOrders.some(o => o.id === id));
      return Boolean(
        expected.late && 'lookupId' in expected.late && fault === expected &&
        !protocolVeto && !currentMaker && !streamDisabled && link.ws.alive && !unresolvedAlias &&
        !external && !changedPosition && !terminalDispute && !blockedByRead && !uncertainOrigin,
      );
    },
    prepareSyntheticIdleRecovery(expected: PushFault) {
      const unresolvedAlias = [...aliases].some(id => !settledOrders.has(id) && !book.state.job?.lastOrders.some(o => o.id === id));
      if (!expected.late || !('lookupId' in expected.late) || fault !== expected ||
          protocolVeto || currentMaker || streamDisabled || !link.ws.alive || unresolvedAlias ||
          external || changedPosition || terminalDispute || blockedByRead || uncertainOrigin) {
        return undefined;
      }
      const targetLink = link;
      const targetVersion = targetLink.version;
      const currentBase = restrict(base);
      const cleanVerified: NonNullable<MakerLink['verified']> = {
        version: targetVersion,
        positions: { ...identities },
        quantities: { ...book.state.owned },
        leverage: { ...currentBase.leverage },
        base: currentBase,
        singleUsdt: Boolean(meta?.singleUsdt),
        settledOrders: [...settledOrders.values(), ...(book.state.job?.lastOrders ?? [])],
        uid: currentBase.uid,
      };
      return {
        verifiedBase: currentBase,
        commit() {
          if (!targetLink.ws.alive || targetLink.idleAssetIssue || targetLink.version !== targetVersion) return false;
          targetLink.verified = cleanVerified;
          return true;
        },
      };
    },
    rebind(next: MakerLink) {
      if (currentMaker || streamDisabled || external || changedPosition || blockedByRead || !canReconnect(link.ws) ||
          !next.ws.alive || next.ws.uid !== base.uid || next.binding !== link.binding || next.job !== link.job || next.version) {
        throw conflict('私有连接重建期间专户状态已变化');
      }
      // A replacement connection must never supply a missing identity for
      // an existing position. checkRest will compare the next raw snapshot
      // with these same identities before resetBase can authorize an order.
      for (const venue of venues) {
        if (new D(book.state.owned[venue]).isZero()) continue;
        const id = identities[venue], prior = link.verified?.positions[venue];
        if (!id?.[0] || !id[1] || prior?.some((value, i) => value && value !== id[i])) {
          rejectPosition(venue, '重连前持仓编号或创建时间缺失或变化');
        }
      }
      // Keep limits, debits, position identities and settled evidence. Only
      // a fresh, uninterrupted REST baseline can restore order authorization.
      next.notify = link.notify;
      next.lost = link.lost;
      next.checkTerminal = link.checkTerminal;
      next.inspectList = link.inspectList;
      link.inspectList = undefined;
      next.remember = link.remember;
      link.notify = link.lost = link.checkTerminal = link.remember = undefined;
      link = next;
      funds = undefined;
      positions.clear();
      reports.clear();
      gateAt = shortAt = 0;
      fullIncrements.clear();
      orderDisabled = true;
      revision++;
    },
    get debitCount() { return debits.length; },
    audit(a: Account) {
      if (closing) return;
      if (blockedByRead) throw conflict(blockedByRead);
      if (!verifiedAssets(a)) throw conflict(makerBase(a)?.assetIssue?.reason ?? '无法核实专户保证金');
      revision++;
    },
    debit(q: Quote, risk: MarketHedgeRisk, result: Order) {
      if (!direct || closing) return;
      const cost = marketHedgeDebit(q, plan, risk, result.filled, result.average);
      if (cost === null) { reserved = null; blockedByRead = '市价对冲保证金占用无法核实'; return; }
      debits.push({ at: result.at, cost });
      const caps = limits.get('available')?.values;
      if (caps) for (const [at, entry] of caps) {
        // Only a newer balance seen after the fill can include this debit.
        if (at > result.at && assetRevision > fillRevision && at === funds?.at) continue;
        caps.set(at, { value: new D(entry.value).minus(cost).toFixed(), rev: entry.rev });
      }
      if (q.mark && lowShort) lowShort = D.min(q.mark, lowShort).toFixed();
      if (readLimit !== undefined) readLimit = new D(readLimit).minus(cost).toFixed();
      if (reserved !== null) reserved = new D(reserved).plus(cost).toFixed();
    },
    gatePosition: () => positions.get('GATE')?.qty,
    get revision() { return revision; },
    // Never let an in-flight poll extend the lease of an older account.
    refresh(a: Account, before: number, market: Market) {
      if (before !== revision || !available() || a.at <= base.at || a.uid !== base.uid ||
          venues.some(v => !new D(a.positions[v]).eq(book.state.owned[v]))) return;
      meta = makerBase(a);
      baseHasOpenOrder = a.openOrders.length > 0;
      baseMakerFilled = baseHasOpenOrder ? (book.state.job?.makerFilled ?? '0') : '0';
      base = makerRiskView(a, { openOrders: [] });
      baseDebitCount = debits.length;
      if (direct && currentMaker) {
        basis = market;
        remaining = new D(currentMaker.qty).minus(book.state.job!.makerFilled!).toFixed();
        lowShort = market.short.mark;
        reserved = makerReservation(market.gate, plan, base, currentMaker.price, remaining);
        if (!keepReadLimit && !recovered) readLimit = undefined;
      }
      revision++;
    },
    guard(recheckingHedge = false) {
      if (executionVeto) throw conflict(executionVeto);
      if (initialLag || ((recovered || afterRepair || fillTimes.GATE || fillTimes.BINANCE) && invalidIdentity)) {
        throw conflict('复查后持仓身份或交易所时间无效，禁止自动继续');
      }
      if ((recheckingHedge || recovered || afterRepair) && protocolVeto) throw conflict(protocolVeto + '，禁止自动继续');
      for (const id of aliases) {
        if (id !== book.evidence.pendingId && id !== book.iocEvidence?.pendingId &&
            !settledOrders.has(id) && !book.state.job?.lastOrders.some(o => o.id === id)) {
          throw conflict('专户推送原号尚未核清');
        }
      }
      if (changedPosition || external) throw conflict(changedPosition || external);
    },
    waitReport: (slot: Slot, ms: number) => wait(() => report(slot), ms),
    waitIncrement: () => wait(() => {
      const order = report('pending');
      if (order && new D(order.filled).gt(book.state.job!.makerFilled!)) return order;
    }, 65),
    waitAccount: (changed: () => boolean) => wait(account, 65, () => changed() || (!closing && assetDisabled)),
    credit(order: Order) {
      if (!new D(order.filled).gt(0)) return;
      // Gate is observed before applying its cumulative report (and can be
      // observed again at settlement). IOC credit follows atomic settlement.
      if (direct && !closing && isLegacyVenue(order.venue)) {
        const delta = new D(order.filled).minus(order.venue === 'GATE' ? book.state.job!.makerFilled! : '0');
        if (delta.gt(0)) {
          if (checkLate && order.venue === 'GATE' && order.text === currentMaker?.text) {
            firstGateFillAt = Math.min(firstGateFillAt ?? order.at, order.at);
          }
          // Compare only timestamps on the same venue. An unchanged cancel
          // report cannot advance the time of a previously credited fill.
          if (checkLate) {
            fillTimes[order.venue] = Math.max(fillTimes[order.venue] ?? 0, order.at);
            increments.set(order.text, { id: order.id, filled: order.filled, at: order.at });
          }
          if (order.terminal && order.status === 'FILLED' && order.filled === order.qty) {
            const owned = new D(book.state.owned[order.venue]);
            fullIncrements.set(order.venue, { at: order.at, delta, target: order.venue === 'GATE' ? owned.plus(delta) : owned });
          } else fullIncrements.delete(order.venue);
        }
      }
      // A REST-only increment has no matching push sequence. In particular a
      // pre-fill asset with the same timestamp cannot fund this execution.
      if (reports.get(order.text)?.order !== order && (order.venue !== 'GATE' ||
          new D(order.filled).gt(book.state.job!.makerFilled!))) invalidate();
      if (order.venue === 'GATE') {
        // A cancel that adds no fills cannot supersede a real reduction
        // between this order's last execution and its terminal timestamp.
        if (!checkLate || !gateAt || new D(order.filled).gt(book.state.job!.makerFilled!)) gateAt = order.at;
      }
      else { shortAt = order.at; reports.delete(order.text); }
    },
    close() {
      link.inspectList = undefined;
      const currentBase = restrict(base);
      if (link.idleAvailable && currentBase.at > link.idleAvailable.at && Date.now() - link.idleAvailable.at >= 6000) {
        link.idleAvailable = undefined;
      }
      if (checkLate && book.state.job?.autoResume && !matched(book.state.owned, plan.short)) {
        // The active push consumer is about to detach. Carry its vetoes and
        // short-lived USDT ceiling into the next automatic repair read.
        if (assetNotice) link.idleAssetIssue ??= assetNotice;
        // restrict 在其他币种待核或杠杆受限时会提前返回，不能据此丢弃同批更低的余额。
        let ceiling = D.min(currentBase.available, readLimit ?? currentBase.available);
        for (const [at, entry] of limits.get('available')?.values ?? []) {
          if (recent(at)) ceiling = D.min(ceiling, entry.value);
        }
        if (ceiling.lt(base.available)) limitIdleBalance(link, ceiling.toFixed(), Date.now());
      }
      const cleanIdle = !streamDisabled && !fault && !protocolVeto && !external &&
        !changedPosition && !terminalDispute && !blockedByRead && !uncertainOrigin;
      if (link.closeFeed && (!cleanIdle || executionVeto)) {
        link.idleAssetIssue ??= { at: Date.now(), reason: '平仓期间专户推送或持仓身份未核清', retryable: false };
      }
      link.verified = cleanIdle ? {
        version: link.version,
        positions: { ...identities },
        quantities: { ...book.state.owned },
        leverage: { ...currentBase.leverage },
        base: currentBase,
        singleUsdt: Boolean(meta?.singleUsdt),
        settledOrders: [...settledOrders.values(), ...(book.state.job?.lastOrders ?? [])],
        uid: currentBase.uid,
      } : {
        version: link.version,
        positions: { ...identities },
      };
      if (checkLate) {
        // The next batch recognises at most the ledger's recent 20 rows.
        // Never carry samples into a different job, binding or private UID.
        const keep = new Set(book.state.job?.lastOrders.map(o => o.text));
        link.recent = {
          samples: new Map([...samplesByMaker].filter(([text]) => keep.has(text))),
          trades: new Map([...fills].filter(([text]) => keep.has(text))),
          tradeRechecks: new Map([...tradeRechecks].filter(([text]) => keep.has(text))),
          cancelStarts: new Map([...cancelStarts].filter(([text]) => keep.has(text))),
          fillTimes,
          increments: new Map([...increments].filter(([text]) => keep.has(text))),
          repairedAtDone,
        };
      }
      link.notify = undefined; link.lost = undefined; link.remember = undefined; link.checkTerminal = undefined;
      invalidate();
    },
  };
}
