// 安全加固服务接线层（docs/security-audit.md）：
// - 打开独立 security-audit.sqlite 与 totp.json（0o600，L207）；
// - 组装 TOTP、持久化登录限速、不可篡改审计链、高危二次校验与密钥轮换元数据追踪；
// - 暴露纯契约接口 SecurityHttpBridge 给 src/http.ts，保持 src/http.ts 零运行时耦合 src/security/*。
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { throttleAddress, verifyPassword, type PasswordHash } from '../login-password.ts';
import { registerModuleHttp } from '../module-routes.ts';
import type { ServiceSecrets } from './config.ts';
import { openSecurityDatabase, type SecurityDatabase } from '../security/db.ts';
import { openTotpManager, type TotpManager } from '../security/totp.ts';
import { createPersistentLoginThrottle, encodeStepUpThrottleKey, type PersistentLoginThrottle } from '../security/login-throttle.ts';
import { createAuditLogStore, type AuditLogStore } from '../security/audit-log.ts';
import { advanceUpdateFactorEpoch, createStepUpManager, type StepUpManager } from '../security/step-up.ts';
import { createKeyRotationTracker, type DiscoveredKeyMetadata, type KeyRotationTracker } from '../security/key-rotation.ts';
import { securityHttp } from '../security/http.ts';
import type { SecurityHttpBridge } from '../security/types.ts';

const MAX_SESSION_IPS = 256;
const MAX_ASSET_DISCOVERY_CACHE_DIRS = 32;

const assetDiscoveryCache = new Map<string, {
  sig: string;
  rows: readonly { exchange: string; parsedTs: number | null }[];
}>();

const DYNAMIC_CREDENTIAL_FILES: readonly { file: string; id: string; kind: 'api_key' | 'hot_wallet'; label: string }[] = [
  { file: 'apyx-wallet.json', id: 'wallet:apyx:cow', kind: 'hot_wallet', label: 'Apyx CoW 执行热钱包' },
  { file: 'apyx-flash-loop-wallet.json', id: 'wallet:apyx:flash-loop', kind: 'hot_wallet', label: 'Apyx 循环贷 Operator 热钱包' },
  { file: 'mev-wallet.json', id: 'wallet:mev:page', kind: 'hot_wallet', label: 'MEV 页面托管热钱包' },
  { file: 'crossex-koru-credentials.json', id: 'file:crossex-koru-credentials.json', kind: 'api_key', label: 'CrossEx 专户 Gate API Key' },
  { file: 'okx-account.json', id: 'file:okx-account.json', kind: 'api_key', label: '原生跨所 OKX API Key' },
  { file: 'gate-account.json', id: 'file:gate-account.json', kind: 'api_key', label: '原生跨所 Gate API Key' },
  { file: 'bitget-account.json', id: 'file:bitget-account.json', kind: 'api_key', label: '原生跨所 Bitget API Key' },
  { file: 'aster-account.json', id: 'file:aster-account.json', kind: 'api_key', label: '原生跨所 Aster API Key' },
  { file: 'hyperliquid-account.json', id: 'file:hyperliquid-account.json', kind: 'hot_wallet', label: 'Hyperliquid Agent 签名钱包' },
  { file: 'hl-xyz-account.json', id: 'file:hl-xyz-account.json', kind: 'hot_wallet', label: 'Hyperliquid XYZ Agent 签名钱包' },
  { file: 'lighter-account.json', id: 'file:lighter-account.json', kind: 'api_key', label: 'Lighter 主网交易凭据' },
  { file: 'rh-lighter-account.json', id: 'file:rh-lighter-account.json', kind: 'api_key', label: 'Lighter RH 交易凭据' },
  { file: 'exdiv-binance-account.json', id: 'file:exdiv-binance-account.json', kind: 'api_key', label: '除息套利独立 Binance API Key' },
  { file: 'exdiv-hl-account.json', id: 'file:exdiv-hl-account.json', kind: 'hot_wallet', label: '除息套利 Hyperliquid XYZ Agent 签名钱包' },
  { file: 'exdiv-bitget-koru-accounts.json', id: 'file:exdiv-bitget-koru-accounts.json', kind: 'api_key', label: '除息套利 Bitget 50× 四腿凭据池 API Keys' },
];

function safeMtimeMs(filePath: string | undefined, fallback: number): number {
  if (!filePath) return fallback;
  try {
    const stat = statSync(filePath);
    return Number.isFinite(stat.mtimeMs) && stat.mtimeMs > 0 ? Math.floor(stat.mtimeMs) : fallback;
  } catch {
    return fallback;
  }
}

