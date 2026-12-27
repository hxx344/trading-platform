// 以太坊主网 MEV 模块状态库（mev.sqlite，docs/mev.md）：代币白名单、池子目录、机会记录、交易台账与参数。
// 保留全部 L213 规范链最终确认、祖先证明游标、钱包代次隔离、跨午夜日报修订与 L204 原请求号回执机制，
// 并新增 chainId 跨链防混用守卫及 PBS 贿赂 / Bundle / 机会来源字段。
import { DatabaseSync } from 'node:sqlite';
import { expectSqliteNumber, expectSqliteString, queryRows, type SqliteRow } from '../core/sqlite-base.ts';
import type { FinalityCursor } from '../chain-finality.ts';
import type { EthSubmitMode } from '../eth/builder-client.ts';
import { ETH_CHAIN_ID, type TokenInfo } from './chain.ts';
import type { Pool } from './pools.ts';
import { utcDayStart } from './risk.ts';
import { openDomainRequestJournal } from '../service/domain-request-journal.ts';

export const MEV_FILE = 'mev.sqlite';
export const OPPORTUNITY_RETENTION_DAYS = 14;
const OPPORTUNITY_MAX_ROWS = 20_000;
const BASE_WETH_LEGACY = '0x4200000000000000000000000000000000000006';
const BASE_USDC_LEGACY = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';

export type TxStatus = 'recorded' | 'sent' | 'unknown' | 'expired' | 'success' | 'reverted' | 'replaced' | 'lost';
export const OPEN_STATUSES: readonly TxStatus[] = ['recorded', 'sent', 'unknown', 'expired'];
export type ReceiptStatus = 'success' | 'reverted';
export type ProofPurpose = 'receipt' | 'occupant';
export type SourceKind = 'block_arb' | 'mev_share' | 'mempool_backrun';
type ProofProgress = FinalityCursor & { at?: number };
type ProofsByPurpose = Partial<Record<ProofPurpose, ProofProgress>>;

export interface StoredTx {
  hash: string;
  nonce: number;
  raw: string;
  createdAt: number;
  deadlineBlock: number;
  status: TxStatus;
  submitMode: EthSubmitMode;
  bundleHash: string | null;
  sourceKind: SourceKind;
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
  bribeWei: bigint | null;
  profit: bigint | null;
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
  bribeUsd: number;
  costUsd: number;
  netUsd: number;
  outcome: OpportunityOutcome;
  sourceKind: SourceKind;
  reason: string | null;
}

type TxRow = Record<string, unknown>;
const big = (value: unknown): bigint => BigInt(value as string);
const optionalBig = (value: unknown): bigint | null => typeof value === 'string' ? BigInt(value) : null;
const normSubmitMode = (value: unknown): EthSubmitMode =>
  value === 'bundle' || value === 'private_tx' || value === 'public_rpc' ? value : 'bundle';
const normSourceKind = (value: unknown): SourceKind =>
  value === 'mev_share' || value === 'mempool_backrun' ? value : 'block_arb';

export interface SettledTotals {
  feeWei: bigint;
  bribeWei: bigint;
  profits: Map<string, bigint>;
  success: number;
  reverted: number;
  /** 缺手续费、成功却缺利润，或旧版回执仍待规范链核对的笔数；非零时上面的合计有遗漏。 */
  incomplete: number;
}

interface WalletScope { owner: string; at: number; row: number; checking?: boolean }

const txOf = (row: TxRow): StoredTx => ({
  hash: row.hash as string,
  nonce: row.nonce as number,
  raw: row.raw as string,
  createdAt: row.created_at as number,
  deadlineBlock: row.deadline_block as number,
  status: row.status as TxStatus,
  submitMode: normSubmitMode(row.submit_mode),
  bundleHash: (row.bundle_hash as string | null) ?? null,
  sourceKind: normSourceKind(row.source_kind),
  maxFeePerGas: big(row.max_fee),
  maxPriorityFeePerGas: big(row.max_tip),
  worstCostWei: big(row.worst_cost),
  opportunityId: row.opportunity_id as number | null,
  start: row.start as string,
  path: row.path as string,
  expectedProfit: big(row.expected_profit),
  error: row.error as string | null,
  settledAt: row.settled_at as number | null,
  block: row.block as number | null,
  receiptStatus: row.receipt_status as ReceiptStatus | null,
  blockHash: row.block_hash as string | null,
  feeWei: optionalBig(row.fee_wei),
  bribeWei: optionalBig(row.bribe_wei),
  profit: optionalBig(row.profit),
  missingChecks: row.missing_checks as number,
  nextReceiptCheckAt: row.next_receipt_check_at as number,
});

