// MEV 模块自己的数据库（mev.sqlite，docs/mev.md 第 4 节）：代币白名单、池子目录、机会记录、交易台账与参数。
// 只有本模块写。丢掉这个文件丢的是记录与白名单；链上已发出的交易不受影响，但未结清的交易会失去台账，
// 所以交易在发送之前先写进这里。
import { DatabaseSync } from 'node:sqlite';
import type { FinalityCursor } from '../chain-finality.ts';
import type { Pool } from './pools.ts';
import type { TokenInfo } from './chain.ts';
import { utcDayStart } from './risk.ts';
import { openDomainRequestJournal } from '../service/domain-request-journal.ts';

export const MEV_FILE = 'mev.sqlite';
export const OPPORTUNITY_RETENTION_DAYS = 14;
const OPPORTUNITY_MAX_ROWS = 20_000;

/**
 * 交易状态。未结清：`recorded`（已入库，还没发）、`sent`（节点已接受）、`unknown`（发送结果不明或被节点拒绝）、
 * `expired`（过了 deadlineBlock 仍没上链，上链也只会回滚；它的 nonce 可以被新交易替换）。
 * 已结清：`success`、`reverted`、`replaced`（同 nonce 的另一笔本机交易上链）、`lost`（最终区块证明外部交易占号，或已更换钱包）。
 */
export type TxStatus = 'recorded' | 'sent' | 'unknown' | 'expired' | 'success' | 'reverted' | 'replaced' | 'lost';
export const OPEN_STATUSES: readonly TxStatus[] = ['recorded', 'sent', 'unknown', 'expired'];
export type ReceiptStatus = 'success' | 'reverted';
export type ProofPurpose = 'receipt' | 'occupant';
type ProofProgress = FinalityCursor & { at?: number };
type ProofsByPurpose = Partial<Record<ProofPurpose, ProofProgress>>;

export interface StoredTx {
  hash: string;
  nonce: number;
  raw: string;
  createdAt: number;
  deadlineBlock: number;
  status: TxStatus;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  worstCostWei: bigint;
  opportunityId: number | null;
  start: string;
  path: string;
  expectedProfit: bigint;
  error: string | null;
  settledAt: number | null;
  block: number | null;
  receiptStatus: ReceiptStatus | null;
  blockHash: string | null;
  feeWei: bigint | null;
  profit: bigint | null;
  /** nonce 已被占用但查不到回执的连续次数。 */
  missingChecks: number;
  nextReceiptCheckAt: number;
}

export type OpportunityOutcome = 'observed' | 'sent' | 'blocked' | 'thin';
export interface StoredOpportunity {
  id: number;
  at: number;
  block: number;
  cycleId: string;
  path: string;
  start: string;
  edgeBps: number;
  amountIn: bigint;
  profit: bigint;
  profitUsd: number;
  costUsd: number;
  netUsd: number;
  outcome: OpportunityOutcome;
  reason: string | null;
}

type TxRow = Record<string, unknown>;
const big = (value: unknown): bigint => BigInt(value as string);
const optionalBig = (value: unknown): bigint | null => typeof value === 'string' ? BigInt(value) : null;
interface WalletScope { owner: string; at: number; row: number; checking?: boolean }
const txOf = (row: TxRow): StoredTx => ({
  hash: row.hash as string, nonce: row.nonce as number, raw: row.raw as string, createdAt: row.created_at as number, deadlineBlock: row.deadline_block as number,
  status: row.status as TxStatus, maxFeePerGas: big(row.max_fee), maxPriorityFeePerGas: big(row.max_tip), worstCostWei: big(row.worst_cost),
  opportunityId: row.opportunity_id as number | null, start: row.start as string, path: row.path as string, expectedProfit: big(row.expected_profit), error: row.error as string | null,
  settledAt: row.settled_at as number | null, block: row.block as number | null, receiptStatus: row.receipt_status as ReceiptStatus | null, blockHash: row.block_hash as string | null,
  feeWei: optionalBig(row.fee_wei), profit: optionalBig(row.profit), missingChecks: row.missing_checks as number, nextReceiptCheckAt: row.next_receipt_check_at as number,
});
const opportunityOf = (row: TxRow): StoredOpportunity => ({
  id: row.id as number, at: row.at as number, block: row.block as number, cycleId: row.cycle_id as string, path: row.path as string, start: row.start as string,
  edgeBps: row.edge_bps as number, amountIn: big(row.amount_in), profit: big(row.profit), profitUsd: row.profit_usd as number, costUsd: row.cost_usd as number,
  netUsd: row.net_usd as number, outcome: row.outcome as OpportunityOutcome, reason: row.reason as string | null,
});

export type MevStore = ReturnType<typeof openMevStore>;

