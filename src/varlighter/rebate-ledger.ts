// Entropy 返佣对账凭证（docs/varlighter.md 第 14 节，#142）：按「账户代次 + 结算期」人工录入自返与推荐返还的实收证据，
// 与该期成交算出的预期返佣分别对账。只读写 varlighter.sqlite 里本节新增的两张只追加表，不发网络请求、不调用任何交易或划转。
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { ENTROPY_REFERRER_REBATE_RATE, ENTROPY_T3_SELF_REBATE_RATE } from './entropy-cost.ts';
import { VarLighterError } from './errors.ts';

export type RebateAccountKey = 'entropy' | 'entropy_scalp';
export type RebateSource = 'self' | 'referrer';
export type RebateStatus = 'pending' | 'partial' | 'reconciled' | 'over' | 'unverifiable';
/** complete：期末已过、同步游标越过期末且覆盖起点不晚于期初；其余都不能证明该期成交已采全。 */
export type RebateCoverageState = 'complete' | 'open' | 'syncing' | 'unknown_start' | 'no_sync';
export type RebateAction = 'create' | 'correct' | 'void';

export const REBATE_SOURCES: readonly RebateSource[] = ['self', 'referrer'];
export const REBATE_RATES: Readonly<Record<RebateSource, number>> = { self: ENTROPY_T3_SELF_REBATE_RATE, referrer: ENTROPY_REFERRER_REBATE_RATE };
/** 已核对的容差：差额绝对值不超过 max(0.01 美元, 预期的 2%)。领币时与交易时的换算口径不同，容差是经验值，待首期实领后复核。 */
export const REBATE_TOLERANCE = { ratio: 0.02, minUsd: 0.01 } as const;
export const REBATE_PRICE_GAP_MS = 24 * 3_600_000;
const MIN_TIME = Date.UTC(2024, 0, 1);
const FUTURE_SKEW_MS = 10 * 60_000;
const MAX_PERIOD_MS = 62 * 86_400_000;
const MIN_PERIOD_MS = 3_600_000;
const MAX_PERIOD_AHEAD_MS = 31 * 86_400_000;
const MAX_PERIODS = 400;
/** 每期有效（未作废）记录上限；已作废的不计入，但每期记录总数（含已作废）另有上限，防止反复录入再作废把表撑大。 */
const MAX_ENTRIES_PER_PERIOD = 100;
const MAX_ENTRY_ROWS_PER_PERIOD = 300;
/** 更正次数上限；作废不受限制，已到上限的记录仍可作废。 */
const MAX_REVISIONS = 50;
const LIST_LIMIT = 60;
const MAX_AMOUNT = 1e9;
const MAX_PRICE = 1e7;

export interface RebatePeriodBasis {
  fills: number;
  usdcFeeUsd: number;
  usdcNotionalUsd: number;
  nonUsdcFeeCount: number;
  expectedSelfRebateUsd: number;
  expectedReferrerRebateUsd: number;
  weightedHypePriceUsd: number | null;
  hypeCoveredNotionalRatio: number | null;
  /** 该期成交的 SQL 聚合摘要（笔数与编号、时间、手续费、成交额之和）：列表判断成交集合是否变化用，算起来便宜。 */
  digest: string;
  /** 该期成交逐笔（编号、时间、合约、成交额、手续费与币种）的摘要；只在详情、保存与录入时计算，列表里为 null。 */
  fingerprint: string | null;
  coverage: { state: RebateCoverageState; syncedThrough: number | null; coveredFrom: number | null; lastOkAt: number | null };
}

/** 保存时绑定的成交集合快照：之后可与当前成交集合比对。 */
export interface RebateBoundBasis {
  at: number;
  fingerprint: string;
  /** 本节上线前开发期写的记录没有这一项；缺失时按逐笔指纹比对。 */
  digest?: string;
  fills: number;
  coverage: RebateCoverageState;
  usdcFeeUsd: number;
  expectedSelfRebateUsd: number;
  expectedReferrerRebateUsd: number;
}

export interface RebateRevisionView {
  revision: number;
  action: RebateAction;
  /** 按录入原文保存的十进制金额与原始币种。 */
  amount: string;
  asset: string;
  receivedAt: number;
  /** 保存时已脱敏的凭证引用；原文不保存。 */
  reference: string;
  referenceKind: 'tx' | 'id';
  /** 领币时的换算价格（美元，录入原文）与价格时刻、来源；未录入为 null。 */
  priceUsd: string | null;
  priceAt: number | null;
  priceSource: string | null;
  /** amount × priceUsd，领币时口径；缺价格为 null。 */
  amountUsd: number | null;
  note: string | null;
  reason: string | null;
  createdAt: number;
  basis: RebateBoundBasis;
}

export interface RebateEntryView {
  entryId: string;
  source: RebateSource;
  voided: boolean;
  current: RebateRevisionView;
  /** 全部修订，旧的在前（含 current）。 */
  history: RebateRevisionView[];
}

export interface RebateSourceView {
  source: RebateSource;
  rate: number;
  /** 交易时口径：该期 USDC 实扣 × 比例。成交覆盖未完整或含非 USDC 计费时为 null。 */
  expectedUsd: number | null;
  /** 已采到成交算出的预期（可能不完整，仅供参考）。 */
  expectedObservedUsd: number;
  /** 按交易时成交加权 HYPE 价折合的预期 HYPE；有成交缺交易时价格时为 null。 */
  expectedHypeAtTrade: number | null;
  tradeHypePriceUsd: number | null;
  /** 领币时口径：有效记录 amount × 领币价之和；任一有效记录缺价格时为 null。 */
  receivedUsd: number | null;
  receivedHype: number;
  byAsset: { asset: string; amount: number }[];
  /** receivedUsd − expectedUsd。 */
  diffUsd: number | null;
  /** 全部有效记录都是 HYPE 时：实收 HYPE − 交易时折合的预期 HYPE。 */
  diffHypeAtTrade: number | null;
  toleranceUsd: number | null;
  status: RebateStatus;
  reasons: string[];
  warnings: string[];
  entries: RebateEntryView[];
}

