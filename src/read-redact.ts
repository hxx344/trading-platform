// Masks account identifiers in the JSON a read-only token gets (docs/mcp.md 3.2), so they never leave the server. Two
// passes over every value: by value, any 0x hex string of 40 or more digits (an address, a transaction hash or a
// signature) in any string or object key; by field name, the whole value of an identifier field whatever its format.
// Each original becomes a stable alias (an HMAC of it under the token's key), so rows still match up across reads.
import { isImmutableView } from './read-view-server.ts';
import { redactClientAddresses, redactDiagnostic } from './redact-diagnostic.ts';
import { createHmac } from 'node:crypto';

export type AliasKind = 'acct' | 'addr' | 'tx';

/**
 * Field names (compared lowercased, without `_` and `-`) whose value identifies an account. Found in the responses of
 * the read-only routes (docs/mcp.md 3.1); a field added later that identifies an account belongs here too.
 */
export const IDENTIFIER_FIELDS: ReadonlySet<string> = new Set([
  // Wallets and signers (ASTER, on-chain, MEV executor contract, Apyx vault/operator, TokenRegime).
  'user', 'users', 'signer', 'signers', 'address', 'addresses', 'wallet', 'walletid', 'walletaddress', 'owner', 'trader', 'accountaddress', 'executor',
  'vaultaddress', 'operatoraddress', 'tradingaddress', 'expectedowner', 'flashbotsidentityaddress', 'recipientaddress', 'fromaddress', 'toaddress',
  // Exchange accounts: ids, uids (Gate `user_id`), the ***last4 forms (`account`, `mainAccountId`), custom account names/masks.
  // An object under one of these names is walked like any other.
  'account', 'accountid', 'accountids', 'accountuid', 'accountindex', 'accountname', 'mainaccountid', 'subaccount', 'subaccountid', 'subaccountids', 'subuid', 'uid', 'userid', 'masteruid', 'email',
  'maskedid', 'extramasked', 'oilbinancelabel',
  // DEX fills and pending probes can contain a 16-byte client order reference and an account/credential fingerprint.
  'cloid', 'accounthash', 'fingerprint', 'confirmtoken',
  // Parts of credentials and where the setup is reached: API key ids and suffixes (Gate, `hint`), monitor login, RPC host, Worker host/id, URLs.
  'apikey', 'apikeyid', 'keysuffix', 'apikeysuffix', 'hint', 'monitorusername', 'monitorurl', 'rpchost', 'wsrpchost', 'urlhost', 'workerid', 'blockscoutbaseurl', 'url',
]);

const fieldKey = (name: string): string => name.toLowerCase().replace(/[_-]/g, '');
/** True for a field name whose value is masked whatever it holds. */
export const identifierField = (name: string): boolean => IDENTIFIER_FIELDS.has(fieldKey(name));

