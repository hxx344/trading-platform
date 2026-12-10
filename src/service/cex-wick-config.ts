// Operator file parsing for optional cexWick config block and secrets (docs/cex-wick.md section 3.3).
import { ContractError, exactKeys, parseBinding, type AccountBinding } from '../contracts.ts';
import type { VenueSourceKind } from '../cex-wick/types.ts';
import { maskAccountId } from '../cex-wick/setup.ts';
import { gateCredentialsValid, type GateCredentials } from '../cex-wick/venues/gate-rest.ts';
import { bitgetCredentialsValid, type BitgetCredentials } from '../live/bitget-signing.ts';
import { validCredentials, type LiveCredentials } from '../live/values.ts';

const ACCOUNT_NAME = /^[0-9A-Za-z_-]{1,32}$/;
const UID_RE = /^[0-9A-Za-z_-]{1,64}$/;

export interface CexWickVenueServiceConfig {
  source: VenueSourceKind;
  accountName?: string;
  accountId?: string;
}

export interface CexWickServiceConfig {
  gate?: CexWickVenueServiceConfig;
  bitget?: CexWickVenueServiceConfig;
  binanceSource: 'oil' | 'dedicated';
  binanceAccount?: AccountBinding;
}

export interface CexWickManagedSecrets {
  gate?: GateCredentials;
  bitget?: BitgetCredentials;
  binance?: LiveCredentials;
}

const reason = (error: unknown): string => error instanceof ContractError || error instanceof Error ? error.message : '格式错误';

function parseVenueEntry(venue: 'gate' | 'bitget', raw: unknown): CexWickVenueServiceConfig {
  let obj: Record<string, unknown>;
  try {
    obj = exactKeys(raw, ['source'], ['accountName', 'accountId']);
  } catch (error) {
    throw new Error(`cexWick.${venue} 无效：${reason(error)}`);
  }
  if (obj.source !== 'dedicated' && obj.source !== 'platform') {
    throw new Error(`cexWick.${venue}.source 只能是 dedicated 或 platform`);
  }
  let accountName: string | undefined;
  if (obj.accountName !== undefined) {
    if (typeof obj.accountName !== 'string' || !ACCOUNT_NAME.test(obj.accountName)) {
      throw new Error(`cexWick.${venue}.accountName 须为 1–32 位字母、数字、_ 或 -`);
    }
    accountName = obj.accountName;
  }
  let accountId: string | undefined;
  if (obj.accountId !== undefined) {
    if (typeof obj.accountId !== 'string' || !UID_RE.test(obj.accountId)) {
      throw new Error(`cexWick.${venue}.accountId 须为有效 UID`);
    }
    accountId = obj.accountId;
  }
  if (obj.source === 'dedicated' && !accountId) {
    throw new Error(`cexWick.${venue}.source 为 dedicated 时须填写 accountId`);
  }
  if (venue === 'gate' && obj.source === 'platform') {
    throw new Error('当前平台暂未提供全平台 Gate 执行账户，请将 cexWick.gate.source 设为 dedicated');
  }
  return {
    source: obj.source,
    ...(accountName ? { accountName } : {}),
    ...(accountId ? { accountId } : {}),
  };
}

export function parseCexWickConfig(value: unknown): CexWickServiceConfig {
  let raw: Record<string, unknown>;
  try {
    raw = exactKeys(value, [], ['gate', 'bitget', 'binanceSource', 'binanceAccount']);
  } catch (error) {
    throw new Error(`cexWick 无效：${reason(error)}`);
  }
  const gate = raw.gate !== undefined ? parseVenueEntry('gate', raw.gate) : undefined;
  const bitget = raw.bitget !== undefined ? parseVenueEntry('bitget', raw.bitget) : undefined;
  if (!gate && !bitget) {
    throw new Error('cexWick 至少须配置 gate 或 bitget 其中一个接针账户');
  }
  const source = raw.binanceSource === undefined ? 'oil' : raw.binanceSource;
  if (source !== 'oil' && source !== 'dedicated') {
    throw new Error('cexWick.binanceSource 只能是 oil 或 dedicated');
  }
  if (source === 'oil') {
    if (raw.binanceAccount !== undefined) throw new Error('cexWick.binanceSource 为 oil 时不应再填 binanceAccount');
    return { ...(gate ? { gate } : {}), ...(bitget ? { bitget } : {}), binanceSource: 'oil' };
  }
  if (raw.binanceAccount === undefined) {
    throw new Error('cexWick.binanceSource 为 dedicated 时须填写 binanceAccount（accountId、accountMode、credentialVersion）');
  }
  let binding: AccountBinding;
  try {
    binding = parseBinding({
      ...exactKeys(raw.binanceAccount, ['accountId', 'accountMode', 'credentialVersion'], ['venue']),
      venue: 'binance',
      environment: 'mainnet',
    });
  } catch (error) {
    throw new Error(`cexWick.binanceAccount 无效：${reason(error)}`);
  }
  if (binding.venue !== 'binance') throw new Error('cexWick.binanceAccount 只能配置 Binance 账户');
  return { ...(gate ? { gate } : {}), ...(bitget ? { bitget } : {}), binanceSource: 'dedicated', binanceAccount: binding };
}

