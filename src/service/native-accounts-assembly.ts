// Native-spread venue account & market connector assembly extracted from src/service/main.ts.
// Keeps page-configured venue accounts (Variational, Hyperliquid, OKX, Aster, Bitget, Gate, Lighter, Lighter RH,
// Hyperliquid XYZ), cross-module conflict checks, and account binding synchronization in one cohesive module.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { VenueConnector } from '../connector.ts';
import { CEX_VENUES, ContractError, VENUES, VENUE_NAMES, type AccountBinding, type CexVenue, type Venue } from '../contracts.ts';
import { addressOf } from '../core/secp256k1.ts';
import type { Executor } from '../executor.ts';
import { nativeAdlClaims } from '../legs/native-adl-claims.ts';
import { createAsterConnector } from '../live/aster.ts';
import { createAsterAccount, verifyAsterAccount } from '../live/aster-account.ts';
import { createAsterMarket } from '../live/aster-market.ts';
import { createBitgetConnector, createBitgetSignedGet } from '../live/bitget.ts';
import { createBitgetAccount, verifyBitgetAccount } from '../live/bitget-account.ts';
import { createBitgetMarket } from '../live/bitget-market.ts';
import { createGateConnector } from '../live/gate.ts';
import { createGateAccount, verifyGateAccount } from '../live/gate-account.ts';
import { createGateMarket } from '../live/gate-market.ts';
import { createHlXyzConnector, createHyperliquidConnector } from '../live/hyperliquid.ts';
import { createHlXyzAccount, createHyperliquidAccount, verifyHyperliquidAgent, type HyperliquidAccountTarget } from '../live/hyperliquid-account.ts';
import { createHyperliquidMarket, createHyperliquidXyzVenueMarket } from '../live/hyperliquid-market.ts';
import { createLighterConnector } from '../live/lighter.ts';
import { createLighterAccount } from '../live/lighter-account.ts';
import { createLighterMarket } from '../live/lighter-market.ts';
import { createDynamicOkxConnector } from '../live/okx.ts';
import { createManagedOkxAccountHandler, createOkxAccount, maskOkx, OKX_ACCOUNT_FILE, verifyOkxAccount, type OkxAccountMode } from '../live/okx-account.ts';
import { createVariationalConnector } from '../live/variational.ts';
import type { MarketClient } from '../market/ipc.ts';
import type { PerpetualMonitor } from '../monitor/perpetual.ts';
import { createVariationalSession, type VariationalAccountTarget } from '../monitor/variational-session.ts';
import { createVariationalFetch } from '../monitor/variational-transport.ts';
import { createNativeSpreadDetails, type NativeVenueMarket } from '../native-spread/details.ts';
import { createNativeSpreadFunding } from '../native-spread/funding.ts';
import type { NativeAccountVenue } from '../native-spread/module-http.ts';
import type { VariationalFetcher } from '../vendor/variational-market.mjs';
import type { ServiceConfig, ServiceSecrets } from './config.ts';
import type { ExDivArbManager } from './exdiv-arb.ts';
import { useMarketBooks } from './market-books.ts';
import type { OilRuntime } from './oil.ts';
import type { prepareObserverModules } from './observer-modules.ts';

export function syncVariationalAccount(
  executor: Pick<Executor, 'registerAccount' | 'unregisterAccount'>,
  target: VariationalAccountTarget,
  onRemovalBlocked: () => void,
): void {
  if (target.action === 'unregister') {
    if (!executor.unregisterAccount('variational')) onRemovalBlocked();
  } else if (target.action === 'register') {
    executor.registerAccount({
      venue: 'variational',
      environment: 'mainnet',
      accountId: target.address,
      accountMode: 'one-way',
      credentialVersion: target.credentialVersion,
    });
  }
}

export function syncHyperliquidAccount(
  executor: Pick<Executor, 'registerAccount' | 'unregisterAccount'>,
  target: HyperliquidAccountTarget,
  onRemovalBlocked: () => void,
): void {
  if (target.action === 'unregister') {
    if (!executor.unregisterAccount('hyperliquid')) onRemovalBlocked();
  } else {
    executor.registerAccount({
      venue: 'hyperliquid',
      environment: 'mainnet',
      accountId: target.address,
      accountMode: 'one-way',
      credentialVersion: target.credentialVersion,
    });
  }
}

export type NativeVenueAccountTarget =
  | { action: 'unregister' }
  | { action: 'register'; accountId: string; accountMode?: string; credentialVersion: number };

