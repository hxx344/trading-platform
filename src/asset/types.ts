// Copied from project_aggregation modules/asset/lib/types.ts at 0014655. Changes: Asset has the optional `quote` (issue #63);
// the ledger carries the EVM wallets' view (evm-wallets.ts), read from their setting.
import type { EvmWalletsView } from './evm-wallets.ts';
export type Balance = { coin: string; account: string; quantity: number; value: number; price: number };
/**
 * The USD price of `coin` a source converted this row's total with, kept with the row and so with each daily snapshot:
 * the price, where it came from, the source's own time of the price (`at`) and when this service received it. Only the
 * Hyperliquid read writes it (its USDC/USD quote); a row without it is read as before.
 */
export type QuoteEvidence = { coin: string; usd: number; source: string; at: string; receivedAt: string };
export type Asset = { id: string; project: string; kind: string; quantity: number | null; price: number | null; value: number | null; cell: string; mode: 'manual' | 'market' | 'bybit' | 'aster' | 'binance' | 'okx' | 'gate' | 'bitget' | 'variational' | 'hyperliquid' | 'rh-lighter' | 'dex-spread' | 'evm-wallet'; updatedAt: string; status: string; error?: string; details?: Balance[]; evmSummaryOnly?: boolean; quote?: QuoteEvidence };
export type FxStatus = { source: 'Coinbase' | 'Frankfurter' | 'manual' | 'saved'; fetchedAt: string | null; rateDate: string | null; error: string | null };
export type Period = { id: string; date: string; total: number; fx: number; cny: number; future: boolean; difference: number; partial?: boolean; missingValues?: number; archived?: boolean; withdrawn?: number; fxStatus?: FxStatus };
export type Withdrawal = { id: string; date: string; amount: number; note: string; createdAt: string; updatedAt: string };
export type Connection = { configured: boolean; lastSync: string | null; error: string | null; scope: string; label?: string; reusedFrom?: string; reusedFromLabel?: string };
export type AsterAccount = Connection & { id: string; name: string; value: number | null; details: Balance[]; updatedAt: string; includeSpot: boolean; walletAddress?: string };
export type Ledger = { dataKind: 'example' | 'personal'; assets: Asset[]; history: Period[]; withdrawals: Withdrawal[]; asterAccounts: AsterAccount[]; evmWallets?: EvmWalletsView; fx: number; fxStatus: FxStatus; baselineDate: string; startedAt: string; baselineTotal: number; connections: { bybit: Connection; aster: Connection; binance: Connection; bitget: Connection & { accountMode?: 'classic' | 'uta' }; okx: Connection; gate: Connection; variational: Connection; hyperliquid: Connection; 'rh-lighter': Connection } };

export type AssetVariationalStatus = 'missing' | 'expired' | 'ready' | 'rejected' | 'unavailable';
export interface AssetVariationalSessionView {
  available: true;
  configured: boolean;
  revision: number;
  expiresAt: string | null;
  updatedAt: string | null;
  status: AssetVariationalStatus;
  error: string;
  autoRefresh: { configured: boolean; status: string; updatedAt: string | null; expiresAt: string | null; lastRefreshedAt: string | null; error: string };
  addressMasked: string | null;
  credentialVersion: number;
  canRemove: boolean;
}
export interface AssetVariationalSession {
  /** 严格核对磁盘状态的交易/共享视图（对应 variationalSession.tradingView()，遵循 L207）。 */
  view(): AssetVariationalSessionView;
  /** 当前可用 token、会话 revision 与状态（对应 variationalSession.current()）。 */
  current(): { token: string | null; revision: number; status: AssetVariationalStatus };
  /** 回报 401/ready，用于触发 vr-ll-token 后台自动续期（对应 variationalSession.report()）。 */
  report?(revision: number, next: 'ready' | 'rejected' | 'unavailable', reason?: string): void;
  update?(body: unknown): Promise<AssetVariationalSessionView>;
  refreshNow?(body: unknown): Promise<AssetVariationalSessionView & { rotated: boolean }>;
  remove?(body: unknown): Promise<AssetVariationalSessionView>;
}

export interface AssetReusedGateCredential {
  apiKey: string;
  apiSecret: string;
  sourceId: string;
  sourceLabel: string;
  revision: string;
}

export interface AssetReusedHyperliquidCredential {
  walletAddress: string;
  sourceId: string;
  sourceLabel: string;
  revision: string;
}

export interface AssetReusedBitgetCredential {
  apiKey: string;
  apiSecret: string;
  passphrase: string;
  accountMode: 'classic' | 'uta';
  uid?: string | null;
  sourceId: string;
  sourceLabel: string;
  revision: string;
}

export interface AssetCredentialFallback {
  gate(): AssetReusedGateCredential | null;
  hyperliquid(): AssetReusedHyperliquidCredential | null;
  bitget?(): AssetReusedBitgetCredential | null;
  revision(): string;
}