export function openMevStore(file: string) {
  const db = new DatabaseSync(file);
  let requests: ReturnType<typeof openDomainRequestJournal>;
  const pruneUnlistedPools = (): void => db.exec(`DELETE FROM pools WHERE json_extract(json, '$.token0') NOT IN (SELECT address FROM tokens)
    OR json_extract(json, '$.token1') NOT IN (SELECT address FROM tokens)`);
  try {
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=2000;
    CREATE TABLE IF NOT EXISTS tokens (address TEXT PRIMARY KEY, symbol TEXT NOT NULL, decimals INTEGER NOT NULL, added_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS pools (address TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS opportunities (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, block INTEGER NOT NULL, cycle_id TEXT NOT NULL, path TEXT NOT NULL,
      start TEXT NOT NULL, edge_bps REAL NOT NULL, amount_in TEXT NOT NULL, profit TEXT NOT NULL, profit_usd REAL NOT NULL, cost_usd REAL NOT NULL, net_usd REAL NOT NULL,
      outcome TEXT NOT NULL, reason TEXT);
    CREATE INDEX IF NOT EXISTS opportunities_at ON opportunities(at);
    CREATE TABLE IF NOT EXISTS transactions (hash TEXT PRIMARY KEY, nonce INTEGER NOT NULL, raw TEXT NOT NULL, created_at INTEGER NOT NULL, deadline_block INTEGER NOT NULL,
      status TEXT NOT NULL, max_fee TEXT NOT NULL, max_tip TEXT NOT NULL, worst_cost TEXT NOT NULL, opportunity_id INTEGER, start TEXT NOT NULL, path TEXT NOT NULL,
      expected_profit TEXT NOT NULL, error TEXT, settled_at INTEGER, block INTEGER, fee_wei TEXT, profit TEXT, missing_checks INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS transactions_status ON transactions(status);
    CREATE INDEX IF NOT EXISTS transactions_created ON transactions(created_at);
    CREATE INDEX IF NOT EXISTS transactions_settled ON transactions(settled_at);
    CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL);`);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('transactions') WHERE name = 'receipt_status'").get()) {
      db.exec('ALTER TABLE transactions ADD COLUMN receipt_status TEXT');
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('transactions') WHERE name = 'block_hash'").get()) {
      db.exec('ALTER TABLE transactions ADD COLUMN block_hash TEXT');
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('transactions') WHERE name = 'next_receipt_check_at'").get()) {
      db.exec('ALTER TABLE transactions ADD COLUMN next_receipt_check_at INTEGER NOT NULL DEFAULT 0');
    }
    const newFinalMarker = !db.prepare("SELECT 1 FROM pragma_table_info('transactions') WHERE name='receipt_final'").get();
    db.exec(`CREATE TABLE IF NOT EXISTS daily_reports (day INTEGER PRIMARY KEY, revision INTEGER NOT NULL, reported INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS daily_reports_due ON daily_reports(day) WHERE reported < revision;
      CREATE TABLE IF NOT EXISTS legacy_report_entries (hash TEXT PRIMARY KEY);
      INSERT OR IGNORE INTO state(key,json,updated_at) VALUES('legacySummaryBeforeTracking',COALESCE((SELECT json FROM state WHERE key='summaryDay'),'null'),0);`);
    if (newFinalMarker) {
      db.exec(`BEGIN IMMEDIATE;
        ALTER TABLE transactions ADD COLUMN receipt_final INTEGER NOT NULL DEFAULT 0;
        INSERT OR IGNORE INTO legacy_report_entries(hash)
          SELECT tx.hash FROM transactions tx JOIN daily_reports r ON r.day=(tx.settled_at/86400000)*86400000
          WHERE tx.status IN ('success','reverted') AND tx.receipt_status=tx.status AND tx.block_hash IS NOT NULL AND tx.fee_wei IS NOT NULL
            AND (r.reported<r.revision OR NOT EXISTS (SELECT 1 FROM state WHERE key='summaryDay'));
        COMMIT;`);
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('transactions') WHERE name='ancestor_hash'").get()) {
      db.exec('BEGIN IMMEDIATE; ALTER TABLE transactions ADD COLUMN ancestor_hash TEXT; ALTER TABLE transactions ADD COLUMN ancestor_progress TEXT; COMMIT;');
    }
    // 上次按高度结清（包括降级期间写的记录）的交易须重新核验。保留曾计入的日报，原结果一致时不重复更正。
    db.exec(`BEGIN IMMEDIATE;
      INSERT OR IGNORE INTO legacy_report_entries(hash) SELECT hash FROM transactions WHERE receipt_final=1 AND ancestor_hash IS NOT block_hash;
      UPDATE transactions SET receipt_final=0 WHERE receipt_final=1 AND ancestor_hash IS NOT block_hash;
      COMMIT;`);
    db.exec(`CREATE INDEX IF NOT EXISTS transactions_nonce ON transactions(nonce,created_at);
      CREATE INDEX IF NOT EXISTS transactions_unverified ON transactions(nonce,created_at) WHERE receipt_final=0 AND status IN ('success','reverted');`);
    // v0.133 的程序也通过 state 的 upsert 换钱包。让这笔写入与旧账户最后一行、熔断重置一起提交，独立于系统时间。
    db.exec(`CREATE TRIGGER IF NOT EXISTS mev_wallet_changed AFTER UPDATE OF json ON state
      WHEN NEW.key='identity' AND NEW.json<>OLD.json BEGIN
        INSERT INTO state(key,json,updated_at) VALUES('identityTxScope',json_object('owner',json_extract(NEW.json,'$'),
          'at',COALESCE((SELECT CAST(json AS INTEGER) FROM state WHERE key='identityAt'),0),
          'row',(SELECT COALESCE(MAX(rowid),0) FROM transactions)),NEW.updated_at),
          ('revertResetNonce','-1',NEW.updated_at),('revertHalt','null',NEW.updated_at)
          ON CONFLICT(key) DO UPDATE SET json=excluded.json,updated_at=excluded.updated_at;
      END;`);
    // 旧版在跨午夜时先写 summaryDay，再汇总当时台账中的昨日收入和费用。记录这一刻覆盖的原哈希，
    // 区分随后才补上的成交。首轮写入（没有上次日期）按旧版规则只建立日期，不产生日报。
    db.exec(`CREATE TRIGGER IF NOT EXISTS legacy_summary_first AFTER INSERT ON state WHEN NEW.key='summaryDay' BEGIN
        INSERT INTO state(key,json,updated_at) VALUES('legacySummarySeen',NEW.json,NEW.updated_at)
          ON CONFLICT(key) DO UPDATE SET json=excluded.json,updated_at=excluded.updated_at;
      END;
      CREATE TRIGGER IF NOT EXISTS legacy_summary_coverage AFTER UPDATE OF json ON state WHEN NEW.key='summaryDay'
        AND CAST(NEW.json AS INTEGER)>CAST(OLD.json AS INTEGER) BEGIN
        INSERT INTO daily_reports(day,revision,reported)
          SELECT CAST(NEW.json AS INTEGER)-86400000,1,1 WHERE EXISTS(SELECT 1 FROM transactions WHERE status IN ('success','reverted')
            AND settled_at>=CAST(NEW.json AS INTEGER)-86400000 AND settled_at<CAST(NEW.json AS INTEGER))
          ON CONFLICT(day) DO UPDATE SET reported=revision;
        INSERT INTO legacy_report_entries(hash) SELECT hash FROM transactions WHERE receipt_final=0 AND status IN ('success','reverted')
          AND settled_at>=CAST(NEW.json AS INTEGER)-86400000 AND settled_at<CAST(NEW.json AS INTEGER) ON CONFLICT(hash) DO NOTHING;
        INSERT INTO state(key,json,updated_at) VALUES('legacySummarySeen',NEW.json,NEW.updated_at)
          ON CONFLICT(key) DO UPDATE SET json=excluded.json,updated_at=excluded.updated_at;
      END;`);
    // 回退到旧程序时，它只更新 transactions 和 summaryDay。按原哈希登记一次，避免重启重复追加同一天的修订。
    const untracked = `FROM transactions AS tx WHERE tx.receipt_final=0 AND tx.status IN ('success','reverted')
      AND tx.settled_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM legacy_report_entries WHERE hash=tx.hash)`;
    const summaryDay = (db.prepare("SELECT CAST(json AS INTEGER) AS day FROM state WHERE key='summaryDay'").get()?.day ?? null) as number | null;
    const previous = db.prepare("SELECT CAST(json AS INTEGER) AS day FROM state WHERE key='legacySummarySeen'").get()?.day ?? null;
    const advanced = summaryDay !== null && (previous === null || summaryDay > Number(previous));
    if (advanced || db.prepare(`SELECT 1 ${untracked} LIMIT 1`).get()) {
      db.exec(`BEGIN IMMEDIATE;
        INSERT INTO daily_reports(day,revision,reported)
          SELECT (settled_at / 86400000) * 86400000, 1,
            CASE WHEN (settled_at / 86400000) * 86400000 < (SELECT CAST(json AS INTEGER) FROM state WHERE key='legacySummaryBeforeTracking') THEN 1 ELSE 0 END
          ${untracked} GROUP BY 1
          ON CONFLICT(day) DO UPDATE SET revision=daily_reports.revision+1;
        INSERT INTO legacy_report_entries(hash) SELECT tx.hash ${untracked};
        `);
      if (advanced) {
        // v0.131.0 将 summaryDay 前移时读取刚结束那天的全部终态，包括先前新版写入的记录。
        db.prepare('UPDATE daily_reports SET reported=revision WHERE day=?').run(summaryDay - 86_400_000);
        db.prepare("INSERT OR REPLACE INTO state(key,json,updated_at) VALUES('legacySummarySeen',?,?)").run(String(summaryDay), summaryDay);
      }
      db.exec('COMMIT');
    }
    // 旧版本可能在用户移出代币后把在途目录写回，启动时清掉其中失效的池子。
    pruneUnlistedPools();
    requests = openDomainRequestJournal(db);
  } catch (error) { db.close(); throw error; }

  let tokenVer = 0;
  let oppVer = 0;
  let txVer = 0;
  let tokensCache: { ver: number; value: TokenInfo[] } | null = null;
  let openTxsCache: { ver: number; value: StoredTx[] } | null = null;
  let txTotalsCache: { ver: number; value: Record<string, number> } | null = null;
  let recentTxsCache: { ver: number; limit: number; value: StoredTx[] } | null = null;
  let recentOppCache: { ver: number; limit: number; value: StoredOpportunity[] } | null = null;
  let oppStatsCache: { ver: number; since: number; value: { count: number; netUsd: number } } | null = null;
  const settledSinceCache = new Map<string, { feeWei: bigint; profits: Map<string, bigint>; success: number; reverted: number }>();
  let settledCacheVer = -1;

  const bumpToken = (): void => { tokenVer++; tokensCache = null; };
  const bumpOpp = (): void => { oppVer++; recentOppCache = null; oppStatsCache = null; };
  const bumpTx = (): void => {
    txVer++;
    openTxsCache = null;
    txTotalsCache = null;
    recentTxsCache = null;
    settledSinceCache.clear();
  };

  const transaction = <T>(work: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); reverts = null; bumpToken(); bumpOpp(); bumpTx(); throw error; }
  };
  const placeholders = OPEN_STATUSES.map(() => '?').join(', ');
  const upsertToken = db.prepare('INSERT INTO tokens(address, symbol, decimals, added_at) VALUES (?, ?, ?, ?) ON CONFLICT(address) DO UPDATE SET symbol = excluded.symbol, decimals = excluded.decimals');
  const deleteToken = db.prepare('DELETE FROM tokens WHERE address = ?');
  const allTokens = db.prepare('SELECT address, symbol, decimals FROM tokens ORDER BY added_at, address');
  const clearPools = db.prepare('DELETE FROM pools');
  const insertPool = db.prepare('INSERT INTO pools(address, json, updated_at) VALUES (?, ?, ?)');
  const allPools = db.prepare('SELECT json FROM pools ORDER BY address');
  const insertOpportunity = db.prepare(`INSERT INTO opportunities(at, block, cycle_id, path, start, edge_bps, amount_in, profit, profit_usd, cost_usd, net_usd, outcome, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const setOutcome = db.prepare('UPDATE opportunities SET outcome = ?, reason = ? WHERE id = ?');
  const recentOpportunities = db.prepare('SELECT * FROM opportunities ORDER BY id DESC LIMIT ?');
  const opportunityStats = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(net_usd), 0) AS net FROM opportunities WHERE at >= ? AND net_usd > 0');
  const pruneOld = db.prepare('DELETE FROM opportunities WHERE at < ?');
  const pruneExcess = db.prepare('DELETE FROM opportunities WHERE id <= (SELECT MAX(id) FROM opportunities) - ?');
  const insertTx = db.prepare(`INSERT INTO transactions(hash, nonce, raw, created_at, deadline_block, status, max_fee, max_tip, worst_cost, opportunity_id, start, path, expected_profit)
    VALUES (?, ?, ?, ?, ?, 'recorded', ?, ?, ?, ?, ?, ?, ?)`);
  const setStatus = db.prepare('UPDATE transactions SET status = ?, error = ? WHERE hash = ?');
  const observeReceipt = db.prepare("UPDATE transactions SET status = 'sent', block = ?, block_hash = ?, receipt_status = ?, receipt_final=0, ancestor_hash=NULL, fee_wei = ?, error = ?, missing_checks = ?, next_receipt_check_at=? WHERE hash = ?");
  const resetFields = "status = 'unknown', settled_at = NULL, block = NULL, block_hash = NULL, ancestor_hash=NULL, receipt_status = NULL, receipt_final=0, fee_wei = NULL, profit = NULL, missing_checks = 0, next_receipt_check_at=0, error = '回执已脱离规范链，按原交易重新核对'";
  const forgetReceipt = db.prepare(`UPDATE transactions SET ${resetFields} WHERE hash = ?`);
  const walletScope = 'created_at >= $since AND rowid > $walletRow';
  const recoverLost = db.prepare(`UPDATE transactions SET status='unknown', settled_at=NULL, block=NULL, block_hash=NULL, ancestor_hash=NULL, missing_checks=MAX(1,missing_checks), next_receipt_check_at=0,
    error='旧版未取得占号交易，按原哈希重新核对'
    WHERE status='lost' AND (error='该 nonce 已被占用，但查不到本模块这笔交易的回执' OR (block_hash IS NOT NULL AND ancestor_hash IS NOT block_hash)) AND ${walletScope}`);
  const legacyNonces = `SELECT DISTINCT nonce FROM transactions WHERE receipt_final=0 AND status IN ('success','reverted') AND ${walletScope} ORDER BY nonce DESC LIMIT 8`;
  const legacyGroups = db.prepare(`SELECT * FROM transactions WHERE ${walletScope} AND nonce IN (${legacyNonces}) AND status IN ('success','reverted','replaced') ORDER BY nonce,created_at`);
  const hasLegacy = db.prepare(`SELECT 1 FROM (${legacyNonces}) LIMIT 1`);
  const identifyLegacy = db.prepare('UPDATE transactions SET block_hash=?, ancestor_hash=?, ancestor_progress=NULL, receipt_status=status, receipt_final=1, settled_at=? WHERE hash=?');
  const forgetLegacyReport = db.prepare('DELETE FROM legacy_report_entries WHERE hash=?');
  const orderedOutcomes = db.prepare("SELECT nonce,status FROM transactions WHERE status IN ('success','reverted') AND receipt_final=1 AND nonce > ? AND created_at >= ? AND rowid > ? ORDER BY nonce");
  const settleTx = db.prepare('UPDATE transactions SET status = ?, settled_at = ?, block = ?, block_hash = ?, ancestor_hash=?, ancestor_progress=NULL, receipt_status = ?, receipt_final=?, fee_wei = ?, profit = ?, error = ?, missing_checks=0, next_receipt_check_at=0 WHERE hash = ? RETURNING nonce');
  const setMissing = db.prepare(`UPDATE transactions SET missing_checks=?, next_receipt_check_at=?,
    status=CASE WHEN receipt_status IS NULL THEN 'unknown' ELSE status END, error=? WHERE hash=?`);
  const knownHash = db.prepare(`SELECT *, (${walletScope}) AS current_wallet FROM transactions WHERE hash=$hash`);
  const readProof = db.prepare('SELECT ancestor_progress FROM transactions WHERE hash=?');
  const saveProof = db.prepare("UPDATE transactions SET ancestor_progress=json_set(COALESCE(ancestor_progress,'{}'), ?, json(?)) WHERE hash=?");
  const legacyCosts = db.prepare(`SELECT nonce,worst_cost,fee_wei FROM transactions WHERE ${walletScope} AND status IN ('success','reverted','replaced')
    AND nonce IN (SELECT nonce FROM transactions WHERE receipt_final=0 AND status IN ('success','reverted') AND ${walletScope})`);
  const openTxs = db.prepare(`SELECT * FROM transactions WHERE status IN (${placeholders}) ORDER BY nonce, created_at`);
  const recentTxs = db.prepare('SELECT * FROM transactions ORDER BY created_at DESC LIMIT ?');
  const settledSince = db.prepare(`SELECT fee_wei, profit, start, status FROM transactions WHERE settled_at >= $from AND settled_at < $until
    AND status IN ('success','reverted') AND (receipt_final=1 OR NOT (${walletScope}))`);
  const changedDay = db.prepare('INSERT INTO daily_reports(day,revision) VALUES (?,1) ON CONFLICT(day) DO UPDATE SET revision=revision+1');
  const unreported = db.prepare('SELECT day,revision,reported FROM daily_reports WHERE day < ? AND reported < revision ORDER BY day LIMIT 8');
  const markReported = db.prepare('UPDATE daily_reports SET reported=? WHERE day=? AND revision=?');
  const maxMined = db.prepare(`SELECT MAX(nonce) AS n FROM transactions WHERE
    (status IN ('success', 'reverted') OR (status IN ('lost','replaced') AND block IS NOT NULL AND ancestor_hash=block_hash)) AND ${walletScope}`);
  const minedNonce = db.prepare(`SELECT 1 FROM transactions WHERE nonce = $nonce AND status IN ('success', 'reverted') AND receipt_final=1 AND ${walletScope} LIMIT 1`);
  const totals = db.prepare("SELECT status, COUNT(*) AS n FROM transactions GROUP BY status");
  const lastTxRowStmt = db.prepare('SELECT COALESCE(MAX(rowid),0) AS id FROM transactions');
  const sessionExpired = db.prepare("SELECT COUNT(*) AS count FROM transactions WHERE nonce=? AND rowid>? AND status='expired'");
  const readState = db.prepare('SELECT json FROM state WHERE key = ?');
  const writeState = db.prepare('INSERT INTO state(key, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at');
  const stateNumber = (key: string, fallback: number): number => {
    const row = readState.get(key) as { json: string } | undefined;
    return row ? Number(JSON.parse(row.json)) : fallback;
  };
  function stateValue<T>(key: string): T | null {
    const row = readState.get(key) as { json: string } | undefined;
    if (!row) return null;
    try { return JSON.parse(row.json) as T; } catch { return null; }
  }
  const wallet = () => {
    const since = stateNumber('identityAt', 0), owner = stateValue<string>('identity');
    const scope = stateValue<WalletScope>('identityTxScope');
    if (scope && scope.owner === owner && scope.at === since && Number.isSafeInteger(scope.row) && scope.row >= 0) return { walletRow: scope.row, since: 0 };
    return { walletRow: -1, since };
  };
  const walletPage = db.prepare('SELECT rowid AS id,raw,hash,nonce FROM transactions WHERE rowid<=? ORDER BY rowid DESC LIMIT 8');
  let reverts: { reset: number; walletAt: number; walletRow: number; nonce: number; tail: number; peak: number } | null = null;
  function revertRuns() {
    const reset = stateNumber('revertResetNonce', -1), { since: walletAt, walletRow } = wallet();
    if (!reverts || reverts.reset !== reset || reverts.walletAt !== walletAt || reverts.walletRow !== walletRow) {
      reverts = { reset, walletAt, walletRow, nonce: reset, tail: 0, peak: 0 };
    }
    // 正常只读新结清的 nonce。旧账迟到或重定规范结果后才从会话起点重算，不能越过还不清楚的 nonce 拼接连续段。
    for (const row of orderedOutcomes.iterate(reverts.nonce, walletAt, walletRow)) {
      const nonce = Number(row.nonce);
      reverts.tail = row.status === 'reverted' ? (nonce === reverts.nonce + 1 ? reverts.tail + 1 : 1) : 0;
      reverts.peak = Math.max(reverts.peak, reverts.tail);
      reverts.nonce = nonce;
    }
    return { tail: reverts.tail, peak: reverts.peak };
  }

  return {
    requests,
    versions: () => ({ token: tokenVer, opp: oppVer, tx: txVer }),
    tokens(): TokenInfo[] {
      if (!tokensCache || tokensCache.ver !== tokenVer) {
        tokensCache = {
          ver: tokenVer,
          value: (allTokens.all() as unknown as TokenInfo[]).map(row => ({ address: row.address, symbol: row.symbol, decimals: row.decimals })),
        };
      }
      return tokensCache.value.map(row => ({ ...row }));
    },
    putToken(token: TokenInfo, at: number): void { upsertToken.run(token.address, token.symbol, token.decimals, at); bumpToken(); },
    removeToken(address: string): boolean {
      return transaction(() => {
        const removed = Number(deleteToken.run(address).changes) > 0;
        if (removed) { pruneUnlistedPools(); bumpToken(); }
        return removed;
      });
    },
    /** 整份替换池子目录。 */
    replacePools(pools: readonly Pool[], at: number): void {
      transaction(() => { clearPools.run(); for (const pool of pools) insertPool.run(pool.address, JSON.stringify(pool), at); });
    },
    pools: (): Pool[] => (allPools.all() as { json: string }[]).map(row => JSON.parse(row.json) as Pool),
    addOpportunity(entry: Omit<StoredOpportunity, 'id'>): number {
      const id = Number(insertOpportunity.run(entry.at, entry.block, entry.cycleId, entry.path, entry.start, entry.edgeBps, entry.amountIn.toString(), entry.profit.toString(),
        entry.profitUsd, entry.costUsd, entry.netUsd, entry.outcome, entry.reason).lastInsertRowid);
      bumpOpp();
      return id;
    },
    setOpportunityOutcome(id: number, outcome: OpportunityOutcome, reason: string | null): void { setOutcome.run(outcome, reason, id); bumpOpp(); },
    recentOpportunities(limit: number): StoredOpportunity[] {
      if (!recentOppCache || recentOppCache.ver !== oppVer || recentOppCache.limit !== limit) {
        recentOppCache = { ver: oppVer, limit, value: (recentOpportunities.all(limit) as TxRow[]).map(opportunityOf) };
      }
      return recentOppCache.value.slice();
    },
    /** `since` 以来净利为正的机会数与模拟净利合计（观察口径的上限，不是实际收益）。 */
    opportunityStats(since: number): { count: number; netUsd: number } {
      if (!oppStatsCache || oppStatsCache.ver !== oppVer || oppStatsCache.since !== since) {
        const row = opportunityStats.get(since) as { n: number; net: number };
        oppStatsCache = { ver: oppVer, since, value: { count: row.n, netUsd: row.net } };
      }
      return { ...oppStatsCache.value };
    },
    prune(now: number): void {
      const oldChanges = Number(pruneOld.run(now - OPPORTUNITY_RETENTION_DAYS * 86_400_000).changes);
      const excessChanges = Number(pruneExcess.run(OPPORTUNITY_MAX_ROWS).changes);
      if (oldChanges > 0 || excessChanges > 0) bumpOpp();
    },
    /** 交易在发送之前先入库（状态 recorded）。 */
    recordTx(tx: Pick<StoredTx, 'hash' | 'nonce' | 'raw' | 'createdAt' | 'deadlineBlock' | 'maxFeePerGas' | 'maxPriorityFeePerGas' | 'worstCostWei' | 'opportunityId' | 'start' | 'path' | 'expectedProfit'>): void {
      insertTx.run(tx.hash, tx.nonce, tx.raw, tx.createdAt, tx.deadlineBlock, tx.maxFeePerGas.toString(), tx.maxPriorityFeePerGas.toString(), tx.worstCostWei.toString(),
        tx.opportunityId, tx.start, tx.path, tx.expectedProfit.toString());
      bumpTx();
    },
    setTxStatus(hash: string, status: TxStatus, error: string | null = null): void { setStatus.run(status, error, hash); bumpTx(); },
    observeReceipt(hash: string, block: number, blockHash: string, status: ReceiptStatus, feeWei: bigint | null, reason: string, checks = 0, nextAt = 0): void {
      observeReceipt.run(block, blockHash, status, feeWei?.toString() ?? null, reason, checks, nextAt, hash);
      bumpTx();
    },
    forgetReceipt(hash: string): void { forgetReceipt.run(hash); bumpTx(); },
    legacyGroups(): StoredTx[] { return (legacyGroups.all(wallet()) as TxRow[]).map(txOf); },
    hasLegacyReceipts(): boolean { return stateValue<WalletScope>('identityTxScope')?.checking === true || Boolean(hasLegacy.get(wallet())); },
    /** 首次直接从旧库升级，倒序逐批找当前钱包连续写入的交易；已确认的行跨服务重启保留。 */
    checkWalletHistory(owns: (raw: string, hash: string, nonce: number) => boolean, at: number): boolean {
      const scope = stateValue<WalletScope>('identityTxScope');
      if (!scope?.checking) return false;
      let row = 0, checking = false;
      for (const tx of walletPage.iterate(scope.row)) {
        const id = Number(tx.id);
        if (!owns(String(tx.raw), String(tx.hash), Number(tx.nonce))) { row = id; checking = false; break; }
        row = id - 1; checking = row > 0;
      }
      writeState.run('identityTxScope', JSON.stringify({ owner: scope.owner, at: scope.at, row, checking }), at);
      bumpTx();
      return checking;
    },
    identifyLegacy(hash: string, canonicalHash: string, at: number): void {
      identifyLegacy.run(canonicalHash, canonicalHash, at, hash); forgetLegacyReport.run(hash); reverts = null; bumpTx();
    },
    reopenLegacy(tx: StoredTx): void {
      if ((tx.status === 'success' || tx.status === 'reverted') && tx.settledAt !== null) changedDay.run(utcDayStart(tx.settledAt));
      forgetReceipt.run(tx.hash);
      forgetLegacyReport.run(tx.hash);
      reverts = null;
      bumpTx();
    },
    revertRuns,
    lastTxRow: (): number => Number(lastTxRowStmt.get()!.id),
    expiredAfter: (nonce: number, row: number): number => Number(sessionExpired.get(nonce, row)!.count),
    settleTx(hash: string, status: TxStatus, at: number, detail: { block?: number | null; blockHash?: string; feeWei?: bigint | null; profit?: bigint | null; error?: string | null } = {}): void {
      const receipt = status === 'success' || status === 'reverted' ? status : null;
      const final = Boolean(receipt && detail.blockHash && detail.block != null && detail.feeWei != null);
      const row = settleTx.get(status, at, detail.block ?? null, detail.blockHash ?? null, detail.blockHash ?? null, receipt, Number(final), detail.feeWei?.toString() ?? null, detail.profit?.toString() ?? null, detail.error ?? null, hash);
      if (row && reverts && Number(row.nonce) <= reverts.nonce) reverts = null;
      if (status === 'success' || status === 'reverted') changedDay.run(utcDayStart(at));
      bumpTx();
    },
    dueReports(today: number) { return unreported.all(today) as { day: number; revision: number; reported: number }[]; },
    reportSent(day: number, revision: number) { markReported.run(revision, day, revision); },
    recoverUnprovenLosses(): void { if (recoverLost.run(wallet()).changes) bumpTx(); },
    knownOccupant(hash: string, nonce: number) {
      const row = knownHash.get({ ...wallet(), hash });
      if (row && row.nonce !== nonce) throw new TypeError('占号交易与台账 nonce 不符');
      return row ? { tx: txOf(row), current: Boolean(row.current_wallet),
        finalReceipt: row.receipt_final === 1 && row.ancestor_hash === row.block_hash && row.receipt_status === row.status } : null;
    },
    resumeOccupant(hash: string): void {
      forgetReceipt.run(hash);
      setMissing.run(1, 0, '最终区块已含原哈希，等待原交易的回执', hash);
      bumpTx();
    },
    proofProgress(hash: string, purpose: ProofPurpose, height: number): ProofProgress {
      const value = readProof.get(hash)?.ancestor_progress;
      if (typeof value !== 'string') return {};
      const stored: ProofsByPurpose & ProofProgress = JSON.parse(value);
      // 旧游标没有用途，可接续相同高度。高度变化只沿用轮转顺序，新的证明从最终锚开始。
      const { at, ancestry } = stored[purpose] ?? stored;
      return ancestry?.target === height ? { at, ancestry } : { at };
    },
    saveProofProgress(hash: string, purpose: ProofPurpose, progress: ProofProgress & { at: number }): void {
      saveProof.run(`$.${purpose}`, JSON.stringify(progress), hash);
    },
    legacyReservations() {
      const scope = wallet();
      return hasLegacy.get(scope) ? legacyCosts.all(scope).map(row => ({ nonce: Number(row.nonce), worstCostWei: big(row.worst_cost), feeWei: optionalBig(row.fee_wei) })) : [];
    },
    waitForReceipt(hash: string, checks: number, nextAt: number, reason: string): void { setMissing.run(checks, nextAt, reason, hash); bumpTx(); },
    openTxs(): StoredTx[] {
      if (!openTxsCache || openTxsCache.ver !== txVer) {
        openTxsCache = { ver: txVer, value: (openTxs.all(...OPEN_STATUSES) as TxRow[]).map(txOf) };
      }
      return openTxsCache.value.slice();
    },
    recentTxs(limit: number): StoredTx[] {
      if (!recentTxsCache || recentTxsCache.ver !== txVer || recentTxsCache.limit !== limit) {
        recentTxsCache = { ver: txVer, limit, value: (recentTxs.all(limit) as TxRow[]).map(txOf) };
      }
      return recentTxsCache.value.slice();
    },
    /** `since` 以来上链（成功或回滚）的交易：gas 支出合计与各起始代币的利润合计。 */
    settledSince(since: number, until = Number.MAX_SAFE_INTEGER): { feeWei: bigint; profits: Map<string, bigint>; success: number; reverted: number } {
      if (settledCacheVer !== txVer) {
        settledSinceCache.clear();
        settledCacheVer = txVer;
      }
      const key = `${since}:${until}`;
      let entry = settledSinceCache.get(key);
      if (!entry) {
        let feeWei = 0n, success = 0, reverted = 0;
        const profits = new Map<string, bigint>();
        for (const row of settledSince.all({ from: since, until, ...wallet() }) as { fee_wei: string | null; profit: string | null; start: string; status: string }[]) {
          if (row.fee_wei) feeWei += BigInt(row.fee_wei);
          if (row.status === 'success') { success++; if (row.profit) profits.set(row.start, (profits.get(row.start) ?? 0n) + BigInt(row.profit)); } else reverted++;
        }
        entry = { feeWei, profits, success, reverted };
        if (settledSinceCache.size >= 8) settledSinceCache.clear();
        settledSinceCache.set(key, entry);
      }
      return { feeWei: entry.feeWei, profits: new Map(entry.profits), success: entry.success, reverted: entry.reverted };
    },
    hasMinedNonce(nonce: number): boolean {
      return Boolean(minedNonce.get({ ...wallet(), nonce }));
    },
    /** 当前热钱包这一代已知上链的最大 nonce，包含已证实的外部占号。 */
    maxMinedNonce(): number | null {
      return (maxMined.get(wallet()) as { n: number | null }).n;
    },
    txTotals(): Record<string, number> {
      if (!txTotalsCache || txTotalsCache.ver !== txVer) {
        txTotalsCache = { ver: txVer, value: Object.fromEntries((totals.all() as { status: string; n: number }[]).map(row => [row.status, row.n])) };
      }
      return { ...txTotalsCache.value };
    },
    readState: stateValue,
    writeState(key: string, value: unknown, at: number): void { writeState.run(key, JSON.stringify(value), at); bumpTx(); },
    transaction,
    close(): void { tokensCache = null; openTxsCache = null; txTotalsCache = null; recentTxsCache = null; recentOppCache = null; oppStatsCache = null; settledSinceCache.clear(); db.close(); },
  };
}
