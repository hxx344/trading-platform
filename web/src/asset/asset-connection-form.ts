import type { Ledger } from '../../../src/asset/types.ts';
import { EXCHANGE_NAMES } from '../../../src/asset/views.ts';

const { 'dex-spread': _dexSpread, 'evm-wallet': _evmWallet, ...LEDGER_EXCHANGE_NAMES } = EXCHANGE_NAMES;
export type ConnectionExchange = keyof Ledger['connections'];
export const CONNECTION_NAMES: Record<ConnectionExchange, string> = { ...LEDGER_EXCHANGE_NAMES, bitget: 'Bitget' };
export type CardExchange = Exclude<ConnectionExchange, 'aster'>;
export type DirectCardExchange = Exclude<CardExchange, 'variational'>;
export type BitgetMode = NonNullable<Ledger['connections']['bitget']['accountMode']>;

type ConnectionForm = {
  key: string; secret: string; passphrase: string; accountMode: BitgetMode; region: string;
  walletAddress: string;
};

export const CONNECTIONS_PATH = '/api/asset/connections';
/** The side panel's order, Aster included (dashboard.tsx 数据连接). */
export const SIDE_EXCHANGES = ['bybit', 'binance', 'okx', 'gate', 'bitget', 'aster', 'variational', 'hyperliquid', 'rh-lighter'] as const satisfies readonly ConnectionExchange[];

/** The side panel's line for a connection that is not set up yet (dashboard.tsx 数据连接). */
export function pendingText(exchange: ConnectionExchange): string {
  if (exchange === 'bitget') return '待连接充值核验接口';
  return exchange === 'variational' ? '待配置共享 Omni 会话' : exchange === 'hyperliquid' ? '待填写主账户地址' : exchange === 'rh-lighter' ? '待填写 L1 钱包地址' : exchange === 'gate' ? '待连接资产读取接口' : '待连接只读接口';
}

export function connectionCredentials(exchange: DirectCardExchange, form: ConnectionForm) {
  if (exchange === 'hyperliquid' || exchange === 'rh-lighter') return { exchange, walletAddress: form.walletAddress.trim() };
  const credentials = { exchange, apiKey: form.key.trim(), apiSecret: form.secret.trim() };
  if (exchange === 'bybit') return { ...credentials, region: form.region };
  if (exchange === 'okx') return { ...credentials, passphrase: form.passphrase.trim() };
  if (exchange === 'bitget') return { ...credentials, accountMode: form.accountMode, passphrase: form.passphrase.trim() };
  return credentials;
}