export interface RebatePeriodView {
  account: RebateAccountKey;
  accountHash: string;
  from: number;
  /** 不含。 */
  to: number;
  createdAt: number;
  status: RebateStatus;
  basis: RebatePeriodBasis;
  boundBasis: RebateBoundBasis;
  basisChanged: boolean;
  expectedTotalUsd: number | null;
  receivedTotalUsd: number | null;
  /** 实扣 − 实收返佣（领币时口径）；覆盖不完整、含非 USDC 计费或缺价格时为 null。 */
  actualNetCostUsd: number | null;
  actualNetCostBps: number | null;
  netCostReasons: string[];
  sources: Record<RebateSource, RebateSourceView>;
}

export interface RebateLedgerView {
  now: number;
  available: boolean;
  error: string | null;
  account: RebateAccountKey;
  accountHash: string | null;
  currentHash: string | null;
  generations: { hash: string; current: boolean; periods: number }[];
  rates: Readonly<Record<RebateSource, number>>;
  tolerance: typeof REBATE_TOLERANCE;
  summaries: RebatePeriodSummary[];
  /** 还有更早的结算期：用 before=最早一期的开始时间 翻页。 */
  hasMore: boolean;
  detail: RebatePeriodView | null;
}

export interface RebatePeriodSummary {
  from: number;
  to: number;
  createdAt: number;
  status: RebateStatus;
  coverage: RebateCoverageState;
  basisChanged: boolean;
  sources: Record<RebateSource, { status: RebateStatus; expectedUsd: number | null; receivedUsd: number | null; entries: number }>;
}

export interface RebateWriteResult { ok: true; created?: boolean; duplicate?: boolean; entryId?: string; view: RebateLedgerView }

interface ReceiptRow {
  id: number; entryId: string; revision: number; action: RebateAction;
  accountKey: RebateAccountKey; accountHash: string; from: number; to: number; source: RebateSource;
  amount: string; asset: string; receivedAt: number;
  referenceMasked: string; referenceKind: 'tx' | 'id'; referenceKey: string;
  priceUsd: string | null; priceAt: number | null; priceSource: string | null; note: string | null; reason: string | null;
  basis: RebateBoundBasis; createdAt: number;
}
interface PeriodRow { accountKey: RebateAccountKey; accountHash: string; from: number; to: number; createdAt: number; basis: RebateBoundBasis }

const RECEIPT_COLUMNS = `id, entry_id, revision, action, account_key, account_hash, period_from, period_to, source, amount, asset, received_at,
  reference_masked, reference_kind, reference_key, price_usd, price_at, price_source, note, reason, basis_json, created_at`;

/**
 * 建两张只追加的表（`CREATE TABLE IF NOT EXISTS`，不改既有表），旧版本不读它们。只追加由本文件保证：这里只有 INSERT 与 SELECT。
 * 不用触发器：库在执行面与 DEX 目录之间复制时（src/dex/move-db.ts）只接受表与索引。
 */