/** 仅读取 asset.sqlite connections 表的非敏感连接名与更新时间，绝不读取 encrypted 列；文件与 -wal 未变化时直接复用缓存。 */
function discoverAssetConnectionMetadata(dir: string, fallbackNow: number): DiscoveredKeyMetadata[] {
  const assetDbPath = join(dir, 'asset.sqlite');
  if (!existsSync(assetDbPath)) {
    assetDiscoveryCache.delete(dir);
    return [];
  }
  let db: DatabaseSync | null = null;
  try {
    const stat = lstatSync(assetDbPath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      assetDiscoveryCache.delete(dir);
      return [];
    }
    const walStat = lstatSync(`${assetDbPath}-wal`, { throwIfNoEntry: false });
    if (walStat && walStat.isSymbolicLink()) {
      assetDiscoveryCache.delete(dir);
      return [];
    }
    const walPart = walStat && walStat.isFile() ? `${walStat.mtimeMs}:${walStat.size}` : 'none';
    const sig = `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.size}|${walPart}`;
    const cached = assetDiscoveryCache.get(dir);
    if (cached && cached.sig === sig) {
      return cached.rows.map(item => ({
        id: `asset:conn:${item.exchange}`,
        kind: 'api_key',
        label: `资产账本 ${item.exchange} 连接凭据`,
        source: 'asset.sqlite',
        createdAt: item.parsedTs ?? fallbackNow,
      }));
    }

    db = new DatabaseSync(assetDbPath, { readOnly: true });
    const table = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'connections'").get();
    if (!table) {
      assetDiscoveryCache.set(dir, { sig, rows: [] });
      return [];
    }
    const rows = db.prepare('SELECT exchange, updated_at FROM connections ORDER BY exchange ASC LIMIT 64').all();
    const parsedRows: { exchange: string; parsedTs: number | null }[] = [];
    for (const row of rows) {
      const exchange = String(row.exchange ?? '').trim();
      if (!exchange || exchange.startsWith('evm-') || exchange === 'variational') continue;
      const parsedTs = Date.parse(String(row.updated_at ?? ''));
      parsedRows.push({
        exchange,
        parsedTs: Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : null,
      });
    }
    if (assetDiscoveryCache.has(dir)) assetDiscoveryCache.delete(dir);
    assetDiscoveryCache.set(dir, { sig, rows: parsedRows });
    while (assetDiscoveryCache.size > MAX_ASSET_DISCOVERY_CACHE_DIRS) {
      const oldest = assetDiscoveryCache.keys().next().value;
      if (oldest !== undefined) assetDiscoveryCache.delete(oldest);
    }
    return parsedRows.map(item => ({
      id: `asset:conn:${item.exchange}`,
      kind: 'api_key',
      label: `资产账本 ${item.exchange} 连接凭据`,
      source: 'asset.sqlite',
      createdAt: item.parsedTs ?? fallbackNow,
    }));
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export function discoverRuntimeKeyMetadata({
  dir,
  secrets,
  secretsFile,
  now = Date.now,
}: {
  dir: string;
  secrets?: Partial<ServiceSecrets>;
  secretsFile?: string;
  now?: () => number;
}): DiscoveredKeyMetadata[] {
  const at = now();
  const secretsMtime = safeMtimeMs(secretsFile, at);
  const discovered: DiscoveredKeyMetadata[] = [];

  if (secrets?.exchanges) {
    for (const venue of secrets.exchanges.keys()) {
      discovered.push({
        id: `secrets:oil:${venue}`,
        kind: 'api_key',
        label: `双腿/原油 ${venue.toUpperCase()} API Key`,
        source: 'secrets.json',
        createdAt: secretsMtime,
      });
    }
  }
  if (secrets?.bybitOptions) {
    discovered.push({
      id: 'secrets:options:bybit',
      kind: 'api_key',
      label: '期权 Bybit API Key',
      source: 'secrets.json',
      createdAt: secretsMtime,
    });
  }
  if (secrets?.mev) {
    if ('controlToken' in secrets.mev) {
      discovered.push({
        id: 'secrets:mev:remote-token',
        kind: 'api_key',
        label: 'MEV 远端节点控制令牌',
        source: 'secrets.json',
        createdAt: secretsMtime,
      });
    } else {
      discovered.push({
        id: 'wallet:mev:local',
        kind: 'hot_wallet',
        label: 'MEV 本机热钱包',
        source: 'secrets.json',
        createdAt: secretsMtime,
      });
    }
  }

  for (const spec of DYNAMIC_CREDENTIAL_FILES) {
    const full = join(dir, spec.file);
    try {
      const stat = lstatSync(full, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
      const mtime = Number.isFinite(stat.mtimeMs) && stat.mtimeMs > 0 ? Math.floor(stat.mtimeMs) : at;
      discovered.push({
        id: spec.id,
        kind: spec.kind,
        label: spec.label,
        source: spec.file,
        createdAt: mtime,
      });
    } catch {
      /* ignore inaccessible entry */
    }
  }

  for (const assetItem of discoverAssetConnectionMetadata(dir, at)) {
    discovered.push(assetItem);
  }

  return discovered;
}

export interface SecurityRuntimeOptions {
  dir: string;
  password?: PasswordHash | null;
  secrets?: Partial<ServiceSecrets>;
  secretsFile?: string;
  now?: () => number;
  log?: (line: string) => void;
  stepUpTtlMs?: number;
  extraDiscoveredKeys?: () => readonly DiscoveredKeyMetadata[];
}

export interface SecurityRuntime {
  readonly database: SecurityDatabase;
  readonly totp: TotpManager;
  readonly throttle: PersistentLoginThrottle;
  readonly audit: AuditLogStore;
  readonly stepUp: StepUpManager;
  readonly keyRotation: KeyRotationTracker;
  readonly bridge: SecurityHttpBridge;
  close(): void;
}

export function createSecurityRuntime({
  dir,
  password = null,
  secrets,
  secretsFile,
  now = Date.now,
  log = line => process.stderr.write(`${line}\n`),
  stepUpTtlMs,
  extraDiscoveredKeys,
}: SecurityRuntimeOptions): SecurityRuntime {
  const database = openSecurityDatabase(dir);
  try {
    const totp = openTotpManager({ dir, now, log, beforeFactorChange: () => advanceUpdateFactorEpoch(database.db, now()) });
    const throttle = createPersistentLoginThrottle(database.db, { now });
    const audit = createAuditLogStore(database.db, { now });
    const loginPasswordEpoch = password
      ? createHash('sha256').update(JSON.stringify([
        'login-password-epoch',
        password.n,
        password.r,
        password.p,
        password.salt.toString('base64url'),
        password.key.toString('base64url'),
      ])).digest('hex')
      : 'none';
    const rawStepUp = createStepUpManager({
      db: database.db,
      totp,
      throttle,
      now,
      log,
      passwordEpoch: () => loginPasswordEpoch,
      ...(stepUpTtlMs !== undefined ? { ttlMs: stepUpTtlMs } : {}),
      ...(password ? {
        verifyLoginPassword: input => verifyPassword(input, password),
        hasLoginPassword: () => true,
      } : {
        hasLoginPassword: () => false,
      }),
    });
    const stepUp: StepUpManager = {
      ...rawStepUp,
      issue: input => rawStepUp.issue({
        ...input,
        ipKey: encodeStepUpThrottleKey(input.ipKey, input.sessionId),
      }),
    };
    const keyRotation = createKeyRotationTracker(database.db, {
      now,
      discover: () => [
        ...discoverRuntimeKeyMetadata({ dir, secrets, secretsFile, now }),
        ...(extraDiscoveredKeys ? extraDiscoveredKeys() : []),
      ],
    });
    // Initial non-secret metadata sync on boot.
    keyRotation.view();

    const sessionIps = new Map<string, string>();
    const observeClientIp = (sessionId: string, ip: string): void => {
      if (!sessionId) return;
      if (sessionIps.has(sessionId)) sessionIps.delete(sessionId);
      sessionIps.set(sessionId, ip);
      while (sessionIps.size > MAX_SESSION_IPS) {
        const oldest = sessionIps.keys().next().value;
        if (oldest !== undefined) sessionIps.delete(oldest);
      }
    };

    const routes = registerModuleHttp([
      securityHttp({
        totp,
        throttle,
        audit,
        stepUp,
        keyRotation,
        clientIp: sid => {
          const rawIp = sessionIps.get(sid);
          const normIp = rawIp && (rawIp.includes('.') || rawIp.includes(':')) ? throttleAddress(rawIp) : (rawIp ?? sid);
          return encodeStepUpThrottleKey(normIp, sid);
        },
      }),
    ]);

    const bridge: SecurityHttpBridge = {
      loginThrottle: {
        waitMs: key => throttle.waitMs(key),
        globalWaitMs: () => throttle.globalWaitMs(),
        failed: key => throttle.failed(key),
        succeeded: key => throttle.succeeded(key),
        clearAll: () => throttle.clearAll(),
      },
      totp: {
        isEnabled: () => totp.isEnabled(),
        loadError: () => totp.loadError(),
        verify: code => totp.verify(code),
      },
      stepUp: {
        checkWrite: input => stepUp.checkWrite(input),
        // HTTP 宿主随即移除登录会话。安全库不可写时也必须继续退出，内存授权已先撤销。
        revokeSession(sid) {
          try { stepUp.revokeSession(sid); }
          catch { log('退出时未能从安全库移除本会话的持久化二次校验授权'); }
        },
        revokeAll() {
          try { stepUp.revokeAll(); }
          catch { log('全部注销时未能从安全库移除持久化二次校验授权'); }
        },
      },
      audit: {
        record: entry => {
          try {
            audit.append(entry);
          } catch (error) {
            log(`安全审计记录写入失败：${error instanceof Error ? error.message : String(error)}`);
          }
        },
      },
      observeClientIp,
      routes,
    };

    return {
      database,
      totp,
      throttle,
      audit,
      stepUp,
      keyRotation,
      bridge,
      close() {
        // 正常升级重启只清理进程内授权。登出和安全设置变化仍显式撤销更新授权。
        stepUp.clearVolatile();
        sessionIps.clear();
        database.close();
      },
    };
  } catch (error) {
    database.close();
    throw error;
  }
}
