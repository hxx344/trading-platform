// 跨模块兼容 API 复用与互通配置（docs/global-risk.md 第 6 节）：
// - 仅持久化 <dataDir>/credential-reuse.json（0600 原子写），只保存消费端到源模块 ID 的引用关系，绝不落盘任何密钥或完整 UID
// - 后端强制维护静态白名单（拒绝任意策略间写密钥互通）；asset:gate 复用交易密钥只读须显式 confirmTradeKeyRead: true
// - 遵守 L207：每次读取均核对文件身份（非符号链接、非越权、大小上限），文件被删除或外部替换时即时生效
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AssetCredentialFallback } from '../asset/types.ts';
import { ContractError, exactKeys } from '../contracts.ts';

export const CREDENTIAL_REUSE_FILE = 'credential-reuse.json';
const MAX_FILE_BYTES = 16 * 1024;
const IS_WIN = process.platform === 'win32';

export type CredentialReuseConsumerId =
  | 'overview:gate'
  | 'overview:gate-crossex'
  | 'asset:gate'
  | 'asset:hyperliquid'
  | 'asset:bitget';

export type CredentialReuseProviderId =
  | 'crossex'
  | 'asset:gate'
  | 'native-spread:gate'
  | 'native-spread:hyperliquid'
  | 'native-spread:hl-xyz'
  | 'native-spread:bitget';

export type CredentialReuseChoice = 'auto' | 'off' | CredentialReuseProviderId;
export type CredentialReuseBoundary = 'readonly' | 'readonly_over_trade_key';
export type ProviderKeyKind = 'trade' | 'readonly' | 'public_address';

export interface GateReuseCredential {
  apiKey: string;
  apiSecret: string;
  uid?: string | null;
  apiKeyMasked?: string | null;
  revision: string;
  accountModeHint?: string | null;
}

export interface HyperliquidReuseAddress {
  walletAddress: string;
  revision: string;
}

export interface BitgetReuseCredential {
  apiKey: string;
  apiSecret: string;
  passphrase: string;
  accountMode: 'classic' | 'uta';
  uid?: string | null;
  apiKeyMasked?: string | null;
  revision: string;
  accountModeHint?: string | null;
}

export interface GateMarginCandidate {
  sourceId: 'crossex' | 'asset:gate';
  sourceLabel: string;
  apiKey: string;
  apiSecret: string;
  uidHint: string | null;
  uidMasked: string | null;
  revision: string;
}

export interface CredentialReuseProviders {
  crossex?: () => GateReuseCredential | null;
  assetGate?: () => GateReuseCredential | null;
  nativeGate?: () => GateReuseCredential | null;
  nativeHyperliquid?: () => HyperliquidReuseAddress | null;
  nativeHlXyz?: () => HyperliquidReuseAddress | null;
  nativeBitget?: () => BitgetReuseCredential | null;
  /** 返回资产账本自身是否已配置独立连接（仅用于视图展示，决定是否处于回退生效态）。 */
  assetOwnConfigured?: () => { gate: boolean; hyperliquid: boolean; bitget?: boolean };
}

export interface CredentialReuseProviderView {
  id: CredentialReuseProviderId;
  label: string;
  exchange: 'gate' | 'hyperliquid' | 'bitget';
  keyKind: ProviderKeyKind;
  available: boolean;
  maskedIdentity: string | null;
  accountModeHint: string | null;
  scopeNote: string;
}

export interface CredentialReuseChoiceView {
  id: CredentialReuseChoice;
  label: string;
  available: boolean;
  maskedIdentity: string | null;
  keyKind: ProviderKeyKind | null;
}

export interface CredentialReuseConsumerView {
  id: CredentialReuseConsumerId;
  label: string;
  moduleHref: string;
  boundary: CredentialReuseBoundary;
  defaultChoice: CredentialReuseChoice;
  selectedChoice: CredentialReuseChoice;
  effectiveProviderId: CredentialReuseProviderId | null;
  effectiveProviderLabel: string | null;
  ownConfigured: boolean;
  active: boolean;
  requiresTradeKeyConfirm: boolean;
  availableChoices: CredentialReuseChoiceView[];
  note: string;
}