export function openRebateLedgerTables(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS rebate_periods (
      account_key TEXT NOT NULL, account_hash TEXT NOT NULL, period_from INTEGER NOT NULL, period_to INTEGER NOT NULL,
      created_at INTEGER NOT NULL, basis_json TEXT NOT NULL,
      PRIMARY KEY (account_key, account_hash, period_from, period_to)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS rebate_receipts (
      id INTEGER PRIMARY KEY,
      entry_id TEXT NOT NULL, revision INTEGER NOT NULL, action TEXT NOT NULL,
      account_key TEXT NOT NULL, account_hash TEXT NOT NULL, period_from INTEGER NOT NULL, period_to INTEGER NOT NULL,
      source TEXT NOT NULL, amount TEXT NOT NULL, asset TEXT NOT NULL, received_at INTEGER NOT NULL,
      reference_masked TEXT NOT NULL, reference_kind TEXT NOT NULL, reference_key TEXT NOT NULL,
      price_usd TEXT, price_at INTEGER, price_source TEXT, note TEXT, reason TEXT,
      basis_json TEXT NOT NULL, created_at INTEGER NOT NULL,
      UNIQUE (entry_id, revision));
    CREATE INDEX IF NOT EXISTS rebate_receipts_period ON rebate_receipts(account_key, account_hash, period_from, period_to, id);
    CREATE INDEX IF NOT EXISTS rebate_receipts_reference ON rebate_receipts(reference_key, id);`);
  const selectPeriods = db.prepare(`SELECT account_key, account_hash, period_from, period_to, created_at, basis_json FROM rebate_periods
    WHERE account_key = ? AND account_hash = ? AND period_from < ? ORDER BY period_from DESC, period_to DESC LIMIT ?`);
  const selectPeriod = db.prepare(`SELECT account_key, account_hash, period_from, period_to, created_at, basis_json FROM rebate_periods
    WHERE account_key = ? AND account_hash = ? AND period_from = ? AND period_to = ?`);
  const selectOverlap = db.prepare(`SELECT account_key, account_hash, period_from, period_to, created_at, basis_json FROM rebate_periods
    WHERE account_key = ? AND account_hash = ? AND period_from < ? AND period_to > ? LIMIT 5`);
  const countPeriods = db.prepare('SELECT COUNT(*) AS n FROM rebate_periods WHERE account_key = ? AND account_hash = ?');
  const selectGenerations = db.prepare('SELECT account_hash, COUNT(*) AS n FROM rebate_periods WHERE account_key = ? GROUP BY account_hash ORDER BY MAX(period_to) DESC LIMIT 20');
  const insertPeriod = db.prepare('INSERT INTO rebate_periods(account_key, account_hash, period_from, period_to, created_at, basis_json) VALUES (?, ?, ?, ?, ?, ?)');
  const selectReceipts = db.prepare(`SELECT ${RECEIPT_COLUMNS} FROM rebate_receipts
    WHERE account_key = ? AND account_hash = ? AND period_from = ? AND period_to = ? ORDER BY id ASC`);
  const selectEntry = db.prepare(`SELECT ${RECEIPT_COLUMNS} FROM rebate_receipts WHERE entry_id = ? ORDER BY revision ASC`);
  const selectByReference = db.prepare(`SELECT ${RECEIPT_COLUMNS} FROM rebate_receipts
    WHERE entry_id IN (SELECT entry_id FROM rebate_receipts WHERE reference_key = ?) ORDER BY id ASC`);
  const insertReceipt = db.prepare(`INSERT INTO rebate_receipts(entry_id, revision, action, account_key, account_hash, period_from, period_to, source,
    amount, asset, received_at, reference_masked, reference_kind, reference_key, price_usd, price_at, price_source, note, reason, basis_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const periodOf = (row: Record<string, unknown>): PeriodRow => ({
    accountKey: row.account_key as RebateAccountKey, accountHash: row.account_hash as string,
    from: Number(row.period_from), to: Number(row.period_to), createdAt: Number(row.created_at), basis: JSON.parse(row.basis_json as string) as RebateBoundBasis,
  });
  const receiptOf = (row: Record<string, unknown>): ReceiptRow => ({
    id: Number(row.id), entryId: row.entry_id as string, revision: Number(row.revision), action: row.action as RebateAction,
    accountKey: row.account_key as RebateAccountKey, accountHash: row.account_hash as string, from: Number(row.period_from), to: Number(row.period_to),
    source: row.source as RebateSource, amount: row.amount as string, asset: row.asset as string, receivedAt: Number(row.received_at),
    referenceMasked: row.reference_masked as string, referenceKind: row.reference_kind as 'tx' | 'id', referenceKey: row.reference_key as string,
    priceUsd: (row.price_usd as string | null) ?? null, priceAt: row.price_at === null || row.price_at === undefined ? null : Number(row.price_at),
    priceSource: (row.price_source as string | null) ?? null, note: (row.note as string | null) ?? null, reason: (row.reason as string | null) ?? null,
    basis: JSON.parse(row.basis_json as string) as RebateBoundBasis, createdAt: Number(row.created_at),
  });
  const all = <T>(statement: StatementSync, map: (row: Record<string, unknown>) => T, ...args: (string | number)[]): T[] =>
    (statement.all(...args) as Record<string, unknown>[]).map(map);
  // 凭证是用户手工核对过的资金证据：提交时落盘到 FULL 同步级别，失败整体回滚。
  const durable = <T>(work: () => T): T => {
    if (db.isTransaction) throw new Error('返佣对账凭证写入不能嵌套在其他事务里');
    db.exec('PRAGMA synchronous=FULL');
    try {
      db.exec('BEGIN IMMEDIATE');
      try { const result = work(); db.exec('COMMIT'); return result; }
      catch (error) { if (db.isTransaction) try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ } throw error; }
    } finally {
      try { db.exec('PRAGMA synchronous=NORMAL'); } catch { /* 连接已关闭 */ }
    }
  };
  return {
    periods: (key: RebateAccountKey, hash: string, limit = LIST_LIMIT, before = Number.MAX_SAFE_INTEGER) => all(selectPeriods, periodOf, key, hash, before, limit),
    period: (key: RebateAccountKey, hash: string, from: number, to: number): PeriodRow | null => {
      const row = selectPeriod.get(key, hash, from, to) as Record<string, unknown> | undefined;
      return row ? periodOf(row) : null;
    },
    overlapping: (key: RebateAccountKey, hash: string, from: number, to: number) => all(selectOverlap, periodOf, key, hash, to, from),
    countPeriods: (key: RebateAccountKey, hash: string) => Number((countPeriods.get(key, hash) as { n: number }).n),
    generations: (key: RebateAccountKey) => (selectGenerations.all(key) as { account_hash: string; n: number }[]).map(row => ({ hash: row.account_hash, periods: Number(row.n) })),
    receipts: (key: RebateAccountKey, hash: string, from: number, to: number) => all(selectReceipts, receiptOf, key, hash, from, to),
    entry: (entryId: string) => all(selectEntry, receiptOf, entryId),
    byReference: (referenceKey: string) => all(selectByReference, receiptOf, referenceKey),
    addPeriod: (row: PeriodRow) => durable(() => { insertPeriod.run(row.accountKey, row.accountHash, row.from, row.to, row.createdAt, JSON.stringify(row.basis)); }),
    addReceipt: (row: Omit<ReceiptRow, 'id'>) => durable(() => {
      insertReceipt.run(row.entryId, row.revision, row.action, row.accountKey, row.accountHash, row.from, row.to, row.source,
        row.amount, row.asset, row.receivedAt, row.referenceMasked, row.referenceKind, row.referenceKey,
        row.priceUsd, row.priceAt, row.priceSource, row.note, row.reason, JSON.stringify(row.basis), row.createdAt);
    }),
  };
}
export type RebateLedgerTables = ReturnType<typeof openRebateLedgerTables>;

// ---- 输入校验：非法输入一律拒绝，不静默修正 ----
const bad = (message: string) => new VarLighterError(400, 'invalid_params', message);
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const present = (value: unknown) => value !== undefined && value !== null && value !== '';

function exactBody(body: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!isRecord(body)) throw bad('请求体须为对象');
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(body)) if (!allowed.has(key)) throw bad(`不认识的字段 ${key.slice(0, 40)}`);
  for (const key of required) if (!present(body[key])) throw bad(`缺少字段 ${key}`);
  return body;
}

export function parseRebateAccount(raw: unknown): RebateAccountKey {
  if (raw === 'entropy' || raw === 'entropy_scalp') return raw;
  throw bad('账户须为 entropy 或 entropy_scalp');
}
function parseHash(raw: unknown): string {
  if (typeof raw === 'string' && /^[0-9a-f]{16}$/.test(raw)) return raw;
  throw bad('账户代次须为 16 位小写十六进制摘要');
}
function timeMs(raw: unknown, name: string): number {
  const text = typeof raw === 'number' ? (Number.isSafeInteger(raw) ? String(raw) : '') : typeof raw === 'string' ? raw : '';
  if (!/^\d{1,16}$/.test(text)) throw bad(`${name}须为毫秒整数时间戳`);
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < MIN_TIME) throw bad(`${name}早于 2024-01-01，不在合理范围`);
  return value;
}
const DECIMAL = /^(?:0|[1-9]\d{0,11})(?:\.\d{1,18})?$/;
function decimalText(raw: unknown, name: string, max: number): { text: string; value: number } {
  if (typeof raw === 'number' && !Number.isFinite(raw)) throw bad(`${name}须为有限数`);
  const text = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  if (!DECIMAL.test(text)) throw bad(`${name}须为十进制正数（不用科学计数法，最多 12 位整数、18 位小数）`);
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) throw bad(`${name}须大于 0`);
  if (value > max) throw bad(`${name}超出合理范围（不超过 ${max}）`);
  return { text, value };
}
function parseAsset(raw: unknown): string {
  if (typeof raw === 'string' && /^[A-Z][A-Z0-9]{1,11}$/.test(raw)) return raw;
  throw bad('币种须为 2 到 12 位大写字母或数字（如 HYPE、USDC）');
}
function parseSource(raw: unknown): RebateSource {
  if (raw === 'self' || raw === 'referrer') return raw;
  throw bad('来源须为 self（自返）或 referrer（推荐返还）');
}