// By value, anywhere in a string: 0x hex of 40+ digits (an address, a hash, a signature); a masked id `***1234`; and a
// number of 5+ digits right after a word naming an account (the venues' preflight errors in the log name UIDs), unless
// a unit follows it (`子账户 50000 USDT` is an amount).
const HEX_RUN = /0x[0-9a-f]{40,}/gi;
const CLOID_TEXT = /0x[0-9a-f]{32}(?![0-9a-f])/gi;
const DEX_CLIENT_NUMBERS = new Set(['clientid', 'firstclientid', 'lastclientid', 'knownhighwater', 'clientorderindex', 'clientorderindexes']);
// Bybit uses the same client reference in task.links, order.link and fill.orderLinkId. News links stay public.
const OPTION_ORDER_FIELDS = new Set(['link', 'links', 'orderlinkid', 'orderid', 'execid', 'conflictingorderid', 'conflictingexecutionid']);
// Exchange / client order & on-chain tx reference fields across modules (L215): masked uniformly across records.
const ORDER_REF_FIELDS = new Set([
  'orderid', 'clientorderid', 'remoteorderid', 'exchangeorderid', 'orderuid', 'orderhash', 'binanceorderid',
  'hedgeorderid', 'entryorderid', 'exitorderid', 'pendingid', 'iocid', 'pendingtrades', 'txhash', 'approvetxhash',
]);
// Order-bench and scalp diagnostics also reach service logs and queued notifications outside the DEX routes.
const CLIENT_NUMBER_TEXT = /((?:已核清|调仓)委托\s+|委托编号[\s:：=#]*|订单号[\s:：=#]*|原号[\s:：=#]*|自编号[\s:：=#]*|待核对起号\s+|未决单\s*#|clientId\s*[:=]\s*|orderbench:(?:pending|save):)(\d+)\b/gi;
// CrossEx recovery/conflict messages embed client order IDs (koru-* / cx-*) and leverage request UUIDs (L215).
const CROSSEX_ORDER_TEXT = /(?<![a-z0-9-])(?:koru-(?:(?:[a-z]{1,2}-)?[0-9a-f]{8}(?:-[0-9a-f]{4,}){0,5}|(?:f|m|r|i|h|br|bh)-[a-z0-9-]{4,})|cx-(?:(?:f|m|r|br|bh|adl|reb|reb-adl)-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}(?:-[0-9a-f]{16})?|(?:i|h)-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}-[0-9a-f]{16}))(?![a-z0-9-])/gi;
const CROSSEX_LEVERAGE_REQ_TEXT = /(杠杆请求\s+)([0-9a-f-]{8,})(?![0-9a-f-])/gi;
const MASKED_ID = /\*{3}[0-9A-Za-z]{1,8}\b/g;
const NAMED_NUMBER = /(UID|uid|Uid|用户|账户|子账户|account|Account)(\s*[:：#=]?\s*)(\d{5,})(?!\d|[.,]\d)(?!\s*(?:(?:USDT|USDC|USD|BTC|ETH|U|ms)(?![A-Za-z0-9\u4e00-\u9fff-])|美元|元|%))/g;
// A number in an identifier field is aliased only when the name says it is an id (`users: 3` is a count).
const NUMERIC_ID = /(id|ids|uid|user|account|owner|trader|signer|accountindex)$/;

const ALIAS_CACHE_MAX = 8_192;
const aliasMemoByKey = new WeakMap<Buffer, Map<string, string>>();

function getAliasTable(key: Buffer): Map<string, string> {
  let table = aliasMemoByKey.get(key);
  if (!table) {
    table = new Map<string, string>();
    aliasMemoByKey.set(key, table);
  }
  return table;
}

/** The alias of one original: `kind-` and the first 8 hex digits of its HMAC; hex is compared case-insensitively. */
export function aliasOf(key: Buffer, kind: AliasKind, original: string): string {
  const value = kind === 'acct' ? original : original.toLowerCase();
  const composite = `${kind}:${value}`;
  const table = getAliasTable(key);
  const hit = table.get(composite);
  if (hit !== undefined) return hit;
  const computed = `${kind}-${createHmac('sha256', key).update(composite).digest('hex').slice(0, 8)}`;
  if (table.size >= ALIAS_CACHE_MAX) {
    let evicted = 0;
    for (const k of table.keys()) {
      table.delete(k);
      if (++evicted >= 2_048) break;
    }
  }
  table.set(composite, computed);
  return computed;
}

export interface Redactor {
  /** A copy of `value` with the identifiers replaced; plain JSON data only (what the routes answer). */
  (value: unknown, path?: string): unknown;
}

const cleanDiagnostic = (textValue: string): string => redactClientAddresses(redactDiagnostic(textValue));
const DIAGNOSTIC_FIELD = /^(?:text|line|[a-z0-9]*message|[a-z0-9]*error|[a-z0-9]*reason|rejection|rejectionreason|detail|stack|[a-z0-9]*problem|[a-z0-9]*note|[a-z0-9]*halt|[a-z0-9]*fault|blocker|[a-z0-9]*blocked|entryblock|[a-z0-9]*notice|externalconflict|status)$/i;
const DIAGNOSTIC_LIST_FIELD = /^(?:[a-z0-9]*reasons|[a-z0-9]*errors|[a-z0-9]*problems|messages|notes|[a-z0-9]*blockers)$/i;
// Fixed slot/filter literals on `account` in `/api/varlighter/entropy-cost` are static role enums, not user identifiers.
const SCALP_ACCOUNT_ENUMS: ReadonlySet<string> = new Set(['all', 'entropy', 'entropy_scalp']);

const BASIC_TEXT_CANDIDATE = /0x|\*{3}|\d{5}/i;
const ORDER_TEXT_CANDIDATE = /0x|\*{3}|\d|koru-|cx-|原账户指纹|杠杆请求/i;
const PLAIN_PROP_NAME = /^[A-Za-z_$][A-Za-z0-9_$-]{0,38}$/;

interface FieldMeta {
  readonly fk: string;
  readonly isId: boolean;
  readonly isNumericId: boolean;
  readonly isDexClient: boolean;
  readonly isOptionOrder: boolean;
  readonly isOrderRef: boolean;
  readonly isDiagField: boolean;
  readonly isDiagList: boolean;
  readonly cleanPropKey: boolean;
}

const FIELD_META_MAX = 4_096;
const fieldMetaCache = new Map<string, FieldMeta>();

function getFieldMeta(name: string): FieldMeta {
  const hit = fieldMetaCache.get(name);
  if (hit !== undefined) return hit;
  const fk = fieldKey(name);
  const meta: FieldMeta = {
    fk,
    isId: IDENTIFIER_FIELDS.has(fk),
    isNumericId: NUMERIC_ID.test(fk),
    isDexClient: DEX_CLIENT_NUMBERS.has(fk),
    isOptionOrder: OPTION_ORDER_FIELDS.has(fk),
    isOrderRef: ORDER_REF_FIELDS.has(fk),
    isDiagField: DIAGNOSTIC_FIELD.test(name),
    isDiagList: DIAGNOSTIC_LIST_FIELD.test(name),
    cleanPropKey: PLAIN_PROP_NAME.test(name) && !ORDER_TEXT_CANDIDATE.test(name),
  };
  if (fieldMetaCache.size < FIELD_META_MAX) fieldMetaCache.set(name, meta);
  return meta;
}

interface ImmutableRedactedEntry {
  readonly masked: unknown;
  readonly aliases: readonly (readonly [string, string])[];
}

const immutableRedactedMemo = new WeakMap<object, WeakMap<Buffer, Map<string, ImmutableRedactedEntry>>>();

/** `seen` receives each alias with its original, for the page's lookup. */
export function createRedactor(key: Buffer, seen: (alias: string, original: string) => void = () => {}): Redactor {
  let recordingPairs: Map<string, string> | null = null;
  const alias = (kind: AliasKind, original: string): string => {
    const name = aliasOf(key, kind, original);
    const canonicalOrig = kind === 'acct' ? original : original.toLowerCase();
    if (recordingPairs) {
      recordingPairs.delete(name);
      recordingPairs.set(name, canonicalOrig);
    }
    seen(name, canonicalOrig);
    return name;
  };
  const cloidAlias = (value: string): string => {
    // orders.ts encodes a uint48 as a zero-padded, 16-byte cloid. Keep external 128-bit references intact for lookup.
    const canonical = /^0x0{20}[0-9a-f]{12}$/i.test(value) ? BigInt(value).toString() : value.toLowerCase();
    return alias('acct', canonical);
  };
  const numberInText = (_: string, prefix: string, digits: string): string => prefix + alias('acct', digits);
  const text = (value: string, includeOrders = false): string => {
    if (value.length < 4) return value;
    if (!(includeOrders ? ORDER_TEXT_CANDIDATE : BASIC_TEXT_CANDIDATE).test(value)) return value;
    const masked = value.replace(HEX_RUN, run => alias(run.length === 42 ? 'addr' : 'tx', run))
      .replace(MASKED_ID, id => alias('acct', id))
      .replace(NAMED_NUMBER, (_, word: string, gap: string, digits: string) => `${word}${gap}${alias('acct', digits)}`);
    if (!includeOrders) return masked;
    return masked.replace(CLOID_TEXT, cloidAlias)
      .replace(CLIENT_NUMBER_TEXT, numberInText)
      .replace(CROSSEX_ORDER_TEXT, ref => alias('acct', ref))
      .replace(CROSSEX_LEVERAGE_REQ_TEXT, (_, prefix: string, id: string) => prefix + alias('acct', id))
      .replace(/(订单\s+)(\d+)(?=，原账户指纹)/g, numberInText)
      .replace(/(原账户指纹\s+)([0-9a-f]{16})\b/gi, (_, prefix: string, hash: string) => prefix + alias('acct', hash));
  };
  const whole = (value: unknown, name: string, path: string, numericId = getFieldMeta(name).isNumericId): unknown => {
    if (typeof value === 'string') {
      if (value === '') return value;
      const meta = getFieldMeta(name);
      if (meta.fk === 'account' && SCALP_ACCOUNT_ENUMS.has(value)) return value;
      // An address in an identifier field keeps its own kind, so it gets the same alias as the same address elsewhere.
      if (value.length >= 42 && /^0x[0-9a-f]{40,}$/i.test(value)) return text(value);
      if ((meta.fk === 'cloid' || meta.isDexClient) && value.length === 34 && /^0x[0-9a-f]{32}$/i.test(value)) return cloidAlias(value);
      return alias('acct', value);
    }
    if (typeof value === 'number' || typeof value === 'bigint') return numericId ? alias('acct', String(value)) : value;
    if (Array.isArray(value)) return value.map(item => whole(item, name, path, numericId));
    if (value !== null && typeof value === 'object') return walk(value, path, name);
    return value;
  };
  const walk = (value: unknown, path = '', container = ''): unknown => {
    const dex = path.startsWith('/api/varlighter/');
    const optionsHistory = path === '/api/options/state' || path === '/api/options/performance';
    if (typeof value === 'string') {
      const containerMeta = container ? getFieldMeta(container) : null;
      return text(value, dex || Boolean(containerMeta && (containerMeta.isDiagField || containerMeta.isDiagList)));
    }
    if (Array.isArray(value)) return value.map(item => walk(item, path, container));
    if (value === null || typeof value !== 'object') return value;
    // toJSON (a Date) gives the value JSON.stringify would write.
    const plain = typeof (value as { toJSON?: unknown }).toJSON === 'function' ? (value as { toJSON(): unknown }).toJSON() : value;
    if (plain !== value) return walk(plain, path, container);
    const containerIsDiagList = container !== '' && getFieldMeta(container).isDiagList;
    const out: Record<string, unknown> = {};
    const obj = plain as Record<string, unknown>;
    for (const name in obj) {
      if (!Object.hasOwn(obj, name)) continue;
      const field = obj[name];
      const meta = getFieldMeta(name);
      const keyName = meta.cleanPropKey ? name : text(name, dex);
      // Only diagnostics contain transport details. Structured data such as a news link retains its API contract.
      const isDiag = typeof field === 'string' && (meta.isDiagField || containerIsDiagList);
      const isDiagList = Array.isArray(field) && meta.isDiagList;
      const cleaned = isDiag
        ? cleanDiagnostic(field)
        : isDiagList
          ? field.map(item => typeof item === 'string' ? cleanDiagnostic(item) : item)
          : field;
      if ((dex && meta.isDexClient)
        || (optionsHistory && meta.isOptionOrder)
        || meta.isOrderRef
        || (path === '/api/varlighter/entropy-cost' && container === 'fills' && (name === 'tid' || name === 'oid'))
        || (path === '/api/varlighter/order-bench' && container === 'probes' && name === 'oid')) {
        out[keyName] = whole(field, name, path, true);
      } else if (path === '/api/varlighter/accounts' && (container === 'trades' || container === 'funding') && name === 'id' && typeof field === 'string') {
        // accounts.ts uses venue:<exchange id> or venue-f:<exchange id> when an upstream ID exists.
        // The fallback keys also contain time/price/symbol segments and already mask embedded hashes by value.
        const direct = /^((?:entropy|entropy_scalp|xyz|lighter|rh)(?:-f)?):([^:]+)$/.exec(field);
        out.id = direct ? `${direct[1]}:${whole(direct[2], name, path)}` : text(field, true);
      } else {
        out[keyName] = meta.isId ? whole(cleaned, name, path, meta.isNumericId) : walk(cleaned, path, name);
      }
    }
    return out;
  };
  return (value: unknown, path = ''): unknown => {
    if (!isImmutableView(value)) return walk(value, path, '');
    let byKey = immutableRedactedMemo.get(value);
    if (!byKey) {
      byKey = new WeakMap();
      immutableRedactedMemo.set(value, byKey);
    }
    let byPath = byKey.get(key);
    if (!byPath) {
      byPath = new Map();
      byKey.set(key, byPath);
    }
    const hit = byPath.get(path);
    if (hit) {
      for (let i = 0; i < hit.aliases.length; i++) {
        const pair = hit.aliases[i]!;
        seen(pair[0], pair[1]);
      }
      return hit.masked;
    }
    const pairs = new Map<string, string>();
    const prevRecording = recordingPairs;
    recordingPairs = pairs;
    try {
      const masked = walk(value, path, '');
      if (byPath.size < 16) {
        byPath.set(path, { masked, aliases: [...pairs.entries()] });
      }
      return masked;
    } finally {
      recordingPairs = prevRecording;
    }
  };
}