export interface CredentialReuseStaticLink {
  id: string;
  label: string;
  kind: 'shared' | 'isolated';
  modules: string[];
  description: string;
}

export interface CredentialReuseView {
  updatedAt: string | null;
  configError: string | null;
  providers: CredentialReuseProviderView[];
  consumers: CredentialReuseConsumerView[];
  staticLinks: CredentialReuseStaticLink[];
}

export interface CredentialReuseOptions {
  dir: string;
  providers: CredentialReuseProviders;
  now?: () => number;
  onChange?: () => void;
  log?: (line: string) => void;
}

interface ProviderMeta {
  id: CredentialReuseProviderId;
  label: string;
  exchange: 'gate' | 'hyperliquid' | 'bitget';
  keyKind: ProviderKeyKind;
  defaultAccountModeHint: string;
  scopeNote: string;
}

interface ConsumerSpec {
  id: CredentialReuseConsumerId;
  label: string;
  moduleHref: string;
  boundary: CredentialReuseBoundary;
  defaultChoice: CredentialReuseChoice;
  allowedChoices: readonly CredentialReuseChoice[];
  autoOrder: readonly CredentialReuseProviderId[];
  note: string;
}

const PROVIDER_SPECS: readonly ProviderMeta[] = [
  {
    id: 'crossex',
    label: 'CrossEx 专用 Gate API',
    exchange: 'gate',
    keyKind: 'trade',
    defaultAccountModeHint: '统一账户 + CrossEx',
    scopeNote: '支持查询 Gate 统一/经典账户与 CrossEx 保证金（交易密钥，复用时仅发只读 GET）',
  },
  {
    id: 'asset:gate',
    label: '资产账本 · Gate 只读 API',
    exchange: 'gate',
    keyKind: 'readonly',
    defaultAccountModeHint: '只读密钥',
    scopeNote: '仅限只读查询；若未在 Gate 后台开启统一账户/合约只读权限，总览读取会明确提示 403',
  },
  {
    id: 'native-spread:gate',
    label: '原生跨所 · Gate 交易 API',
    exchange: 'gate',
    keyKind: 'trade',
    defaultAccountModeHint: '经典 USDT 永续',
    scopeNote: '经典 USDT 永续下单密钥；仅允许经二次确认后供资产账本只读同步总资产估值',
  },
  {
    id: 'native-spread:hyperliquid',
    label: '原生跨所 · Hyperliquid 交易地址',
    exchange: 'hyperliquid',
    keyKind: 'public_address',
    defaultAccountModeHint: '公开交易账户地址',
    scopeNote: '仅读取公开 0x 交易账户地址调用官方只读 info 接口，绝不读取或暴露 API 钱包私钥',
  },
  {
    id: 'native-spread:hl-xyz',
    label: '原生跨所 · Hyperliquid XYZ 地址',
    exchange: 'hyperliquid',
    keyKind: 'public_address',
    defaultAccountModeHint: '公开交易账户地址',
    scopeNote: '仅读取公开 0x 交易账户地址调用官方只读 info 接口，绝不读取或暴露 API 钱包私钥',
  },
  {
    id: 'native-spread:bitget',
    label: '原生跨所 · Bitget 交易 API',
    exchange: 'bitget',
    keyKind: 'trade',
    defaultAccountModeHint: '统一/经典账户',
    scopeNote: '原生跨所下单密钥；仅允许经二次确认后供资产账本只读同步总资产估值与链上充值地址核验',
  },
];

const PROVIDER_BY_ID = new Map<CredentialReuseProviderId, ProviderMeta>(
  PROVIDER_SPECS.map(item => [item.id, item]),
);