export function syncNativeVenueAccount(
  executor: Pick<Executor, 'registerAccount' | 'unregisterAccount'>,
  venue: NativeAccountVenue,
  target: NativeVenueAccountTarget,
  onRemovalBlocked: () => void,
): void {
  if (target.action === 'unregister') {
    if (!executor.unregisterAccount(venue)) onRemovalBlocked();
  } else {
    executor.registerAccount({
      venue,
      environment: 'mainnet',
      accountId: target.accountId,
      accountMode: target.accountMode ?? 'one-way',
      credentialVersion: target.credentialVersion,
    });
  }
}

interface VenueMarketSource {
  contract(symbol: string, signal: AbortSignal, maxAgeMs?: number): Promise<{
    markPrice: string | null;
    indexPrice: string | null;
    fundingRate: string | null;
    fundingIntervalHours: number | null;
    nextFundingTime?: number | null;
    nextFundingAt?: number | null;
  }>;
  book(symbol: string, signal: AbortSignal): Promise<{
    bids: readonly { price: string; quantity: string }[];
    asks: readonly { price: string; quantity: string }[];
    sourceTime: number | null;
    rawSourceTime?: number | null;
  }>;
}

function nativeVenueMarket(market: VenueMarketSource): NativeVenueMarket {
  return {
    async contract(symbol, signal, maxAgeMs) {
      const { markPrice, indexPrice, fundingRate, fundingIntervalHours, nextFundingTime, nextFundingAt } = await market.contract(symbol, signal, maxAgeMs);
      return { markPrice, indexPrice, fundingRate, fundingIntervalHours, nextFundingAt: nextFundingAt ?? nextFundingTime ?? null };
    },
    async book(symbol, signal) {
      const book = await market.book(symbol, signal);
      // Do not disguise local receivedAt as exchange sourceTime when rawSourceTime is explicitly provided (#60 contract).
      const sourceTime = 'rawSourceTime' in book ? (book.rawSourceTime ?? null) : book.sourceTime;
      return { bids: book.bids, asks: book.asks, sourceTime };
    },
  };
}

function isVenue(value: unknown): value is Venue {
  return typeof value === 'string' && (VENUES as readonly string[]).includes(value);
}

function isEnvironment(value: unknown): value is AccountBinding['environment'] {
  return value === 'mainnet' || value === 'simulated';
}

/** Reads registered mainnet account bindings from SQLite without unsafe double casts. */
export function readStoredMainnetAccounts(db: DatabaseSync): AccountBinding[] {
  const rows = db.prepare(
    'SELECT venue, environment, account_id, account_mode, credential_version FROM accounts WHERE environment = ?',
  ).all('mainnet');
  const bindings: AccountBinding[] = [];
  for (const row of rows) {
    if (!isVenue(row.venue) || !isEnvironment(row.environment)) continue;
    if (typeof row.account_id !== 'string' || typeof row.account_mode !== 'string' || typeof row.credential_version !== 'number') continue;
    bindings.push({
      venue: row.venue,
      environment: row.environment,
      accountId: row.account_id,
      accountMode: row.account_mode,
      credentialVersion: row.credential_version,
    });
  }
  return bindings;
}

export interface NativeVenuesAssemblyInput {
  readonly config: ServiceConfig;
  readonly secrets: ServiceSecrets;
  readonly dir: string;
  readonly db: DatabaseSync;
  readonly oil?: OilRuntime;
  readonly configuredOilAccounts?: readonly AccountBinding[];
  readonly marketClient?: MarketClient;
  readonly varDirectory?: ReturnType<typeof prepareObserverModules>['varDirectory'];
  readonly fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  readonly oilFetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly okxFetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly monitorFetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly variationalFetch?: VariationalFetcher;
  readonly hyperliquidFetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly bitgetFetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly gateFetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly lighterFetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly rhLighterFetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly getExecutor: () => Executor | null;
  readonly getExdivArb: () => ExDivArbManager | undefined;
  readonly getPerpetual: () => PerpetualMonitor | null | undefined;
  readonly notifyJobFault: (text: string) => void;
  readonly log: (line: string) => void;
}