const opportunityOf = (row: TxRow): StoredOpportunity => ({
  id: row.id as number,
  at: row.at as number,
  block: row.block as number,
  cycleId: row.cycle_id as string,
  path: row.path as string,
  start: row.start as string,
  edgeBps: row.edge_bps as number,
  amountIn: big(row.amount_in),
  profit: big(row.profit),
  profitUsd: row.profit_usd as number,
  bribeUsd: typeof row.bribe_usd === 'number' ? row.bribe_usd : 0,
  costUsd: row.cost_usd as number,
  netUsd: row.net_usd as number,
  outcome: row.outcome as OpportunityOutcome,
  sourceKind: normSourceKind(row.source_kind),
  reason: row.reason as string | null,
});

export type MevStore = ReturnType<typeof openMevStore>;

export function openMevStore(file: string, expectedChainId: bigint = ETH_CHAIN_ID) {
  const db = new DatabaseSync(file);
  let requests: ReturnType<typeof openDomainRequestJournal>;
  const pruneUnlistedPools = (): void => db.exec(`DELETE FROM pools WHERE json_extract(json, '$.token0') NOT IN (SELECT address FROM tokens)
    OR json_extract(json, '$.token1') NOT IN (SELECT address FROM tokens)`);
  try {
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA journal_size_limit = 67108864; PRAGMA synchronous=FULL; PRAGMA busy_timeout=2000; PRAGMA cache_size=-256; PRAGMA temp_store=FILE;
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

    // 跨链台账防混用守卫：先于任何 ALTER TABLE 变更执行，拒绝把旧 Base 台账直接当以太坊主网台账加载（零写入旧库）
    const chainRow = db.prepare("SELECT json FROM state WHERE key = 'chainId'").get() as { json: string } | undefined;
    const expectedNum = Number(expectedChainId);
    if (chainRow) {
      const storedChain = Number(JSON.parse(chainRow.json));
      if (storedChain !== expectedNum) {
        throw new Error(`mev.sqlite 属于链号 ${storedChain}，与当前配置的以太坊链号 ${expectedNum} 不符，请备份或清理旧链台账后再启动`);
      }
    } else {
      const hasLegacyBase = Boolean(
        db.prepare('SELECT 1 FROM transactions WHERE start IN (?, ?) LIMIT 1').get(BASE_WETH_LEGACY, BASE_USDC_LEGACY)
        || db.prepare('SELECT 1 FROM tokens WHERE address IN (?, ?) LIMIT 1').get(BASE_WETH_LEGACY, BASE_USDC_LEGACY)
        || db.prepare("SELECT 1 FROM pools WHERE json_extract(json, '$.token0') IN (?, ?) OR json_extract(json, '$.token1') IN (?, ?) LIMIT 1").get(BASE_WETH_LEGACY, BASE_USDC_LEGACY, BASE_WETH_LEGACY, BASE_USDC_LEGACY)
        || db.prepare('SELECT 1 FROM opportunities WHERE start IN (?, ?) LIMIT 1').get(BASE_WETH_LEGACY, BASE_USDC_LEGACY),
      );
      if (hasLegacyBase && expectedNum === Number(ETH_CHAIN_ID)) {
        throw new Error('mev.sqlite 包含旧 Base 链记录（代币/池子/机会或交易），拒绝在以太坊主网复用，请备份并迁移数据目录');
      }
      db.prepare("INSERT OR REPLACE INTO state(key, json, updated_at) VALUES ('chainId', ?, ?)").run(JSON.stringify(expectedNum), Date.now());
    }

    const hasCol = (table: string, col: string) => Boolean(db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(col));
    if (!hasCol('transactions', 'receipt_status')) db.exec('ALTER TABLE transactions ADD COLUMN receipt_status TEXT');
    if (!hasCol('transactions', 'block_hash')) db.exec('ALTER TABLE transactions ADD COLUMN block_hash TEXT');
    if (!hasCol('transactions', 'next_receipt_check_at')) db.exec('ALTER TABLE transactions ADD COLUMN next_receipt_check_at INTEGER NOT NULL DEFAULT 0');
    if (!hasCol('transactions', 'bribe_wei')) db.exec('ALTER TABLE transactions ADD COLUMN bribe_wei TEXT');
    if (!hasCol('transactions', 'submit_mode')) db.exec("ALTER TABLE transactions ADD COLUMN submit_mode TEXT NOT NULL DEFAULT 'bundle'");
    if (!hasCol('transactions', 'bundle_hash')) db.exec('ALTER TABLE transactions ADD COLUMN bundle_hash TEXT');
    if (!hasCol('transactions', 'source_kind')) db.exec("ALTER TABLE transactions ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'block_arb'");
    if (!hasCol('opportunities', 'bribe_usd')) db.exec('ALTER TABLE opportunities ADD COLUMN bribe_usd REAL NOT NULL DEFAULT 0');
    if (!hasCol('opportunities', 'source_kind')) db.exec("ALTER TABLE opportunities ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'block_arb'");

    const newFinalMarker = !hasCol('transactions', 'receipt_final');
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
    if (!hasCol('transactions', 'ancestor_hash')) {
      db.exec('BEGIN IMMEDIATE; ALTER TABLE transactions ADD COLUMN ancestor_hash TEXT; ALTER TABLE transactions ADD COLUMN ancestor_progress TEXT; COMMIT;');
    }
    db.exec(`BEGIN IMMEDIATE;
      INSERT OR IGNORE INTO legacy_report_entries(hash) SELECT hash FROM transactions WHERE receipt_final=1 AND ancestor_hash IS NOT block_hash;
      UPDATE transactions SET receipt_final=0 WHERE receipt_final=1 AND ancestor_hash IS NOT block_hash;
      COMMIT;`);
    db.exec(`CREATE INDEX IF NOT EXISTS transactions_nonce ON transactions(nonce,created_at);
      CREATE INDEX IF NOT EXISTS transactions_unverified ON transactions(nonce,created_at) WHERE receipt_final=0 AND status IN ('success','reverted');`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS mev_wallet_changed AFTER UPDATE OF json ON state
      WHEN NEW.key='identity' AND NEW.json<>OLD.json BEGIN
        INSERT INTO state(key,json,updated_at) VALUES('identityTxScope',json_object('owner',json_extract(NEW.json,'$'),
          'at',COALESCE((SELECT CAST(json AS INTEGER) FROM state WHERE key='identityAt'),0),
          'row',(SELECT COALESCE(MAX(rowid),0) FROM transactions)),NEW.updated_at),
          ('revertResetNonce','-1',NEW.updated_at),('revertHalt','null',NEW.updated_at)
          ON CONFLICT(key) DO UPDATE SET json=excluded.json,updated_at=excluded.updated_at;
      END;`);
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
        INSERT INTO legacy_report_entries(hash) SELECT tx.hash ${untracked};`);
      if (advanced) {
        db.prepare('UPDATE daily_reports SET reported=revision WHERE day=?').run(summaryDay - 86_400_000);
        db.prepare("INSERT OR REPLACE INTO state(key,json,updated_at) VALUES('legacySummarySeen',?,?)").run(String(summaryDay), summaryDay);
      }
      db.exec('COMMIT');
    }
    pruneUnlistedPools();
    requests = openDomainRequestJournal(db);
  } catch (error) { db.close(); throw error; }

  let tokenVer = 0, oppVer = 0, txVer = 0;
  let tokensCache: { ver: number; value: TokenInfo[] } | null = null;
  let openTxsCache: { ver: number; value: StoredTx[] } | null = null;
  let txTotalsCache: { ver: number; value: Record<string, number> } | null = null;
  let recentTxsCache: { ver: number; limit: number; value: StoredTx[] } | null = null;
  let recentOppCache: { ver: number; limit: number; value: StoredOpportunity[] } | null = null;
  let oppStatsCache: { ver: number; since: number; value: { count: number; netUsd: number } } | null = null;
  const settledSinceCache = new Map<string, SettledTotals>();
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
    try { const result = work(); db.exec('COMMIT'); return result; }
    catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* SQLite may have auto-rolled back */ }
      reverts = null; bumpToken(); bumpOpp(); bumpTx();
      throw error;
    }
  };

  const placeholders = OPEN_STATUSES.map(() => '?').join(', ');
  const upsertToken = db.prepare('INSERT INTO tokens(address, symbol, decimals, added_at) VALUES (?, ?, ?, ?) ON CONFLICT(address) DO UPDATE SET symbol = excluded.symbol, decimals = excluded.decimals');
  const deleteToken = db.prepare('DELETE FROM tokens WHERE address = ?');
  const allTokens = db.prepare('SELECT address, symbol, decimals FROM tokens ORDER BY added_at, address');
  const clearPools = db.prepare('DELETE FROM pools');
  const insertPool = db.prepare('INSERT INTO pools(address, json, updated_at) VALUES (?, ?, ?)');
  const allPools = db.prepare('SELECT json FROM pools ORDER BY address');
  const insertOpportunity = db.prepare(`INSERT INTO opportunities(at, block, cycle_id, path, start, edge_bps, amount_in, profit, profit_usd, bribe_usd, cost_usd, net_usd, outcome, source_kind, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const setOutcome = db.prepare('UPDATE opportunities SET outcome = ?, reason = ? WHERE id = ?');
  const recentOpportunities = db.prepare('SELECT * FROM opportunities ORDER BY id DESC LIMIT ?');
  const opportunityStats = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(net_usd), 0) AS net FROM opportunities WHERE at >= ? AND net_usd > 0');
  const pruneOld = db.prepare('DELETE FROM opportunities WHERE at < ?');
  const pruneExcess = db.prepare('DELETE FROM opportunities WHERE id <= (SELECT MAX(id) FROM opportunities) - ?');
  const insertTx = db.prepare(`INSERT INTO transactions(hash, nonce, raw, created_at, deadline_block, status, submit_mode, bundle_hash, source_kind, max_fee, max_tip, worst_cost, opportunity_id, start, path, expected_profit)
    VALUES (?, ?, ?, ?, ?, 'recorded', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const markSendOutcomeStmt = db.prepare("UPDATE transactions SET status = ?, error = ?, bundle_hash = COALESCE(?, bundle_hash) WHERE hash = ? AND status = 'recorded' AND block IS NULL");
  const expireTxStmt = db.prepare("UPDATE transactions SET status = 'expired', error = ? WHERE hash = ? AND status IN ('recorded', 'sent', 'unknown') AND block IS NULL");
  const observeReceipt = db.prepare("UPDATE transactions SET status = 'sent', block = ?, block_hash = ?, receipt_status = ?, receipt_final=0, ancestor_hash=NULL, fee_wei = ?, error = ?, missing_checks = ?, next_receipt_check_at=? WHERE hash = ?");
  const resetFields = "status = 'unknown', settled_at = NULL, block = NULL, block_hash = NULL, ancestor_hash=NULL, receipt_status = NULL, receipt_final=0, fee_wei = NULL, bribe_wei = NULL, profit = NULL, missing_checks = 0, next_receipt_check_at=0, error = '回执已脱离规范链，按原交易重新核对'";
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
  const settleTx = db.prepare('UPDATE transactions SET status = ?, settled_at = ?, block = ?, block_hash = ?, ancestor_hash=?, ancestor_progress=NULL, receipt_status = ?, receipt_final=?, fee_wei = ?, bribe_wei = ?, profit = ?, error = ?, missing_checks=0, next_receipt_check_at=0 WHERE hash = ? RETURNING nonce');
  const setMissing = db.prepare(`UPDATE transactions SET missing_checks=?, next_receipt_check_at=?,
    status=CASE WHEN receipt_status IS NULL THEN 'unknown' ELSE status END, error=? WHERE hash=?`);
  const knownHash = db.prepare(`SELECT *, (${walletScope}) AS current_wallet FROM transactions WHERE hash=$hash`);
  const readProof = db.prepare('SELECT ancestor_progress FROM transactions WHERE hash=?');
  const saveProof = db.prepare("UPDATE transactions SET ancestor_progress=json_set(COALESCE(ancestor_progress,'{}'), ?, json(?)) WHERE hash=?");
  const legacyCosts = db.prepare(`SELECT nonce,worst_cost,fee_wei FROM transactions WHERE ${walletScope} AND status IN ('success','reverted','replaced')
    AND nonce IN (SELECT nonce FROM transactions WHERE receipt_final=0 AND status IN ('success','reverted') AND ${walletScope})`);
  const openTxs = db.prepare(`SELECT * FROM transactions WHERE status IN (${placeholders}) ORDER BY nonce, created_at`);
  const recentTxs = db.prepare('SELECT * FROM transactions ORDER BY created_at DESC LIMIT ?');
  const settledSince = db.prepare(`SELECT fee_wei, bribe_wei, profit, start, status, (receipt_final=1 OR NOT (${walletScope})) AS verified
    FROM transactions WHERE settled_at >= $from AND settled_at < $until AND status IN ('success','reverted')`);
  const changedDay = db.prepare('INSERT INTO daily_reports(day,revision) VALUES (?,1) ON CONFLICT(day) DO UPDATE SET revision=revision+1');
  const unreported = db.prepare('SELECT day,revision,reported FROM daily_reports WHERE day < ? AND reported < revision ORDER BY day LIMIT 8');
  const markReported = db.prepare('UPDATE daily_reports SET reported=? WHERE day=? AND revision=?');
  const maxMined = db.prepare(`SELECT MAX(nonce) AS n FROM transactions WHERE
    (status IN ('success', 'reverted') OR (status IN ('lost','replaced') AND block IS NOT NULL AND ancestor_hash=block_hash)) AND ${walletScope}`);
  const minedNonce = db.prepare(`SELECT 1 FROM transactions WHERE nonce = $nonce AND status IN ('success', 'reverted') AND receipt_final=1 AND ${walletScope} LIMIT 1`);
  const totals = db.prepare('SELECT status, COUNT(*) AS n FROM transactions GROUP BY status');
  const lastTxRowStmt = db.prepare('SELECT COALESCE(MAX(rowid),0) AS id FROM transactions');
  const sessionExpired = db.prepare("SELECT COUNT(*) AS count FROM transactions WHERE nonce=? AND rowid>? AND status='expired' AND submit_mode='public_rpc'");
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
          value: queryRows(allTokens, (row: SqliteRow): TokenInfo => ({
            address: expectSqliteString(row, 'address'),
            symbol: expectSqliteString(row, 'symbol'),
            decimals: expectSqliteNumber(row, 'decimals'),
          })),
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
    replacePools(pools: readonly Pool[], at: number): void {
      transaction(() => {
        clearPools.run();
        for (const pool of pools) insertPool.run(pool.id ?? pool.address, JSON.stringify(pool), at);
      });
    },
    pools: (): Pool[] => (allPools.all() as { json: string }[]).map(row => {
      const parsed = JSON.parse(row.json) as Pool;
      return parsed.id ? parsed : { ...parsed, id: parsed.address };
    }),
    addOpportunity(entry: Omit<StoredOpportunity, 'id' | 'bribeUsd' | 'sourceKind'> & { bribeUsd?: number; sourceKind?: SourceKind }): number {
      const id = Number(insertOpportunity.run(
        entry.at, entry.block, entry.cycleId, entry.path, entry.start, entry.edgeBps, entry.amountIn.toString(), entry.profit.toString(),
        entry.profitUsd, entry.bribeUsd ?? 0, entry.costUsd, entry.netUsd, entry.outcome, entry.sourceKind ?? 'block_arb', entry.reason,
      ).lastInsertRowid);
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
    recordTx(tx: Pick<StoredTx, 'hash' | 'nonce' | 'raw' | 'createdAt' | 'deadlineBlock' | 'maxFeePerGas' | 'maxPriorityFeePerGas' | 'worstCostWei' | 'opportunityId' | 'start' | 'path' | 'expectedProfit'> & {
      submitMode?: EthSubmitMode;
      bundleHash?: string | null;
      sourceKind?: SourceKind;
    }): void {
      insertTx.run(
        tx.hash, tx.nonce, tx.raw, tx.createdAt, tx.deadlineBlock,
        tx.submitMode ?? 'public_rpc', tx.bundleHash ?? null, tx.sourceKind ?? 'block_arb',
        tx.maxFeePerGas.toString(), tx.maxPriorityFeePerGas.toString(), tx.worstCostWei.toString(),
        tx.opportunityId, tx.start, tx.path, tx.expectedProfit.toString(),
      );
      bumpTx();
    },
    markSendOutcome(hash: string, status: 'sent' | 'unknown' | 'expired', error: string | null = null, bundleHash: string | null = null): boolean {
      const changed = Number(markSendOutcomeStmt.run(status, error, bundleHash, hash).changes) > 0;
      if (changed) bumpTx();
      return changed;
    },
    expireTx(hash: string, error: string | null = null): boolean {
      const changed = Number(expireTxStmt.run(error, hash).changes) > 0;
      if (changed) bumpTx();
      return changed;
    },
    observeReceipt(hash: string, block: number, blockHash: string, status: ReceiptStatus, feeWei: bigint | null, reason: string, checks = 0, nextAt = 0): void {
      observeReceipt.run(block, blockHash, status, feeWei?.toString() ?? null, reason, checks, nextAt, hash);
      bumpTx();
    },
    forgetReceipt(hash: string): void { forgetReceipt.run(hash); bumpTx(); },
    legacyGroups(): StoredTx[] { return (legacyGroups.all(wallet()) as TxRow[]).map(txOf); },
    hasLegacyReceipts(): boolean { return stateValue<WalletScope>('identityTxScope')?.checking === true || Boolean(hasLegacy.get(wallet())); },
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
    settleTx(hash: string, status: TxStatus, at: number, detail: {
      block?: number | null;
      blockHash?: string;
      feeWei?: bigint | null;
      bribeWei?: bigint | null;
      profit?: bigint | null;
      error?: string | null;
    } = {}): void {
      const receipt = status === 'success' || status === 'reverted' ? status : null;
      const final = Boolean(receipt && detail.blockHash && detail.block != null && detail.feeWei != null);
      const row = settleTx.get(
        status, at, detail.block ?? null, detail.blockHash ?? null, detail.blockHash ?? null,
        receipt, Number(final), detail.feeWei?.toString() ?? null, detail.bribeWei?.toString() ?? null,
        detail.profit?.toString() ?? null, detail.error ?? null, hash,
      );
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
      return row ? {
        tx: txOf(row), current: Boolean(row.current_wallet),
        finalReceipt: row.receipt_final === 1 && row.ancestor_hash === row.block_hash && row.receipt_status === row.status,
      } : null;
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
    settledSince(since: number, until = Number.MAX_SAFE_INTEGER): SettledTotals {
      if (settledCacheVer !== txVer) { settledSinceCache.clear(); settledCacheVer = txVer; }
      const key = `${since}:${until}`;
      let entry = settledSinceCache.get(key);
      if (!entry) {
        let feeWei = 0n, bribeWei = 0n, success = 0, reverted = 0, incomplete = 0;
        const profits = new Map<string, bigint>();
        for (const row of settledSince.all({ from: since, until, ...wallet() }) as { fee_wei: string | null; bribe_wei: string | null; profit: string | null; start: string; status: string; verified: number }[]) {
          if (!row.verified) { incomplete++; continue; }
          if (row.fee_wei === null || (row.status === 'success' && row.profit === null)) incomplete++;
          if (row.fee_wei) feeWei += BigInt(row.fee_wei);
          if (row.status === 'success') {
            success++;
            if (row.profit) profits.set(row.start, (profits.get(row.start) ?? 0n) + BigInt(row.profit));
            if (row.bribe_wei) bribeWei += BigInt(row.bribe_wei);
          } else {
            reverted++;
          }
        }
        entry = { feeWei, bribeWei, profits, success, reverted, incomplete };
        if (settledSinceCache.size >= 8) settledSinceCache.clear();
        settledSinceCache.set(key, entry);
      }
      return { ...entry, profits: new Map(entry.profits) };
    },
    hasMinedNonce(nonce: number): boolean { return Boolean(minedNonce.get({ ...wallet(), nonce })); },
    maxMinedNonce(): number | null { return (maxMined.get(wallet()) as { n: number | null }).n; },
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
