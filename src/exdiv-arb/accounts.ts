// 除息套利账户凭据管理（docs/exdiv-arb.md）。
// - Binance：默认复用工作台/原油模块已配置的 oil Binance 账户，也支持页面录入独立子账号（exdiv-binance-account.json，600 权限）。
// - Hyperliquid xyz:：页面录入独立 API 钱包凭据（exdiv-hl-account.json，600 权限），保存时核验 userRole/extraAgents 并防 signer 与其他模块撞车。
// - 严格遵循 L207：每次读取前核对磁盘文件身份（dev/ino/mode/mtimeMs/size），磁盘删除文件后立即清空内存缓存。
import { chmodSync, closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { addressOf } from '../core/secp256k1.ts';
import { ContractError, exactSecretKeys, type AccountBinding } from '../contracts.ts';
import { verifyHyperliquidAgent, HyperliquidAgentDenied } from '../live/hyperliquid-account.ts';
import { maskAddress } from '../live/venue-account-store.ts';
import type { LiveCredentials } from '../live/values.ts';
import type { HlXyzClient, HlXyzCredentials } from './hl-xyz-client.ts';
import {
  sanitizeErrorText, type ExDivAccountStatus, type ExDivAccountsView, type ExDivBinanceSource,
} from './types.ts';

export const EXDIV_BINANCE_ACCOUNT_FILE = 'exdiv-binance-account.json';
export const EXDIV_HL_ACCOUNT_FILE = 'exdiv-hl-account.json';

const ADDRESS_RE = /^0x[0-9a-f]{40}$/;
const PRIVATE_KEY_RE = /^0x[0-9a-f]{64}$/;
const MAX_FILE_BYTES = 4_096;

interface FileStamp {
  dev: number;
  ino: number;
  mode: number;
  mtimeMs: number;
  size: number;
}

interface SavedBinanceAccount {
  version: 1;
  apiKey: string;
  apiSecret: string;
  accountMode: 'standard' | 'portfolio-margin';
  updatedAt: string;
}

interface SavedHlAccount {
  version: 1;
  address: string;
  master?: string;
  privateKey: string;
  agent: string;
  validUntil: number;
  updatedAt: string;
}

export interface ExDivAccountsOptions {
  dataDir: string;
  oilBinanceBinding?: AccountBinding;
  oilBinanceCredentials?: LiveCredentials;
  hlClient: HlXyzClient;
  /** 验证专用 Binance 凭据有效性（可注入以便单测）。 */
  verifyBinance?: (creds: LiveCredentials, accountMode: 'standard' | 'portfolio-margin', signal: AbortSignal) => Promise<void>;
  /** 返回其他模块占用的 EVM/HL signer 或钱包地址，用于防止跨模块 nonce 冲突。 */
  otherWallets?: () => readonly string[];
  /** 检查是否允许修改/移除独立凭据；返回非空说明时返回 409 拒绝变更。 */
  activeLiveGuard?: (target: 'binance-dedicated' | 'hl-xyz') => string | null;
  /** 当磁盘 HL 凭据缺失或损坏时，核对候选 (address, master) 是否匹配活跃持仓/任务持久化的原账户（P1-8）。 */
  matchesActiveHlAccount?: (candidate: { address: string; master?: string }) => boolean;
  now?: () => number;
}

type StampRead =
  | { status: 'ok'; stamp: FileStamp }
  | { status: 'missing' }
  | { status: 'error'; message: string };

export interface ExDivAccountsManager {
  view(binanceSource: ExDivBinanceSource): ExDivAccountsView;
  saveDedicatedBinance(body: unknown, signal: AbortSignal): Promise<ExDivAccountStatus>;
  resetDedicatedBinance(): ExDivAccountStatus;
  saveHyperliquidXyz(body: unknown, signal: AbortSignal): Promise<ExDivAccountStatus>;
  resetHyperliquidXyz(): ExDivAccountStatus;
  resolveBinance(source: ExDivBinanceSource): { binding: AccountBinding; credentials: LiveCredentials } | null;
  resolveHl(): HlXyzCredentials | null;
  /** 返回已保存的 HL 账户地址/元信息（即使 API 钱包已过期，供无需签名的 /info 查单与核仓接口使用）。 */
  resolveHlForRead?(): HlXyzCredentials | null;
  hlSignerAddresses(): string[];
}

function maskApiKey(key: string): string {
  if (key.length <= 8) return `${key.slice(0, 2)}…${key.slice(-2)}`;
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

function readStamp(filePath: string): StampRead {
  try {
    const st = lstatSync(filePath);
    if (!st.isFile()) return { status: 'error', message: '凭据路径不是普通文件（拒绝符号链接或目录）' };
    if (st.size > MAX_FILE_BYTES) return { status: 'error', message: '凭据文件体积超过安全上限' };
    // POSIX 下拒绝过宽权限（同 L207）
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      return { status: 'error', message: '凭据文件权限过宽，请执行 chmod 600 后重试' };
    }
    return { status: 'ok', stamp: { dev: st.dev, ino: st.ino, mode: st.mode, mtimeMs: st.mtimeMs, size: st.size } };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'error', message: `无法读取凭据文件：${sanitizeErrorText(err)}` };
  }
}