export function assembleNativeVenues(input: NativeVenuesAssemblyInput) {
  const {
    config, secrets, dir, db, oil, configuredOilAccounts, marketClient, varDirectory,
    fetchImpl, oilFetch, okxFetch, monitorFetch, variationalFetch, hyperliquidFetch,
    bitgetFetch, gateFetch, lighterFetch, rhLighterFetch,
    getExecutor, getExdivArb, getPerpetual, notifyJobFault, log,
  } = input;

  const varFetch = variationalFetch ?? createVariationalFetch();
  const storedVar = db.prepare(
    'SELECT account_id, credential_version FROM accounts WHERE venue = ? AND environment = ?',
  ).get('variational', 'mainnet') as { account_id: string; credential_version: number } | undefined;

  const hasActiveNativeRuleForAccount = (venue: Venue, accKey: string): boolean => {
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_spread_rules'").get();
    if (!hasTable) return false;
    const rows = db.prepare('SELECT json FROM native_spread_rules WHERE ended = 0').all() as { json?: unknown }[];
    for (const row of rows) {
      if (typeof row.json !== 'string') return true;
      try {
        const parsed = JSON.parse(row.json) as {
          ticket?: { longVenue?: unknown; shortVenue?: unknown };
          pair?: { longVenue?: unknown; shortVenue?: unknown };
          principals?: readonly { accountKey?: unknown }[];
        };
        if (Array.isArray(parsed.principals) && parsed.principals.some(p => p?.accountKey === accKey)) {
          return true;
        }
        const src = parsed.ticket ?? parsed.pair;
        if (!src || src.longVenue === venue || src.shortVenue === venue) {
          return true;
        }
      } catch {
        return true;
      }
    }
    return false;
  };

  const hasOpenLockForAccount = (accKey: string): boolean =>
    !!db.prepare('SELECT 1 FROM locks WHERE substr(resource, 1, ?) = ? LIMIT 1').get(accKey.length + 1, `${accKey}:`);

  const hasActiveAdlClaimForAccount = (accKey: string): boolean => {
    try {
      return nativeAdlClaims(db).some(claim => claim.accountKey === accKey);
    } catch {
      return true;
    }
  };

  let handoffStmt: ReturnType<DatabaseSync['prepare']> | false | null = null;
  const hasPendingNativeHandoffForAccount = (venue: Venue, accKey: string): boolean => {
    try {
      if (handoffStmt === null) {
        const jobCols = new Set((db.prepare('PRAGMA table_info(jobs)').all() as Array<{ name?: unknown }>).map(col => String(col.name)));
        const opCols = new Set((db.prepare('PRAGMA table_info(operations)').all() as Array<{ name?: unknown }>).map(col => String(col.name)));
        handoffStmt = jobCols.has('id') && jobCols.has('status') && jobCols.has('json')
          && opCols.has('job_id') && opCols.has('leg') && opCols.has('settled') && opCols.has('json')
          ? db.prepare(`SELECT 1 FROM operations o JOIN jobs j ON j.id = o.job_id
              WHERE j.status = 'attention'
                AND (
                  NOT json_valid(j.json)
                  OR NOT json_valid(o.json)
                  OR (
                    json_extract(j.json, '$.market') = 'native'
                    AND json_extract(j.json, '$.acknowledgedAt') IS NOT NULL
                    AND json_extract(o.json, '$.nativeManualAt') IS NULL
                    AND (o.settled = 0 OR json_extract(o.json, '$.nativePositionPending') = 1)
                    AND EXISTS (
                      SELECT 1 FROM json_each(j.json, '$.legs') l
                      WHERE (
                        json_extract(l.value, '$.index') = o.leg
                        OR (json_extract(l.value, '$.index') IS NULL AND l.key = o.leg)
                      )
                      AND (
                        json_extract(l.value, '$.accountKey') = ?
                        OR (json_extract(l.value, '$.accountKey') IS NULL AND json_extract(l.value, '$.venue') = ?)
                      )
                    )
                  )
                )
              LIMIT 1`)
          : false;
      }
      return handoffStmt !== false && Boolean(handoffStmt.get(accKey, venue));
    } catch {
      return true;
    }
  };

  const assertAccountChangeAllowed = (
    venue: Venue,
    current: { account_key: string; account_id: string; account_mode: string } | undefined,
    intent?: { action: 'update' | 'remove'; target?: { action?: string; accountId?: string; address?: string; accountMode?: string } },
  ): void => {
    if (!current) return;
    if (hasOpenLockForAccount(current.account_key) || hasActiveAdlClaimForAccount(current.account_key)) {
      throw new ContractError(409, 'account_busy', `该 ${VENUE_NAMES[venue]} 账户有未结束任务或 ADL 同步减仓原单待核，请先完成核对再更换或移除账户`);
    }
    if (!intent || intent.action === 'remove') {
      if (hasPendingNativeHandoffForAccount(venue, current.account_key)) {
        throw new ContractError(409, 'account_busy', `该 ${VENUE_NAMES[venue]} 账户仍有人工接管后待核实的原委托或持仓，请先刷新核实或确认人工处理后再移除账户`);
      }
      if (hasActiveNativeRuleForAccount(venue, current.account_key)) {
        throw new ContractError(409, 'account_busy', `该 ${VENUE_NAMES[venue]} 账户仍有未结束的原生跨所规则，请先平仓并停止规则后再移除账户`);
      }
      return;
    }
    if (intent.target !== undefined) {
      const nextId = intent.target.accountId ?? intent.target.address;
      const nextMode = intent.target.accountMode ?? 'one-way';
      if (intent.target.action !== 'register' || nextId !== current.account_id || nextMode !== current.account_mode) {
        if (hasPendingNativeHandoffForAccount(venue, current.account_key)) {
          throw new ContractError(409, 'account_busy', `该 ${VENUE_NAMES[venue]} 账户仍有人工接管后待核实的原委托或持仓，仅支持同 UID 同模式轮换密钥，请先刷新核实或确认人工处理后再更换账号或模式`);
        }
        if (hasActiveNativeRuleForAccount(venue, current.account_key)) {
          throw new ContractError(409, 'account_busy', `该 ${VENUE_NAMES[venue]} 账户仍有未结束的原生跨所规则，仅支持无锁期同 UID 轮换密钥，请先平仓并停止规则后再更换账号或模式`);
        }
      }
    }
  };

  const notifyVarRemovalBlocked = () => notifyJobFault('【执行账户】已移除 Variational 会话，但该钱包仍有未结束任务或活动规则，相关任务将转为人工处理');
  const checkVariationalAccountChange = (nextAddress: string | null, willChangeBinding: boolean): void => {
    if (!getExecutor()) return;
    const current = db.prepare(
      'SELECT account_key, account_id FROM accounts WHERE venue = ? AND environment = ?',
    ).get('variational', 'mainnet') as { account_key: string; account_id: string } | undefined;
    if (current && (willChangeBinding || !nextAddress || current.account_id !== nextAddress)) {
      if (hasOpenLockForAccount(current.account_key) || hasActiveAdlClaimForAccount(current.account_key)) {
        throw new ContractError(409, 'account_busy', '该 Variational 钱包有未结束任务或 ADL 同步减仓原单待核，请先完成核对再更换或移除钱包');
      }
    }
    if (current && (!nextAddress || current.account_id !== nextAddress)) {
      if (hasPendingNativeHandoffForAccount('variational', current.account_key)) {
        throw new ContractError(409, 'account_busy', '该 Variational 钱包仍有人工接管后待核实的原委托或持仓，请先刷新核实或确认人工处理后再更换或移除钱包');
      }
      if (hasActiveNativeRuleForAccount('variational', current.account_key)) {
        throw new ContractError(409, 'account_busy', '该 Variational 钱包仍有未结束的原生跨所规则，请先平仓并停止规则后再更换或移除钱包');
      }
    }
  };
  const rawVariationalSession = createVariationalSession({
    dir,
    fetcher: varFetch,
    initialBinding: storedVar ? { address: storedVar.account_id, credentialVersion: storedVar.credential_version } : undefined,
    beforeSave: checkVariationalAccountChange,
    onChange: target => {
      const exec = getExecutor();
      if (exec) syncVariationalAccount(exec, target, notifyVarRemovalBlocked);
    },
    log,
  });
  const variationalSession: typeof rawVariationalSession = {
    ...rawVariationalSession,
    async remove(removeInput: unknown) {
      const body = removeInput as { revision?: unknown } | null;
      if (
        body && typeof body === 'object' && !Array.isArray(body)
        && Object.keys(body).length === 1 && Object.hasOwn(body, 'revision')
        && Number.isSafeInteger(body.revision) && (body.revision as number) >= 0
        && body.revision === rawVariationalSession.current().revision
      ) {
        checkVariationalAccountChange(null, true);
      }
      return rawVariationalSession.remove(removeInput);
    },
  };

  const varConnector = createVariationalConnector({
    session: variationalSession,
    fetcher: varFetch,
    statsLookup: base => {
      const detail = varDirectory?.listingDetail(base);
      return detail ? {
        symbol: detail.listing.symbol,
        contractType: detail.listing.contractType,
        category: detail.listing.category,
        fundingIntervalS: detail.listing.fundingIntervalS,
        markPrice: detail.livePrice.markPrice ?? detail.listing.markPrice,
        confirmedRwaKind: detail.confirmedRwaKind ?? null,
      } : null;
    },
  });

  let hlXyzAccountRef: ReturnType<typeof createHlXyzAccount> | undefined;

  const hyperliquidMarket = createHyperliquidMarket(hyperliquidFetch ? { fetchImpl: hyperliquidFetch } : {});
  const hyperliquidRow = () => db.prepare(
    'SELECT account_key, account_id, account_mode, credential_version FROM accounts WHERE venue = ? AND environment = ?',
  ).get('hyperliquid', 'mainnet') as { account_key: string; account_id: string; account_mode: string; credential_version: number } | undefined;

  const hyperliquidAccount = createHyperliquidAccount({
    dir,
    verify: (key, signal) => {
      const signer = addressOf(key.privateKey).toLowerCase();
      const exdivSigners = new Set((getExdivArb()?.hlSignerAddresses() ?? []).map(a => a.toLowerCase()));
      if (exdivSigners.has(signer)) {
        throw new ContractError(409, 'hl_signer_conflict', '该 Hyperliquid API 钱包已被「除息套利」模块占用，请使用独立私钥以防 nonce 冲突');
      }
      return verifyHyperliquidAgent(hyperliquidMarket.info, key, signal);
    },
    reserved: candidate => {
      const xyzUsed = new Set(hlXyzAccountRef?.addresses() ?? []);
      if (xyzUsed.has(candidate.address.toLowerCase()) || xyzUsed.has(candidate.agent.toLowerCase())) {
        return '该 Hyperliquid 账户或 API 钱包已被「Hyperliquid XYZ」场所占用，请使用独立子账户与专用 API 钱包';
      }
      const exdivSigners = new Set((getExdivArb()?.hlSignerAddresses() ?? []).map(a => a.toLowerCase()));
      if (exdivSigners.has(candidate.agent.toLowerCase())) {
        return '该 Hyperliquid API 钱包已被「除息套利」模块占用，请使用独立私钥以防 nonce 冲突';
      }
      return null;
    },
    storedVersion: () => hyperliquidRow()?.credential_version ?? 0,
    beforeChange: intent => {
      const current = getExecutor() ? hyperliquidRow() : undefined;
      assertAccountChangeAllowed('hyperliquid', current, intent);
    },
    onChange: target => {
      const exec = getExecutor();
      if (exec) syncHyperliquidAccount(exec, target, () => notifyJobFault('【原生跨所】已移除 Hyperliquid 账户，但该账户仍有未结束任务，相关任务将转为人工处理'));
    },
    log,
  });

  const hlConnector = createHyperliquidConnector({
    credentials: hyperliquidAccount.credentials,
    market: hyperliquidMarket,
    ...(hyperliquidFetch ? { fetchImpl: hyperliquidFetch } : {}),
  });

  const venueRow = (venue: NativeAccountVenue) => db.prepare(
    'SELECT account_key, account_id, account_mode, credential_version FROM accounts WHERE venue = ? AND environment = ?',
  ).get(venue, 'mainnet') as { account_key: string; account_id: string; account_mode: string; credential_version: number } | undefined;

  const venueAccountHooks = (venue: NativeAccountVenue) => ({
    dir,
    storedVersion: () => venueRow(venue)?.credential_version ?? 0,
    beforeChange: (intent?: { action: 'update' | 'remove'; target?: { action?: string; accountId?: string; address?: string; accountMode?: string } }) => {
      const current = getExecutor() ? venueRow(venue) : undefined;
      assertAccountChangeAllowed(venue, current, intent);
    },
    log,
  });

  const venueChangeListeners = new Set<(venue: NativeAccountVenue) => void>();
  const venueAccountChanged = (venue: NativeAccountVenue, target: NativeVenueAccountTarget): void => {
    const exec = getExecutor();
    if (exec) syncNativeVenueAccount(exec, venue, target, () => notifyJobFault(`【原生跨所】已移除 ${VENUE_NAMES[venue]} 账户，但该账户仍有未结束任务，相关任务将转为人工处理`));
    for (const listener of venueChangeListeners) {
      try { listener(venue); } catch { /* best effort */ }
    }
  };

  // OKX 页面账户：若 config.oil（含模块开关关闭态）已静态托管 OKX，则保持只读托管以防与原油/海力士/金油冲突；否则启用独立 okx-account.json。
  const allOilAccounts = configuredOilAccounts ?? config.oil?.accounts ?? [];
  const oilAccountsByVenue = new Map<CexVenue, AccountBinding>(
    allOilAccounts.filter((item): item is AccountBinding & { venue: CexVenue } => (CEX_VENUES as readonly string[]).includes(item.venue))
      .map(item => [item.venue, item]),
  );
  const oilOkxAccount = oilAccountsByVenue.get('okx');
  const okxManagedByOil = Boolean(oilOkxAccount);
  const oilDisabled = Boolean(allOilAccounts.length > 0 && !config.oil);
  if (okxManagedByOil && existsSync(join(dir, OKX_ACCOUNT_FILE))) {
    log(`原生跨所：检测到 config.oil 已托管 OKX 账户，忽略数据目录中的 ${OKX_ACCOUNT_FILE}`);
  }
  let okxHasCreds: () => boolean = () => false;
  const okxHooks = venueAccountHooks('okx');
  const okxAccount = okxManagedByOil ? null : createOkxAccount({
    ...okxHooks,
    beforeChange: intent => {
      const exdiv = getExdivArb();
      const claims = exdiv?.bitgetKoruL205Claims?.() ?? [];
      const nativeBusy = claims.some(claim => claim.venue === 'okx' && claim.accountSource === 'native' && (claim.inFlight || claim.attention || claim.owning));
      if (nativeBusy) {
        throw new ContractError(
          409,
          'account_busy',
          '该 OKX 账户正被「除息套利（Bitget 50× 四腿）」占用且存在持仓或未结束任务，请先平仓/核清后再更换或移除',
        );
      }
      if (exdiv?.bitgetKoruDegradedReason && okxHasCreds()) {
        throw new ContractError(
          409,
          'account_busy',
          `除息套利（Bitget 50× 四腿）状态库降级（${exdiv.bitgetKoruDegradedReason}），暂无法确认该 OKX 账户是否空闲，请先恢复或核清后再更换或移除`,
        );
      }
      okxHooks.beforeChange(intent);
    },
    verify: (key, signal) => verifyOkxAccount(key, signal, okxFetch ? { fetchImpl: okxFetch } : {}),
    onChange: target => venueAccountChanged('okx', target),
  });
  okxHasCreds = () => Boolean(okxAccount?.credentials());
  const okxConnector = okxAccount ? createDynamicOkxConnector(okxAccount.credentials, okxFetch ? { fetchImpl: okxFetch } : {}) : null;
  if (okxConnector && marketClient) useMarketBooks(okxConnector, marketClient);
  const okxAccountHandler = okxAccount
    ? { view: okxAccount.view, update: okxAccount.update, remove: okxAccount.remove }
    : createManagedOkxAccountHandler({
      accountId: oilOkxAccount!.accountId,
      accountMode: oilOkxAccount!.accountMode as OkxAccountMode,
      active: Boolean(oil?.config.accounts.some(item => item.venue === 'okx')),
      oilDisabled,
    });
  const cexAccountsView = () => Object.fromEntries(CEX_VENUES.map(venue => {
    const oilEntry = oilAccountsByVenue.get(venue);
    const active = Boolean(oil?.config.accounts.some(item => item.venue === venue));
    return [venue, {
      venue,
      managedByOil: Boolean(oilEntry),
      oilDisabled: Boolean(oilEntry && !config.oil),
      active,
      accountIdMasked: maskOkx(oilEntry?.accountId),
      accountMode: oilEntry?.accountMode ?? null,
    }];
  }));

  // 原生跨所的 Aster 请求用自己的权重预算，不占主进程共享客户端的预算；账户与 API 钱包须与已下线配对保留的账户分开，nonce 互不相干。
  const asterMarket = createAsterMarket(fetchImpl ? { fetchImpl } : {});
  const asterAccount = createAsterAccount({
    ...venueAccountHooks('aster'),
    verify: (credentials, signal) => verifyAsterAccount(asterMarket.client, credentials, signal),
    onChange: target => venueAccountChanged('aster', target.action === 'register'
      ? { action: 'register', accountId: target.address, credentialVersion: target.credentialVersion }
      : target),
    reserved: () => [
      ...[...secrets.accounts.values()].map(account => ({ user: account.user, signer: account.signer })),
      ...(getExdivArb()?.hlSignerAddresses() ?? []).map(address => ({ user: address, signer: address })),
    ],
  });
  const asterConnector = createAsterConnector({ credentials: asterAccount.credentials, market: asterMarket, ...(fetchImpl ? { fetchImpl } : {}) });

  const bitgetMarket = createBitgetMarket(bitgetFetch ? { fetchImpl: bitgetFetch } : {});
  const bitgetSignedGet = createBitgetSignedGet({ market: bitgetMarket, ...(bitgetFetch ? { fetchImpl: bitgetFetch } : {}) });
  let bitgetHasCreds: () => boolean = () => false;
  const bitgetHooks = venueAccountHooks('bitget');
  const bitgetAccount = createBitgetAccount({
    ...bitgetHooks,
    beforeChange: intent => {
      const exdiv = getExdivArb();
      const claims = exdiv?.bitgetKoruL205Claims?.() ?? [];
      const nativeBusy = claims.some(claim => claim.venue === 'bitget' && claim.accountSource === 'native' && (claim.inFlight || claim.attention || claim.owning));
      if (nativeBusy) {
        throw new ContractError(
          409,
          'account_busy',
          '该 Bitget 账户正被「除息套利（Bitget 50× 四腿）」占用且存在持仓或未结束任务，请先平仓/核清后再更换或移除',
        );
      }
      if (exdiv?.bitgetKoruDegradedReason && bitgetHasCreds()) {
        throw new ContractError(
          409,
          'account_busy',
          `除息套利（Bitget 50× 四腿）状态库降级（${exdiv.bitgetKoruDegradedReason}），暂无法确认该 Bitget 账户是否空闲，请先恢复或核清后再更换或移除`,
        );
      }
      bitgetHooks.beforeChange(intent);
    },
    verify: (key, signal) => verifyBitgetAccount(bitgetSignedGet, key, signal),
    onChange: target => venueAccountChanged('bitget', target),
  });
  bitgetHasCreds = () => Boolean(bitgetAccount.credentials());
  const bitgetConnector = createBitgetConnector({ credentials: bitgetAccount.credentials, market: bitgetMarket, ...(bitgetFetch ? { fetchImpl: bitgetFetch } : {}) });

  // Gate 经典 USDT 永续账户。
  const gateMarket = createGateMarket(gateFetch ? { fetchImpl: gateFetch } : {});
  const gateAccount = createGateAccount({
    ...venueAccountHooks('gate'),
    verify: (key, signal) => verifyGateAccount(key, signal, gateFetch ? { fetchImpl: gateFetch } : {}),
    onChange: target => venueAccountChanged('gate', target),
  });
  const gateConnector = createGateConnector({ credentials: gateAccount.credentials, market: gateMarket, ...(gateFetch ? { fetchImpl: gateFetch } : {}) });

  // Lighter 主网（USDC）与 Lighter RH（USDG）独立账户与连接器（签名器下沉至 src/core/lighter-signer.ts）。
  const lighterMarket = createLighterMarket({ venue: 'lighter', ...(lighterFetch ? { fetchImpl: lighterFetch } : {}) });
  const lighterAccount = createLighterAccount({
    venue: 'lighter',
    ...venueAccountHooks('lighter'),
    ...(lighterFetch ? { fetchImpl: lighterFetch } : {}),
    onChange: target => venueAccountChanged('lighter', target),
  });
  const lighterConnector = createLighterConnector({ venue: 'lighter', credentials: lighterAccount.credentials, market: lighterMarket, ...(lighterFetch ? { fetchImpl: lighterFetch } : {}) });

  const rhLighterMarket = createLighterMarket({ venue: 'rh-lighter', ...(rhLighterFetch ? { fetchImpl: rhLighterFetch } : {}) });
  const rhLighterAccount = createLighterAccount({
    venue: 'rh-lighter',
    ...venueAccountHooks('rh-lighter'),
    ...(rhLighterFetch ? { fetchImpl: rhLighterFetch } : {}),
    onChange: target => venueAccountChanged('rh-lighter', target),
  });
  const rhLighterConnector = createLighterConnector({ venue: 'rh-lighter', credentials: rhLighterAccount.credentials, market: rhLighterMarket, ...(rhLighterFetch ? { fetchImpl: rhLighterFetch } : {}) });

  // Hyperliquid XYZ（trade.xyz HIP-3 股票/ETF 永续，USDC）：独立子账户与 API 钱包，与主盘及除息套利严格互斥。
  const hlXyzAccount = createHlXyzAccount({
    ...venueAccountHooks('hl-xyz'),
    verify: (key, signal) => {
      const signer = addressOf(key.privateKey).toLowerCase();
      const exdivSigners = new Set((getExdivArb()?.hlSignerAddresses() ?? []).map(a => a.toLowerCase()));
      if (exdivSigners.has(signer)) {
        throw new ContractError(409, 'hl_signer_conflict', '该 Hyperliquid API 钱包已被「除息套利」模块占用，请使用独立私钥以防 nonce 冲突');
      }
      return verifyHyperliquidAgent(hyperliquidMarket.info, key, signal);
    },
    reserved: candidate => {
      const mainUsed = new Set(hyperliquidAccount.addresses());
      if (mainUsed.has(candidate.address.toLowerCase()) || mainUsed.has(candidate.agent.toLowerCase())) {
        return '该 Hyperliquid 账户或 API 钱包已被「Hyperliquid」主盘场所占用，请使用独立子账户与专用 API 钱包';
      }
      const exdivSigners = new Set((getExdivArb()?.hlSignerAddresses() ?? []).map(a => a.toLowerCase()));
      if (exdivSigners.has(candidate.agent.toLowerCase())) {
        return '该 Hyperliquid API 钱包已被「除息套利」模块占用，请使用独立私钥以防 nonce 冲突';
      }
      return null;
    },
    onChange: target => venueAccountChanged('hl-xyz', target.action === 'register'
      ? { action: 'register', accountId: target.address, credentialVersion: target.credentialVersion }
      : target),
  });
  hlXyzAccountRef = hlXyzAccount;
  const hlXyzConnector = createHlXyzConnector({ credentials: hlXyzAccount.credentials, market: hyperliquidMarket, ...(hyperliquidFetch ? { fetchImpl: hyperliquidFetch } : {}) });
  const hlXyzVenueMarket = createHyperliquidXyzVenueMarket(hyperliquidMarket);

  const venueMarkets = {
    aster: nativeVenueMarket(asterMarket),
    bitget: nativeVenueMarket(bitgetMarket),
    gate: nativeVenueMarket(gateMarket),
    lighter: nativeVenueMarket(lighterMarket),
    'rh-lighter': nativeVenueMarket(rhLighterMarket),
    'hl-xyz': hlXyzVenueMarket,
  };
  const venueConnectors: VenueConnector[] = [
    ...(okxConnector ? [okxConnector] : []),
    asterConnector,
    bitgetConnector,
    gateConnector,
    lighterConnector,
    rhLighterConnector,
    hlXyzConnector,
  ];
  const configuredExternalVenues = (): Venue[] => [
    ...(variationalSession.view().configured ? ['variational' as const] : []),
    ...(hyperliquidAccount.view().configured ? ['hyperliquid' as const] : []),
    ...(okxAccount?.view().configured ? ['okx' as const] : []),
    ...(asterAccount.view().configured ? ['aster' as const] : []),
    ...(bitgetAccount.view().configured ? ['bitget' as const] : []),
    ...(gateAccount.view().configured ? ['gate' as const] : []),
    ...(lighterAccount.view().configured ? ['lighter' as const] : []),
    ...(rhLighterAccount.view().configured ? ['rh-lighter' as const] : []),
    ...(hlXyzAccount.view().configured ? ['hl-xyz' as const] : []),
  ];

  const nativeDetails = createNativeSpreadDetails({
    ...(oilFetch ?? monitorFetch ? { fetchImpl: oilFetch ?? monitorFetch } : {}),
    variationalFetch: varFetch,
    variationalSession,
    hyperliquidMarket,
    venueMarkets,
    connectors: [
      ...(oil?.connectors ?? []),
      ...(okxConnector ? [okxConnector] : []),
      varConnector,
      hlConnector,
      asterConnector,
      bitgetConnector,
      gateConnector,
      lighterConnector,
      rhLighterConnector,
      hlXyzConnector,
    ],
    accounts: () => readStoredMainnetAccounts(db),
    perpetualQuotes: () => getPerpetual()?.liveQuotes() ?? [],
    varScreenerDetail: base => varDirectory?.listingDetail(base) ?? null,
  });

  const nativeFunding = createNativeSpreadFunding({
    ...(oilFetch ?? monitorFetch ? { fetchImpl: oilFetch ?? monitorFetch } : {}),
    variationalFetch: varFetch,
    hyperliquidMarket,
    venueMarkets,
    perpetualQuotes: () => getPerpetual()?.liveQuotes() ?? [],
    varScreenerDetail: base => varDirectory?.listingDetail(base) ?? null,
  });

  const stopAllAccounts = (): void => {
    variationalSession.stop();
    hyperliquidAccount.stop();
    okxAccount?.stop();
    asterAccount.stop();
    bitgetAccount.stop();
    gateAccount.stop();
    lighterAccount.stop();
    rhLighterAccount.stop();
    hlXyzAccount.stop();
  };

  const rollbackAccountProbes = {
    hyperliquidRegistered: () => hyperliquidRow() !== undefined,
    okxPageRegistered: () => !okxManagedByOil && venueRow('okx') !== undefined,
    asterRegistered: () => venueRow('aster') !== undefined,
    bitgetRegistered: () => venueRow('bitget') !== undefined,
    gateRegistered: () => venueRow('gate') !== undefined,
    lighterRegistered: () => venueRow('lighter') !== undefined,
    rhLighterRegistered: () => venueRow('rh-lighter') !== undefined,
    hlXyzRegistered: () => venueRow('hl-xyz') !== undefined,
  };

  return {
    varFetch,
    variationalSession,
    varConnector,
    hyperliquidAccount,
    hlConnector,
    okxManagedByOil,
    okxAccount,
    okxAccountHandler,
    cexAccountsView,
    asterAccount,
    bitgetMarket,
    bitgetSignedGet,
    bitgetAccount,
    gateAccount,
    lighterAccount,
    rhLighterAccount,
    hlXyzAccount,
    venueConnectors,
    configuredExternalVenues,
    enableNativeSpreads: Boolean(varDirectory || okxAccount?.view().configured || configuredExternalVenues().length > 0),
    nativeDetails,
    nativeFunding,
    syncVenueAccounts() {
      okxAccount?.syncTradingAccount();
      asterAccount.syncTradingAccount();
      bitgetAccount.syncTradingAccount();
      gateAccount.syncTradingAccount();
      lighterAccount.syncTradingAccount();
      rhLighterAccount.syncTradingAccount();
      hlXyzAccount.syncTradingAccount();
    },
    stopAllAccounts,
    rollbackAccountProbes,
    onVenueAccountChange(listener: (venue: NativeAccountVenue) => void) {
      venueChangeListeners.add(listener);
      return () => { venueChangeListeners.delete(listener); };
    },
  };
}

export type NativeVenuesRuntime = ReturnType<typeof assembleNativeVenues>;
