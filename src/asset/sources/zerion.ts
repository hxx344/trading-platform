// Zerion's wallet positions and standard portfolio reads (docs/asset.md《EVM 钱包地址资产扫描》)
// and the key check against GET /v1/chains/. The API key goes only into
// the Authorization header and the address only into the request path; neither, nor any body text of Zerion's, appears in
// an error: every message that leaves this file is one of the fixed texts below.
import { isDeepStrictEqual } from 'node:util';
import type { Balance } from '../types.ts';
import { ExchangeResponseError, readJsonResponse } from '../../vendor/response.mjs';
import { anySignal } from '../../any-signal.mjs';

type Fetcher = typeof fetch;
type Json = Record<string, unknown>;

const BASE = 'https://api.zerion.io/v1';
export const ZERION_CHAINS = { ethereum: 'Ethereum', base: 'Base', arbitrum: 'Arbitrum', 'binance-smart-chain': 'BNB Chain' } as const;
export type ZerionChain = keyof typeof ZERION_CHAINS;
const CHAIN_IDS = Object.keys(ZERION_CHAINS).join(',');
const TIMEOUT_MS = 15_000;
const MAX_BYTES = 8 * 1024 * 1024;
const CHAINS_MAX_BYTES = 1024 * 1024;
export const ZERION_MAX_POSITIONS = 5000;
export const ZERION_DETAIL_LIMIT = 200;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const POSITION_TYPES: Record<string, string> = { wallet: '余额', deposit: '存款', staked: '质押', reward: '待领奖励', locked: '锁仓', loan: '借款', investment: '投资' };

export type ZerionErrorKind = 'unauthorized' | 'rejected' | 'rate-limited' | 'quota-exhausted' | 'month-exhausted' | 'ip-limited' | 'preparing' | 'server' | 'network' | 'invalid';
export const ZERION_ERRORS = {
  unauthorized: 'Zerion API Key 无效或已停用（HTTP 401），请更换 Key',
  rejected: 'Zerion 不接受该地址或请求参数（HTTP 400）',
  'rate-limited': 'Zerion 请求受到限流（HTTP 429），已推迟下次读取；已保留上次数据',
  'quota-exhausted': 'Zerion 当日请求额度已用完（HTTP 429，UTC 零点重置），已推迟下次读取；已保留上次数据',
  'month-exhausted': 'Zerion 本月请求额度已用完（HTTP 429），已保留上次数据',
  'ip-limited': 'Zerion 当前 IP 的免费组织数已达上限（HTTP 429），已保留上次数据',
  preparing: 'Zerion 正在准备该地址的数据（HTTP 503），稍后自动重读',
  server: 'Zerion 接口暂时不可用，稍后重试；已保留上次数据',
  network: 'Zerion 读取失败：请求未完成或超时，稍后重试；已保留上次数据',
  invalid: 'Zerion 返回的数据格式不符或过大；已保留上次数据',
} as const satisfies Record<ZerionErrorKind, string>;

/** A refused or failed Zerion read. Only a known per-second limit warrants retrying the same advanced request. */
export class ZerionError extends Error {
  readonly kind: ZerionErrorKind;
  readonly retryAfterMs: number | null;
  readonly perSecond: boolean;
  constructor(kind: ZerionErrorKind, retryAfterMs: number | null = null, perSecond = false) {
    super(ZERION_ERRORS[kind]);
    this.name = 'ZerionError';
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
    this.perSecond = perSecond;
  }
}

export type ZerionRead = { total: number; details: Balance[]; updatedAt: string; summaryOnly?: boolean };