const SECRET_LABEL = /(private[\s_-]*key|secret|api[\s_-]*key|passphrase|mnemonic|seed[\s_-]*phrase|私钥|助记词|密钥|口令)\s*[:：=]/i;
/** 看起来像私钥、助记词或 API 密钥时返回原因；只检查形状，不保证识别所有密钥。 */
export function rebateSecretProblem(text: string): string | null {
  if (/-----BEGIN [A-Z ]+-----/.test(text)) return '疑似密钥文件';
  if (SECRET_LABEL.test(text)) return '疑似密钥字段';
  if (/[0-9a-fA-F]{32,}/.test(text)) return '含 32 位以上的十六进制串（疑似私钥或地址）';
  if (/[A-Za-z0-9+/=]{40,}/.test(text)) return '含 40 位以上无分隔的字符串（疑似密钥）';
  for (const token of text.match(/[A-Za-z0-9]{24,}/g) ?? []) {
    if (/[a-z]/.test(token) && /[A-Z]/.test(token) && /\d/.test(token)) return '含大小写字母与数字混排的长串（疑似 API 密钥）';
  }
  // 分段或带分隔符抄写的私钥：去掉空白与常见分隔符后再查一次。
  const compactHex = text.replace(/[\s\-_:.,，、/|]+/g, '').match(/[0-9a-fA-F]{64,}/g) ?? [];
  if (compactHex.some(run => (run.match(/[a-fA-F]/g) ?? []).length >= 8)) return '去掉空格与分隔符后含 64 位十六进制串（疑似分段抄写的私钥）';
  // 带编号的助记词（如「1. abandon 2. ability」或「1-abandon」）：去掉编号再数单词。
  const words = text.trim().split(/[\s,，、;；]+/).map(word => word.replace(/^[(（]?\d{1,2}[.)）、:：\-]?/, '')).filter(Boolean);
  if (words.length >= 12 && words.filter(word => /^[a-z]{3,8}$/.test(word)).length >= Math.max(12, Math.ceil(words.length * 0.9))) return '疑似助记词';
  return null;
}
const referenceDigest = (kind: string, value: string) => createHash('sha256').update(`rebate-ref:v1:${kind}:${value}`).digest('hex').slice(0, 32);
/** 凭证引用：0x 开头的 64 位交易哈希或较短的转账编号。只保存脱敏片段与去重摘要，原文不落库。 */
export function parseRebateReference(raw: unknown): { masked: string; kind: 'tx' | 'id'; key: string } {
  if (typeof raw !== 'string') throw bad('凭证引用须为文本');
  const text = raw.trim();
  if (text.length < 4 || text.length > 128) throw bad('凭证引用须为 4 到 128 个字符');
  if (!/^[A-Za-z0-9:_\-./#]+$/.test(text)) throw bad('凭证引用只能是一个编号（字母、数字与 : _ - . / #），不能含空格或其他符号');
  if (/^0x[0-9a-fA-F]{64}$/.test(text)) {
    const lower = text.toLowerCase();
    return { kind: 'tx', masked: `${lower.slice(0, 8)}…${lower.slice(-4)}`, key: referenceDigest('tx', lower) };
  }
  const problem = rebateSecretProblem(text);
  if (problem) throw bad(`凭证引用${problem}：只接受 0x 开头的 64 位交易哈希或较短的转账编号`);
  return { kind: 'id', masked: text.length <= 20 ? text : `${text.slice(0, 8)}…${text.slice(-6)}`, key: referenceDigest('id', text) };
}
function freeText(raw: unknown, name: string, max: number, required: boolean): string | null {
  if (!present(raw)) { if (required) throw bad(`缺少${name}`); return null; }
  if (typeof raw !== 'string') throw bad(`${name}须为文本`);
  const text = raw.trim();
  if (!text) { if (required) throw bad(`缺少${name}`); return null; }
  if ([...text].length > max) throw bad(`${name}不能超过 ${max} 个字`);
  if (/[\u0000-\u001f\u007f]/.test(text)) throw bad(`${name}不能含控制字符`);
  const problem = rebateSecretProblem(text);
  if (problem) throw bad(`${name}${problem}，请勿录入密钥材料`);
  return text;
}

interface ReceiptFields {
  amount: string; amountValue: number; asset: string; receivedAt: number;
  reference: { masked: string; kind: 'tx' | 'id'; key: string };
  priceUsd: string | null; priceValue: number | null; priceAt: number | null; priceSource: string | null; note: string | null;
}
function receiptFields(body: Record<string, unknown>, period: { from: number }, now: number, keepReference?: ReceiptFields['reference']): ReceiptFields {
  const amount = decimalText(body.amount, '实收金额', MAX_AMOUNT);
  const asset = parseAsset(body.asset);
  const receivedAt = timeMs(body.receivedAt, '收款时间');
  if (receivedAt < period.from) throw bad('收款时间不能早于结算期开始');
  if (receivedAt > now + FUTURE_SKEW_MS) throw bad('收款时间不能晚于当前时间');
  const reference = keepReference && !present(body.reference) ? keepReference : parseRebateReference(body.reference);
  let priceUsd: string | null = null, priceValue: number | null = null, priceAt: number | null = null, priceSource: string | null = null;
  if (present(body.priceUsd)) {
    const price = decimalText(body.priceUsd, '领币时价格', MAX_PRICE);
    priceUsd = price.text; priceValue = price.value;
    if (!present(body.priceAt)) throw bad('填了领币时价格就须填价格时刻');
    priceAt = timeMs(body.priceAt, '价格时刻');
    if (priceAt > now + FUTURE_SKEW_MS) throw bad('价格时刻不能晚于当前时间');
    priceSource = freeText(body.priceSource, '价格来源', 80, false);
  } else if (present(body.priceAt) || present(body.priceSource)) {
    throw bad('没填领币时价格时不能填价格时刻或来源');
  }
  const note = freeText(body.note, '备注', 200, false);
  return { amount: amount.text, amountValue: amount.value, asset, receivedAt, reference, priceUsd, priceValue, priceAt, priceSource, note };
}
function parsePeriod(fromRaw: unknown, toRaw: unknown, now: number): { from: number; to: number } {
  const from = timeMs(fromRaw, '结算期开始'), to = timeMs(toRaw, '结算期结束');
  if (to <= from) throw bad('结算期结束须晚于开始');
  if (to - from < MIN_PERIOD_MS) throw bad('结算期至少 1 小时');
  if (to - from > MAX_PERIOD_MS) throw bad('结算期最长 62 天');
  if (to > now + MAX_PERIOD_AHEAD_MS) throw bad('结算期结束不能晚于 31 天后');
  return { from, to };
}
function parseEntryId(raw: unknown): string {
  if (typeof raw === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(raw)) return raw;
  throw bad('记录编号无效');
}
function parseRevision(raw: unknown): number {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1) return raw;
  throw bad('修订号须为正整数');
}

// ---- 对账口径（页面只展示后端算出的结果） ----
const coverageReason: Record<RebateCoverageState, string | null> = {
  complete: null,
  open: '结算期尚未结束',
  syncing: '成交尚未同步到期末',
  unknown_start: '无法证明期初以来的成交已全部采集（采集覆盖起点晚于期初或未知）',
  no_sync: '这个账户代次没有成交采集记录',
};
export const rebateCoverageReason = (state: RebateCoverageState): string | null => coverageReason[state];

const boundOf = (basis: RebatePeriodBasis, at: number): RebateBoundBasis => ({
  at, fingerprint: basis.fingerprint ?? '', digest: basis.digest, fills: basis.fills, coverage: basis.coverage.state, usdcFeeUsd: basis.usdcFeeUsd,
  expectedSelfRebateUsd: basis.expectedSelfRebateUsd, expectedReferrerRebateUsd: basis.expectedReferrerRebateUsd,
});
const revisionView = (row: ReceiptRow): RebateRevisionView => {
  const price = row.priceUsd === null ? null : Number(row.priceUsd);
  return {
    revision: row.revision, action: row.action, amount: row.amount, asset: row.asset, receivedAt: row.receivedAt,
    reference: row.referenceMasked, referenceKind: row.referenceKind,
    priceUsd: row.priceUsd, priceAt: row.priceAt, priceSource: row.priceSource,
    amountUsd: price !== null && Number.isFinite(price) ? Number(row.amount) * price : null,
    note: row.note, reason: row.reason, createdAt: row.createdAt, basis: row.basis,
  };
};
function entriesOf(rows: readonly ReceiptRow[]): RebateEntryView[] {
  const groups = new Map<string, ReceiptRow[]>();
  for (const row of rows) { const list = groups.get(row.entryId); if (list) list.push(row); else groups.set(row.entryId, [row]); }
  return [...groups.values()].map(list => {
    const sorted = [...list].sort((a, b) => a.revision - b.revision);
    const latest = sorted.at(-1)!;
    return { entryId: latest.entryId, source: latest.source, voided: latest.action === 'void', current: revisionView(latest), history: sorted.map(revisionView) };
  }).sort((a, b) => b.current.receivedAt - a.current.receivedAt || a.entryId.localeCompare(b.entryId));
}

/** 保存时绑定的成交集合与当前是否不同：有逐笔指纹时比指纹，否则比聚合摘要。 */
export function rebateBasisChanged(bound: RebateBoundBasis, basis: RebatePeriodBasis): boolean {
  if (basis.fingerprint !== null && bound.fingerprint) return bound.fingerprint !== basis.fingerprint;
  return bound.digest !== undefined && bound.digest !== basis.digest;
}
const shortPrint = (basis: { fingerprint: string | null; digest?: string }) => (basis.fingerprint || basis.digest || '').slice(0, 8);

const isCovered = (basis: RebatePeriodBasis) => basis.coverage.state === 'complete' && basis.nonUsdcFeeCount === 0;
function basisReasons(basis: RebatePeriodBasis): string[] {
  const reasons: string[] = [];
  const coverage = coverageReason[basis.coverage.state];
  if (coverage) reasons.push(coverage);
  if (basis.nonUsdcFeeCount > 0) reasons.push(`该期有 ${basis.nonUsdcFeeCount} 笔非 USDC 计费成交，预期返佣未计入`);
  return reasons;
}

export function rebateSourceView(source: RebateSource, basis: RebatePeriodBasis, rows: readonly ReceiptRow[]): RebateSourceView {
  const entries = entriesOf(rows.filter(row => row.source === source));
  const active = entries.filter(entry => !entry.voided);
  const observed = source === 'self' ? basis.expectedSelfRebateUsd : basis.expectedReferrerRebateUsd;
  const expectedUsd = isCovered(basis) ? observed : null;
  const hypeFull = basis.hypeCoveredNotionalRatio !== null && basis.hypeCoveredNotionalRatio >= 1 - 1e-9;
  const tradeHype = basis.weightedHypePriceUsd !== null && basis.weightedHypePriceUsd > 0 ? basis.weightedHypePriceUsd : null;
  const expectedHypeAtTrade = expectedUsd !== null && tradeHype !== null && (hypeFull || basis.fills === 0) ? expectedUsd / tradeHype : expectedUsd === 0 ? 0 : null;
  const byAssetMap = new Map<string, number>();
  let receivedUsd: number | null = 0, receivedHype = 0;
  const reasons: string[] = [], warnings: string[] = [];
  let missingPrice = 0, priceGap = 0;
  for (const entry of active) {
    const rev = entry.current;
    const amount = Number(rev.amount);
    byAssetMap.set(rev.asset, (byAssetMap.get(rev.asset) ?? 0) + amount);
    if (rev.asset === 'HYPE') receivedHype += amount;
    if (rev.amountUsd === null) { missingPrice++; receivedUsd = null; }
    else if (receivedUsd !== null) receivedUsd += rev.amountUsd;
    if (rev.priceAt !== null && Math.abs(rev.priceAt - rev.receivedAt) > REBATE_PRICE_GAP_MS) priceGap++;
    if (rebateBasisChanged(rev.basis, basis)) warnings.push(`记录 ${entry.current.reference} 录入后该期成交集合已变化（${shortPrint(rev.basis)} → ${shortPrint(basis)}），请复核`);
  }
  const allHype = active.length > 0 && active.every(entry => entry.current.asset === 'HYPE');
  const toleranceUsd = expectedUsd === null ? null : Math.max(REBATE_TOLERANCE.minUsd, expectedUsd * REBATE_TOLERANCE.ratio);
  let status: RebateStatus;
  if (!active.length) {
    status = 'pending';
    reasons.push(...basisReasons(basis));
  } else {
    reasons.push(...basisReasons(basis));
    if (missingPrice) reasons.push(`${missingPrice} 条收款缺领币时价格，无法换算`);
    if (priceGap) reasons.push(`${priceGap} 条收款的价格时刻与收款时间相差超过 24 小时，不能当作领币时价格`);
    if (reasons.length || expectedUsd === null || receivedUsd === null) status = 'unverifiable';
    else {
      const diff = receivedUsd - expectedUsd;
      status = Math.abs(diff) <= toleranceUsd! ? 'reconciled' : diff < 0 ? 'partial' : 'over';
    }
  }
  const effectiveReceived = priceGap ? null : receivedUsd;
  return {
    source, rate: REBATE_RATES[source], expectedUsd, expectedObservedUsd: observed, expectedHypeAtTrade, tradeHypePriceUsd: tradeHype,
    receivedUsd: effectiveReceived, receivedHype,
    byAsset: [...byAssetMap].map(([asset, amount]) => ({ asset, amount })).sort((a, b) => a.asset.localeCompare(b.asset)),
    diffUsd: effectiveReceived !== null && expectedUsd !== null ? effectiveReceived - expectedUsd : null,
    diffHypeAtTrade: (allHype || !active.length) && expectedHypeAtTrade !== null ? receivedHype - expectedHypeAtTrade : null,
    toleranceUsd, status, reasons, warnings, entries,
  };
}

export function rebatePeriodView(period: PeriodRow, basis: RebatePeriodBasis, rows: readonly ReceiptRow[]): RebatePeriodView {
  const sources = { self: rebateSourceView('self', basis, rows), referrer: rebateSourceView('referrer', basis, rows) };
  const list = [sources.self, sources.referrer];
  const status: RebateStatus = list.some(item => item.status === 'unverifiable') ? 'unverifiable'
    : list.every(item => item.status === 'reconciled') ? 'reconciled'
    : list.every(item => item.status === 'pending') ? 'pending'
    : list.some(item => item.status === 'over') ? 'over' : 'partial';
  const expectedTotalUsd = sources.self.expectedUsd !== null && sources.referrer.expectedUsd !== null ? sources.self.expectedUsd + sources.referrer.expectedUsd : null;
  const receivedTotalUsd = sources.self.receivedUsd !== null && sources.referrer.receivedUsd !== null ? sources.self.receivedUsd + sources.referrer.receivedUsd : null;
  const netCostReasons = [...basisReasons(basis)];
  if (receivedTotalUsd === null) netCostReasons.push('有收款缺领币时价格或价格时刻不符，实收无法换算');
  const actualNetCostUsd = !netCostReasons.length && receivedTotalUsd !== null ? basis.usdcFeeUsd - receivedTotalUsd : null;
  return {
    account: period.accountKey, accountHash: period.accountHash, from: period.from, to: period.to, createdAt: period.createdAt,
    status, basis, boundBasis: period.basis, basisChanged: rebateBasisChanged(period.basis, basis),
    expectedTotalUsd, receivedTotalUsd, actualNetCostUsd,
    actualNetCostBps: actualNetCostUsd !== null && basis.usdcNotionalUsd > 0 ? (actualNetCostUsd / basis.usdcNotionalUsd) * 10_000 : null,
    netCostReasons, sources,
  };
}

export interface RebateLedgerDeps {
  tables: () => RebateLedgerTables | null;
  tablesError?: () => string | null;
  now: () => number;
  /** 该期成交的汇总与覆盖状态；full 时附逐笔指纹（较慢）。只读本地库。 */
  basis: (accountHash: string, from: number, toExclusive: number, full?: boolean) => RebatePeriodBasis;
  /** 当前配置的账户代次（只有摘要，不含地址）。 */
  accounts: () => readonly { key: RebateAccountKey; hash: string }[];
  /** 本机同步时见过「这个账户类型配置成这个账户代次」。 */
  knownAccount: (key: RebateAccountKey, accountHash: string) => boolean;
}

export interface RebateLedgerQuery { account?: unknown; hash?: unknown; from?: unknown; to?: unknown; before?: unknown }

export function createRebateLedger(deps: RebateLedgerDeps) {
  const tablesOrThrow = (): RebateLedgerTables => {
    const tables = deps.tables();
    if (!tables) throw new VarLighterError(503, 'rebate_ledger_unavailable', `返佣对账凭证暂不可用：${deps.tablesError?.() ?? '表未建立'}`);
    return tables;
  };
  const currentHash = (key: RebateAccountKey) => deps.accounts().find(item => item.key === key)?.hash ?? null;
  // 列表只用 SQL 聚合；逐笔指纹只给选中的详情期算。缺聚合摘要的旧记录只能按指纹比对，退回完整计算。
  const periodView = (tables: RebateLedgerTables, row: PeriodRow, full: boolean) => {
    const receipts = tables.receipts(row.accountKey, row.accountHash, row.from, row.to);
    const needFull = full || row.basis.digest === undefined || receipts.some(item => item.basis.digest === undefined);
    return rebatePeriodView(row, deps.basis(row.accountHash, row.from, row.to, needFull), receipts);
  };

  function view(query: RebateLedgerQuery): RebateLedgerView {
    const now = deps.now();
    const account = parseRebateAccount(query.account);
    const current = currentHash(account);
    const hash = present(query.hash) ? parseHash(query.hash) : current;
    const hasFrom = present(query.from), hasTo = present(query.to);
    if (hasFrom !== hasTo) throw bad('查看单个结算期须同时给出开始与结束');
    const before = present(query.before) ? timeMs(query.before, '翻页位置') : Number.MAX_SAFE_INTEGER;
    const base: RebateLedgerView = {
      now, available: true, error: null, account, accountHash: hash, currentHash: current, generations: [], rates: REBATE_RATES, tolerance: REBATE_TOLERANCE,
      summaries: [], hasMore: false, detail: null,
    };
    const tables = deps.tables();
    if (!tables) return { ...base, available: false, error: deps.tablesError?.() ?? '表未建立', generations: current ? [{ hash: current, current: true, periods: 0 }] : [] };
    const generations = tables.generations(account).map(item => ({ ...item, current: item.hash === current }));
    if (current && !generations.some(item => item.hash === current)) generations.unshift({ hash: current, current: true, periods: 0 });
    if (!hash) return { ...base, generations };
    const page = tables.periods(account, hash, LIST_LIMIT + 1, before);
    const hasMore = page.length > LIST_LIMIT;
    const views = page.slice(0, LIST_LIMIT).map(row => periodView(tables, row, false));
    const summaries: RebatePeriodSummary[] = views.map(item => ({
      from: item.from, to: item.to, createdAt: item.createdAt, status: item.status, coverage: item.basis.coverage.state, basisChanged: item.basisChanged,
      sources: {
        self: { status: item.sources.self.status, expectedUsd: item.sources.self.expectedUsd, receivedUsd: item.sources.self.receivedUsd, entries: item.sources.self.entries.filter(entry => !entry.voided).length },
        referrer: { status: item.sources.referrer.status, expectedUsd: item.sources.referrer.expectedUsd, receivedUsd: item.sources.referrer.receivedUsd, entries: item.sources.referrer.entries.filter(entry => !entry.voided).length },
      },
    }));
    let detail: RebatePeriodView | null = null;
    if (hasFrom) {
      const from = timeMs(query.from, '结算期开始'), to = timeMs(query.to, '结算期结束');
      const row = tables.period(account, hash, from, to);
      if (!row) throw new VarLighterError(404, 'period_not_found', '没有保存这个结算期');
      detail = periodView(tables, row, true);
    }
    return { ...base, generations, summaries, hasMore, detail };
  }

  function generationAllowed(tables: RebateLedgerTables, key: RebateAccountKey, hash: string): boolean {
    return hash === currentHash(key) || tables.countPeriods(key, hash) > 0 || deps.knownAccount(key, hash);
  }

  function createPeriod(body: unknown): RebateWriteResult {
    const input = exactBody(body, ['account', 'accountHash', 'from', 'to']);
    const now = deps.now();
    const account = parseRebateAccount(input.account), hash = parseHash(input.accountHash);
    const { from, to } = parsePeriod(input.from, input.to, now);
    const tables = tablesOrThrow();
    if (!generationAllowed(tables, account, hash)) throw bad('未知的账户代次：只能为该账户当前的代次、该账户已有结算期的代次或本机同步时见过的该账户代次保存结算期');
    if (tables.period(account, hash, from, to)) return { ok: true, created: false, view: view({ account, hash, from, to }) };
    if (tables.overlapping(account, hash, from, to).length) throw new VarLighterError(409, 'period_overlap', '与已保存的结算期重叠：同一账户代次的结算期不能交叉，避免同一批成交被计两次');
    if (tables.countPeriods(account, hash) >= MAX_PERIODS) throw new VarLighterError(409, 'period_limit', `同一账户代次最多保存 ${MAX_PERIODS} 个结算期`);
    tables.addPeriod({ accountKey: account, accountHash: hash, from, to, createdAt: now, basis: boundOf(deps.basis(hash, from, to, true), now) });
    return { ok: true, created: true, view: view({ account, hash, from, to }) };
  }

  const activeLatest = (rows: readonly ReceiptRow[]): ReceiptRow[] => {
    const latest = new Map<string, ReceiptRow>();
    for (const row of rows) { const prev = latest.get(row.entryId); if (!prev || row.revision > prev.revision) latest.set(row.entryId, row); }
    return [...latest.values()].filter(row => row.action !== 'void');
  };
  const sameContent = (row: ReceiptRow, fields: ReceiptFields) => fields.amount === row.amount && fields.asset === row.asset && fields.receivedAt === row.receivedAt
    && fields.reference.key === row.referenceKey && fields.priceUsd === row.priceUsd && fields.priceAt === row.priceAt
    && fields.priceSource === row.priceSource && fields.note === row.note;
  const periodText = (row: ReceiptRow) => `${new Date(row.from).toISOString().slice(0, 16)}Z 起的${row.accountKey === 'entropy_scalp' ? '剥头皮' : '主'}账户结算期、${row.source === 'self' ? '自返' : '推荐返还'}`;

  function addReceipt(body: unknown): RebateWriteResult {
    const input = exactBody(body, ['account', 'accountHash', 'from', 'to', 'source', 'amount', 'asset', 'receivedAt', 'reference'], ['priceUsd', 'priceAt', 'priceSource', 'note']);
    const now = deps.now();
    const account = parseRebateAccount(input.account), hash = parseHash(input.accountHash);
    const from = timeMs(input.from, '结算期开始'), to = timeMs(input.to, '结算期结束');
    const source = parseSource(input.source);
    const fields = receiptFields(input, { from }, now);
    const tables = tablesOrThrow();
    const period = tables.period(account, hash, from, to);
    if (!period) throw new VarLighterError(404, 'period_not_found', '请先保存该结算期');
    const same = activeLatest(tables.byReference(fields.reference.key)).filter(row => row.referenceKey === fields.reference.key);
    if (same.length) {
      const here = same.find(row => row.accountKey === account && row.accountHash === hash && row.from === from && row.to === to && row.source === source);
      if (here && sameContent(here, fields)) return { ok: true, duplicate: true, entryId: here.entryId, view: view({ account, hash, from, to }) };
      if (here) throw new VarLighterError(409, 'duplicate_reference_differs', '该凭证已在本期录入，但这次填的内容（金额、币种、时间、价格或备注）与已存记录不同；如需修改请在原记录上「更正」');
      throw new VarLighterError(409, 'duplicate_reference', `该凭证已录入（${periodText(same[0]!)}），如需修改请在原记录上更正`);
    }
    const rows = tables.receipts(account, hash, from, to);
    if (activeLatest(rows).length >= MAX_ENTRIES_PER_PERIOD) throw new VarLighterError(409, 'entry_limit', `同一结算期最多 ${MAX_ENTRIES_PER_PERIOD} 条有效收款记录（已作废的不计）`);
    if (new Set(rows.map(row => row.entryId)).size >= MAX_ENTRY_ROWS_PER_PERIOD) throw new VarLighterError(409, 'entry_limit', `同一结算期最多 ${MAX_ENTRY_ROWS_PER_PERIOD} 条收款记录（含已作废）`);
    const entryId = randomUUID();
    tables.addReceipt({
      entryId, revision: 1, action: 'create', accountKey: account, accountHash: hash, from, to, source,
      amount: fields.amount, asset: fields.asset, receivedAt: fields.receivedAt,
      referenceMasked: fields.reference.masked, referenceKind: fields.reference.kind, referenceKey: fields.reference.key,
      priceUsd: fields.priceUsd, priceAt: fields.priceAt, priceSource: fields.priceSource, note: fields.note, reason: null,
      basis: boundOf(deps.basis(hash, from, to, true), now), createdAt: now,
    });
    return { ok: true, created: true, entryId, view: view({ account, hash, from, to }) };
  }

  const historyOf = (tables: RebateLedgerTables, entryId: string): ReceiptRow[] => {
    const history = tables.entry(entryId);
    if (!history.length) throw new VarLighterError(404, 'entry_not_found', '没有这条收款记录');
    return history;
  };
  /** 修订号对得上且未作废时返回最新修订；更正另受次数上限，作废不受。 */
  function latestOf(history: readonly ReceiptRow[], revision: number, action: 'correct' | 'void'): ReceiptRow {
    const latest = history.at(-1)!;
    if (latest.revision !== revision) throw new VarLighterError(409, 'stale_revision', '这条记录已被更正，请刷新后再改');
    if (latest.action === 'void') throw new VarLighterError(409, 'entry_voided', '这条记录已作废');
    if (action === 'correct' && history.length >= MAX_REVISIONS) throw new VarLighterError(409, 'revision_limit', `同一条记录最多修订 ${MAX_REVISIONS} 次（仍可作废）`);
    return latest;
  }
  const viewOf = (row: ReceiptRow) => view({ account: row.accountKey, hash: row.accountHash, from: row.from, to: row.to });

  function correctReceipt(body: unknown): RebateWriteResult {
    // 原文不落库，所以更正时不填凭证引用就沿用原记录的脱敏引用与去重摘要。
    const input = exactBody(body, ['entryId', 'revision', 'amount', 'asset', 'receivedAt', 'reason'], ['reference', 'priceUsd', 'priceAt', 'priceSource', 'note']);
    const now = deps.now();
    const entryId = parseEntryId(input.entryId), revision = parseRevision(input.revision);
    const reason = freeText(input.reason, '更正原因', 200, true)!;
    const tables = tablesOrThrow();
    const history = historyOf(tables, entryId);
    const newest = history.at(-1)!;
    const keep = { masked: newest.referenceMasked, kind: newest.referenceKind, key: newest.referenceKey };
    // 应答丢失后重发同一更正：修订号已过期，但最新一次修订正是基于它、内容与原因都一致，按已成功返回。
    if (newest.revision !== revision && newest.action === 'correct' && newest.revision === revision + 1 && newest.reason === reason
      && sameContent(newest, receiptFields(input, { from: newest.from }, now, keep))) {
      return { ok: true, duplicate: true, entryId, view: viewOf(newest) };
    }
    const latest = latestOf(history, revision, 'correct');
    const fields = receiptFields(input, { from: latest.from }, now, keep);
    if (sameContent(latest, fields)) throw bad('与当前记录相同，无需更正');
    if (fields.reference.key !== latest.referenceKey) {
      const others = activeLatest(tables.byReference(fields.reference.key)).filter(row => row.entryId !== entryId && row.referenceKey === fields.reference.key);
      if (others.length) throw new VarLighterError(409, 'duplicate_reference', `该凭证已录入（${periodText(others[0]!)}），不能改成重复的凭证`);
    }
    tables.addReceipt({
      ...latest, revision: latest.revision + 1, action: 'correct',
      amount: fields.amount, asset: fields.asset, receivedAt: fields.receivedAt,
      referenceMasked: fields.reference.masked, referenceKind: fields.reference.kind, referenceKey: fields.reference.key,
      priceUsd: fields.priceUsd, priceAt: fields.priceAt, priceSource: fields.priceSource, note: fields.note, reason,
      basis: boundOf(deps.basis(latest.accountHash, latest.from, latest.to, true), now), createdAt: now,
    });
    return { ok: true, entryId, view: viewOf(latest) };
  }

  function voidReceipt(body: unknown): RebateWriteResult {
    const input = exactBody(body, ['entryId', 'revision', 'reason']);
    const now = deps.now();
    const entryId = parseEntryId(input.entryId), revision = parseRevision(input.revision);
    const reason = freeText(input.reason, '作废原因', 200, true)!;
    const tables = tablesOrThrow();
    const history = historyOf(tables, entryId);
    const newest = history.at(-1)!;
    if (newest.action === 'void' && newest.revision === revision + 1 && newest.reason === reason) return { ok: true, duplicate: true, entryId, view: viewOf(newest) };
    const latest = latestOf(history, revision, 'void');
    tables.addReceipt({
      ...latest, revision: latest.revision + 1, action: 'void', reason,
      basis: boundOf(deps.basis(latest.accountHash, latest.from, latest.to, true), now), createdAt: now,
    });
    return { ok: true, entryId, view: viewOf(latest) };
  }

  return { view, createPeriod, addReceipt, correctReceipt, voidReceipt };
}
export type RebateLedger = ReturnType<typeof createRebateLedger>;
