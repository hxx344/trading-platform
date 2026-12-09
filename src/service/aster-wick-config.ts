// Operator file parsing for aster-wick (docs/aster-wick.md section 4.1).
// config.json `asterWick` selects the dedicated Aster account name and Binance source ('oil' or 'dedicated').
import { ContractError, exactKeys, parseBinding, type AccountBinding } from '../contracts.ts';
import { validCredentials, type LiveCredentials } from '../live/values.ts';

const ACCOUNT_NAME = /^[0-9A-Za-z_-]{1,64}$/;

export interface AsterWickServiceConfig {
  /** Dedicated Aster account name in secrets.json `accounts` (isolated from the retired pair accounts). */
  asterAccount: string;
  /** 'oil' reuses oil.accounts Binance account with L205 guards; 'dedicated' uses its own binding + secrets.asterWickBinance. */
  binanceSource: 'oil' | 'dedicated';
  /** Required only when binanceSource === 'dedicated'. */
  binanceAccount?: AccountBinding;
}

const reason = (error: unknown): string => error instanceof ContractError || error instanceof Error ? error.message : '格式错误';

export function parseAsterWickConfig(value: unknown): AsterWickServiceConfig {
  let raw: Record<string, unknown>;
  try {
    raw = exactKeys(value, ['asterAccount'], ['binanceSource', 'binanceAccount']);
  } catch (error) {
    throw new Error(`asterWick 无效：${reason(error)}`);
  }
  if (typeof raw.asterAccount !== 'string' || !ACCOUNT_NAME.test(raw.asterAccount)) {
    throw new Error('asterWick.asterAccount 须为有效的账户名（字母、数字、_ 或 -）');
  }
  const source = raw.binanceSource === undefined ? 'oil' : raw.binanceSource;
  if (source !== 'oil' && source !== 'dedicated') {
    throw new Error('asterWick.binanceSource 只能是 oil 或 dedicated');
  }
  if (source === 'oil') {
    if (raw.binanceAccount !== undefined) throw new Error('asterWick.binanceSource 为 oil 时不应再填 binanceAccount');
    return { asterAccount: raw.asterAccount, binanceSource: 'oil' };
  }
  if (raw.binanceAccount === undefined) {
    throw new Error('asterWick.binanceSource 为 dedicated 时须填写 binanceAccount（accountId、accountMode、credentialVersion）');
  }
  let binding: AccountBinding;
  try {
    binding = parseBinding({
      ...exactKeys(raw.binanceAccount, ['accountId', 'accountMode', 'credentialVersion'], ['venue']),
      venue: 'binance',
      environment: 'mainnet',
    });
  } catch (error) {
    throw new Error(`asterWick.binanceAccount 无效：${reason(error)}`);
  }
  if (binding.venue !== 'binance') throw new Error('asterWick.binanceAccount 只能配置 Binance 账户');
  return { asterAccount: raw.asterAccount, binanceSource: 'dedicated', binanceAccount: binding };
}

/** Optional `asterWickBinance` entry in secrets.json; kept parseable even when asterWick is parked. */
export function parseAsterWickSecrets(value: Record<string, unknown>, required: boolean): LiveCredentials | undefined {
  const entry = value.asterWickBinance;
  if (entry === undefined) {
    if (required) throw new Error('缺少 asterWickBinance 密钥（asterWick.binanceSource 为 dedicated 时必填）');
    return undefined;
  }
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    throw new Error('asterWickBinance 须为对象，字段恰好为 apiKey、apiSecret');
  }
  const keys = Object.keys(entry);
  if (keys.length !== 2 || !Object.hasOwn(entry, 'apiKey') || !Object.hasOwn(entry, 'apiSecret')) {
    throw new Error('asterWickBinance 的字段须恰好为 apiKey、apiSecret');
  }
  const rec = entry as Record<string, unknown>;
  const credentials = { apiKey: rec.apiKey, apiSecret: rec.apiSecret } as LiveCredentials;
  if (!validCredentials(credentials)) throw new Error('asterWickBinance 密钥不完整或格式无效');
  return credentials;
}

export function asterWickSummary(config: AsterWickServiceConfig | undefined): string {
  if (!config) return '';
  const bn = config.binanceSource === 'oil'
    ? '复用 oil Binance（含 L205 隔离）'
    : `独立 Binance ***${config.binanceAccount?.accountId.slice(-4) ?? ''}（${config.binanceAccount?.accountMode ?? ''}）`;
  return `，Aster 接针（专用账户 ${config.asterAccount}，对冲腿 ${bn}）`;
}
