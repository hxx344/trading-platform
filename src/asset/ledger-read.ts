// The ledger query of asset.sqlite: the asynchronous read behind the read endpoints and the synchronous one a write
// uses inside its transaction. It is separate from store.ts so that the synchronizer (sync.ts) can read the ledger
// without importing the store that owns the sync lock and calls it.
import type { AssetDb } from './db.ts';
import type { QueryDatabase } from './query.ts';
import type { Asset, AssetCredentialFallback, AssetVariationalSessionView, Connection, Ledger } from './types.ts';
import { seedLedger, type SourceLedger } from './seed.ts';
import { readSnapshotHistory } from './snapshot-history.ts';
import { aggregateAster, readAsterAccounts } from './aster-accounts.ts';
import { knownAssetValue } from './asset-values.ts';
import { rowOrder } from './dex-spread.ts';
import { EVM_COOLDOWN_KEY, EVM_WALLETS_KEY, evmWalletsView, readEvmWallets } from './evm-wallets.ts';

const EXCHANGES = ['bybit', 'aster', 'binance', 'okx', 'gate', 'variational', 'hyperliquid', 'rh-lighter', 'bitget'] as const;

type LedgerRows = { assets: { data: string }[]; settings: { key: string; value: string }[]; connections: string[]; snapshots: Ledger['history'] };

/**
 * Adapted from readLedger in project_aggregation modules/asset/lib/store.ts (0014655). Changes: no owner and no
 * initialize() (the data comes from the import); the source ledger must be there instead of falling back to example
 * data; the clock is passed in (the Aster aggregate's time). Since A-3 `configured` comes from the connections table as
 * in the workbench, and saved Aster accounts are aggregated into the Aster connection the same way.
 */