const CONSUMER_SPECS: readonly ConsumerSpec[] = [
  {
    id: 'overview:gate',
    label: '总览 · Gate 常规保证金（统一/经典）',
    moduleHref: '#/overview',
    boundary: 'readonly',
    defaultChoice: 'auto',
    allowedChoices: ['auto', 'off', 'crossex', 'asset:gate'],
    autoOrder: ['crossex', 'asset:gate'],
    note: '自动模式优先使用 CrossEx 的 Gate API，权限不足或未配置时回退至资产账本只读 Gate API。',
  },
  {
    id: 'overview:gate-crossex',
    label: '总览 · Gate CrossEx 保证金',
    moduleHref: '#/overview',
    boundary: 'readonly',
    defaultChoice: 'auto',
    allowedChoices: ['auto', 'off', 'crossex', 'asset:gate'],
    autoOrder: ['crossex', 'asset:gate'],
    note: 'Gate CrossEx 跨所全仓独立清算池；与 Gate 常规保证金独立展示，互不去重。',
  },
  {
    id: 'asset:gate',
    label: '资产账本 · Gate 估值同步',
    moduleHref: '#/asset',
    boundary: 'readonly_over_trade_key',
    defaultChoice: 'off',
    allowedChoices: ['off', 'crossex', 'native-spread:gate'],
    autoOrder: [],
    note: '仅当资产账本未配置独立 Gate 只读连接时动态生效（绝不写入 asset.sqlite）；复用交易密钥须二次确认。',
  },
  {
    id: 'asset:hyperliquid',
    label: '资产账本 · Hyperliquid 估值与持仓同步',
    moduleHref: '#/asset',
    boundary: 'readonly',
    defaultChoice: 'off',
    allowedChoices: ['off', 'native-spread:hyperliquid', 'native-spread:hl-xyz'],
    autoOrder: [],
    note: '仅当资产账本未配置独立 Hyperliquid 地址时动态生效；仅读取公开 0x 主账户地址，不接触私钥。',
  },
  {
    id: 'asset:bitget',
    label: '资产账本 · Bitget 估值与充值核验',
    moduleHref: '#/asset/connections',
    boundary: 'readonly_over_trade_key',
    defaultChoice: 'off',
    allowedChoices: ['off', 'native-spread:bitget'],
    autoOrder: [],
    note: '仅当资产账本未配置独立 Bitget 只读连接时动态生效（绝不写入 asset.sqlite）；复用交易密钥仅发只读 GET，须二次确认。',
  },
];

const CONSUMER_BY_ID = new Map<CredentialReuseConsumerId, ConsumerSpec>(
  CONSUMER_SPECS.map(item => [item.id, item]),
);

const STATIC_LINKS: readonly CredentialReuseStaticLink[] = [
  {
    id: 'oil-cex-shared',
    label: '原油配置静态共享（Binance / Bybit / OKX）',
    kind: 'shared',
    modules: ['原油/海力士/金油', '原生跨所', '除息套利', 'Apyx'],
    description: '已由系统配置静态复用同一交易所账户，并统一通过平台 L205 同账户标的仲裁隔离仓位归属。',
  },
  {
    id: 'variational-shared',
    label: '全局共享 Variational 会话',
    kind: 'shared',
    modules: ['资产账本', '行情监控', '原生跨所', 'DEX 价差'],
    description: '统一复用本机 0600 monitor-variational-session.json（支持 vr-ll-token 自动续期），无需逐页重复录入。',
  },
  {
    id: 'strategy-trade-key-isolated',
    label: '策略间下单交易密钥强制隔离',
    kind: 'isolated',
    modules: ['CrossEx', '原生跨所', '除息套利', 'Apyx', 'Bybit 期权'],
    description: '不同交易策略模块严禁自动互通下单密钥，防止统一/经典账户模式冲突、API 钱包 nonce 竞争及 L205 持仓归属混淆。',
  },
];

type StoredBindings = Record<CredentialReuseConsumerId, CredentialReuseChoice>;

interface StoredFile {
  version: 1;
  updatedAt: string | null;
  bindings: Partial<StoredBindings>;
}

const DEFAULT_BINDINGS: StoredBindings = {
  'overview:gate': 'auto',
  'overview:gate-crossex': 'auto',
  'asset:gate': 'off',
  'asset:hyperliquid': 'off',
  'asset:bitget': 'off',
};

const SAFE_OFF_BINDINGS: StoredBindings = {
  'overview:gate': 'off',
  'overview:gate-crossex': 'off',
  'asset:gate': 'off',
  'asset:hyperliquid': 'off',
  'asset:bitget': 'off',
};

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

export function maskCredentialIdentity(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^0x[0-9a-fA-F]{40}$/.test(trimmed)) {
    return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
  }
  if (trimmed.length > 8) return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
  if (trimmed.length > 4) return `***${trimmed.slice(-4)}`;
  return `${trimmed.slice(0, 1)}…`;
}

