// 外部与链上套利分析隔离账本（analytics-external-arb.sqlite，docs/analytics.md）：
// - WAL + FULL + busy_timeout=3000 + user_version 严格门控（高版本拒开 fail-soft，绝不损坏升级后数据）
// - 独立文件，零修改 executor-live.sqlite / asset.sqlite / apyx-*.sqlite
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BinanceStrcZeroSnapshot } from '../../../asset/position-snapshots.ts';
import { sanitizeNote } from '../types.ts';
import {
  EXTERNAL_ARB_MAX_WATCH_WALLETS,
  EXTERNAL_ARB_SCHEMA_VERSION,
  isExternalArbScope,
  maskEvmAddress,
  normalizeEvmAddress,
  type CalibrationCompleteness,
  type ExternalArbScope,
  type ExternalArbStrategy,
  type FillSourceKind,
  type HyperliquidWalletCalibrationRow,
  type LighterWalletCalibrationRow,
  type MartingaleRiskLevel,
  type OnchainProtocol,
  type OnchainTxRow,
  type SpotPerpMatchedPair,
  type SyncCursorRecord,
  type SyncStreamStatus,
  type VariationalFlowDirection,
  type VariationalPoolFlowRow,
  type VariationalPoolRecord,
  type VenueAccountSnapshotRow,
  type VenueFillRow,
  type VenueFundingRow,
  type WatchWalletRecord,
  type WatchWalletView,
} from './types.ts';

export function addressHash(address: string): string {
  return createHash('sha256').update(address.trim().toLowerCase()).digest('hex').slice(0, 16);
}

function parseScopesJson(raw: unknown): ExternalArbScope[] {
  if (typeof raw !== 'string') return ['evm', 'hyperliquid', 'lighter'];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return ['evm', 'hyperliquid', 'lighter'];
    const unique = [...new Set(parsed.filter(isExternalArbScope))];
    return unique.length > 0 ? unique : ['evm'];
  } catch {
    return ['evm'];
  }
}