function assembleLedger(
  rows: LedgerRows,
  includeHistory: boolean,
  at: number,
  sharedVariational?: AssetVariationalSessionView,
  credentialFallback?: AssetCredentialFallback,
): Ledger {
  const { settings, connections } = rows;
  const source = settings.find(s => s.key === 'source-ledger');
  if (!source) throw new Error('资产库缺少原表数据（source-ledger），请重新导入');
  const ledger = seedLedger(JSON.parse(source.value) as SourceLedger, includeHistory);
  ledger.assets = rows.assets.map(r => { const asset = JSON.parse(r.data) as Asset; return { ...asset, value: knownAssetValue(asset) }; }).sort((a, b) => rowOrder(a.id) - rowOrder(b.id));
  ledger.fx = Number(settings.find(s => s.key === 'fx')?.value ?? ledger.fx);
  ledger.fxStatus = JSON.parse(settings.find(s => s.key === 'fx-status')?.value ?? 'null') ?? ledger.fxStatus;
  for (const name of EXCHANGES) {
    const meta = settings.find(s => s.key === name + '-status');
    const parsed = meta ? JSON.parse(meta.value) as Connection & { sessionRevision?: number; reuseRevision?: string } : null;
    if (name === 'variational' && sharedVariational) {
      let error: string | null = null;
      if (sharedVariational.configured) {
        if (sharedVariational.status === 'expired') error = 'Var 会话已过期，请更新 Var token 或等待自动续期';
        else if (sharedVariational.status === 'rejected') error = 'Var 会话已失效，请重新保存 Var token';
        else if (parsed && parsed.sessionRevision === sharedVariational.revision) {
          error = typeof parsed.error === 'string' ? parsed.error : null;
        }
      }
      ledger.connections[name] = {
        ...ledger.connections[name],
        ...(parsed ? { lastSync: parsed.lastSync ?? null, scope: parsed.scope ?? ledger.connections[name].scope } : {}),
        configured: sharedVariational.configured,
        error,
      } as Connection;
      continue;
    }
    const ownConfigured = connections.includes(name);
    if (!ownConfigured && credentialFallback && name === 'bitget') {
      const fb = credentialFallback.bitget?.() ?? null;
      if (fb) {
        const error = parsed && parsed.reuseRevision === fb.revision && typeof parsed.error === 'string' ? parsed.error : null;
        const scope = fb.accountMode === 'uta'
          ? '统一账户净权益 + 资金账户（USD）与充值核验'
          : '经典各子账户折合 USDT（换算 USD）与充值核验';
        ledger.connections.bitget = {
          ...ledger.connections.bitget,
          ...(parsed ? { lastSync: parsed.lastSync ?? null } : {}),
          accountMode: fb.accountMode,
          scope,
          configured: true,
          error,
          reusedFrom: fb.sourceId,
          reusedFromLabel: fb.sourceLabel,
        };
        continue;
      }
    }
    if (!ownConfigured && credentialFallback && (name === 'gate' || name === 'hyperliquid')) {
      const fb = name === 'gate' ? credentialFallback.gate() : credentialFallback.hyperliquid();
      if (fb) {
        const error = parsed && parsed.reuseRevision === fb.revision && typeof parsed.error === 'string' ? parsed.error : null;
        ledger.connections[name] = {
          ...ledger.connections[name],
          ...(parsed ? { lastSync: parsed.lastSync ?? null, scope: parsed.scope ?? ledger.connections[name].scope } : {}),
          configured: true,
          error,
          reusedFrom: fb.sourceId,
          reusedFromLabel: fb.sourceLabel,
        } as Connection;
        continue;
      }
    }
    if (parsed) {
      const { reuseRevision: _rr, reusedFrom: _rf, reusedFromLabel: _rfl, ...cleanParsed } = parsed as Connection & {
        sessionRevision?: number;
        reuseRevision?: string;
        accountMode?: 'classic' | 'uta';
      };
      if (name === 'bitget' && !ownConfigured) {
        const { accountMode: _mode, ...withoutMode } = cleanParsed;
        ledger.connections.bitget = {
          ...ledger.connections.bitget,
          ...withoutMode,
          ...(parsed.reuseRevision ? { error: null, scope: ledger.connections.bitget.scope } : {}),
          configured: false,
        };
      } else {
        ledger.connections[name] = {
          ...ledger.connections[name],
          ...cleanParsed,
          ...(parsed.reuseRevision && !ownConfigured ? { error: null } : {}),
          configured: ownConfigured,
        } as Connection;
      }
    } else {
      ledger.connections[name] = { ...ledger.connections[name], configured: ownConfigured } as Connection;
    }
  }
  const savedAccounts = settings.find(s => s.key === 'aster-accounts')?.value;
  const asterAsset = ledger.assets.find(a => a.mode === 'aster');
  ledger.asterAccounts = readAsterAccounts(savedAccounts, connections, asterAsset, ledger.connections.aster);
  if (savedAccounts !== undefined && asterAsset) ledger.connections.aster = aggregateAster(ledger.asterAccounts, asterAsset, new Date(at).toISOString()).connection;
  ledger.evmWallets = evmWalletsView(readEvmWallets(settings.find(s => s.key === EVM_WALLETS_KEY)?.value), connections,
    settings.find(s => s.key === EVM_COOLDOWN_KEY)?.value, at);
  ledger.history.push(...rows.snapshots);
  ledger.withdrawals = JSON.parse(settings.find(s => s.key === 'withdrawals')?.value ?? '[]');
  return ledger;
}
/** A file imported before A-3 and opened read-only has no connections table: nothing is connected. */
const noConnectionsTable = (error: unknown): string[] => { if (error instanceof Error && /no such table: connections/.test(error.message)) return []; throw error; };
const CONNECTION_NAMES = 'SELECT exchange FROM connections';

export async function readLedger(
  database: QueryDatabase,
  includeHistory: boolean,
  at = Date.now(),
  sharedVariational?: AssetVariationalSessionView,
  credentialFallback?: AssetCredentialFallback,
): Promise<Ledger> {
  const [rows, settings, connections, snapshotRows] = await Promise.all([
    database.prepare('SELECT data FROM assets').all<{ data: string }>(),
    database.prepare('SELECT key,value FROM settings').all<{ key: string; value: string }>(),
    database.prepare(CONNECTION_NAMES).all<{ exchange: string }>().then(found => found.results.map(row => row.exchange), noConnectionsTable),
    includeHistory ? readSnapshotHistory(database) : Promise.resolve([]),
  ]);
  return assembleLedger({ assets: rows.results, settings: settings.results, connections, snapshots: snapshotRows }, includeHistory, at, sharedVariational, credentialFallback);
}

/** readLedger without history, synchronously: for a write that reads the ledger inside its transaction. */
export function currentLedger(
  database: Pick<AssetDb, 'prepare'>,
  at: number,
  sharedVariational?: AssetVariationalSessionView,
  credentialFallback?: AssetCredentialFallback,
): Ledger {
  let connections: string[];
  try { connections = database.prepare(CONNECTION_NAMES).rows<{ exchange: string }>().map(row => row.exchange); } catch (error) { connections = noConnectionsTable(error); }
  return assembleLedger({
    assets: database.prepare('SELECT data FROM assets').rows<{ data: string }>(),
    settings: database.prepare('SELECT key,value FROM settings').rows<{ key: string; value: string }>(),
    connections, snapshots: [],
  }, false, at, sharedVariational, credentialFallback);
}