function parseGateSecretEntry(raw: unknown): GateCredentials {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('cexWickGate 须为对象，字段恰好为 apiKey、apiSecret');
  }
  const keys = Object.keys(raw);
  if (keys.length !== 2 || !Object.hasOwn(raw, 'apiKey') || !Object.hasOwn(raw, 'apiSecret')) {
    throw new Error('cexWickGate 的字段须恰好为 apiKey、apiSecret');
  }
  const rec = raw as Record<string, unknown>;
  const creds = { apiKey: rec.apiKey, apiSecret: rec.apiSecret } as GateCredentials;
  if (!gateCredentialsValid(creds)) throw new Error('cexWickGate 密钥不完整或格式无效');
  return creds;
}

function parseBitgetSecretEntry(raw: unknown): BitgetCredentials {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('cexWickBitget 须为对象，字段恰好为 apiKey、apiSecret、passphrase');
  }
  const keys = Object.keys(raw);
  if (keys.length !== 3 || !Object.hasOwn(raw, 'apiKey') || !Object.hasOwn(raw, 'apiSecret') || !Object.hasOwn(raw, 'passphrase')) {
    throw new Error('cexWickBitget 的字段须恰好为 apiKey、apiSecret、passphrase');
  }
  const rec = raw as Record<string, unknown>;
  const creds = { apiKey: rec.apiKey, apiSecret: rec.apiSecret, passphrase: rec.passphrase } as BitgetCredentials;
  if (!bitgetCredentialsValid(creds)) throw new Error('cexWickBitget 密钥不完整或格式无效');
  return creds;
}

function parseBinanceSecretEntry(raw: unknown): LiveCredentials {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('cexWickBinance 须为对象，字段恰好为 apiKey、apiSecret');
  }
  const keys = Object.keys(raw);
  if (keys.length !== 2 || !Object.hasOwn(raw, 'apiKey') || !Object.hasOwn(raw, 'apiSecret')) {
    throw new Error('cexWickBinance 的字段须恰好为 apiKey、apiSecret');
  }
  const rec = raw as Record<string, unknown>;
  const creds = { apiKey: rec.apiKey, apiSecret: rec.apiSecret } as LiveCredentials;
  if (!validCredentials(creds)) throw new Error('cexWickBinance 密钥不完整或格式无效');
  return creds;
}

/** Optional `cexWickGate`, `cexWickBitget`, `cexWickBinance` entries in secrets.json. */
export function parseCexWickSecrets(
  value: Record<string, unknown>,
  required: { gate: boolean; bitget: boolean; binance: boolean },
): CexWickManagedSecrets {
  const out: CexWickManagedSecrets = {};
  if (value.cexWickGate !== undefined) {
    out.gate = parseGateSecretEntry(value.cexWickGate);
  } else if (required.gate) {
    throw new Error('缺少 cexWickGate 密钥（cexWick.gate.source 为 dedicated 时必填）');
  }
  if (value.cexWickBitget !== undefined) {
    out.bitget = parseBitgetSecretEntry(value.cexWickBitget);
  } else if (required.bitget) {
    throw new Error('缺少 cexWickBitget 密钥（cexWick.bitget.source 为 dedicated 时必填）');
  }
  if (value.cexWickBinance !== undefined) {
    out.binance = parseBinanceSecretEntry(value.cexWickBinance);
  } else if (required.binance) {
    throw new Error('缺少 cexWickBinance 密钥（cexWick.binanceSource 为 dedicated 时必填）');
  }
  return out;
}

export function cexWickSummary(config: CexWickServiceConfig | undefined): string {
  if (!config) return '';
  const legs: string[] = [];
  if (config.gate) legs.push(`Gate(${config.gate.source === 'platform' ? '复用平台' : maskAccountId(config.gate.accountId)})`);
  if (config.bitget) legs.push(`Bitget(${config.bitget.source === 'platform' ? '复用平台' : maskAccountId(config.bitget.accountId)})`);
  const bn = config.binanceSource === 'oil'
    ? '复用 oil Binance（含 L205 隔离）'
    : `独立 Binance ${maskAccountId(config.binanceAccount?.accountId)}（${config.binanceAccount?.accountMode ?? ''}）`;
  return `，CEX 接针（${legs.join(' + ')}，对冲腿 ${bn}）`;
}