export function toWatchWalletView(rec: WatchWalletRecord): WatchWalletView {
  return {
    id: rec.id,
    maskedAddress: maskEvmAddress(rec.address),
    label: rec.label,
    scopes: [...rec.scopes],
    enabled: rec.enabled,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

// 只记录尚未闭合的分页区间，不在报表中公开第三方分页令牌。
export interface HistoryResume {
  fromMs: number;
  untilMs: number;
  frontier: number;
  page: string;
  boundaryKeys?: string[];
}

export class ExternalArbStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(filePath: string) {
    if (filePath !== ':memory:') {
      mkdirSync(dirname(filePath), { recursive: true });
    }
    const db = new DatabaseSync(filePath);
    try {
      db.exec('PRAGMA journal_mode = WAL;');
      db.exec('PRAGMA journal_size_limit = 4194304;');
      db.exec('PRAGMA synchronous = FULL;');
      db.exec('PRAGMA foreign_keys = ON;');
      db.exec('PRAGMA busy_timeout = 3000;');

      const verRow = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
      const version = Number(verRow?.user_version ?? 0);
      if (!Number.isInteger(version) || version < 0 || version > EXTERNAL_ARB_SCHEMA_VERSION) {
        throw new Error(`analytics-external-arb.sqlite 版本不兼容（disk=${version}, supported=${EXTERNAL_ARB_SCHEMA_VERSION}）`);
      }
      if (version === 0) {
        db.exec(`
          CREATE TABLE IF NOT EXISTS watch_addresses (
            id TEXT PRIMARY KEY,
            address TEXT NOT NULL UNIQUE,
            label TEXT NOT NULL,
            scopes_json TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );

          CREATE TABLE IF NOT EXISTS sync_cursors (
            stream_key TEXT PRIMARY KEY,
            strategy TEXT NOT NULL,
            venue TEXT NOT NULL,
            account_ref TEXT NOT NULL,
            wallet_hash TEXT,
            cursor_ms INTEGER NOT NULL DEFAULT 0,
            covered_from_ms INTEGER NOT NULL DEFAULT 0,
            cursor_block INTEGER NOT NULL DEFAULT 0,
            last_attempt_at INTEGER NOT NULL DEFAULT 0,
            last_success_at INTEGER,
            cooldown_until INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'idle',
            truncated INTEGER NOT NULL DEFAULT 0,
            record_count INTEGER NOT NULL DEFAULT 0,
            error_summary TEXT,
            credential_rev TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_ext_cursors_wallet ON sync_cursors(wallet_hash);

          CREATE TABLE IF NOT EXISTS venue_fills (
            fill_key TEXT PRIMARY KEY,
            strategy TEXT NOT NULL,
            venue TEXT NOT NULL,
            account_ref TEXT NOT NULL,
            wallet_hash TEXT,
            symbol TEXT NOT NULL,
            side TEXT NOT NULL,
            qty TEXT NOT NULL,
            price TEXT NOT NULL,
            realized_pnl_usd REAL,
            fee_usd REAL,
            fee_asset TEXT,
            order_id TEXT,
            tx_hash TEXT,
            source_kind TEXT NOT NULL,
            ts_ms INTEGER NOT NULL,
            credential_rev TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_ext_fills_strategy_ts ON venue_fills(strategy, ts_ms DESC);
          CREATE INDEX IF NOT EXISTS idx_ext_fills_venue_order ON venue_fills(venue, symbol, order_id);
          CREATE INDEX IF NOT EXISTS idx_ext_fills_wallet ON venue_fills(wallet_hash);

          CREATE TABLE IF NOT EXISTS venue_funding (
            funding_key TEXT PRIMARY KEY,
            strategy TEXT NOT NULL,
            venue TEXT NOT NULL,
            account_ref TEXT NOT NULL,
            wallet_hash TEXT,
            symbol TEXT NOT NULL,
            amount_usd REAL,
            asset TEXT NOT NULL,
            ts_ms INTEGER NOT NULL,
            credential_rev TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_ext_funding_strategy_ts ON venue_funding(strategy, ts_ms DESC);
          CREATE INDEX IF NOT EXISTS idx_ext_funding_wallet ON venue_funding(wallet_hash);

          CREATE TABLE IF NOT EXISTS venue_account_snapshots (
            snapshot_key TEXT PRIMARY KEY,
            strategy TEXT NOT NULL,
            venue TEXT NOT NULL,
            account_ref TEXT NOT NULL,
            wallet_hash TEXT,
            symbol TEXT NOT NULL,
            position_qty TEXT,
            realized_pnl_usd REAL,
            unrealized_pnl_usd REAL,
            note TEXT,
            observed_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_ext_snap_wallet ON venue_account_snapshots(wallet_hash);

          CREATE TABLE IF NOT EXISTS onchain_txs (
            wallet_hash TEXT NOT NULL,
            tx_hash TEXT NOT NULL,
            wallet_ref TEXT NOT NULL,
            block_number INTEGER NOT NULL,
            ts_ms INTEGER NOT NULL,
            protocol TEXT NOT NULL,
            action TEXT NOT NULL,
            method_id TEXT,
            to_address TEXT,
            usdc_delta REAL NOT NULL DEFAULT 0,
            apx_delta REAL NOT NULL DEFAULT 0,
            apy_delta REAL NOT NULL DEFAULT 0,
            other_token_flows_json TEXT NOT NULL DEFAULT '{}',
            eth_gas_eth REAL NOT NULL DEFAULT 0,
            eth_price_usd REAL,
            gas_usd REAL,
            ccip_flagged INTEGER NOT NULL DEFAULT 0,
            automated_source TEXT,
            tx_status INTEGER NOT NULL DEFAULT 1,
            lp_position_key TEXT,
            PRIMARY KEY (wallet_hash, tx_hash)
          );
          CREATE INDEX IF NOT EXISTS idx_ext_onchain_ts ON onchain_txs(ts_ms DESC);
          CREATE INDEX IF NOT EXISTS idx_ext_onchain_protocol_ts ON onchain_txs(protocol, ts_ms DESC);

          CREATE TABLE IF NOT EXISTS wallet_lp_nfts (
            wallet_hash TEXT NOT NULL,
            nft_key TEXT NOT NULL,
            protocol TEXT NOT NULL,
            first_block INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (wallet_hash, nft_key)
          );
        `);
        db.exec(`PRAGMA user_version = ${EXTERNAL_ARB_SCHEMA_VERSION};`);
      } else {
        // 兼容开发期早期 v1 隔离库的幂等增量列补齐
        const cursorCols = new Set(
          (db.prepare('PRAGMA table_info(sync_cursors)').all() as Array<{ name?: string }>).map(c => String(c.name ?? '')),
        );
        if (!cursorCols.has('covered_from_ms')) {
          db.exec('ALTER TABLE sync_cursors ADD COLUMN covered_from_ms INTEGER NOT NULL DEFAULT 0;');
        }
        const onchainCols = new Set(
          (db.prepare('PRAGMA table_info(onchain_txs)').all() as Array<{ name?: string }>).map(c => String(c.name ?? '')),
        );
        if (!onchainCols.has('lp_position_key')) {
          db.exec('ALTER TABLE onchain_txs ADD COLUMN lp_position_key TEXT;');
        }
        db.exec(`
          CREATE TABLE IF NOT EXISTS wallet_lp_nfts (
            wallet_hash TEXT NOT NULL,
            nft_key TEXT NOT NULL,
            protocol TEXT NOT NULL,
            first_block INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (wallet_hash, nft_key)
          );
        `);
      }
      db.exec(`CREATE TABLE IF NOT EXISTS history_resume (
        stream_key TEXT PRIMARY KEY REFERENCES sync_cursors(stream_key) ON DELETE CASCADE,
        from_ms INTEGER NOT NULL, until_ms INTEGER NOT NULL, frontier INTEGER NOT NULL, page TEXT NOT NULL,
        boundary_keys TEXT NOT NULL
      )`);
      // v1 仅追加列。旧程序仍可按原列写入，但不能凭旧游标复用未按新规范核验的 STRC 流水。
      for (const [table, columns] of [
        ['sync_cursors', ['strc_checked_from_ms INTEGER', 'strc_checked_until_ms INTEGER', 'wallet_first_ms INTEGER']],
        ['venue_fills', ['position_side TEXT', 'strc_verified INTEGER']],
        ['venue_funding', ['strc_verified INTEGER']],
      ] as const) {
        const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
        for (const column of columns) {
          if (!existing.has(column.split(' ')[0])) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
        }
      }
      // 旧版按时段截取的交易不能证明钱包起点。新流水和旧缓存隔离，随观察来源一起删除。
      db.exec(`CREATE TABLE IF NOT EXISTS wallet_events_v2 (
        stream_key TEXT NOT NULL REFERENCES sync_cursors(stream_key) ON DELETE CASCADE,
        block_number INTEGER NOT NULL, tx_hash TEXT NOT NULL, ts_ms INTEGER NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(stream_key, tx_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_ext_wallet_range ON wallet_events_v2(stream_key, block_number);`);
      // 完整的同账户 STRC 空仓样本才有记录，旧库不得凭覆盖时间补造。
      db.exec(`CREATE TABLE IF NOT EXISTS binance_strc_zero_anchors (
        credential_rev TEXT NOT NULL, account_ref TEXT NOT NULL,
        started_at INTEGER NOT NULL CHECK(started_at > 0),
        completed_at INTEGER NOT NULL CHECK(completed_at >= started_at),
        PRIMARY KEY(credential_rev, account_ref, completed_at)
      ) WITHOUT ROWID`);
      db.exec(`CREATE TABLE IF NOT EXISTS binance_strc_invalidation (
        id INTEGER PRIMARY KEY CHECK(id=1), invalidated_at INTEGER NOT NULL CHECK(invalidated_at>0)
      )`);
      db.exec(`
        CREATE TABLE IF NOT EXISTS hl_wallet_calibrations (
          wallet_hash TEXT PRIMARY KEY,
          account_ref TEXT NOT NULL,
          completeness TEXT NOT NULL,
          incomplete_reason TEXT,
          subaccount_count INTEGER NOT NULL DEFAULT 0,
          merged_account_count INTEGER NOT NULL DEFAULT 0,
          failed_subaccount_count INTEGER NOT NULL DEFAULT 0,
          combined_all_time_pnl_usd REAL,
          perp_all_time_pnl_usd REAL,
          calibrated_net_pnl_usd REAL,
          mtm_illusion_delta_usd REAL,
          spot_perp_illusion INTEGER NOT NULL DEFAULT 0,
          matched_spot_perp_json TEXT NOT NULL DEFAULT '[]',
          equity_usd REAL,
          spot_stable_usd REAL NOT NULL DEFAULT 0,
          spot_non_stable_usd REAL NOT NULL DEFAULT 0,
          main_perp_equity_usd REAL NOT NULL DEFAULT 0,
          hip3_equity_usd REAL NOT NULL DEFAULT 0,
          live_long_usd REAL NOT NULL DEFAULT 0,
          live_short_usd REAL NOT NULL DEFAULT 0,
          live_gross_position_usd REAL NOT NULL DEFAULT 0,
          open_order_count INTEGER NOT NULL DEFAULT 0,
          resting_open_orders_usd REAL NOT NULL DEFAULT 0,
          resting_order_multiple REAL,
          potential_leverage REAL,
          martingale_risk TEXT NOT NULL DEFAULT 'none',
          observed_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS lighter_wallet_calibrations (
          wallet_hash TEXT PRIMARY KEY,
          account_ref TEXT NOT NULL,
          completeness TEXT NOT NULL,
          incomplete_reason TEXT,
          main_account_count INTEGER NOT NULL DEFAULT 0,
          subaccount_count INTEGER NOT NULL DEFAULT 0,
          public_pool_count INTEGER NOT NULL DEFAULT 0,
          excluded_zero_address_count INTEGER NOT NULL DEFAULT 0,
          failed_pnl_account_count INTEGER NOT NULL DEFAULT 0,
          total_equity_usd REAL,
          public_pool_tvl_usd REAL NOT NULL DEFAULT 0,
          live_long_usd REAL NOT NULL DEFAULT 0,
          live_short_usd REAL NOT NULL DEFAULT 0,
          live_gross_position_usd REAL NOT NULL DEFAULT 0,
          main_trade_pnl_usd REAL,
          subaccount_trade_pnl_usd REAL,
          merged_trade_pnl_usd REAL,
          merged_staking_pnl_usd REAL,
          restored_public_pool_net_pnl_usd REAL,
          raw_public_pool_end_tvl_usd REAL,
          subaccount_loss_concealment INTEGER NOT NULL DEFAULT 0,
          observed_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS variational_pools (
          wallet_hash TEXT NOT NULL,
          pool_address TEXT NOT NULL,
          trader_ref TEXT NOT NULL,
          created_block INTEGER NOT NULL DEFAULT 0,
          created_tx_hash TEXT,
          flow_cursor_block INTEGER NOT NULL DEFAULT 0,
          flow_truncated INTEGER NOT NULL DEFAULT 0,
          completeness TEXT NOT NULL DEFAULT 'complete',
          incomplete_reason TEXT,
          observed_at INTEGER NOT NULL,
          PRIMARY KEY (wallet_hash, pool_address)
        );

        CREATE TABLE IF NOT EXISTS variational_pool_flows (
          wallet_hash TEXT NOT NULL,
          pool_address TEXT NOT NULL,
          flow_key TEXT NOT NULL,
          tx_hash TEXT NOT NULL,
          block_number INTEGER NOT NULL,
          direction TEXT NOT NULL,
          counterparty TEXT NOT NULL,
          amount_usdc REAL NOT NULL DEFAULT 0,
          amount_raw TEXT NOT NULL DEFAULT '0',
          PRIMARY KEY (wallet_hash, pool_address, flow_key)
        );
      `);
      this.db = db;
    } catch (error) {
      try { db.close(); } catch { /* ignore */ }
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close(); } catch { /* ignore */ }
  }

  listWatchWalletsInternal(): WatchWalletRecord[] {
    const rows = this.db.prepare(
      'SELECT id, address, label, scopes_json, enabled, created_at, updated_at FROM watch_addresses ORDER BY created_at ASC, id ASC',
    ).all() as Array<Record<string, unknown>>;
    return rows.map(row => ({
      id: String(row.id),
      address: String(row.address),
      label: String(row.label),
      scopes: parseScopesJson(row.scopes_json),
      enabled: Number(row.enabled) !== 0,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }));
  }

  listWatchWallets(): WatchWalletView[] {
    return this.listWatchWalletsInternal().map(toWatchWalletView);
  }

  addWatchWallet(input: {
    address: string;
    label: string;
    scopes: ExternalArbScope[];
    nowMs: number;
  }): WatchWalletView {
    const normalized = normalizeEvmAddress(input.address);
    if (!normalized) throw new Error('invalid_address');
    const existing = this.listWatchWalletsInternal();
    if (existing.length >= EXTERNAL_ARB_MAX_WATCH_WALLETS) {
      throw new Error('wallet_limit_reached');
    }
    if (existing.some(w => w.address === normalized)) {
      throw new Error('wallet_duplicate');
    }
    const id = randomUUID();
    const label = sanitizeNote(input.label, 40) || maskEvmAddress(normalized);
    const scopes = [...new Set(input.scopes.filter(isExternalArbScope))];
    const finalScopes: ExternalArbScope[] = scopes.length > 0 ? scopes : ['evm', 'hyperliquid', 'lighter'];
    this.db.prepare(
      'INSERT INTO watch_addresses(id, address, label, scopes_json, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(id, normalized, label, JSON.stringify(finalScopes), input.nowMs, input.nowMs);
    return toWatchWalletView({
      id,
      address: normalized,
      label,
      scopes: finalScopes,
      enabled: true,
      createdAt: input.nowMs,
      updatedAt: input.nowMs,
    });
  }

  updateWatchWallet(input: {
    id: string;
    label?: string;
    scopes?: ExternalArbScope[];
    enabled?: boolean;
    nowMs: number;
  }): WatchWalletView | null {
    const current = this.db.prepare(
      'SELECT id, address, label, scopes_json, enabled, created_at, updated_at FROM watch_addresses WHERE id = ?',
    ).get(input.id) as Record<string, unknown> | undefined;
    if (!current) return null;
    const nextLabel = input.label !== undefined
      ? (sanitizeNote(input.label, 40) || maskEvmAddress(String(current.address)))
      : String(current.label);
    const nextScopes = input.scopes !== undefined
      ? [...new Set(input.scopes.filter(isExternalArbScope))]
      : parseScopesJson(current.scopes_json);
    const finalScopes: ExternalArbScope[] = nextScopes.length > 0 ? nextScopes : parseScopesJson(current.scopes_json);
    const nextEnabled = input.enabled !== undefined ? input.enabled : Number(current.enabled) !== 0;

    this.db.prepare(
      'UPDATE watch_addresses SET label = ?, scopes_json = ?, enabled = ?, updated_at = ? WHERE id = ?',
    ).run(nextLabel, JSON.stringify(finalScopes), nextEnabled ? 1 : 0, input.nowMs, input.id);

    return toWatchWalletView({
      id: String(current.id),
      address: String(current.address),
      label: nextLabel,
      scopes: finalScopes,
      enabled: nextEnabled,
      createdAt: Number(current.created_at),
      updatedAt: input.nowMs,
    });
  }

  getWatchWalletById(id: string): WatchWalletRecord | null {
    const row = this.db.prepare(
      'SELECT id, address, label, scopes_json, enabled, created_at, updated_at FROM watch_addresses WHERE id = ?',
    ).get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      address: String(row.address),
      label: String(row.label),
      scopes: parseScopesJson(row.scopes_json),
      enabled: Number(row.enabled) !== 0,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  deleteWatchWallet(
    id: string,
    activeDiscoveredScopeHashes: {
      evm: ReadonlySet<string>;
      hyperliquid: ReadonlySet<string>;
      lighter: ReadonlySet<string>;
    } = { evm: new Set(), hyperliquid: new Set(), lighter: new Set() },
  ): boolean {
    const row = this.db.prepare('SELECT id, address FROM watch_addresses WHERE id = ?').get(id) as { id?: string; address?: string } | undefined;
    if (!row?.address) return false;
    const wHash = addressHash(String(row.address));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM watch_addresses WHERE id = ?').run(id);
      if (!activeDiscoveredScopeHashes.evm.has(wHash)) {
        this.db.prepare("DELETE FROM sync_cursors WHERE wallet_hash = ? AND venue IN ('ethereum', 'bsc', 'variational')").run(wHash);
        this.db.prepare('DELETE FROM onchain_txs WHERE wallet_hash = ?').run(wHash);
        this.db.prepare('DELETE FROM wallet_lp_nfts WHERE wallet_hash = ?').run(wHash);
        this.db.prepare('DELETE FROM variational_pools WHERE wallet_hash = ?').run(wHash);
        this.db.prepare('DELETE FROM variational_pool_flows WHERE wallet_hash = ?').run(wHash);
      }
      if (!activeDiscoveredScopeHashes.hyperliquid.has(wHash)) {
        this.db.prepare("DELETE FROM sync_cursors WHERE wallet_hash = ? AND venue = 'hyperliquid'").run(wHash);
        this.db.prepare("DELETE FROM venue_fills WHERE wallet_hash = ? AND venue = 'hyperliquid'").run(wHash);
        this.db.prepare("DELETE FROM venue_funding WHERE wallet_hash = ? AND venue = 'hyperliquid'").run(wHash);
        this.db.prepare("DELETE FROM venue_account_snapshots WHERE wallet_hash = ? AND venue = 'hyperliquid'").run(wHash);
        this.db.prepare('DELETE FROM hl_wallet_calibrations WHERE wallet_hash = ?').run(wHash);
      }
      if (!activeDiscoveredScopeHashes.lighter.has(wHash)) {
        this.db.prepare("DELETE FROM sync_cursors WHERE wallet_hash = ? AND venue IN ('lighter', 'rh-lighter')").run(wHash);
        this.db.prepare("DELETE FROM venue_fills WHERE wallet_hash = ? AND venue = 'rh-lighter'").run(wHash);
        this.db.prepare("DELETE FROM venue_funding WHERE wallet_hash = ? AND venue = 'rh-lighter'").run(wHash);
        this.db.prepare("DELETE FROM venue_account_snapshots WHERE wallet_hash = ? AND venue IN ('lighter', 'rh-lighter')").run(wHash);
        this.db.prepare('DELETE FROM lighter_wallet_calibrations WHERE wallet_hash = ?').run(wHash);
      }
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  getCursor(streamKey: string): SyncCursorRecord | null {
    const row = this.db.prepare('SELECT * FROM sync_cursors WHERE stream_key = ?').get(streamKey) as Record<string, unknown> | undefined;
    return row ? this.mapCursor(row) : null;
  }

  listCursors(): SyncCursorRecord[] {
    const rows = this.db.prepare('SELECT * FROM sync_cursors ORDER BY venue ASC, stream_key ASC').all() as Array<Record<string, unknown>>;
    return rows.map(r => this.mapCursor(r));
  }

  historyResume(key: string): HistoryResume | undefined {
    const row = this.db.prepare(`SELECT from_ms AS fromMs, until_ms AS untilMs, frontier, page, boundary_keys
      FROM history_resume WHERE stream_key = ?`).get(key) as (HistoryResume & { boundary_keys: string }) | undefined;
    if (!row) return undefined;
    const { boundary_keys, ...resume } = row;
    return { ...resume, boundaryKeys: JSON.parse(boundary_keys) };
  }

  saveHistoryResume(key: string, resume: HistoryResume | null): void {
    if (!resume) {
      this.db.prepare('DELETE FROM history_resume WHERE stream_key = ?').run(key);
      return;
    }
    this.db.prepare(`INSERT OR REPLACE INTO history_resume(stream_key, from_ms, until_ms, frontier, page, boundary_keys)
      VALUES (?, ?, ?, ?, ?, ?)`).run(key, resume.fromMs, resume.untilMs, resume.frontier, resume.page,
      JSON.stringify(resume.boundaryKeys ?? []));
  }

  private mapCursor(row: Record<string, unknown>): SyncCursorRecord {
    const strc = /^bn:(um|pm-um):(trades|funding):STRCUSDT$/.test(String(row.stream_key));
    const verified = strc && Number(row.covered_from_ms) > 0 && Number(row.cursor_ms) >= Number(row.covered_from_ms)
      && row.strc_checked_from_ms === row.covered_from_ms && row.strc_checked_until_ms === row.cursor_ms;
    const legacy = strc && !verified && row.status === 'ok';
    return {
      streamKey: String(row.stream_key),
      strategy: String(row.strategy) as ExternalArbStrategy | 'shared',
      venue: String(row.venue),
      accountRef: String(row.account_ref),
      walletHash: row.wallet_hash === null || row.wallet_hash === undefined ? null : String(row.wallet_hash),
      cursorMs: legacy ? 0 : Number(row.cursor_ms ?? 0),
      coveredFromMs: legacy ? 0 : Number(row.covered_from_ms ?? 0),
      ...(strc ? { strcVerified: verified } : {}),
      ...(row.wallet_first_ms != null ? { walletFirstMs: Number(row.wallet_first_ms) } : {}),
      cursorBlock: Number(row.cursor_block ?? 0),
      lastAttemptAt: Number(row.last_attempt_at ?? 0),
      lastSuccessAt: legacy || row.last_success_at === null || row.last_success_at === undefined ? null : Number(row.last_success_at),
      cooldownUntil: Number(row.cooldown_until ?? 0),
      status: legacy ? 'partial' : String(row.status ?? 'idle') as SyncStreamStatus,
      truncated: Number(row.truncated ?? 0) !== 0,
      recordCount: Number(row.record_count ?? 0),
      errorSummary: legacy ? 'STRC 历史流水待重新核验' : row.error_summary === null || row.error_summary === undefined ? null : String(row.error_summary),
      credentialRev: row.credential_rev === null || row.credential_rev === undefined ? null : String(row.credential_rev),
    };
  }

  upsertCursor(cursor: SyncCursorRecord): void {
    this.db.prepare(`
      INSERT INTO sync_cursors(
        stream_key, strategy, venue, account_ref, wallet_hash, cursor_ms, covered_from_ms, cursor_block,
        last_attempt_at, last_success_at, cooldown_until, status, truncated, record_count,
        error_summary, credential_rev, strc_checked_from_ms, strc_checked_until_ms, wallet_first_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(stream_key) DO UPDATE SET
        strategy = excluded.strategy,
        venue = excluded.venue,
        account_ref = excluded.account_ref,
        wallet_hash = excluded.wallet_hash,
        cursor_ms = excluded.cursor_ms,
        covered_from_ms = excluded.covered_from_ms,
        cursor_block = excluded.cursor_block,
        last_attempt_at = excluded.last_attempt_at,
        last_success_at = excluded.last_success_at,
        cooldown_until = excluded.cooldown_until,
        status = excluded.status,
        truncated = excluded.truncated,
        record_count = excluded.record_count,
        error_summary = excluded.error_summary,
        credential_rev = excluded.credential_rev,
        strc_checked_from_ms = excluded.strc_checked_from_ms,
        strc_checked_until_ms = excluded.strc_checked_until_ms,
        wallet_first_ms = excluded.wallet_first_ms
    `).run(
      cursor.streamKey,
      cursor.strategy,
      cursor.venue,
      cursor.accountRef,
      cursor.walletHash,
      cursor.cursorMs,
      cursor.coveredFromMs ?? 0,
      cursor.cursorBlock,
      cursor.lastAttemptAt,
      cursor.lastSuccessAt,
      cursor.cooldownUntil,
      cursor.status,
      cursor.truncated ? 1 : 0,
      cursor.recordCount,
      cursor.errorSummary ? sanitizeNote(cursor.errorSummary, 160) : null,
      cursor.credentialRev ?? null,
      cursor.strcVerified ? cursor.coveredFromMs ?? null : null,
      cursor.strcVerified ? cursor.cursorMs : null,
      cursor.walletFirstMs ?? null,
    );
  }

  upsertVenueFills(rows: readonly VenueFillRow[]): number {
    if (rows.length === 0) return 0;
    const stmt = this.db.prepare(`
      INSERT INTO venue_fills(
        fill_key, strategy, venue, account_ref, wallet_hash, symbol, side, qty, price,
        realized_pnl_usd, fee_usd, fee_asset, order_id, tx_hash, source_kind, ts_ms, credential_rev, position_side, strc_verified
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(fill_key) DO UPDATE SET
        realized_pnl_usd = COALESCE(excluded.realized_pnl_usd, venue_fills.realized_pnl_usd),
        fee_usd = COALESCE(excluded.fee_usd, venue_fills.fee_usd),
        fee_asset = COALESCE(excluded.fee_asset, venue_fills.fee_asset),
        order_id = CASE WHEN excluded.venue = 'binance' AND excluded.symbol = 'STRCUSDT' THEN excluded.order_id
          ELSE COALESCE(excluded.order_id, venue_fills.order_id) END,
        position_side = excluded.position_side,
        strc_verified = excluded.strc_verified,
        tx_hash = COALESCE(excluded.tx_hash, venue_fills.tx_hash),
        source_kind = CASE
          WHEN venue_fills.source_kind = excluded.source_kind THEN venue_fills.source_kind
          ELSE 'both'
        END,
        credential_rev = COALESCE(excluded.credential_rev, venue_fills.credential_rev)
      WHERE (excluded.strc_verified IS NOT 1 OR (
        venue_fills.strategy = excluded.strategy AND venue_fills.venue = excluded.venue
        AND venue_fills.account_ref = excluded.account_ref AND venue_fills.credential_rev = excluded.credential_rev
        AND venue_fills.symbol = excluded.symbol AND venue_fills.side = excluded.side AND venue_fills.ts_ms = excluded.ts_ms
        AND venue_fills.qty = excluded.qty AND venue_fills.price = excluded.price
        AND (venue_fills.position_side IS NULL OR venue_fills.position_side = excluded.position_side)
        AND (venue_fills.order_id IS NULL OR venue_fills.order_id = excluded.order_id)
        AND (venue_fills.realized_pnl_usd IS NULL OR venue_fills.realized_pnl_usd = excluded.realized_pnl_usd)
        AND (venue_fills.fee_usd IS NULL OR venue_fills.fee_usd = excluded.fee_usd)
        AND (venue_fills.fee_asset IS NULL OR venue_fills.fee_asset = excluded.fee_asset)
      )) AND (excluded.venue != 'rh-lighter' OR (
        venue_fills.venue = excluded.venue AND venue_fills.wallet_hash = excluded.wallet_hash
        AND venue_fills.symbol = excluded.symbol AND venue_fills.side = excluded.side
        AND venue_fills.qty = excluded.qty AND venue_fills.price = excluded.price AND venue_fills.ts_ms = excluded.ts_ms
        AND (venue_fills.realized_pnl_usd IS NULL OR excluded.realized_pnl_usd IS NULL OR venue_fills.realized_pnl_usd = excluded.realized_pnl_usd)
        AND (venue_fills.fee_usd IS NULL OR excluded.fee_usd IS NULL OR venue_fills.fee_usd = excluded.fee_usd)
      ))
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of rows) {
        const result = stmt.run(
          r.fillKey,
          r.strategy,
          r.venue,
          r.accountRef,
          r.walletHash,
          r.symbol,
          r.side,
          r.qty,
          r.price,
          r.realizedPnlUsd,
          r.feeUsd,
          r.feeAsset,
          r.orderId,
          r.txHash,
          r.sourceKind,
          r.tsMs,
          r.credentialRev,
          r.positionSide ?? null,
          r.strcVerified ? 1 : null,
        );
        if (!result.changes) throw new Error(r.strcVerified ? 'Binance STRC 同号成交与原记录冲突，待核' : 'rh_fill_conflict');
      }
      this.db.exec('COMMIT');
      return rows.length;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  upsertVenueFunding(rows: readonly VenueFundingRow[]): number {
    if (rows.length === 0) return 0;
    const stmt = this.db.prepare(`
      INSERT INTO venue_funding(
        funding_key, strategy, venue, account_ref, wallet_hash, symbol, amount_usd, asset, ts_ms, credential_rev, strc_verified
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(funding_key) DO UPDATE SET
        amount_usd = COALESCE(excluded.amount_usd, venue_funding.amount_usd),
        strc_verified = excluded.strc_verified,
        credential_rev = COALESCE(excluded.credential_rev, venue_funding.credential_rev)
      WHERE (excluded.strc_verified IS NOT 1 OR (
        venue_funding.strategy = excluded.strategy AND venue_funding.venue = excluded.venue
        AND venue_funding.account_ref = excluded.account_ref AND venue_funding.credential_rev = excluded.credential_rev
        AND venue_funding.symbol = excluded.symbol AND venue_funding.ts_ms = excluded.ts_ms
        AND venue_funding.asset = excluded.asset AND venue_funding.amount_usd = excluded.amount_usd
      )) AND (excluded.venue != 'rh-lighter' OR (
        venue_funding.venue = excluded.venue AND venue_funding.wallet_hash = excluded.wallet_hash
        AND venue_funding.symbol = excluded.symbol AND venue_funding.ts_ms = excluded.ts_ms
        AND venue_funding.amount_usd IS excluded.amount_usd
      ))
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of rows) {
        const result = stmt.run(
          r.fundingKey,
          r.strategy,
          r.venue,
          r.accountRef,
          r.walletHash,
          r.symbol,
          r.amountUsd,
          r.asset,
          r.tsMs,
          r.credentialRev,
          r.strcVerified ? 1 : null,
        );
        if (!result.changes) throw new Error(r.strcVerified ? 'Binance STRC 同号资金费与原记录冲突，待核' : 'rh_funding_conflict');
      }
      this.db.exec('COMMIT');
      return rows.length;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  upsertAccountSnapshots(rows: readonly VenueAccountSnapshotRow[]): number {
    if (rows.length === 0) return 0;
    const stmt = this.db.prepare(`
      INSERT INTO venue_account_snapshots(
        snapshot_key, strategy, venue, account_ref, wallet_hash, symbol,
        position_qty, realized_pnl_usd, unrealized_pnl_usd, note, observed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(snapshot_key) DO UPDATE SET
        strategy = excluded.strategy,
        position_qty = excluded.position_qty,
        realized_pnl_usd = excluded.realized_pnl_usd,
        unrealized_pnl_usd = excluded.unrealized_pnl_usd,
        note = excluded.note,
        observed_at = excluded.observed_at
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of rows) {
        stmt.run(
          r.snapshotKey,
          r.strategy,
          r.venue,
          r.accountRef,
          r.walletHash,
          r.symbol,
          r.positionQty,
          r.realizedPnlUsd,
          r.unrealizedPnlUsd,
          r.note ? sanitizeNote(r.note, 180) : null,
          r.observedAt,
        );
      }
      this.db.exec('COMMIT');
      return rows.length;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  replaceVenueSnapshots(
    venue: 'hyperliquid' | 'lighter' | 'rh-lighter',
    walletHash: string,
    rows: readonly VenueAccountSnapshotRow[],
  ): number {
    const stmt = this.db.prepare(`
      INSERT INTO venue_account_snapshots(
        snapshot_key, strategy, venue, account_ref, wallet_hash, symbol,
        position_qty, realized_pnl_usd, unrealized_pnl_usd, note, observed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(snapshot_key) DO UPDATE SET
        strategy = excluded.strategy,
        position_qty = excluded.position_qty,
        realized_pnl_usd = excluded.realized_pnl_usd,
        unrealized_pnl_usd = excluded.unrealized_pnl_usd,
        note = excluded.note,
        observed_at = excluded.observed_at
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM venue_account_snapshots WHERE venue = ? AND wallet_hash = ?').run(venue, walletHash);
      for (const r of rows) {
        stmt.run(
          r.snapshotKey,
          r.strategy,
          r.venue,
          r.accountRef,
          r.walletHash,
          r.symbol,
          r.positionQty,
          r.realizedPnlUsd,
          r.unrealizedPnlUsd,
          r.note ? sanitizeNote(r.note, 180) : null,
          r.observedAt,
        );
      }
      this.db.exec('COMMIT');
      return rows.length;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  // 仅替换三类流水和必要回执均已读完的区块。游标和行同事务发布，回滚不损坏旧窗口。
  saveWalletPage(cursor: SyncCursorRecord, from: number, rows: readonly OnchainTxRow[], boundary?: string[]): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const key = cursor.streamKey;
      const incoming = new Map(rows.map(r => [r.txHash, r]));
      const previous = this.db.prepare('SELECT payload FROM wallet_events_v2 WHERE stream_key = ? AND block_number >= ?');
      for (const item of previous.iterate(key, from)) {
        const old = JSON.parse(String(item.payload)) as OnchainTxRow;
        const fresh = incoming.get(old.txHash);
        if (!fresh || old.blockNumber !== fresh.blockNumber || old.tsMs !== fresh.tsMs
          || old.txStatus !== fresh.txStatus || old.usdcDelta !== fresh.usdcDelta
          || old.txIndex !== undefined && old.txIndex !== fresh.txIndex
          || old.toAddress !== null && old.toAddress !== fresh.toAddress
          || old.methodId !== null && old.methodId.toLowerCase() !== fresh.methodId?.toLowerCase()
          || old.ethGasEth > 0 && old.ethGasEth !== fresh.ethGasEth
          || old.lpVerified && !fresh.lpVerified
          || old.chain === 'ethereum' && (old.action !== fresh.action || old.protocol !== fresh.protocol
            || old.ccipFlagged !== fresh.ccipFlagged)
          || old.apxDelta !== fresh.apxDelta || old.apyDelta !== fresh.apyDelta
          || old.lpPositionKey !== fresh.lpPositionKey || old.lpLiquidityDelta !== fresh.lpLiquidityDelta
          || JSON.stringify(old.debtEvents) !== JSON.stringify(fresh.debtEvents)
          || (old.bridge && JSON.stringify(old.bridge) !== JSON.stringify(fresh.bridge))
          || old.otherTokenFlowsJson !== fresh.otherTokenFlowsJson) throw new Error('历史重读缺少既有证据或发生冲突');
        fresh.automatedSource ??= old.automatedSource;
        if (fresh.gasUsd == null && old.gasUsd != null) {
          fresh.gasUsd = old.gasUsd;
          fresh.ethPriceUsd = old.ethPriceUsd;
        }
      }
      this.upsertCursor(cursor);
      if (!cursor.truncated) this.saveHistoryResume(key, null);
      else if (boundary) this.saveHistoryResume(key, {
        fromMs: 0, untilMs: 0, frontier: cursor.cursorBlock + 1, page: 'wallet', boundaryKeys: boundary,
      });
      this.db.prepare('DELETE FROM wallet_events_v2 WHERE stream_key = ? AND block_number >= ?').run(key, from);
      const insert = this.db.prepare('INSERT INTO wallet_events_v2 VALUES (?, ?, ?, ?, ?)');
      for (const row of rows) {
        if (row.walletHash !== cursor.walletHash || row.blockNumber < from || row.blockNumber > cursor.cursorBlock) {
          throw new Error('钱包流水超出已核对区块');
        }
        insert.run(key, row.blockNumber, row.txHash, row.tsMs, JSON.stringify(row));
      }
      this.db.prepare(`UPDATE sync_cursors SET record_count = (
        SELECT COUNT(*) FROM wallet_events_v2 WHERE stream_key = ?) WHERE stream_key = ?`).run(key, key);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  hasLegacyAfter(hash: string, head: number) {
    return Boolean(this.db.prepare('SELECT 1 FROM onchain_txs WHERE wallet_hash = ? AND block_number > ? LIMIT 1').get(hash, head));
  }

  walletEvents(key: string, until = Number.MAX_SAFE_INTEGER): OnchainTxRow[] {
    return this.db.prepare(`SELECT payload FROM wallet_events_v2 WHERE stream_key = ? AND ts_ms <= ?
      ORDER BY block_number`).all(key, until).map(r => JSON.parse(String(r.payload)) as OnchainTxRow);
  }

  upsertOnchainTxs(rows: readonly OnchainTxRow[]): number {
    if (rows.length === 0) return 0;
    const stmt = this.db.prepare(`
      INSERT INTO onchain_txs(
        wallet_hash, tx_hash, wallet_ref, block_number, ts_ms, protocol, action,
        method_id, to_address, usdc_delta, apx_delta, apy_delta, other_token_flows_json,
        eth_gas_eth, eth_price_usd, gas_usd, ccip_flagged, automated_source, tx_status, lp_position_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(wallet_hash, tx_hash) DO UPDATE SET
        protocol = excluded.protocol,
        action = excluded.action,
        method_id = COALESCE(excluded.method_id, onchain_txs.method_id),
        to_address = COALESCE(excluded.to_address, onchain_txs.to_address),
        usdc_delta = excluded.usdc_delta,
        apx_delta = excluded.apx_delta,
        apy_delta = excluded.apy_delta,
        other_token_flows_json = excluded.other_token_flows_json,
        eth_gas_eth = excluded.eth_gas_eth,
        eth_price_usd = COALESCE(excluded.eth_price_usd, onchain_txs.eth_price_usd),
        gas_usd = COALESCE(excluded.gas_usd, onchain_txs.gas_usd),
        ccip_flagged = excluded.ccip_flagged,
        automated_source = COALESCE(excluded.automated_source, onchain_txs.automated_source),
        tx_status = excluded.tx_status,
        lp_position_key = COALESCE(excluded.lp_position_key, onchain_txs.lp_position_key)
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of rows) {
        stmt.run(
          r.walletHash,
          r.txHash,
          r.walletRef,
          r.blockNumber,
          r.tsMs,
          r.protocol,
          r.action,
          r.methodId,
          r.toAddress,
          r.usdcDelta,
          r.apxDelta,
          r.apyDelta,
          r.otherTokenFlowsJson,
          r.ethGasEth,
          r.ethPriceUsd,
          r.gasUsd,
          r.ccipFlagged ? 1 : 0,
          r.automatedSource,
          r.txStatus,
          r.lpPositionKey ?? null,
        );
      }
      this.db.exec('COMMIT');
      return rows.length;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  upsertWalletLpNfts(
    walletHash: string,
    entries: ReadonlyArray<{ nftKey: string; protocol: string; blockNumber: number }>,
  ): void {
    if (entries.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO wallet_lp_nfts(wallet_hash, nft_key, protocol, first_block)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(wallet_hash, nft_key) DO UPDATE SET
        protocol = excluded.protocol,
        first_block = CASE
          WHEN wallet_lp_nfts.first_block > 0 AND wallet_lp_nfts.first_block < excluded.first_block THEN wallet_lp_nfts.first_block
          ELSE excluded.first_block
        END
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const e of entries) {
        stmt.run(walletHash, e.nftKey, e.protocol, e.blockNumber);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  listWalletLpNftKeys(walletHash: string): Set<string> {
    const rows = this.db.prepare(
      'SELECT nft_key FROM wallet_lp_nfts WHERE wallet_hash = ?',
    ).all(walletHash) as Array<{ nft_key?: string }>;
    return new Set(rows.map(r => String(r.nft_key ?? '')).filter(Boolean));
  }

  hasOnchainHistory(walletHash: string): boolean {
    const row = this.db.prepare(
      'SELECT EXISTS(SELECT 1 FROM onchain_txs WHERE wallet_hash = ? LIMIT 1) AS has_any',
    ).get(walletHash) as { has_any?: number } | undefined;
    return Number(row?.has_any ?? 0) !== 0;
  }

  // 独立库收到资产拒权通知就作废该时点之前的全部 STRC 证明，不保存账户或权限信息。
  invalidateStrc(at: number): void {
    this.db.prepare(`INSERT INTO binance_strc_invalidation VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET invalidated_at = MAX(invalidated_at, excluded.invalidated_at)`).run(at);
  }

  saveStrcZeroAnchor(sample: BinanceStrcZeroSnapshot): void {
    this.db.prepare(`INSERT OR IGNORE INTO binance_strc_zero_anchors
      (credential_rev, account_ref, started_at, completed_at) VALUES (?, ?, ?, ?)`)
      .run(sample.revision, `asset:binance(${sample.scope})`, sample.startedAt, sample.completedAt);
  }

  /** L209：Binance 凭据被权限拒绝后，立即清理该修订的历史成交、资金费及游标，避免失效缓存残留。 */
  purgeBinanceByCredentialRev(rev: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM binance_strc_zero_anchors WHERE credential_rev = ?').run(rev);
      this.db.prepare("DELETE FROM venue_fills WHERE venue = 'binance' AND (credential_rev = ? OR credential_rev IS NULL)").run(rev);
      this.db.prepare("DELETE FROM venue_funding WHERE venue = 'binance' AND (credential_rev = ? OR credential_rev IS NULL)").run(rev);
      this.db.prepare("DELETE FROM sync_cursors WHERE venue = 'binance' AND stream_key != 'bn:permissions:asset' AND (credential_rev = ? OR credential_rev IS NULL)").run(rev);
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  /** L209：Binance 凭据轮换或解绑时，清理其他/旧修订的成交、资金费与游标，防止跨账号串账。 */
  purgeBinanceOtherCredentialRevs(activeRev: string | null): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM binance_strc_zero_anchors WHERE credential_rev IS NOT ?').run(activeRev);
      if (activeRev === null) {
        this.db.prepare("DELETE FROM venue_fills WHERE venue = 'binance'").run();
        this.db.prepare("DELETE FROM venue_funding WHERE venue = 'binance'").run();
        this.db.prepare("DELETE FROM sync_cursors WHERE venue = 'binance'").run();
      } else {
        this.db.prepare("DELETE FROM venue_fills WHERE venue = 'binance' AND (credential_rev IS NULL OR credential_rev != ?)").run(activeRev);
        this.db.prepare("DELETE FROM venue_funding WHERE venue = 'binance' AND (credential_rev IS NULL OR credential_rev != ?)").run(activeRev);
        this.db.prepare("DELETE FROM sync_cursors WHERE venue = 'binance' AND (credential_rev IS NULL OR credential_rev != ?)").run(activeRev);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  queryVenueFills(strategy: ExternalArbStrategy, windowStartMs: number | null, windowEndMs: number, includePriorBinance = false): VenueFillRow[] {
    const sql = windowStartMs === null
      ? 'SELECT * FROM venue_fills WHERE strategy = ? AND ts_ms <= ? ORDER BY ts_ms ASC, fill_key ASC'
      : includePriorBinance
        ? "SELECT * FROM venue_fills WHERE strategy = ? AND (ts_ms >= ? OR venue = 'binance') AND ts_ms <= ? ORDER BY ts_ms ASC, fill_key ASC"
        : 'SELECT * FROM venue_fills WHERE strategy = ? AND ts_ms >= ? AND ts_ms <= ? ORDER BY ts_ms ASC, fill_key ASC';
    const rows = (windowStartMs === null
      ? this.db.prepare(sql).all(strategy, windowEndMs)
      : this.db.prepare(sql).all(strategy, windowStartMs, windowEndMs)) as Array<Record<string, unknown>>;
    return rows.map(r => ({
      fillKey: String(r.fill_key),
      strcVerified: r.strc_verified === 1,
      strategy: String(r.strategy) as ExternalArbStrategy,
      venue: String(r.venue) as VenueFillRow['venue'],
      accountRef: String(r.account_ref),
      walletHash: r.wallet_hash === null ? null : String(r.wallet_hash),
      symbol: String(r.symbol),
      side: String(r.side) === 'buy' ? 'buy' : 'sell',
      positionSide: r.position_side === 'LONG' || r.position_side === 'SHORT' || r.position_side === 'BOTH'
        ? r.position_side : null,
      qty: String(r.qty),
      price: String(r.price),
      realizedPnlUsd: r.realized_pnl_usd === null ? null : Number(r.realized_pnl_usd),
      feeUsd: r.fee_usd === null ? null : Number(r.fee_usd),
      feeAsset: r.fee_asset === null ? null : String(r.fee_asset),
      orderId: r.order_id === null ? null : String(r.order_id),
      txHash: r.tx_hash === null ? null : String(r.tx_hash),
      sourceKind: String(r.source_kind) as FillSourceKind,
      tsMs: Number(r.ts_ms),
      credentialRev: r.credential_rev === null ? null : String(r.credential_rev),
    }));
  }

  queryVenueFunding(strategy: ExternalArbStrategy, windowStartMs: number | null, windowEndMs: number): Array<VenueFundingRow & { zeroStartMs: number | null }> {
    // 资金费逐笔取之前最近的可靠零仓，任一成交落在采样闭区间内都不能确定先后。
    // 每次重算都核对，包括后续回补才发现的成交。按样本主键倒序查找，避免全量读取历次快照。
    const sql = `SELECT f.*, CASE WHEN f.venue = 'binance' AND f.symbol = 'STRCUSDT' THEN (
      SELECT a.started_at FROM binance_strc_zero_anchors a
      WHERE a.credential_rev = f.credential_rev AND a.account_ref = f.account_ref AND a.completed_at < f.ts_ms
        AND a.started_at > COALESCE((SELECT invalidated_at FROM binance_strc_invalidation WHERE id=1), 0)
        AND NOT EXISTS (
          SELECT 1 FROM venue_fills t WHERE t.strategy = f.strategy AND t.venue = f.venue
            AND t.credential_rev = f.credential_rev AND t.account_ref = f.account_ref AND t.symbol = f.symbol
            AND t.ts_ms BETWEEN a.started_at AND a.completed_at
        )
      ORDER BY a.completed_at DESC LIMIT 1
    ) END AS zero_start FROM venue_funding f
      WHERE f.strategy = ? ${windowStartMs === null ? '' : 'AND f.ts_ms >= ?'} AND f.ts_ms <= ?
      ORDER BY f.ts_ms ASC, f.funding_key ASC`;
    const rows = (windowStartMs === null
      ? this.db.prepare(sql).all(strategy, windowEndMs)
      : this.db.prepare(sql).all(strategy, windowStartMs, windowEndMs)) as Array<Record<string, unknown>>;
    return rows.map(r => ({
      fundingKey: String(r.funding_key),
      strcVerified: r.strc_verified === 1,
      zeroStartMs: r.zero_start === null ? null : Number(r.zero_start),
      strategy: String(r.strategy) as ExternalArbStrategy,
      venue: String(r.venue) as VenueFundingRow['venue'],
      accountRef: String(r.account_ref),
      walletHash: r.wallet_hash === null ? null : String(r.wallet_hash),
      symbol: String(r.symbol),
      amountUsd: r.amount_usd === null ? null : Number(r.amount_usd),
      asset: String(r.asset),
      tsMs: Number(r.ts_ms),
      credentialRev: r.credential_rev === null ? null : String(r.credential_rev),
    }));
  }

  queryAccountSnapshots(strategy?: ExternalArbStrategy): VenueAccountSnapshotRow[] {
    const sql = strategy
      ? "SELECT * FROM venue_account_snapshots WHERE strategy = ? OR strategy = 'shared' ORDER BY venue ASC, symbol ASC"
      : 'SELECT * FROM venue_account_snapshots ORDER BY venue ASC, symbol ASC';
    const rows = (strategy
      ? this.db.prepare(sql).all(strategy)
      : this.db.prepare(sql).all()) as Array<Record<string, unknown>>;
    return rows.map(r => ({
      snapshotKey: String(r.snapshot_key),
      strategy: String(r.strategy) as ExternalArbStrategy | 'shared',
      venue: String(r.venue) as 'hyperliquid' | 'lighter' | 'rh-lighter',
      accountRef: String(r.account_ref),
      walletHash: r.wallet_hash === null ? null : String(r.wallet_hash),
      symbol: String(r.symbol),
      positionQty: r.position_qty === null ? null : String(r.position_qty),
      realizedPnlUsd: r.realized_pnl_usd === null ? null : Number(r.realized_pnl_usd),
      unrealizedPnlUsd: r.unrealized_pnl_usd === null ? null : Number(r.unrealized_pnl_usd),
      note: r.note === null ? null : String(r.note),
      observedAt: Number(r.observed_at),
    }));
  }

  queryOnchainTxsUpTo(windowEndMs: number): OnchainTxRow[] {
    const rows = this.db.prepare(
      'SELECT * FROM onchain_txs WHERE ts_ms <= ? ORDER BY ts_ms ASC, block_number ASC, tx_hash ASC',
    ).all(windowEndMs) as Array<Record<string, unknown>>;
    return rows.map(r => ({
      walletHash: String(r.wallet_hash),
      txHash: String(r.tx_hash),
      walletRef: String(r.wallet_ref),
      blockNumber: Number(r.block_number),
      tsMs: Number(r.ts_ms),
      protocol: String(r.protocol) as OnchainProtocol,
      action: String(r.action),
      methodId: r.method_id === null ? null : String(r.method_id),
      toAddress: r.to_address === null ? null : String(r.to_address),
      usdcDelta: Number(r.usdc_delta ?? 0),
      apxDelta: Number(r.apx_delta ?? 0),
      apyDelta: Number(r.apy_delta ?? 0),
      otherTokenFlowsJson: String(r.other_token_flows_json ?? '{}'),
      ethGasEth: Number(r.eth_gas_eth ?? 0),
      ethPriceUsd: r.eth_price_usd === null ? null : Number(r.eth_price_usd),
      gasUsd: r.gas_usd === null ? null : Number(r.gas_usd),
      ccipFlagged: Number(r.ccip_flagged ?? 0) !== 0,
      automatedSource: r.automated_source === 'apyx-exec' || r.automated_source === 'apyx-flash-loop'
        ? r.automated_source
        : null,
      txStatus: Number(r.tx_status ?? 1),
      lpPositionKey: r.lp_position_key === null || r.lp_position_key === undefined ? null : String(r.lp_position_key),
    }));
  }

  upsertHlCalibration(row: HyperliquidWalletCalibrationRow): void {
    this.db.prepare(`
      INSERT INTO hl_wallet_calibrations(
        wallet_hash, account_ref, completeness, incomplete_reason,
        subaccount_count, merged_account_count, failed_subaccount_count,
        combined_all_time_pnl_usd, perp_all_time_pnl_usd, calibrated_net_pnl_usd,
        mtm_illusion_delta_usd, spot_perp_illusion, matched_spot_perp_json,
        equity_usd, spot_stable_usd, spot_non_stable_usd, main_perp_equity_usd, hip3_equity_usd,
        live_long_usd, live_short_usd, live_gross_position_usd,
        open_order_count, resting_open_orders_usd, resting_order_multiple,
        potential_leverage, martingale_risk, observed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(wallet_hash) DO UPDATE SET
        account_ref = excluded.account_ref,
        completeness = excluded.completeness,
        incomplete_reason = excluded.incomplete_reason,
        subaccount_count = excluded.subaccount_count,
        merged_account_count = excluded.merged_account_count,
        failed_subaccount_count = excluded.failed_subaccount_count,
        combined_all_time_pnl_usd = excluded.combined_all_time_pnl_usd,
        perp_all_time_pnl_usd = excluded.perp_all_time_pnl_usd,
        calibrated_net_pnl_usd = excluded.calibrated_net_pnl_usd,
        mtm_illusion_delta_usd = excluded.mtm_illusion_delta_usd,
        spot_perp_illusion = excluded.spot_perp_illusion,
        matched_spot_perp_json = excluded.matched_spot_perp_json,
        equity_usd = excluded.equity_usd,
        spot_stable_usd = excluded.spot_stable_usd,
        spot_non_stable_usd = excluded.spot_non_stable_usd,
        main_perp_equity_usd = excluded.main_perp_equity_usd,
        hip3_equity_usd = excluded.hip3_equity_usd,
        live_long_usd = excluded.live_long_usd,
        live_short_usd = excluded.live_short_usd,
        live_gross_position_usd = excluded.live_gross_position_usd,
        open_order_count = excluded.open_order_count,
        resting_open_orders_usd = excluded.resting_open_orders_usd,
        resting_order_multiple = excluded.resting_order_multiple,
        potential_leverage = excluded.potential_leverage,
        martingale_risk = excluded.martingale_risk,
        observed_at = excluded.observed_at
    `).run(
      row.walletHash,
      row.accountRef,
      row.completeness,
      row.incompleteReason ? sanitizeNote(row.incompleteReason, 180) : null,
      row.subaccountCount,
      row.mergedAccountCount,
      row.failedSubaccountCount,
      row.combinedAllTimePnlUsd,
      row.perpAllTimePnlUsd,
      row.calibratedNetPnlUsd,
      row.mtmIllusionDeltaUsd,
      row.spotPerpIllusion ? 1 : 0,
      JSON.stringify(row.matchedSpotPerpPairs),
      row.equityUsd,
      row.spotStableUsd,
      row.spotNonStableUsd,
      row.mainPerpEquityUsd,
      row.hip3EquityUsd,
      row.liveLongUsd,
      row.liveShortUsd,
      row.liveGrossPositionUsd,
      row.openOrderCount,
      row.restingOpenOrdersUsd,
      row.restingOrderMultiple !== null && Number.isFinite(row.restingOrderMultiple) ? row.restingOrderMultiple : null,
      row.potentialLeverage !== null && Number.isFinite(row.potentialLeverage) ? row.potentialLeverage : null,
      row.martingaleRisk,
      row.observedAt,
    );
  }

  listHlCalibrations(): HyperliquidWalletCalibrationRow[] {
    const rows = this.db.prepare(
      'SELECT * FROM hl_wallet_calibrations ORDER BY observed_at DESC, wallet_hash ASC',
    ).all() as Array<Record<string, unknown>>;
    return rows.map(r => {
      let matched: SpotPerpMatchedPair[] = [];
      try {
        const parsed = JSON.parse(String(r.matched_spot_perp_json ?? '[]'));
        if (Array.isArray(parsed)) matched = parsed as SpotPerpMatchedPair[];
      } catch { /* ignore */ }
      const risk = r.martingale_risk === 'critical' || r.martingale_risk === 'watch'
        ? r.martingale_risk
        : ('none' as MartingaleRiskLevel);
      return {
        walletHash: String(r.wallet_hash),
        accountRef: String(r.account_ref),
        completeness: r.completeness === 'incomplete' ? 'incomplete' : ('complete' as CalibrationCompleteness),
        incompleteReason: r.incomplete_reason === null || r.incomplete_reason === undefined ? null : String(r.incomplete_reason),
        subaccountCount: Number(r.subaccount_count ?? 0),
        mergedAccountCount: Number(r.merged_account_count ?? 0),
        failedSubaccountCount: Number(r.failed_subaccount_count ?? 0),
        combinedAllTimePnlUsd: r.combined_all_time_pnl_usd === null ? null : Number(r.combined_all_time_pnl_usd),
        perpAllTimePnlUsd: r.perp_all_time_pnl_usd === null ? null : Number(r.perp_all_time_pnl_usd),
        calibratedNetPnlUsd: r.calibrated_net_pnl_usd === null ? null : Number(r.calibrated_net_pnl_usd),
        mtmIllusionDeltaUsd: r.mtm_illusion_delta_usd === null ? null : Number(r.mtm_illusion_delta_usd),
        spotPerpIllusion: Number(r.spot_perp_illusion ?? 0) !== 0,
        matchedSpotPerpPairs: matched,
        equityUsd: r.equity_usd === null ? null : Number(r.equity_usd),
        spotStableUsd: Number(r.spot_stable_usd ?? 0),
        spotNonStableUsd: Number(r.spot_non_stable_usd ?? 0),
        mainPerpEquityUsd: Number(r.main_perp_equity_usd ?? 0),
        hip3EquityUsd: Number(r.hip3_equity_usd ?? 0),
        liveLongUsd: Number(r.live_long_usd ?? 0),
        liveShortUsd: Number(r.live_short_usd ?? 0),
        liveGrossPositionUsd: Number(r.live_gross_position_usd ?? 0),
        openOrderCount: Number(r.open_order_count ?? 0),
        restingOpenOrdersUsd: Number(r.resting_open_orders_usd ?? 0),
        restingOrderMultiple: r.resting_order_multiple === null ? null : Number(r.resting_order_multiple),
        potentialLeverage: r.potential_leverage === null ? null : Number(r.potential_leverage),
        martingaleRisk: risk,
        observedAt: Number(r.observed_at),
      };
    });
  }

  upsertLighterCalibration(row: LighterWalletCalibrationRow): void {
    this.db.prepare(`
      INSERT INTO lighter_wallet_calibrations(
        wallet_hash, account_ref, completeness, incomplete_reason,
        main_account_count, subaccount_count, public_pool_count,
        excluded_zero_address_count, failed_pnl_account_count,
        total_equity_usd, public_pool_tvl_usd,
        live_long_usd, live_short_usd, live_gross_position_usd,
        main_trade_pnl_usd, subaccount_trade_pnl_usd,
        merged_trade_pnl_usd, merged_staking_pnl_usd,
        restored_public_pool_net_pnl_usd, raw_public_pool_end_tvl_usd,
        subaccount_loss_concealment, observed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(wallet_hash) DO UPDATE SET
        account_ref = excluded.account_ref,
        completeness = excluded.completeness,
        incomplete_reason = excluded.incomplete_reason,
        main_account_count = excluded.main_account_count,
        subaccount_count = excluded.subaccount_count,
        public_pool_count = excluded.public_pool_count,
        excluded_zero_address_count = excluded.excluded_zero_address_count,
        failed_pnl_account_count = excluded.failed_pnl_account_count,
        total_equity_usd = excluded.total_equity_usd,
        public_pool_tvl_usd = excluded.public_pool_tvl_usd,
        live_long_usd = excluded.live_long_usd,
        live_short_usd = excluded.live_short_usd,
        live_gross_position_usd = excluded.live_gross_position_usd,
        main_trade_pnl_usd = excluded.main_trade_pnl_usd,
        subaccount_trade_pnl_usd = excluded.subaccount_trade_pnl_usd,
        merged_trade_pnl_usd = excluded.merged_trade_pnl_usd,
        merged_staking_pnl_usd = excluded.merged_staking_pnl_usd,
        restored_public_pool_net_pnl_usd = excluded.restored_public_pool_net_pnl_usd,
        raw_public_pool_end_tvl_usd = excluded.raw_public_pool_end_tvl_usd,
        subaccount_loss_concealment = excluded.subaccount_loss_concealment,
        observed_at = excluded.observed_at
    `).run(
      row.walletHash,
      row.accountRef,
      row.completeness,
      row.incompleteReason ? sanitizeNote(row.incompleteReason, 180) : null,
      row.mainAccountCount,
      row.subaccountCount,
      row.publicPoolCount,
      row.excludedZeroAddressCount,
      row.failedPnlAccountCount,
      row.totalEquityUsd,
      row.publicPoolTvlUsd,
      row.liveLongUsd,
      row.liveShortUsd,
      row.liveGrossPositionUsd,
      row.mainTradePnlUsd,
      row.subaccountTradePnlUsd,
      row.mergedTradePnlUsd,
      row.mergedStakingPnlUsd,
      row.restoredPublicPoolNetPnlUsd,
      row.rawPublicPoolEndTvlUsd,
      row.subaccountLossConcealment ? 1 : 0,
      row.observedAt,
    );
  }

  markHlCalibrationIncomplete(walletHash: string, reason: string): void {
    this.db.prepare(`UPDATE hl_wallet_calibrations SET completeness = 'incomplete', incomplete_reason = ?
      WHERE wallet_hash = ? AND completeness = 'complete'`).run(sanitizeNote(reason, 180), walletHash);
  }

  markLighterCalibrationIncomplete(walletHash: string, reason: string): void {
    this.db.prepare(`UPDATE lighter_wallet_calibrations SET completeness = 'incomplete', incomplete_reason = ?
      WHERE wallet_hash = ? AND completeness = 'complete'`).run(sanitizeNote(reason, 180), walletHash);
  }

  deleteLighterCalibration(walletHash: string): void {
    this.db.prepare('DELETE FROM lighter_wallet_calibrations WHERE wallet_hash = ?').run(walletHash);
  }

  listLighterCalibrations(): LighterWalletCalibrationRow[] {
    const rows = this.db.prepare(
      'SELECT * FROM lighter_wallet_calibrations ORDER BY observed_at DESC, wallet_hash ASC',
    ).all() as Array<Record<string, unknown>>;
    return rows.map(r => ({
      walletHash: String(r.wallet_hash),
      accountRef: String(r.account_ref),
      completeness: r.completeness === 'incomplete' ? 'incomplete' : ('complete' as CalibrationCompleteness),
      incompleteReason: r.incomplete_reason === null || r.incomplete_reason === undefined ? null : String(r.incomplete_reason),
      mainAccountCount: Number(r.main_account_count ?? 0),
      subaccountCount: Number(r.subaccount_count ?? 0),
      publicPoolCount: Number(r.public_pool_count ?? 0),
      excludedZeroAddressCount: Number(r.excluded_zero_address_count ?? 0),
      failedPnlAccountCount: Number(r.failed_pnl_account_count ?? 0),
      totalEquityUsd: r.total_equity_usd === null ? null : Number(r.total_equity_usd),
      publicPoolTvlUsd: Number(r.public_pool_tvl_usd ?? 0),
      liveLongUsd: Number(r.live_long_usd ?? 0),
      liveShortUsd: Number(r.live_short_usd ?? 0),
      liveGrossPositionUsd: Number(r.live_gross_position_usd ?? 0),
      mainTradePnlUsd: r.main_trade_pnl_usd === null ? null : Number(r.main_trade_pnl_usd),
      subaccountTradePnlUsd: r.subaccount_trade_pnl_usd === null ? null : Number(r.subaccount_trade_pnl_usd),
      mergedTradePnlUsd: r.merged_trade_pnl_usd === null ? null : Number(r.merged_trade_pnl_usd),
      mergedStakingPnlUsd: r.merged_staking_pnl_usd === null ? null : Number(r.merged_staking_pnl_usd),
      restoredPublicPoolNetPnlUsd: r.restored_public_pool_net_pnl_usd === null ? null : Number(r.restored_public_pool_net_pnl_usd),
      rawPublicPoolEndTvlUsd: r.raw_public_pool_end_tvl_usd === null ? null : Number(r.raw_public_pool_end_tvl_usd),
      subaccountLossConcealment: Number(r.subaccount_loss_concealment ?? 0) !== 0,
      observedAt: Number(r.observed_at),
    }));
  }

  upsertVariationalPool(row: VariationalPoolRecord): void {
    const normPool = normalizeEvmAddress(row.poolAddress);
    if (!normPool) throw new Error('invalid_variational_pool_address');
    this.db.prepare(`
      INSERT INTO variational_pools(
        wallet_hash, pool_address, trader_ref, created_block, created_tx_hash,
        flow_cursor_block, flow_truncated, completeness, incomplete_reason, observed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(wallet_hash, pool_address) DO UPDATE SET
        trader_ref = excluded.trader_ref,
        created_block = CASE
          WHEN variational_pools.created_block > 0 AND (excluded.created_block = 0 OR variational_pools.created_block < excluded.created_block)
            THEN variational_pools.created_block
          ELSE excluded.created_block
        END,
        created_tx_hash = COALESCE(excluded.created_tx_hash, variational_pools.created_tx_hash),
        flow_cursor_block = MAX(variational_pools.flow_cursor_block, excluded.flow_cursor_block),
        flow_truncated = excluded.flow_truncated,
        completeness = excluded.completeness,
        incomplete_reason = excluded.incomplete_reason,
        observed_at = excluded.observed_at
    `).run(
      row.walletHash,
      normPool,
      row.traderRef,
      row.createdBlock,
      row.createdTxHash,
      row.flowCursorBlock,
      row.flowTruncated ? 1 : 0,
      row.completeness,
      row.incompleteReason ? sanitizeNote(row.incompleteReason, 180) : null,
      row.observedAt,
    );
  }

  listVariationalPools(walletHash?: string): VariationalPoolRecord[] {
    const rows = (walletHash
      ? this.db.prepare('SELECT * FROM variational_pools WHERE wallet_hash = ? ORDER BY created_block ASC, pool_address ASC').all(walletHash)
      : this.db.prepare('SELECT * FROM variational_pools ORDER BY created_block ASC, pool_address ASC').all()) as Array<Record<string, unknown>>;
    return rows.map(r => ({
      walletHash: String(r.wallet_hash),
      poolAddress: String(r.pool_address),
      traderRef: String(r.trader_ref),
      createdBlock: Number(r.created_block ?? 0),
      createdTxHash: r.created_tx_hash === null || r.created_tx_hash === undefined ? null : String(r.created_tx_hash),
      flowCursorBlock: Number(r.flow_cursor_block ?? 0),
      flowTruncated: Number(r.flow_truncated ?? 0) !== 0,
      completeness: r.completeness === 'incomplete' ? 'incomplete' : ('complete' as CalibrationCompleteness),
      incompleteReason: r.incomplete_reason === null || r.incomplete_reason === undefined ? null : String(r.incomplete_reason),
      observedAt: Number(r.observed_at),
    }));
  }

  upsertVariationalPoolFlows(rows: readonly VariationalPoolFlowRow[]): number {
    if (rows.length === 0) return 0;
    const stmt = this.db.prepare(`
      INSERT INTO variational_pool_flows(
        wallet_hash, pool_address, flow_key, tx_hash, block_number,
        direction, counterparty, amount_usdc, amount_raw
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(wallet_hash, pool_address, flow_key) DO UPDATE SET
        direction = excluded.direction,
        counterparty = excluded.counterparty,
        amount_usdc = excluded.amount_usdc,
        amount_raw = excluded.amount_raw
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of rows) {
        const normPool = normalizeEvmAddress(r.poolAddress);
        const normCounterparty = normalizeEvmAddress(r.counterparty);
        if (!normPool || !normCounterparty) continue;
        stmt.run(
          r.walletHash,
          normPool,
          r.flowKey,
          r.txHash,
          r.blockNumber,
          r.direction,
          normCounterparty,
          r.amountUsdc,
          r.amountRaw,
        );
      }
      this.db.exec('COMMIT');
      return rows.length;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  queryVariationalPoolFlows(walletHash?: string): VariationalPoolFlowRow[] {
    const rows = (walletHash
      ? this.db.prepare('SELECT * FROM variational_pool_flows WHERE wallet_hash = ? ORDER BY block_number ASC, flow_key ASC').all(walletHash)
      : this.db.prepare('SELECT * FROM variational_pool_flows ORDER BY block_number ASC, flow_key ASC').all()) as Array<Record<string, unknown>>;
    return rows.map(r => ({
      walletHash: String(r.wallet_hash),
      poolAddress: String(r.pool_address),
      flowKey: String(r.flow_key),
      txHash: String(r.tx_hash),
      blockNumber: Number(r.block_number ?? 0),
      direction: String(r.direction) as VariationalFlowDirection,
      counterparty: String(r.counterparty),
      amountUsdc: Number(r.amount_usdc ?? 0),
      amountRaw: String(r.amount_raw ?? '0'),
    }));
  }

  hasAnySyncedData(): boolean {
    const row = this.db.prepare(`
      SELECT (
        EXISTS(SELECT 1 FROM venue_fills LIMIT 1)
        OR EXISTS(SELECT 1 FROM venue_funding LIMIT 1)
        OR EXISTS(SELECT 1 FROM venue_account_snapshots LIMIT 1)
        OR EXISTS(SELECT 1 FROM onchain_txs LIMIT 1)
        OR EXISTS(SELECT 1 FROM wallet_events_v2 LIMIT 1)
      ) AS has_any
    `).get() as { has_any?: number } | undefined;
    return Number(row?.has_any ?? 0) !== 0;
  }
}