function sameStamp(a: FileStamp | null, b: FileStamp | null): boolean {
  if (!a || !b) return false;
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.mtimeMs === b.mtimeMs && a.size === b.size;
}

function syncParentDir(filePath: string): void {
  if (process.platform === 'win32') return;
  let dirFd: number | null = null;
  try {
    dirFd = openSync(dirname(filePath), 'r');
    fsyncSync(dirFd);
  } catch {
    // 某些虚拟文件系统不支持目录 fsync，忽略即可
  } finally {
    if (dirFd !== null) {
      try { closeSync(dirFd); } catch { /* ignore */ }
    }
  }
}

function writeAtomic600(filePath: string, content: string): void {
  const tmp = `${filePath}.tmp.${randomBytes(6).toString('hex')}`;
  let fd: number | null = null;
  try {
    fd = openSync(tmp, 'wx', 0o600);
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    if (process.platform !== 'win32') {
      try { chmodSync(tmp, 0o600); } catch { /* ignore */ }
    }
    renameSync(tmp, filePath);
    syncParentDir(filePath);
  } catch (err) {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

export function createExDivAccounts(options: ExDivAccountsOptions): ExDivAccountsManager {
  const now = options.now ?? Date.now;
  const bnFile = join(options.dataDir, EXDIV_BINANCE_ACCOUNT_FILE);
  const hlFile = join(options.dataDir, EXDIV_HL_ACCOUNT_FILE);

  let bnCache: { stamp: FileStamp; value: SavedBinanceAccount } | null = null;
  let bnError: string | null = null;
  let hlCache: { stamp: FileStamp; value: SavedHlAccount } | null = null;
  let hlError: string | null = null;

  function loadDedicatedBinance(): SavedBinanceAccount | null {
    const read = readStamp(bnFile);
    if (read.status === 'missing') {
      bnCache = null;
      bnError = null;
      return null;
    }
    if (read.status === 'error') {
      bnCache = null;
      bnError = read.message;
      return null;
    }
    const { stamp } = read;
    if (bnCache && sameStamp(bnCache.stamp, stamp)) return bnCache.value;
    try {
      const parsed = JSON.parse(readFileSync(bnFile, 'utf8')) as Partial<SavedBinanceAccount>;
      if (
        parsed?.version !== 1
        || typeof parsed.apiKey !== 'string' || parsed.apiKey.trim().length < 8
        || typeof parsed.apiSecret !== 'string' || parsed.apiSecret.trim().length < 8
        || (parsed.accountMode !== 'standard' && parsed.accountMode !== 'portfolio-margin')
        || typeof parsed.updatedAt !== 'string'
      ) {
        throw new Error('专用 Binance 凭据文件格式损坏');
      }
      const value: SavedBinanceAccount = {
        version: 1,
        apiKey: parsed.apiKey.trim(),
        apiSecret: parsed.apiSecret.trim(),
        accountMode: parsed.accountMode,
        updatedAt: parsed.updatedAt,
      };
      bnCache = { stamp, value };
      bnError = null;
      return value;
    } catch (err) {
      bnCache = null;
      bnError = sanitizeErrorText(err);
      return null;
    }
  }

  function loadHl(): SavedHlAccount | null {
    const read = readStamp(hlFile);
    if (read.status === 'missing') {
      hlCache = null;
      hlError = null;
      return null;
    }
    if (read.status === 'error') {
      hlCache = null;
      hlError = read.message;
      return null;
    }
    const { stamp } = read;
    if (hlCache && sameStamp(hlCache.stamp, stamp)) return hlCache.value;
    try {
      const parsed = JSON.parse(readFileSync(hlFile, 'utf8')) as Partial<SavedHlAccount>;
      if (
        parsed?.version !== 1
        || typeof parsed.address !== 'string' || !ADDRESS_RE.test(parsed.address)
        || (parsed.master !== undefined && (typeof parsed.master !== 'string' || !ADDRESS_RE.test(parsed.master)))
        || typeof parsed.privateKey !== 'string' || !PRIVATE_KEY_RE.test(parsed.privateKey)
        || typeof parsed.agent !== 'string' || !ADDRESS_RE.test(parsed.agent)
        || typeof parsed.validUntil !== 'number' || !Number.isSafeInteger(parsed.validUntil) || parsed.validUntil <= 0
        || typeof parsed.updatedAt !== 'string'
      ) {
        throw new Error('Hyperliquid xyz 凭据文件格式损坏');
      }
      if (addressOf(parsed.privateKey).toLowerCase() !== parsed.agent) {
        throw new Error('Hyperliquid API 钱包私钥与记录地址不符');
      }
      const value: SavedHlAccount = {
        version: 1,
        address: parsed.address,
        ...(parsed.master ? { master: parsed.master } : {}),
        privateKey: parsed.privateKey,
        agent: parsed.agent,
        validUntil: parsed.validUntil,
        updatedAt: parsed.updatedAt,
      };
      hlCache = { stamp, value };
      hlError = null;
      return value;
    } catch (err) {
      hlCache = null;
      hlError = sanitizeErrorText(err);
      return null;
    }
  }

  function dedicatedBinanceStatus(): ExDivAccountStatus {
    const saved = loadDedicatedBinance();
    if (!saved) {
      return {
        configured: false,
        status: bnError ? 'error' : 'missing',
        sourceLabel: '独立 Binance 子账号',
        maskedId: null,
        extraMasked: null,
        validUntil: null,
        updatedAt: null,
        error: bnError,
      };
    }
    return {
      configured: true,
      status: 'ready',
      sourceLabel: `独立 Binance 子账号（${saved.accountMode === 'portfolio-margin' ? '统一账户' : '标准合约'}）`,
      maskedId: maskApiKey(saved.apiKey),
      extraMasked: saved.accountMode,
      validUntil: null,
      updatedAt: saved.updatedAt,
      error: null,
    };
  }

  function hlStatus(): ExDivAccountStatus {
    const saved = loadHl();
    if (!saved) {
      return {
        configured: false,
        status: hlError ? 'error' : 'missing',
        sourceLabel: 'Hyperliquid xyz: API 钱包',
        maskedId: null,
        extraMasked: null,
        validUntil: null,
        updatedAt: null,
        error: hlError,
      };
    }
    const expired = now() >= saved.validUntil;
    return {
      configured: true,
      status: expired ? 'expired' : 'ready',
      sourceLabel: saved.master ? 'Hyperliquid xyz: 子账户' : 'Hyperliquid xyz: 主账户',
      maskedId: maskAddress(saved.address),
      extraMasked: `API ${maskAddress(saved.agent)}`,
      validUntil: new Date(saved.validUntil).toISOString(),
      updatedAt: saved.updatedAt,
      error: expired ? 'Hyperliquid API 钱包授权已过期，请在官方重新授权并更新' : null,
    };
  }

  return {
    view(binanceSource) {
      const oilAvailable = Boolean(options.oilBinanceBinding && options.oilBinanceCredentials);
      const oilLabel = options.oilBinanceBinding
        ? `复用主服务 Binance（${options.oilBinanceBinding.accountId} · ${options.oilBinanceBinding.accountMode === 'portfolio-margin' ? '统一账户' : '标准合约'}）`
        : null;
      const dedicated = dedicatedBinanceStatus();
      const hl = hlStatus();
      const activeBinanceReady = binanceSource === 'dedicated' ? dedicated.status === 'ready' : oilAvailable;
      return {
        binanceSource,
        oilBinanceAvailable: oilAvailable,
        oilBinanceLabel: oilLabel,
        dedicatedBinance: dedicated,
        hyperliquidXyz: hl,
        activeBinanceReady,
        activeHlReady: hl.status === 'ready',
      };
    },

    async saveDedicatedBinance(body, signal) {
      const busyReason = options.activeLiveGuard?.('binance-dedicated');
      if (busyReason) throw new ContractError(409, 'account_busy', busyReason);
      const parsed = exactSecretKeys(body, ['apiKey', 'apiSecret'], ['accountMode']);
      const apiKey = typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : '';
      const apiSecret = typeof parsed.apiSecret === 'string' ? parsed.apiSecret.trim() : '';
      const accountMode = parsed.accountMode === 'portfolio-margin' ? 'portfolio-margin' : 'standard';
      if (apiKey.length < 16 || apiKey.length > 128 || apiSecret.length < 16 || apiSecret.length > 128) {
        throw new ContractError(400, 'invalid_binance_key', '请输入有效的 Binance API Key 与 Secret');
      }
      if (options.oilBinanceCredentials && options.oilBinanceCredentials.apiKey === apiKey) {
        throw new ContractError(409, 'duplicate_binance_key', '专用子账号 API Key 与主服务 oil Binance 相同；如需复用请直接切换来源为“复用主服务 Binance”');
      }
      if (options.verifyBinance) {
        await options.verifyBinance({ apiKey, apiSecret }, accountMode, signal);
      }
      // 落盘前再复核一次活跃实盘守卫，防止异步校验期间新开实盘（TOCTOU）
      const busyAfterVerify = options.activeLiveGuard?.('binance-dedicated');
      if (busyAfterVerify) throw new ContractError(409, 'account_busy', busyAfterVerify);
      const record: SavedBinanceAccount = {
        version: 1,
        apiKey,
        apiSecret,
        accountMode,
        updatedAt: new Date(now()).toISOString(),
      };
      writeAtomic600(bnFile, `${JSON.stringify(record)}\n`);
      bnCache = null;
      return dedicatedBinanceStatus();
    },

    resetDedicatedBinance() {
      const busyReason = options.activeLiveGuard?.('binance-dedicated');
      if (busyReason) throw new ContractError(409, 'account_busy', busyReason);
      try { unlinkSync(bnFile); syncParentDir(bnFile); } catch { /* already absent */ }
      bnCache = null;
      bnError = null;
      return dedicatedBinanceStatus();
    },

    async saveHyperliquidXyz(body, signal) {
      const parsed = exactSecretKeys(body, ['address', 'privateKey'], ['master']);
      const address = typeof parsed.address === 'string' ? parsed.address.trim().toLowerCase() : '';
      const masterRaw = typeof parsed.master === 'string' && parsed.master.trim() ? parsed.master.trim().toLowerCase() : undefined;
      const privateKeyRaw = typeof parsed.privateKey === 'string' ? parsed.privateKey.trim() : '';
      const privateKey = privateKeyRaw.startsWith('0x') || privateKeyRaw.startsWith('0X')
        ? `0x${privateKeyRaw.slice(2).toLowerCase()}`
        : `0x${privateKeyRaw.toLowerCase()}`;

      if (!ADDRESS_RE.test(address)) {
        throw new ContractError(400, 'invalid_hl_address', '交易账户地址须为 0x 开头的 40 位十六进制地址');
      }
      if (masterRaw !== undefined && !ADDRESS_RE.test(masterRaw)) {
        throw new ContractError(400, 'invalid_hl_master', '主账户地址须为 0x 开头的 40 位十六进制地址');
      }
      if (!PRIVATE_KEY_RE.test(privateKey)) {
        throw new ContractError(400, 'invalid_hl_key', 'API 钱包私钥须为 64 位十六进制字符串');
      }

      // 活跃实盘持仓/未决任务期间禁止切换交易账户 (address/master)，但允许为同一交易账户轮换/续期或恢复已删/损坏凭据（P1-8）
      const isSameAccountRotation = (): boolean => {
        const existing = loadHl();
        if (existing !== null) {
          return existing.address === address && (existing.master ?? undefined) === masterRaw;
        }
        return options.matchesActiveHlAccount?.({ address, ...(masterRaw ? { master: masterRaw } : {}) }) === true;
      };
      const busyReason = options.activeLiveGuard?.('hl-xyz');
      if (busyReason && !isSameAccountRotation()) {
        throw new ContractError(409, 'account_busy', busyReason);
      }

      let verified: { agent: string; validUntil: number };
      try {
        verified = await verifyHyperliquidAgent(
          (req, sig) => options.hlClient.info(req, sig),
          { address, ...(masterRaw ? { master: masterRaw } : {}), privateKey },
          signal,
          now,
        );
      } catch (err) {
        if (err instanceof HyperliquidAgentDenied) {
          throw new ContractError(400, 'hl_agent_denied', err.message);
        }
        throw new ContractError(503, 'hl_unavailable', sanitizeErrorText(err));
      }

      // 防跨模块 signer / 钱包 nonce 碰撞（与 native-spread、aster-wick、mev、apyx 隔离）
      const others = new Set((options.otherWallets?.() ?? []).map(a => a.toLowerCase()));
      if (others.has(verified.agent.toLowerCase())) {
        throw new ContractError(409, 'hl_signer_conflict', '该 Hyperliquid API 钱包已被平台其他模块占用，请为除息套利生成独立的 API 钱包私钥以防 nonce 冲突');
      }
      const busyAfterVerify = options.activeLiveGuard?.('hl-xyz');
      if (busyAfterVerify && !isSameAccountRotation()) {
        throw new ContractError(409, 'account_busy', busyAfterVerify);
      }

      const record: SavedHlAccount = {
        version: 1,
        address,
        ...(masterRaw ? { master: masterRaw } : {}),
        privateKey,
        agent: verified.agent.toLowerCase(),
        validUntil: verified.validUntil,
        updatedAt: new Date(now()).toISOString(),
      };
      writeAtomic600(hlFile, `${JSON.stringify(record)}\n`);
      hlCache = null;
      return hlStatus();
    },

    resetHyperliquidXyz() {
      const busyReason = options.activeLiveGuard?.('hl-xyz');
      if (busyReason) throw new ContractError(409, 'account_busy', busyReason);
      try { unlinkSync(hlFile); syncParentDir(hlFile); } catch { /* already absent */ }
      hlCache = null;
      hlError = null;
      return hlStatus();
    },

    resolveBinance(source) {
      if (source === 'dedicated') {
        const saved = loadDedicatedBinance();
        if (!saved) return null;
        return {
          binding: {
            venue: 'binance',
            environment: 'mainnet',
            accountId: `exdiv-${maskApiKey(saved.apiKey)}`,
            accountMode: saved.accountMode,
            credentialVersion: 1,
          },
          credentials: { apiKey: saved.apiKey, apiSecret: saved.apiSecret },
        };
      }
      if (!options.oilBinanceBinding || !options.oilBinanceCredentials) return null;
      return { binding: options.oilBinanceBinding, credentials: options.oilBinanceCredentials };
    },

    resolveHl() {
      const saved = loadHl();
      if (!saved || now() >= saved.validUntil) return null;
      return {
        address: saved.address,
        ...(saved.master ? { master: saved.master } : {}),
        privateKey: saved.privateKey,
        agent: saved.agent,
        validUntil: saved.validUntil,
      };
    },

    resolveHlForRead() {
      const saved = loadHl();
      if (!saved) return null;
      return {
        address: saved.address,
        ...(saved.master ? { master: saved.master } : {}),
        privateKey: saved.privateKey,
        agent: saved.agent,
        validUntil: saved.validUntil,
      };
    },

    hlSignerAddresses() {
      const saved = loadHl();
      return saved ? [saved.agent] : [];
    },
  };
}