export function hashGateUid(uid: string | null | undefined): string | null {
  if (!uid) return null;
  const trimmed = uid.trim();
  if (!trimmed) return null;
  return createHash('sha256').update(trimmed).digest('hex');
}

function writeAtomic0600(file: string, content: string): void {
  const dir = dirname(file);
  const tmp = join(dir, `.${CREDENTIAL_REUSE_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let fd: number | null = null;
  try {
    fd = openSync(tmp, 'wx', 0o600);
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    if (!IS_WIN) {
      try { chmodSync(tmp, 0o600); } catch { /* best effort */ }
    }
    renameSync(tmp, file);
    if (!IS_WIN) {
      const dfd = openSync(dir, 'r');
      try { fsyncSync(dfd); } finally { closeSync(dfd); }
    }
  } catch (error) {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}

export function createCredentialReuseManager(options: CredentialReuseOptions) {
  const { dir, providers, now = Date.now, onChange, log } = options;
  const file = join(dir, CREDENTIAL_REUSE_FILE);

  let cachedIdentity: string | null = null;
  let cachedState: { bindings: StoredBindings; updatedAt: string | null; configError: string | null } = {
    bindings: { ...DEFAULT_BINDINGS },
    updatedAt: null,
    configError: null,
  };

  function readCurrentState(): { bindings: StoredBindings; updatedAt: string | null; configError: string | null } {
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(file, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        cachedIdentity = 'missing';
        cachedState = { bindings: { ...DEFAULT_BINDINGS }, updatedAt: null, configError: null };
        return cachedState;
      }
      cachedIdentity = null;
      cachedState = { bindings: { ...SAFE_OFF_BINDINGS }, updatedAt: null, configError: '无法读取复用配置文件状态，已安全停用所有可选复用' };
      return cachedState;
    }

    const identity = `${stat.dev}:${stat.ino}:${stat.uid}:${stat.gid}:${stat.mode}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}:${stat.nlink}`;
    if (cachedIdentity === identity) return cachedState;

    const failSafe = (msg: string, cacheId: string | null = identity) => {
      cachedIdentity = cacheId;
      cachedState = { bindings: { ...SAFE_OFF_BINDINGS }, updatedAt: null, configError: msg };
      log?.(`跨模块 API 复用配置异常：${msg}`);
      return cachedState;
    };

    if (stat.isSymbolicLink() || !stat.isFile()) {
      return failSafe('credential-reuse.json 须为普通文件（禁止符号链接），已安全降级为全部关闭');
    }
    if (stat.size > BigInt(MAX_FILE_BYTES)) {
      return failSafe('credential-reuse.json 体积超限，已安全降级为全部关闭');
    }
    if (!IS_WIN) {
      if (stat.nlink !== 1n) {
        return failSafe('credential-reuse.json 禁止硬链接，已安全降级为全部关闭');
      }
      if ((Number(stat.mode) & 0o077) !== 0) {
        return failSafe('credential-reuse.json 权限过宽（须为 0600），已安全降级为全部关闭');
      }
      if (typeof process.getuid === 'function' && stat.uid !== BigInt(process.getuid())) {
        return failSafe('credential-reuse.json 属主与服务账户不符，已安全降级为全部关闭');
      }
    }

    let rawText: string;
    let fd: number | null = null;
    try {
      const openFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
      fd = openSync(file, openFlags);
      const fstat = fstatSync(fd, { bigint: true });
      if (!fstat.isFile() || fstat.dev !== stat.dev || fstat.ino !== stat.ino) {
        return failSafe('credential-reuse.json 读取期间文件身份变化，已安全降级为全部关闭', null);
      }
      if (fstat.size > BigInt(MAX_FILE_BYTES)) {
        return failSafe('credential-reuse.json 体积超限，已安全降级为全部关闭', null);
      }
      if (!IS_WIN) {
        if (fstat.nlink !== 1n) {
          return failSafe('credential-reuse.json 禁止硬链接，已安全降级为全部关闭', null);
        }
        if ((Number(fstat.mode) & 0o077) !== 0) {
          return failSafe('credential-reuse.json 权限过宽（须为 0600），已安全降级为全部关闭', null);
        }
        if (typeof process.getuid === 'function' && fstat.uid !== BigInt(process.getuid())) {
          return failSafe('credential-reuse.json 属主与服务账户不符，已安全降级为全部关闭', null);
        }
      }
      rawText = readFileSync(fd, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        cachedIdentity = 'missing';
        cachedState = { bindings: { ...DEFAULT_BINDINGS }, updatedAt: null, configError: null };
        return cachedState;
      }
      if (code === 'ELOOP') {
        return failSafe('credential-reuse.json 须为普通文件（禁止符号链接），已安全降级为全部关闭', null);
      }
      return failSafe('无法安全读取 credential-reuse.json，已安全降级为全部关闭', null);
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return failSafe('credential-reuse.json 不是有效的 JSON，已安全降级为全部关闭');
    }

    if (!isPlainObject(parsed) || parsed.version !== 1 || !isPlainObject(parsed.bindings)) {
      return failSafe('credential-reuse.json 格式无效，已安全降级为全部关闭');
    }
    const rawBindings = parsed.bindings;
    const bindings: StoredBindings = { ...DEFAULT_BINDINGS };
    for (const [k, v] of Object.entries(rawBindings)) {
      const spec = CONSUMER_BY_ID.get(k as CredentialReuseConsumerId);
      if (!spec || typeof v !== 'string' || !spec.allowedChoices.includes(v as CredentialReuseChoice)) {
        return failSafe(`credential-reuse.json 包含不受支持的绑定项（${k.slice(0, 32)}），已安全降级为全部关闭`);
      }
      bindings[spec.id] = v as CredentialReuseChoice;
    }
    const updatedAt = typeof parsed.updatedAt === 'string' && Number.isFinite(Date.parse(parsed.updatedAt))
      ? parsed.updatedAt
      : null;

    cachedIdentity = identity;
    cachedState = { bindings, updatedAt, configError: null };
    return cachedState;
  }

  function readProviderLive(id: CredentialReuseProviderId): {
    available: boolean;
    maskedIdentity: string | null;
    accountModeHint: string | null;
    revision: string | null;
    gate?: GateReuseCredential;
    hl?: HyperliquidReuseAddress;
    bitget?: BitgetReuseCredential;
  } {
    const meta = PROVIDER_BY_ID.get(id)!;
    try {
      if (id === 'crossex') {
        const g = providers.crossex?.() ?? null;
        if (!g) return { available: false, maskedIdentity: null, accountModeHint: meta.defaultAccountModeHint, revision: null };
        return {
          available: true,
          maskedIdentity: maskCredentialIdentity(g.uid) ?? g.apiKeyMasked ?? maskCredentialIdentity(g.apiKey),
          accountModeHint: g.accountModeHint ?? meta.defaultAccountModeHint,
          revision: g.revision,
          gate: g,
        };
      }
      if (id === 'asset:gate') {
        const g = providers.assetGate?.() ?? null;
        if (!g) return { available: false, maskedIdentity: null, accountModeHint: meta.defaultAccountModeHint, revision: null };
        return {
          available: true,
          maskedIdentity: maskCredentialIdentity(g.uid) ?? g.apiKeyMasked ?? maskCredentialIdentity(g.apiKey),
          accountModeHint: g.accountModeHint ?? meta.defaultAccountModeHint,
          revision: g.revision,
          gate: g,
        };
      }
      if (id === 'native-spread:gate') {
        const g = providers.nativeGate?.() ?? null;
        if (!g) return { available: false, maskedIdentity: null, accountModeHint: meta.defaultAccountModeHint, revision: null };
        return {
          available: true,
          maskedIdentity: maskCredentialIdentity(g.uid) ?? g.apiKeyMasked ?? maskCredentialIdentity(g.apiKey),
          accountModeHint: g.accountModeHint ?? meta.defaultAccountModeHint,
          revision: g.revision,
          gate: g,
        };
      }
      if (id === 'native-spread:hyperliquid') {
        const h = providers.nativeHyperliquid?.() ?? null;
        if (!h) return { available: false, maskedIdentity: null, accountModeHint: meta.defaultAccountModeHint, revision: null };
        return {
          available: true,
          maskedIdentity: maskCredentialIdentity(h.walletAddress),
          accountModeHint: meta.defaultAccountModeHint,
          revision: h.revision,
          hl: h,
        };
      }
      if (id === 'native-spread:bitget') {
        const b = providers.nativeBitget?.() ?? null;
        if (!b) return { available: false, maskedIdentity: null, accountModeHint: meta.defaultAccountModeHint, revision: null };
        return {
          available: true,
          maskedIdentity: maskCredentialIdentity(b.uid) ?? b.apiKeyMasked ?? maskCredentialIdentity(b.apiKey),
          accountModeHint: b.accountModeHint ?? (b.accountMode === 'uta' ? '统一账户（UTA）' : '经典账户'),
          revision: b.revision,
          bitget: b,
        };
      }
      const h = providers.nativeHlXyz?.() ?? null;
      if (!h) return { available: false, maskedIdentity: null, accountModeHint: meta.defaultAccountModeHint, revision: null };
      return {
        available: true,
        maskedIdentity: maskCredentialIdentity(h.walletAddress),
        accountModeHint: meta.defaultAccountModeHint,
        revision: h.revision,
        hl: h,
      };
    } catch {
      return { available: false, maskedIdentity: null, accountModeHint: meta.defaultAccountModeHint, revision: null };
    }
  }

  function resolveEffectiveProvider(
    spec: ConsumerSpec,
    choice: CredentialReuseChoice,
    liveMap: Map<CredentialReuseProviderId, ReturnType<typeof readProviderLive>>,
  ): CredentialReuseProviderId | null {
    if (choice === 'off') return null;
    if (choice === 'auto') {
      for (const candidate of spec.autoOrder) {
        if (liveMap.get(candidate)?.available) return candidate;
      }
      return null;
    }
    return liveMap.get(choice)?.available ? choice : null;
  }

  function view(): CredentialReuseView {
    const state = readCurrentState();
    const liveMap = new Map<CredentialReuseProviderId, ReturnType<typeof readProviderLive>>();
    for (const meta of PROVIDER_SPECS) {
      liveMap.set(meta.id, readProviderLive(meta.id));
    }
    const ownAsset = (() => {
      try {
        const flags = providers.assetOwnConfigured?.();
        return { gate: Boolean(flags?.gate), hyperliquid: Boolean(flags?.hyperliquid), bitget: Boolean(flags?.bitget) };
      } catch {
        return { gate: false, hyperliquid: false, bitget: false };
      }
    })();

    const providerViews: CredentialReuseProviderView[] = PROVIDER_SPECS.map(meta => {
      const live = liveMap.get(meta.id)!;
      return {
        id: meta.id,
        label: meta.label,
        exchange: meta.exchange,
        keyKind: meta.keyKind,
        available: live.available,
        maskedIdentity: live.maskedIdentity,
        accountModeHint: live.accountModeHint,
        scopeNote: meta.scopeNote,
      };
    });

    const consumers: CredentialReuseConsumerView[] = CONSUMER_SPECS.map(spec => {
      const selectedChoice = state.bindings[spec.id];
      const ownConfigured = spec.id === 'asset:gate'
        ? ownAsset.gate
        : spec.id === 'asset:hyperliquid'
          ? ownAsset.hyperliquid
          : spec.id === 'asset:bitget'
            ? ownAsset.bitget
            : false;
      const effectiveProviderId = ownConfigured ? null : resolveEffectiveProvider(spec, selectedChoice, liveMap);
      const effectiveMeta = effectiveProviderId ? PROVIDER_BY_ID.get(effectiveProviderId) ?? null : null;
      const availableChoices: CredentialReuseChoiceView[] = spec.allowedChoices.map(choice => {
        if (choice === 'auto') {
          const anyAvail = spec.autoOrder.some(id => liveMap.get(id)?.available);
          return { id: 'auto', label: '自动优先（CrossEx → 资产只读）', available: anyAvail, maskedIdentity: null, keyKind: null };
        }
        if (choice === 'off') {
          return { id: 'off', label: '关闭复用', available: true, maskedIdentity: null, keyKind: null };
        }
        const meta = PROVIDER_BY_ID.get(choice)!;
        const live = liveMap.get(choice)!;
        return {
          id: choice,
          label: meta.label,
          available: live.available,
          maskedIdentity: live.maskedIdentity,
          keyKind: meta.keyKind,
        };
      });

      return {
        id: spec.id,
        label: spec.label,
        moduleHref: spec.moduleHref,
        boundary: spec.boundary,
        defaultChoice: spec.defaultChoice,
        selectedChoice,
        effectiveProviderId,
        effectiveProviderLabel: effectiveMeta?.label ?? null,
        ownConfigured,
        active: !ownConfigured && effectiveProviderId !== null,
        requiresTradeKeyConfirm: spec.boundary === 'readonly_over_trade_key',
        availableChoices,
        note: spec.note,
      };
    });

    return {
      updatedAt: state.updatedAt,
      configError: state.configError,
      providers: providerViews,
      consumers,
      staticLinks: STATIC_LINKS.map(item => ({ ...item, modules: [...item.modules] })),
    };
  }

  function update(raw: unknown): CredentialReuseView {
    const body = exactKeys(raw, ['bindings'], ['confirmTradeKeyRead']);
    if (body.confirmTradeKeyRead !== undefined && typeof body.confirmTradeKeyRead !== 'boolean') {
      throw new ContractError(400, 'invalid_reuse_binding', 'confirmTradeKeyRead 须为布尔值');
    }
    if (!isPlainObject(body.bindings)) {
      throw new ContractError(400, 'invalid_reuse_binding', 'bindings 须为键值对对象');
    }
    const entries = Object.entries(body.bindings);
    if (entries.length === 0) {
      throw new ContractError(400, 'invalid_reuse_binding', '至少提供一项复用绑定配置');
    }

    const current = readCurrentState();
    // 配置异常安全降级态下与 view() 展示保持一致（全 off 基底），避免单项保存静默切回 auto。
    const nextBindings: StoredBindings = { ...(current.configError ? SAFE_OFF_BINDINGS : current.bindings) };
    let needsTradeKeyConfirm = false;

    for (const [key, value] of entries) {
      const spec = CONSUMER_BY_ID.get(key as CredentialReuseConsumerId);
      if (!spec) {
        throw new ContractError(400, 'invalid_reuse_binding', `不支持跨模块复用目标：${key.slice(0, 48)}`);
      }
      if (typeof value !== 'string' || !spec.allowedChoices.includes(value as CredentialReuseChoice)) {
        throw new ContractError(400, 'invalid_reuse_binding', `目标「${spec.label}」不允许绑定至指定来源`);
      }
      const nextChoice = value as CredentialReuseChoice;
      if (spec.boundary === 'readonly_over_trade_key' && nextChoice !== 'off' && current.bindings[spec.id] !== nextChoice) {
        needsTradeKeyConfirm = true;
      }
      nextBindings[spec.id] = nextChoice;
    }

    if (needsTradeKeyConfirm && body.confirmTradeKeyRead !== true) {
      throw new ContractError(400, 'confirm_required', '启用「资产账本复用交易 API 只读」前须明确确认风险提示');
    }

    const updatedAt = new Date(now()).toISOString();
    // asset:bitget 为 off 时省略落盘键，确保未开启或关闭后回滚至 v0.433.1 零配置报错。
    const storedBindings: Partial<StoredBindings> = {
      'overview:gate': nextBindings['overview:gate'],
      'overview:gate-crossex': nextBindings['overview:gate-crossex'],
      'asset:gate': nextBindings['asset:gate'],
      'asset:hyperliquid': nextBindings['asset:hyperliquid'],
      ...(nextBindings['asset:bitget'] !== 'off' ? { 'asset:bitget': nextBindings['asset:bitget'] } : {}),
    };
    const payload: StoredFile = { version: 1, updatedAt, bindings: storedBindings };
    try {
      writeAtomic0600(file, `${JSON.stringify(payload, null, 2)}\n`);
    } catch {
      throw new ContractError(503, 'reuse_write_failed', '跨模块 API 复用配置落盘失败，请检查数据目录权限');
    }
    cachedIdentity = null;
    readCurrentState();
    try { onChange?.(); } catch { /* best effort */ }
    return view();
  }

  function resolveGateCandidates(consumerId: 'overview:gate' | 'overview:gate-crossex'): GateMarginCandidate[] {
    const state = readCurrentState();
    const choice = state.bindings[consumerId];
    if (choice === 'off') return [];
    const order: readonly ('crossex' | 'asset:gate')[] = choice === 'auto'
      ? ['crossex', 'asset:gate']
      : choice === 'crossex' || choice === 'asset:gate'
        ? [choice]
        : [];
    const list: GateMarginCandidate[] = [];
    for (const sourceId of order) {
      const live = readProviderLive(sourceId);
      if (!live.available || !live.gate) continue;
      const meta = PROVIDER_BY_ID.get(sourceId)!;
      list.push({
        sourceId,
        sourceLabel: meta.label,
        apiKey: live.gate.apiKey,
        apiSecret: live.gate.apiSecret,
        uidHint: live.gate.uid ?? null,
        uidMasked: live.maskedIdentity,
        revision: `${sourceId}:${live.gate.revision}`,
      });
    }
    return list;
  }

  function assetFallback(): AssetCredentialFallback {
    return {
      gate() {
        const state = readCurrentState();
        const choice = state.bindings['asset:gate'];
        if (choice !== 'crossex' && choice !== 'native-spread:gate') return null;
        const live = readProviderLive(choice);
        if (!live.available || !live.gate) return null;
        const meta = PROVIDER_BY_ID.get(choice)!;
        return {
          apiKey: live.gate.apiKey,
          apiSecret: live.gate.apiSecret,
          sourceId: choice,
          sourceLabel: meta.label,
          revision: `${choice}:${live.gate.revision}`,
        };
      },
      hyperliquid() {
        const state = readCurrentState();
        const choice = state.bindings['asset:hyperliquid'];
        if (choice !== 'native-spread:hyperliquid' && choice !== 'native-spread:hl-xyz') return null;
        const live = readProviderLive(choice);
        if (!live.available || !live.hl) return null;
        const meta = PROVIDER_BY_ID.get(choice)!;
        return {
          walletAddress: live.hl.walletAddress,
          sourceId: choice,
          sourceLabel: meta.label,
          revision: `${choice}:${live.hl.revision}`,
        };
      },
      bitget() {
        const state = readCurrentState();
        const choice = state.bindings['asset:bitget'];
        if (choice !== 'native-spread:bitget') return null;
        const live = readProviderLive(choice);
        if (!live.available || !live.bitget) return null;
        const meta = PROVIDER_BY_ID.get(choice)!;
        return {
          apiKey: live.bitget.apiKey,
          apiSecret: live.bitget.apiSecret,
          passphrase: live.bitget.passphrase,
          accountMode: live.bitget.accountMode,
          uid: live.bitget.uid ?? null,
          sourceId: choice,
          sourceLabel: meta.label,
          revision: `${choice}:${live.bitget.accountMode}:${live.bitget.revision}`,
        };
      },
      revision() {
        const state = readCurrentState();
        const gChoice = state.bindings['asset:gate'];
        const hChoice = state.bindings['asset:hyperliquid'];
        const bChoice = state.bindings['asset:bitget'];
        const gRev = (gChoice === 'crossex' || gChoice === 'native-spread:gate') ? (readProviderLive(gChoice).revision ?? 'none') : 'off';
        const hRev = (hChoice === 'native-spread:hyperliquid' || hChoice === 'native-spread:hl-xyz') ? (readProviderLive(hChoice).revision ?? 'none') : 'off';
        const bLive = bChoice === 'native-spread:bitget' ? readProviderLive(bChoice) : null;
        const bRev = bLive?.available && bLive.bitget ? `${bLive.bitget.accountMode}:${bLive.revision ?? 'none'}` : 'off';
        return `${state.updatedAt ?? ''}|${state.configError ?? ''}|g:${gChoice}:${gRev}|h:${hChoice}:${hRev}|b:${bChoice}:${bRev}`;
      },
    };
  }

  return {
    view,
    update,
    resolveGateCandidates,
    assetFallback,
  };
}

export type CredentialReuseManager = ReturnType<typeof createCredentialReuseManager>;