const object = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);
const finiteNumber = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;
const HEX_ADDRESS = /0x[0-9a-fA-F]{40}/;
/** A token symbol fit for the page; anything else (long, odd characters, an address) reads as unknown. */
export function symbolText(value: unknown): string | null {
  return typeof value === 'string' && /^[\p{L}\p{N}+@._:$#-]{1,24}$/u.test(value) && !HEX_ADDRESS.test(value) ? value : null;
}
/** A protocol or token name fit for the page: letters, digits, spaces and a few marks, at most 40 characters. */
export function nameText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^[\p{L}\p{N} ._+&()'/:-]{1,40}$/u.test(trimmed) && !HEX_ADDRESS.test(trimmed) ? trimmed : null;
}

/** Retry-After as milliseconds: whole seconds or an HTTP date; null when absent or unreadable. */
export function retryAfterMs(response: Pick<Response, 'headers'>, now = Date.now()): number | null {
  const raw = response.headers.get('retry-after')?.trim();
  if (!raw) return null;
  if (/^\d{1,9}$/.test(raw)) return Number(raw) * 1000;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

const headerInt = (response: Pick<Response, 'headers'>, name: string): number | null => {
  const raw = response.headers.get(name)?.trim();
  return raw && /^\d{1,12}$/.test(raw) ? Number(raw) : null;
};
/** Zerion documents seconds remaining. Also accept a Unix timestamp in seconds. */
function resetMs(response: Pick<Response, 'headers'>, name: string, now: number): number | null {
  const value = headerInt(response, name);
  if (value === null) return null;
  return value > 1e9 ? Math.max(0, value * 1000 - now) : value * 1000;
}
export const zerionDayResetMs = (response: Pick<Response, 'headers'>, now = Date.now()) => resetMs(response, 'ratelimit-org-day-reset', now);

function rateLimitError(response: Response, now = Date.now()): ZerionError {
  const retry = retryAfterMs(response, now);
  let wait = retry;
  const respect = (ms: number | null) => { if (ms !== null) wait = Math.max(wait ?? 0, ms); };
  const burst = headerInt(response, 'ratelimit-org-second-remaining') === 0;
  if (burst) respect(resetMs(response, 'ratelimit-org-second-reset', now));
  const day = headerInt(response, 'ratelimit-org-day-remaining') === 0;
  const month = headerInt(response, 'ratelimit-org-month-remaining') === 0;
  // An admitted organization may itself occupy the final IP slot. Only a rejection with the
  // documented Retry-After to that reset is evidence that this request was blocked by the IP limit.
  const ipReset = resetMs(response, 'ratelimit-freeorgip-reset', now);
  const ip = headerInt(response, 'ratelimit-freeorgip-remaining') === 0 && ipReset !== null &&
    retry !== null && Math.abs(retry - ipReset) <= 1000;
  if (ip) respect(ipReset);
  if (day) respect(zerionDayResetMs(response, now));
  if (month) respect(resetMs(response, 'ratelimit-org-month-reset', now));
  return new ZerionError(month ? 'month-exhausted' : day ? 'quota-exhausted' : ip ? 'ip-limited' : 'rate-limited', wait, burst);
}

const authorization = (apiKey: string) => 'Basic ' + Buffer.from(apiKey + ':', 'utf8').toString('base64');

async function request(url: string, apiKey: string, fetcher: Fetcher, signal: AbortSignal | undefined, maxBytes: number): Promise<unknown> {
  const timed = anySignal([signal], TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetcher(url, {
      method: 'GET', headers: { accept: 'application/json', authorization: authorization(apiKey) },
      redirect: 'manual', cache: 'no-store', signal: timed,
    });
  } catch { throw new ZerionError('network'); }
  if (!response.ok || response.redirected) {
    void response.body?.cancel().catch(() => {});
    const status = response.status;
    if (status === 401) throw new ZerionError('unauthorized');
    if (status === 400) throw new ZerionError('rejected');
    if (status === 429) throw rateLimitError(response);
    if (status === 503) throw new ZerionError('preparing', retryAfterMs(response));
    throw new ZerionError(status >= 500 ? 'server' : 'invalid');
  }
  try { return await readJsonResponse(response, { maxBytes, signal: timed }); }
  catch (error) {
    if (error instanceof ExchangeResponseError && error.code !== 'aborted') throw new ZerionError('invalid');
    throw new ZerionError('network');
  }
}

/** One key check (GET /v1/chains/): resolves when Zerion accepts the key. */
export async function verifyZerionKey(apiKey: string, fetcher: Fetcher = fetch, signal?: AbortSignal): Promise<void> {
  const data = await request(`${BASE}/chains/`, apiKey, fetcher, signal, CHAINS_MAX_BYTES);
  if (!object(data) || !Array.isArray(data.data)) throw new ZerionError('invalid');
}

type Position = { chain: ZerionChain; coin: string; place: string; type: string; quantity: number; price: number | null; value: number | null };

function position(item: unknown): Position | null {
  if (!object(item) || !object(item.attributes)) throw new ZerionError('invalid');
  const attributes = item.attributes, relationships = object(item.relationships) ? item.relationships : {};
  const chainData = object(relationships.chain) && object(relationships.chain.data) ? relationships.chain.data : null;
  const chain = typeof chainData?.id === 'string' && Object.hasOwn(ZERION_CHAINS, chainData.id) ? chainData.id as ZerionChain : null;
  if (!chain) return null;
  const flags = object(attributes.flags) ? attributes.flags : {};
  const fungible = object(attributes.fungible_info) ? attributes.fungible_info : {};
  const fungibleFlags = object(fungible.flags) ? fungible.flags : {};
  if (flags.displayable === false || flags.is_trash === true || fungibleFlags.is_trash === true) return null;
  const rawType = typeof attributes.position_type === 'string' ? attributes.position_type : '';
  const loan = rawType === 'loan';
  const type = Object.hasOwn(POSITION_TYPES, rawType) ? POSITION_TYPES[rawType]! : '其他';
  const quantityInfo = object(attributes.quantity) ? attributes.quantity : {};
  let quantity = finiteNumber(quantityInfo.float);
  if (quantity === null && typeof quantityInfo.numeric === 'string' && /^-?\d{1,40}(?:\.\d{1,40})?$/.test(quantityInfo.numeric)) {
    const parsed = Number(quantityInfo.numeric);
    quantity = Number.isFinite(parsed) ? parsed : null;
  }
  const price = finiteNumber(attributes.price);
  const value = finiteNumber(attributes.value);
  const application = object(attributes.application_metadata) ? attributes.application_metadata : {};
  const protocol = nameText(attributes.protocol) ?? nameText(application.name);
  const place = protocol ?? (rawType === 'wallet' ? '钱包' : '未知协议');
  const coin = symbolText(fungible.symbol) ?? nameText(fungible.name) ?? nameText(attributes.name) ?? '未知代币';
  const amount = quantity === null ? 0 : Math.abs(quantity);
  return {
    chain, coin, place, type,
    quantity: loan ? -amount : quantity ?? 0,
    price: price !== null && price >= 0 ? price : null,
    value: value === null ? null : loan ? -Math.abs(value) : value,
  };
}

/**
 * Sums Zerion's positions of one address. A loan counts negative; a position without a reliable value is listed with
 * price 0 and not counted. More than ZERION_DETAIL_LIMIT rows keep the largest by absolute value plus one line for the rest.
 */
export function parseZerionPositions(data: unknown, receivedAt: number): ZerionRead {
  if (!object(data) || !Array.isArray(data.data) || data.data.length > ZERION_MAX_POSITIONS) throw new ZerionError('invalid');
  const positions = (data.data as unknown[]).map(position).filter((item): item is Position => item !== null);
  let total = 0;
  const rows: Balance[] = positions.map(item => {
    const valued = item.value !== null;
    if (valued) total += item.value!;
    const rawFallback = valued && item.quantity !== 0 ? Math.abs(item.value! / item.quantity) : 0;
    const price = valued ? (item.price ?? (Number.isFinite(rawFallback) ? rawFallback : 0)) : 0;
    return {
      coin: item.coin, account: `${ZERION_CHAINS[item.chain]} · ${item.place} · ${item.type}`, quantity: item.quantity,
      price, value: valued ? item.value! : 0,
    };
  }).sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
  if (!Number.isFinite(total)) throw new ZerionError('invalid');
  const details = rows.length > ZERION_DETAIL_LIMIT ? rows.slice(0, ZERION_DETAIL_LIMIT) : rows;
  if (rows.length > ZERION_DETAIL_LIMIT) {
    const rest = rows.slice(ZERION_DETAIL_LIMIT);
    details.push({ coin: '多项', account: `其余 ${rest.length} 项`, quantity: 0, price: 0, value: rest.reduce((sum, row) => sum + row.value, 0) });
  }
  return { total: total === 0 ? 0 : total, details, updatedAt: new Date(receivedAt).toISOString() };
}

function resolveZerionNextUrl(rawNext: unknown, expectedPath: string): string | null {
  if (rawNext === undefined || rawNext === null) return null;
  if (typeof rawNext !== 'string' || !rawNext.trim()) throw new ZerionError('invalid');
  let parsed: URL;
  try { parsed = new URL(rawNext); } catch { throw new ZerionError('invalid'); }
  if (parsed.origin !== 'https://api.zerion.io' || parsed.pathname !== expectedPath) {
    throw new ZerionError('invalid');
  }
  return parsed.href;
}

/** The wallet's positions on the four chains. The address must be 0x and 40 hex digits; it is sent only in the path. */
export async function readZerionPositions(apiKey: string, address: string, fetcher: Fetcher = fetch, signal?: AbortSignal, now: () => number = Date.now): Promise<ZerionRead> {
  if (!ADDRESS.test(address)) throw new ZerionError('rejected');
  const startedAt = now();
  const expectedPath = `/v1/wallets/${address}/positions/`;
  const query = `currency=usd&filter[positions]=no_filter&filter[chain_ids]=${CHAIN_IDS}&filter[trash]=only_non_trash&sort=value`;
  let nextUrl: string | null = `${BASE}/wallets/${address}/positions/?${query}`;
  const seenUrls = new Set<string>();
  const allItems: unknown[] = [];
  const seenPositions = new Map<string, Json>();
  let rawCount = 0;

  while (nextUrl !== null) {
    if (seenUrls.has(nextUrl)) throw new ZerionError('invalid');
    seenUrls.add(nextUrl);
    const page = await request(nextUrl, apiKey, fetcher, signal, MAX_BYTES);
    if (!object(page) || !Array.isArray(page.data)) throw new ZerionError('invalid');
    rawCount += page.data.length;
    if (rawCount > ZERION_MAX_POSITIONS) throw new ZerionError('invalid');
    const links = page.links;
    if (links !== undefined && links !== null && !object(links)) throw new ZerionError('invalid');
    nextUrl = object(links) ? resolveZerionNextUrl(links.next, expectedPath) : null;
    if (nextUrl !== null && !page.data.length) throw new ZerionError('invalid');
    for (const item of page.data) {
      if (!object(item) || typeof item.id !== 'string' || !item.id.trim() || typeof item.type !== 'string' || !item.type.trim()) {
        if (nextUrl !== null || seenUrls.size > 1) throw new ZerionError('invalid');
      } else {
        const key = JSON.stringify([item.type, item.id]);
        const prior = seenPositions.get(key);
        if (prior !== undefined) {
          if (!isDeepStrictEqual(prior, item)) throw new ZerionError('invalid');
          continue;
        }
        seenPositions.set(key, item);
      }
      allItems.push(item);
    }
  }

  return parseZerionPositions({ data: allItems }, startedAt);
}

/** Portfolio with no_filter is a standard request. Its totals include DeFi and cover ALL chains.
 * Reconcile the breakdown before selecting the same four chains; never substitute the unfiltered total. */
export async function readZerionPortfolio(apiKey: string, address: string, fetcher: Fetcher = fetch, signal?: AbortSignal, now: () => number = Date.now): Promise<ZerionRead> {
  if (!ADDRESS.test(address)) throw new ZerionError('rejected');
  const data = await request(`${BASE}/wallets/${address}/portfolio?currency=usd&filter[positions]=no_filter`, apiKey, fetcher, signal, MAX_BYTES);
  if (!object(data) || data.errors !== undefined || !object(data.data) || data.data.type !== 'portfolio' || typeof data.data.id !== 'string' ||
      data.data.id.toLowerCase() !== address.toLowerCase() || !object(data.data.attributes)) throw new ZerionError('invalid');
  const { positions_distribution_by_chain: chains, positions_distribution_by_type: types, total } = data.data.attributes;
  const net = object(total) ? finiteNumber(total.positions) : null;
  if (!object(chains) || !object(types) || net === null) throw new ZerionError('invalid');
  const amount = (v: unknown) => {
    const n = finiteNumber(v);
    if (n === null) throw new ZerionError('invalid');
    return n;
  };
  const allChains = Object.values(chains).reduce<number>((sum, value) => sum + amount(value), 0);
  // A borrowed amount in the type breakdown can be unsigned. The chain values must already be net.
  const borrowed = Math.abs(amount(types.borrowed));
  const byType = amount(types.wallet) + amount(types.deposited) + amount(types.locked) + amount(types.staked) - borrowed;
  if (!Number.isFinite(allChains) || !Number.isFinite(byType) || Math.abs(allChains - net) >= 0.005 ||
      Math.abs(byType - net) >= 0.005 || (borrowed > 0 && !Object.keys(chains).length)) throw new ZerionError('invalid');
  const details: Balance[] = [];
  for (const [chain, name] of Object.entries(ZERION_CHAINS)) {
    if (!Object.hasOwn(chains, chain)) continue;
    const value = amount(chains[chain]);
    details.push({ coin: 'USD', account: name + ' · 链上净值', quantity: value, price: 1, value });
  }
  const value = details.reduce((sum, line) => sum + line.value, 0);
  if (!Number.isFinite(value)) throw new ZerionError('invalid');
  return { total: value, details, updatedAt: new Date(now()).toISOString(), summaryOnly: true };
}
